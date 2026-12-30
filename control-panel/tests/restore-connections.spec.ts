/**
 * a restore brings back the restored app's approved connections (record, ACL grant, connection NIC,
 * connect file) instead of leaving them as suggestions the household approves again.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { load, root } from './fixtures/market-world';

const bridge = (from: string, to: string, approvedBy = 'owner') => ({ id: `${from}-to-${to}`, from, to, direction: 'one-way',
  approved: true, active: true, envMappings: [], approvedBy, approvedAt: '2026-11-28T22:00:00Z' });

function connections(world: { bridges?: unknown[]; installed: string[]; failing?: string[]; stopped?: string[]; setupFails?: string[]; disconnected?: Record<string, string[]> }) {
  const connected: string[] = [];
  const forgotten: string[] = [];
  const mod = load('src/lib/backup/app-connections.ts', {
    '@/lib/bridges/manager': {
      loadBridges: async () => world.bridges ?? [],
      connectApps: async (from: string, to: string, approvedBy: string, options: { person?: string } = {}) => {
        if (world.failing?.includes(`${from}-to-${to}`)) throw new Error('NIC grant failed');
        connected.push(`${from}->${to}:${approvedBy}${options.person ? `:${options.person}` : ''}`);
        // A connection with a stopped app is approved, marked, and wired when that app starts.
        const waitingFor = [from, to].find((app) => world.stopped?.includes(app));
        if (waitingFor) return { bridge: bridge(from, to, approvedBy), activated: false, waitingFor };
        // connected, but the connect file failed.
        if (world.setupFails?.includes(`${from}-to-${to}`)) {
          return { bridge: bridge(from, to, approvedBy), activated: true, setupFailed: { step: 'connect step 1 (http)', reason: 'HTTP 401' } };
        }
        return { bridge: bridge(from, to, approvedBy), activated: world.installed.includes(to) };
      },
    },
    '@/lib/bridges/suggestions': {
      forgetBridgeSuggestion: async (from: string, to: string) => { forgotten.push(`${from}->${to}`); },
      disconnectedTargets: async (from: string) => new Set(world.disconnected?.[from] ?? []),
    },
    '@/lib/market/metadata': { readInstallMetadata: async (appId: string) => world.installed.includes(appId) ? { appId } : null },
    '@/lib/market/install-tracker': { describeErrorChainForLog: (error: Error) => error.message },
  });
  return { mod, connected, forgotten };
}

test('an app backup records its approved connections both ways, and only its own', async () => {
  const { mod } = connections({ installed: [], bridges: [
    bridge('home-assistant', 'mosquitto'), bridge('zigbee2mqtt', 'mosquitto', 'bundle'), bridge('sonarr', 'sabnzbd'),
  ] });
  assert.deepEqual(await mod.exportAppConnections('mosquitto'), {
    schema: 'youeye.backup.app-connections.v1', appId: 'mosquitto', connections: [
      { from: 'home-assistant', to: 'mosquitto', approvedBy: 'owner' },
      { from: 'zigbee2mqtt', to: 'mosquitto', approvedBy: 'bundle' },
    ] });
});

test("a backup's connections are read strictly: another app's or schema's file is refused, a stray entry left out", () => {
  const { mod } = connections({ installed: [] });
  const file = (entries: unknown[], extra: Record<string, unknown> = {}) =>
    ({ schema: 'youeye.backup.app-connections.v1', appId: 'mosquitto', connections: entries, ...extra });
  assert.deepEqual(mod.readBackupConnections(undefined, 'mosquitto'), []);
  assert.deepEqual(mod.readBackupConnections(file([
    { from: 'home-assistant', to: 'mosquitto', approvedBy: 'owner' },
    { from: 'sonarr', to: 'sabnzbd', approvedBy: 'owner' },
    { from: '../x', to: 'mosquitto', approvedBy: 'owner' },
    { from: 'mosquitto', to: 'mosquitto', approvedBy: 'owner' },
    { from: 'zigbee2mqtt', to: 'mosquitto' },
    null,
  ]), 'mosquitto'), [{ from: 'home-assistant', to: 'mosquitto', approvedBy: 'owner' }]);
  assert.throws(() => mod.readBackupConnections(file([], { appId: 'sonarr' }), 'mosquitto'), /invalid/);
  assert.throws(() => mod.readBackupConnections(file([], { schema: 'other' }), 'mosquitto'), /invalid/);
  assert.throws(() => mod.readBackupConnections(null, 'mosquitto'), /invalid/);
  const merged = mod.mergeConnections(
    [{ from: 'home-assistant', to: 'mosquitto', approvedBy: 'owner' }],
    [{ from: 'home-assistant', to: 'mosquitto', approvedBy: 'cli' }, { from: 'zigbee2mqtt', to: 'mosquitto', approvedBy: 'bundle' }]);
  assert.deepEqual(merged.map((c: { from: string; approvedBy: string }) => `${c.from}:${c.approvedBy}`), ['home-assistant:owner', 'zigbee2mqtt:bundle']);
});

test('after the restore each connection is approved again for its approver: wired, waiting, left or failed', async () => {
  // Mosquitto restored; Home Assistant installed, Zigbee2MQTT not (its own restore brings its connection back).
  const target = connections({ installed: ['mosquitto', 'home-assistant'] });
  assert.deepEqual(await target.mod.restoreAppConnections('mosquitto', [
    { from: 'home-assistant', to: 'mosquitto', approvedBy: 'owner' },
    { from: 'zigbee2mqtt', to: 'mosquitto', approvedBy: 'bundle' },
  ]), [
    { from: 'home-assistant', to: 'mosquitto', status: 'wired' },
    { from: 'zigbee2mqtt', to: 'mosquitto', status: 'left' },
  ]);
  assert.deepEqual(target.connected, ['home-assistant->mosquitto:owner']);
  // The reinstall's suggestion for the pair is gone: it is approved, not waiting for approval.
  assert.deepEqual(target.forgotten, ['home-assistant->mosquitto']);

  // Home Assistant restored first on a box without Mosquitto: the connection waits and is wired when it is installed.
  const consumer = connections({ installed: ['home-assistant', 'esphome'], failing: ['home-assistant-to-esphome'] });
  assert.deepEqual(await consumer.mod.restoreAppConnections('home-assistant', [
    { from: 'home-assistant', to: 'mosquitto', approvedBy: 'owner' },
    { from: 'home-assistant', to: 'esphome', approvedBy: 'owner' },
  ]), [
    { from: 'home-assistant', to: 'mosquitto', status: 'waiting' },
    { from: 'home-assistant', to: 'esphome', status: 'failed' },
  ]);
  assert.deepEqual(consumer.connected, ['home-assistant->mosquitto:owner']);
});

test('a connection whose other app is stopped waits for it to start, not for an install', async () => {
  // Nextcloud restored while ONLYOFFICE is installed but stopped; Mosquitto restored while Home Assistant is stopped.
  const target = connections({ installed: ['nextcloud', 'onlyoffice'], stopped: ['onlyoffice'] });
  assert.deepEqual(await target.mod.restoreAppConnections('nextcloud', [
    { from: 'nextcloud', to: 'onlyoffice', approvedBy: 'owner' },
  ]), [{ from: 'nextcloud', to: 'onlyoffice', status: 'waiting-start', waitingFor: 'onlyoffice' }]);
  assert.deepEqual(target.forgotten, ['nextcloud->onlyoffice']);
  const consumer = connections({ installed: ['mosquitto', 'home-assistant'], stopped: ['home-assistant'] });
  assert.deepEqual(await consumer.mod.restoreAppConnections('mosquitto', [
    { from: 'home-assistant', to: 'mosquitto', approvedBy: 'owner' },
  ]), [{ from: 'home-assistant', to: 'mosquitto', status: 'waiting-start', waitingFor: 'home-assistant' }]);

  // The restore's progress names the stopped app and when it is set up; 'waits … to be installed' only for 'waiting'.
  const restore = readFileSync(path.join(root, 'src/lib/backup/app-restore.ts'), 'utf8');
  assert.match(restore, /connection\.status === 'waiting-start'\s*\? `Connection \$\{connection\.from\} → \$\{connection\.to\} is approved; it is set up when \$\{connection\.waitingFor\} starts`\s*: connection\.status === 'setup-failed'\s*\? `Connected \$\{connection\.from\} → \$\{connection\.to\}, but setup failed: \$\{connection\.reason\}`\s*: connection\.status === 'waiting'\s*\? `[^`]*to be installed`/);
});

test('the backup writes connections.json; the restore reads them before the removal and connects after the health check', () => {
  const backup = readFileSync(path.join(root, 'src/lib/backup/app-backup.ts'), 'utf8');
  assert.match(backup, /writeFile\(path\.join\(stagingDir, 'connections\.json'\), JSON\.stringify\(await exportAppConnections\(appId\)/);
  const restore = readFileSync(path.join(root, 'src/lib/backup/app-restore.ts'), 'utf8');
  const noted = restore.indexOf('await approvedConnectionsOf(appId)');
  const removed = restore.indexOf('await uninstallApp(appId, { keepData: false,\n        preserveAdmission: true');
  const healthy = restore.indexOf('did not pass its post-restore health check');
  const connected = restore.indexOf('await restoreAppConnections(appId, connections)');
  const completed = restore.indexOf("stage: 'completed'");
  assert.ok(noted > 0 && noted < removed && removed < healthy && healthy < connected && connected < completed,
    [noted, removed, healthy, connected, completed].join(' '));
  assert.match(restore, /mergeConnections\(\s*(?:\/\/.*\s*)?await withoutDisconnected\(readBackupConnections\(existsSync\(connectionsPath\)/);
});

test("a backup's connection an admin disconnected since is left out, unless it is connected again", async () => {
  const { mod } = connections({ installed: [], disconnected: { search: ['searxng', 'wiki'], notes: ['search'] } });
  const pair = (from: string, to: string) => ({ from, to, approvedBy: 'owner' });
  const kept = await mod.withoutDisconnected([pair('search', 'searxng'), pair('search', 'wiki'), pair('notes', 'search'), pair('chat', 'search')],
    [pair('search', 'wiki')]);
  assert.deepEqual(kept.map((c: { from: string; to: string }) => `${c.from}->${c.to}`), ['search->wiki', 'chat->search']);
});

test('a restored connection whose setup failed says so with the reason, not "wired"', async () => {
  const { mod } = connections({ installed: ['nextcloud', 'collabora'], setupFails: ['nextcloud-to-collabora'] });
  assert.deepEqual(await mod.restoreAppConnections('nextcloud', [{ from: 'nextcloud', to: 'collabora', approvedBy: 'owner' }]),
    [{ from: 'nextcloud', to: 'collabora', status: 'setup-failed', reason: 'HTTP 401' }]);
});

test("a connection's person comes back from the box's own record, never from a backup", async () => {
  const anna = '5b1f0c1e-2d3a-4b5c-8d9e-0f1a2b3c4d5e';
  const { mod, connected } = connections({ installed: ['immich', 'immichframe'], bridges: [
    { ...bridge('immichframe', 'immich'), person: anna },
  ] });
  // The backup's file has no person, and one written there is not read.
  assert.deepEqual((await mod.exportAppConnections('immich')).connections, [{ from: 'immichframe', to: 'immich', approvedBy: 'owner' }]);
  const fromBackup = mod.readBackupConnections({ schema: 'youeye.backup.app-connections.v1', appId: 'immich',
    connections: [{ from: 'immichframe', to: 'immich', approvedBy: 'owner', person: 'someone-else' }] }, 'immich');
  assert.deepEqual(fromBackup, [{ from: 'immichframe', to: 'immich', approvedBy: 'owner' }]);
  const merged = mod.mergeConnections(fromBackup, await mod.approvedConnectionsOf('immich'));
  assert.deepEqual(merged, [{ from: 'immichframe', to: 'immich', approvedBy: 'owner', person: anna }]);
  await mod.restoreAppConnections('immich', merged);
  // Without the box's record (the app was removed before), it comes back with no person and asks for a key.
  await mod.restoreAppConnections('immich', fromBackup);
  assert.deepEqual(connected, [`immichframe->immich:owner:${anna}`, 'immichframe->immich:owner']);
});
