// An app restore never ends with the app removed: the install's gate is asked before anything changes, the checks
// that need nothing removed run while the app is still installed, a slow app gets its own health timeout, sso.yaml
// runs after an own-database dump, and a rollback that reinstalled the app keeps it.
// (Errors made by the fixtures come from another realm than the module's: their text may read "Error: …".)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import ts from 'typescript';
import * as systemContainerLock from '../src/lib/infrastructure/system-container-lock';
import * as restoreIntent from '../src/lib/backup/app-restore-intent';
const require = createRequire(import.meta.url);

// Caddy, Pi-hole and PostgreSQL, which a restore holds (system-container-lock.ts).
const systemParts = {
  '@/lib/infrastructure/system-container-lock': systemContainerLock,
  '@/lib/infrastructure/system-images': { SYSTEM_IMAGES: {
    caddy: { containerName: 'youeye-caddy' }, pihole: { containerName: 'youeye-pihole' }, postgresql: { containerName: 'youeye-postgres' },
  } },
};
function loadModule(file: string, mocks: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  if (file === 'backup/app-restore.ts') mocks = { './storage-connected': { assertStorageConnected: async () => {} }, ...systemParts, ...mocks };
  const exports: Record<string, any> = {};
  vm.runInNewContext(ts.transpileModule(readFileSync(path.join(process.cwd(), 'src/lib', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, { exports, console, setTimeout: (fn: () => void) => setImmediate(fn), ...globals, require(name: string) {
    if (name in mocks) return mocks[name];
    if (name.startsWith('node:') || ['path', 'crypto'].includes(name)) return require(name);
    return new Proxy({}, { get: (_target, property) => {
      if (property === '__esModule') return true;
      return () => { throw Error(`Unexpected effect: ${name}.${String(property)}`); };
    } });
  } });
  return exports;
}

type Issue = { id: string; severity: string; state: string; title: string };
const APP = 'immich';
const INSTALLATION = '20000000-0000-4000-8000-000000000001';
const OWNER = '10000000-0000-4000-8000-000000000001';
const AI = `market:${APP}:fixture`;
const healthCheck = (check: Record<string, unknown>) => ({ retries: 3, startPeriod: 0, autoRestart: true, ...check });
// Immich as the compiled manifest has it: the server waits up to 180 s, its own PostgreSQL and a cache.
const manifest = (options: { native?: boolean } = {}) => ({
  metadata: { id: APP, name: 'Immich' }, version: '3.4.2', secrets: [], configFiles: [],
  containers: options.native ? [{ name: 'main', type: 'lxd', volumes: [] }] : [
    { name: 'server', type: 'oci', port: 2283, primary: true, volumes: [],
      healthCheck: healthCheck({ type: 'http', path: '/api/server/ping', timeout: 180_000 }) },
    { name: 'ml', type: 'oci', port: 3003, volumes: [], healthCheck: healthCheck({ type: 'http', path: '/ping', timeout: 120_000 }) },
    { name: 'postgres', type: 'oci', volumes: [{ name: 'db', container: '/var/lib/postgresql/data' }],
      healthCheck: healthCheck({ type: 'postgres', user: 'postgres', timeout: 60_000 }) },
    { name: 'redis', type: 'oci', volumes: [], healthCheck: healthCheck({ type: 'tcp', port: 6379, timeout: 30_000 }) },
  ],
  backup: { ownPostgres: { container: 'postgres', database: 'immich', user: 'postgres' } },
  setups: [{ for: 'sso', name: 'setup/sso.yaml', steps: [{}] }],
});
const record = () => ({ appId: APP, enableSSO: true, desiredState: 'running', containers: [
  { name: 'server', containerName: `app-${APP}-server`, primary: true },
  { name: 'ml', containerName: `app-${APP}-ml` },
  { name: 'postgres', containerName: `app-${APP}-postgres`, role: 'database' },
  { name: 'redis', containerName: `app-${APP}-redis`, role: 'cache' },
] });

interface Script {
  /** Each installApp call in turn: 'ok' installs the app, 'fail' throws. */
  installs: Array<'ok' | 'fail'>;
  /** Whether a container passes its health wait; `install` is the number of installApp calls so far. */
  healthy: (name: string, install: number) => boolean;
  ownDump: boolean;
  native?: boolean;
  /** Opens a critical issue while the app is removed (after the gate). */
  issueAfterGate?: Issue;
  /** The backup has an AI connection: YouEye AI still has it, or not any more; `down`: it does not answer. */
  ai?: 'lives' | 'gone' | 'down';
  /** Why the app could not be connected again. */
  aiNotConnected?: string;
  /** The box can't give the backup's app its household folders. */
  foldersRefused?: boolean;
  /** The app was stopped when it was backed up: it comes back stopped. */
  stopped?: boolean;
  /** The box has a connection of the app with its person before the restore (gone once the app is removed). */
  connectionPerson?: string;
  /** The connections.json of the backup being restored, then of the rollback point (no person in either). */
  backupConnections?: Array<{ from: string; to: string; approvedBy: string }>;
  rollbackConnections?: Array<{ from: string; to: string; approvedBy: string }>;
  /** The app isn't installed when the restore starts, and this is its access record, as YouEye ID has it. */
  access?: { state: string };
  /** The removal of what a failed restore installed is refused (it throws), or ends with errors. */
  removal?: 'refused' | 'unfinished';
  /** An earlier restore was cut while it replaced the app: its record is there, a container is not. */
  cut?: boolean;
  /** Opening an archive fails from this call on (1 = the restore's own, 2 = the first rollback attempt's). */
  decryptFailsFrom?: number;
}

function box(script: Script, openIssues: Issue[] = []) {
  let approvedCalls = 0;
  let backupReads = 0;
  const restoredConnections: unknown[][] = [];
  let installed: Record<string, any> | null = script.access ? null
    : { ...record(), ...(script.cut ? { removalForRestore: true, serviceCredentialState: 'pending' } : {}) };
  const policy = () => ({ appId: APP, installationId: INSTALLATION, ownerId: OWNER, ...script.access });
  const removals: Array<Record<string, unknown>> = [];
  const logged: string[] = [];
  let installCalls = 0;
  let decrypts = 0;
  const effects: string[] = [];
  const aiPlans: Array<{ wayBack?: boolean }> = [];
  const installConfigs: Array<Record<string, unknown>> = [];
  const installOptions: Array<Record<string, unknown>> = [];
  const waits: Array<{ name: string; timeout: number }> = [];
  const probes: unknown[][] = [];
  const observed: Array<Record<string, any>> = [];
  const running = new Set(record().containers.map(container => container.containerName));
  const issues = {
    INSTALL_GATE_IGNORED_ISSUES: ['service.pointer.down'],
    hasOpenCriticalIssue: async (appId: string | undefined, except: string[]) => {
      effects.push('gate');
      return openIssues.find(issue => issue.state === 'open' && issue.severity === 'critical' && !except.includes(issue.id)
        && (!issue.id.startsWith('app.') || issue.id.startsWith(`app.${appId}.`))) ?? null;
    },
    CriticalIssueBlockedError: class extends Error {
      constructor(_operation: string, readonly issue: unknown, message: string) { super(message); }
    },
  };
  const exists = (file: string) => {
    if (file.endsWith('-own.sql')) return script.ownDump;
    if (file.endsWith('.sql') || file.endsWith('routes.json')) return false;
    if (file.endsWith('recovery.json')) return Boolean(script.native);
    return true;
  };
  const removalState = { restoreUnfinished: async (metadata: Record<string, unknown> | null) => metadata?.removalForRestore === true };
  const preflight = loadModule('backup/app-restore-preflight.ts', {
    '@/lib/apps/unfinished-removal': removalState,
    '@/lib/market/metadata': { readInstallMetadata: async () => installed },
    '@/lib/health/issues': issues,
    '@/lib/market/engine': { preflightManifestStorage: () => { effects.push('storage-check'); } },
    '@/lib/market/platform-env': { assertYouEyeRequirement: async () => { effects.push('youeye-check'); } },
    'fs/promises': { readFile: async () => JSON.stringify({ schema: 'youeye.backup.incus.v1', runtimes: [], volumes: [] }) },
    fs: { existsSync: exists },
  });
  const restore = loadModule('backup/app-restore.ts', {
    'fs/promises': {
      mkdir: async () => {},
      rm: async (file: string) => { if (file.includes('.rollback')) effects.push('remove-rollback-point'); },
      readdir: async () => [`${APP}-20261204.tar.enc`],
      readFile: async (file: string) => {
        if (file.endsWith('backup-meta.json')) return JSON.stringify({ schema: 'youeye.backup.app-meta.v1', appId: APP,
          containers: record().containers.map(container => container.containerName) });
        if (file.endsWith('install.json')) return JSON.stringify({ appId: APP, installationId: INSTALLATION, admissionOwnerId: OWNER });
        if (file.endsWith('admission.json') || file.endsWith('connections.json')) return '{}';
        if (file.endsWith('manifest.json')) return '{}';
        if (file.endsWith('-own.sql')) return 'fixture dump';
        throw Error(`Unexpected file ${file}`);
      },
    },
    fs: { existsSync: exists },
    './app-restore-preflight': preflight,
    '@/lib/apps/unfinished-removal': removalState,
    '@/lib/health/issues': { observeIssue: async (input: Record<string, unknown>) => { observed.push(input); } },
    '@/lib/spine/client': { spineClient: {
      restoreArchive: async () => {
        decrypts++;
        if (script.decryptFailsFrom && decrypts >= script.decryptFailsFrom) throw Error('archive could not be opened');
        effects.push('decrypt');
      },
      prepareIncusRecovery: async () => ({ status: 'prepared', volumes: [], runtimes: [] }),
      applyBackupVolumes: async () => { effects.push('apply-volumes'); },
    } },
    '@/lib/market/metadata': { readInstallMetadata: async () => installed,
      removeInstallMetadata: async () => {}, removeInstallMetadataRecord: async () => {} },
    './app-backup': { backupApp: async () => { effects.push('rollback-point'); return undefined; } },
    '@/lib/market/uninstaller': { uninstallApp: async (_appId: string, options: Record<string, unknown>) => {
      effects.push('uninstall');
      removals.push(options);
      if (script.removal === 'refused') throw Error('Restored Pointer connection does not match the protected app binding');
      if (script.removal === 'unfinished') return { success: false, errors: ['DNS record cleanup failed'] };
      // YouEye ID closes the record of a removal with its data, unless a restore keeps it.
      if (script.access && !options.preserveAdmission) script.access.state = 'deleted';
      installed = null;
      if (script.issueAfterGate) openIssues.push(script.issueAfterGate);
      return { success: true };
    } },
    '@/lib/market/storage': { listStorageLocations: async () => { effects.push('storage-locations'); return [{ id: 'default' }]; },
      deleteCreatedRecoveryStorage: async () => {} },
    '@/lib/market/install-tracker': { startTracking: () => ({ signal: undefined }), finishTracking: () => {}, trackEvent: () => {},
      sanitiseInstallEvent: (event: unknown) => event,
      logOperationFailure: (what: string, error: Error) => { logged.push(`${what}: ${error.message}`); } },
    '@/lib/apps/service-credential-bridge': { prepareRestoredAppCredential: async () => {} },
    '@/lib/apps/service-credential-operations': { operateAppCredential: async () => {
      effects.push('credential');
      // The credential check quiesces an app restored stopped.
      if (script.stopped && installed) {
        installed = { ...installed, enabled: false, desiredState: 'stopped', serviceCredentialState: 'ready' };
        running.clear();
      }
    } },
    '@/lib/market/engine': { installApp: async (_manifest: unknown, config: Record<string, unknown>, _onEvent: unknown, _signal: unknown,
      options: Record<string, unknown>) => {
      installCalls++;
      installOptions.push(options);
      installConfigs.push(config);
      // The real gate inside the install (`preflightAppNetwork`): skipped once the restore asked it.
      if (!options.criticalIssuesChecked && await issues.hasOpenCriticalIssue(APP, issues.INSTALL_GATE_IGNORED_ISSUES)) {
        throw Error('Install immich blocked while critical health issue is open');
      }
      if ((script.installs[installCalls - 1] ?? 'ok') === 'fail') { effects.push('install-failed'); throw Error('installer failed'); }
      effects.push('install');
      installed = record();
    } },
    '@/lib/market/engine-helpers': { getContainerName: (appId: string, name: string, total: number) =>
      total <= 1 ? `app-${appId}` : `app-${appId}-${name}` },
    '@/lib/apps/container-order': loadModule('apps/container-order.ts', {}),
    '@/lib/market/health': {
      waitForHealthCheck: async (name: string, check: { timeout: number }) => {
        waits.push({ name, timeout: check.timeout });
        return script.healthy(name, installCalls);
      },
      waitForPostgresHealth: async () => true,
    },
    '@/lib/market/app-prober': { probeInstalledApp: async (...args: unknown[]) => { probes.push(args); return { state: 'running' }; } },
    '@/lib/incus/snapshot': {
      containerState: async (name: string) => running.has(name) ? 'Running' : 'Stopped',
      // The shared start, which repairs the default route after it (tests/start-route-repair.spec.ts).
      startContainer: async (name: string, options: { reason?: string }) => {
        assert.equal(options.reason, 'app restore start');
        running.add(name);
        effects.push(`route:${name}`);
      },
      stopContainerOrForce: async (name: string) => { running.delete(name); },
      stopTimeoutSec: () => 30, waitForOperation: async () => {},
    },
    '@/lib/incus/server': { incusRequest: async (_method: string, url: string) => {
      running.add(decodeURIComponent(url.split('/')[3]));
      return { type: 'sync' };
    } },
    './workspace': { BACKUP_STAGING_ROOT: '/fixture-only', runningContainers: async (names: string[]) => names.filter(name => running.has(name)) },
    '@/lib/maintenance/container-maintenance': { beginContainerMaintenance: () => ({ release: () => {} }) },
    './postgres': { readPostgresServerVersion: async () => '17.2', dropPlatformAppDatabase: async () => {},
      restoreOwnPostgresDatabase: async () => { effects.push('own-dump'); } },
    './own-postgres-restore': { ownPostgresBackupProblem: () => null, resolveOwnPostgresRestore: () => ({
      container: `app-${APP}-postgres`, database: 'immich', user: 'postgres', adminUser: 'postgres' }) },
    './manifest-values': { resolveOwnPostgres: () => ({ container: `app-${APP}-postgres`, database: 'immich' }) },
    '@/lib/market/setup-runner': {
      setupFor: (m: { setups: Array<{ for: string }> }, purpose: string) => m.setups.find(setup => setup.for === purpose),
      runSetup: async (_manifest: unknown, purpose: string) => { effects.push(`setup:${purpose}`); return true; },
    },
    '@/lib/market/setup-context': { installedSetupVariables: async () => ({}), setupContainers: () => ({}) },
    '@/lib/market/app-gpu': { rerunGpuSetupAfterRestore: async () => 'none' },
    './compatibility': { readCurrentBackupSourceIdentity: async () => ({}), assessBackupCompatibility: () => ({ compatible: true }) },
    '@/lib/market/update-admission': { withAppInventory: async (fn: () => unknown) => fn(),
      withAppLifecycle: async (_id: string, fn: () => unknown) => fn() },
    './app-restore-intent': script.access ? restoreIntent
      : { readAppRestoreIntent: () => ({ desiredState: script.stopped ? 'stopped' : 'running' }) },
    '@/lib/admission/store': { getAdmissionPolicy: async () => policy() },
    // Its own decisions: tests/app-restore-ai.spec.ts.
    './app-restore-ai': {
      readNotedAIChoice: async () => { effects.push('ai-note-read'); return null; },
      noteAIChoice: async () => { effects.push('ai-note'); },
      planRestoredAI: async (input: { wayBack?: boolean }) => {
        aiPlans.push(input);
        if (!script.ai) return { keep: [], archive: [] };
        effects.push('ai-plan');
        if (script.ai === 'down') throw new Error('immich uses YouEye AI, which does not answer now');
        return script.ai === 'lives' ? { keep: [AI], archive: [], restored: { externalInstallationId: AI, modelGroupId: 'group-1', ownerUserId: 'owner-1' } }
          : { keep: [], archive: ['old'], connect: { on: true, ownerUserId: 'owner-1', modelGroupId: 'group-1' } };
      },
    },
    '@/lib/market/managed-ai': { connectRestoredManagedAI: async (appId: string, choice: { modelGroupId: string }, archive: string[]) => {
      effects.push(`ai-connect:${appId}:${choice.modelGroupId}:${archive.join()}`);
      return script.aiNotConnected ?? null;
    } },
    '@/lib/market/app-reach': { restoredReachOf: () => undefined },
    '@/lib/market/household-folders': { assertHouseholdFoldersFit: async () => {
        effects.push('folders-check');
        if (script.foldersRefused) throw new Error('No app may change all of Personal');
      }, keptHouseholdFolders: () => undefined, keptWholeSpaces: () => undefined },
    '@/lib/market/remote-access': { keptRemoteAccessOf: () => null },
    '@/lib/admission/backup': { validateAppAdmissionRestore: async () => ({ policy: policy() }) },
    './app-connections': {
      approvedConnectionsOf: async () => (script.connectionPerson && approvedCalls++ === 0
        ? [{ from: 'immichframe', to: APP, approvedBy: 'settings', person: script.connectionPerson }] : []),
      readBackupConnections: () => (backupReads++ === 0 ? script.backupConnections : script.rollbackConnections) ?? [],
      // One entry per pair, the first list's first, a later list's person kept (as app-connections.ts merges).
      mergeConnections: (...lists: Array<Array<{ from: string; to: string; person?: string }>>) => {
        const seen = new Map<string, { from: string; to: string; person?: string }>();
        for (const entry of lists.flat()) {
          const key = `${entry.from}>${entry.to}`;
          const first = seen.get(key);
          if (!first) seen.set(key, entry);
          else if (!first.person && entry.person) seen.set(key, { ...first, person: entry.person });
        }
        return [...seen.values()];
      },
      withoutDisconnected: async (list: unknown[]) => list,
      restoreAppConnections: async (_appId: string, list: unknown[]) => { restoredConnections.push(list); return []; },
    },
    '@/lib/market/frozen-manifest': { appFromFrozenRegistration: () => manifest({ native: script.native }) },
  });
  const events: string[] = [];
  const aiOff: string[] = [];
  return {
    restoredConnections,
    restore: () => restore.restoreApp({ appId: APP, archivePath: '/media/backup/immich.tar.enc', passphrase: 'fixture-only' },
      (event: { message: string; aiOff?: string }) => { events.push(event.message); if (event.aiOff) aiOff.push(event.aiOff); }) as Promise<void>,
    restoreModule: restore, effects, installOptions, waits, probes, observed, events,
    installed: () => installed, openIssues, removals, logged, aiPlans, installConfigs, aiOff,
  };
}

const always = () => true;
const pool: Issue = { id: 'host.pool.state', severity: 'critical', state: 'open', title: 'The storage pool is degraded' };

test('an open critical Health issue refuses an app restore before anything changes, and names the issue', async () => {
  const f = box({ installs: [], healthy: always, ownDump: true }, [pool]);
  await assert.rejects(f.restore(), (error: Error) => {
    assert.equal(error.message, 'Restore of immich refused, nothing was changed: The storage pool is degraded is open in '
      + 'Health. Fix it, or ignore it in Health, then restore again.');
    return true;
  });
  // Not even the archive was opened: no rollback point, no removal.
  assert.deepEqual(f.effects, ['gate']);
  assert.deepEqual(f.installed(), record());
});

test('YouEye AI still starting does not refuse a restore, nor does another app\'s issue', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: false }, [
    { id: 'service.pointer.down', severity: 'critical', state: 'open', title: 'YouEye AI is down' },
    { id: 'app.memos.update-recovery', severity: 'critical', state: 'open', title: 'Memos update needs recovery' },
  ]);
  await f.restore();
  assert.ok(f.effects.includes('install'));
});

/** What the health pass says of an app whose container a cut restore had already removed. */
const cutIssue: Issue = { id: `market.app-network.${APP}`, severity: 'critical', state: 'open', title: 'The restore of immich was cut off' };

test('a restore cut while it replaced the app can be repeated: its own network issue does not refuse it, and no copy is made of what is left', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: false, cut: true }, [cutIssue]);
  await f.restore();
  assert.ok(!f.effects.includes('rollback-point'), 'half an app is nothing to come back to, and cannot be copied');
  assert.ok(f.effects.indexOf('uninstall') < f.effects.indexOf('install'));
  assert.deepEqual(f.removals.map(removal => [removal.keepData, removal.preserveAdmission]), [[false, true]]);
  assert.deepEqual(f.installed(), record());
});

test('a repeat that fails too leaves no app, and can be repeated once more', async () => {
  const f = box({ installs: ['fail', 'ok'], healthy: always, ownDump: false, cut: true }, [cutIssue]);
  await assert.rejects(f.restore(), /installer failed/);
  assert.equal(f.installed(), null);
  for (const removal of f.removals) assert.equal(removal.preserveAdmission, true);
  // The app is gone, so the next health pass has closed its issue.
  f.openIssues.length = 0;
  await f.restore();
  assert.deepEqual(f.installed(), record());
});

test('the network issue of an app that no restore was replacing, and any other issue of a cut one, still refuse', async () => {
  for (const [cut, issue] of [[false, cutIssue], [true, pool]] as const) {
    const f = box({ installs: [], healthy: always, ownDump: false, cut }, [issue]);
    await assert.rejects(f.restore(), /refused, nothing was changed/);
    assert.deepEqual(f.effects, ['gate']);
  }
});

test('an issue that opens after the gate refuses neither the reinstall nor the rollback', async () => {
  const f = box({ installs: ['ok', 'ok'], healthy: (_name, install) => install !== 1, ownDump: false,
    issueAfterGate: { id: 'host.disk.root', severity: 'critical', state: 'open', title: 'The system disk is full' } });
  await assert.rejects(f.restore(), /Restore failed and immich was returned to its previous state/);
  assert.equal(f.installOptions.length, 2);
  for (const options of f.installOptions) assert.equal(options.criticalIssuesChecked, true);
  assert.deepEqual(f.installed(), record());
});

test('the checks that need nothing removed run while the app is still installed', async () => {
  const f = box({ installs: [], healthy: always, ownDump: false, native: true });
  await assert.rejects(f.restore(), /has no app runtime, and its manifest names no package/);
  // (The finally step's removal of a rollback point that was never made is not an effect on the app.)
  assert.deepEqual(f.effects.filter(effect => effect !== 'remove-rollback-point'),
    ['gate', 'decrypt', 'storage-locations', 'youeye-check', 'storage-check']);
  assert.deepEqual(f.installed(), record(), 'the installed app is left alone');
});

test('archivedNativeRuntimes reads the native runtimes the archive carries', async () => {
  const document = { schema: 'youeye.backup.incus.v1', runtimes: [
    { name: 'app-notes', type: 'lxd', files: ['incus/app-notes.tar.gz'] },
    { name: 'app-notes-db', type: 'oci', fingerprint: 'a'.repeat(64), files: ['x', 'y'] },
    { name: 'app-bad', type: 'lxd', files: [] },
  ] };
  const preflight = loadModule('backup/app-restore-preflight.ts', {
    'fs/promises': { readFile: async () => JSON.stringify(document) }, fs: { existsSync: () => true },
  });
  assert.deepEqual({ ...await preflight.archivedNativeRuntimes('/staging') }, { 'app-notes': true });
  const none = loadModule('backup/app-restore-preflight.ts', { fs: { existsSync: () => false } });
  assert.deepEqual({ ...await none.archivedNativeRuntimes('/staging') }, {});
});

test('after an own-database dump each container waits with its own timeout, in start order, then only this app is probed', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: true });
  await f.restore();
  // The database's pg_isready came before the dump; the cache, then the workers, then the app itself.
  assert.deepEqual(f.waits, [
    { name: 'app-immich-redis', timeout: 30_000 },
    { name: 'app-immich-ml', timeout: 120_000 },
    { name: 'app-immich-server', timeout: 180_000 },
  ]);
  assert.deepEqual(f.probes, [[APP]]);
  // Each container the restore started again had its default route checked before any health wait.
  const restarted = ['app-immich-redis', 'app-immich-ml', 'app-immich-server'].map(name => `route:${name}`);
  assert.deepEqual(f.effects.filter(effect => effect.startsWith('route:')).sort(), restarted.sort());
  assert.ok(f.effects.indexOf('route:app-immich-server') < f.effects.indexOf('setup:sso'));
  assert.ok(f.events.some(message => /answered its health checks after \d+ s/.test(message)));
});

test('a container that never answers fails the restore at its own timeout', async () => {
  const f = box({ installs: ['ok', 'ok'], healthy: (name, install) => install > 1 || name !== 'app-immich-server', ownDump: false });
  await assert.rejects(f.restore(),
    /Restore failed and immich was returned to its previous state: (Error: )?app-immich-server did not pass its health check within 180 s/);
});

test('an own-database restore runs sso.yaml after the dump is loaded, not inside the install', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: true });
  await f.restore();
  assert.equal(f.installOptions[0].ssoSetupAfterDatabase, true);
  const order = f.effects.filter(effect => ['install', 'own-dump', 'setup:sso'].includes(effect));
  assert.deepEqual(order, ['install', 'own-dump', 'setup:sso']);
  assert.ok(f.events.includes('setup/sso.yaml ran after the database was restored'));
});

test('a restore without an own-database dump leaves sso.yaml to the install, as before', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: false });
  await f.restore();
  assert.equal(f.installOptions[0].ssoSetupAfterDatabase, false);
  assert.ok(!f.effects.includes('setup:sso'));
});

test('a rollback whose health check fails keeps the app it reinstalled, and says why', async () => {
  const f = box({ installs: ['ok', 'ok'], healthy: name => name !== 'app-immich-server', ownDump: true });
  await assert.rejects(f.restore(), (error: Error) => {
    assert.match(error.message, /^Restore failed \((Error: )?app-immich-server did not pass its health check within 180 s\); immich is back from its state before the restore, but its health check failed: app-immich-server did not pass its health check within 180 s\. Its state from before the restore is also kept in \/var\/lib\/youeye\/backups\/\.rollback\//);
    return true;
  });
  // The rollback removed the failed restore's app (its own step 3) and never the app it put back.
  assert.deepEqual(f.effects.filter(effect => effect === 'uninstall'), ['uninstall', 'uninstall']);
  assert.equal(f.effects.at(-1) === 'uninstall', false);
  assert.deepEqual(f.installed(), record());
  assert.ok(!f.effects.includes('remove-rollback-point'));
  assert.deepEqual(f.observed, []);
});

test('the first rollback attempt fails before the reinstall and the second one restores the app', async () => {
  const f = box({ installs: ['ok', 'fail', 'ok'], healthy: (_name, install) => install !== 1, ownDump: false });
  await assert.rejects(f.restore(), /^Error: Restore failed and immich was returned to its previous state/);
  assert.deepEqual(f.installed(), record());
  assert.ok(f.events.some(message => /^Returning immich to its previous state failed \((Error: )?installer failed\); trying once more$/.test(message)));
  assert.ok(f.effects.includes('remove-rollback-point'));
  assert.deepEqual(f.observed, []);
});

test("a rollback puts the app's connections back with their person, which only the failed restore had noted", async () => {
  // The backup being restored still has a connection the household removed since (Immich Kiosk); the rollback point
  // has the box's connection, without its person (a backup carries none).
  const f = box({ installs: ['ok', 'ok'], healthy: (_name, install) => install !== 1, ownDump: false, connectionPerson: 'anna-id',
    backupConnections: [{ from: 'immich-kiosk', to: 'immich', approvedBy: 'settings' }],
    rollbackConnections: [{ from: 'immichframe', to: 'immich', approvedBy: 'settings' }] });
  await assert.rejects(f.restore(), /^Error: Restore failed and immich was returned to its previous state/);
  // The box's own connection comes back with its person (the failed restore's notes); the backup-only one does not.
  // (As plain data: the restore makes the entry inside the module's own context.)
  assert.deepEqual(JSON.parse(JSON.stringify(f.restoredConnections)), [[{ from: 'immichframe', to: 'immich', approvedBy: 'settings', person: 'anna-id' }]]);
});

test('a rollback adds no connection of its own: notes for a pair the rollback point lacks give nothing', async () => {
  const f = box({ installs: ['ok', 'ok'], healthy: (_name, install) => install !== 1, ownDump: false, connectionPerson: 'anna-id',
    backupConnections: [{ from: 'immich-kiosk', to: 'immich', approvedBy: 'settings' }], rollbackConnections: [] });
  await assert.rejects(f.restore(), /^Error: Restore failed and immich was returned to its previous state/);
  assert.deepEqual(f.restoredConnections, [[]]);
});

test('when both rollback attempts fail before the app is back, a Health issue says how to restore it', async () => {
  const f = box({ installs: ['ok', 'fail', 'fail'], healthy: (_name, install) => install !== 1, ownDump: false });
  await assert.rejects(f.restore(), /rollback also failed \((Error: )?installer failed\)\. immich is not installed: its state from before the restore is kept in \/var\/lib\/youeye\/backups\/\.rollback\/.*Restore it again from a recovery point in Settings → Backup\./);
  assert.equal(f.installed(), null);
  assert.ok(!f.effects.includes('remove-rollback-point'), 'the rollback point stays on the box');
  assert.equal(f.observed.length, 1);
  const issue = f.observed[0];
  assert.equal(issue.id, 'app.immich.restore-failed');
  assert.equal(issue.severity, 'error', 'it never blocks an install');
  assert.match(issue.body, /kept on the box in \/var\/lib\/youeye\/backups\/\.rollback\/app-immich-.*\.tar\.enc, until it is removed in Settings → Backup/);
  assert.match(issue.body, /Settings → Backup/);
});

test('both rollback attempts failing before they removed the restored app leave it installed, with no issue', async () => {
  const f = box({ installs: ['ok'], healthy: (_name, install) => install !== 1, ownDump: false, decryptFailsFrom: 2 });
  await assert.rejects(f.restore(), /rollback also failed \((Error: )?archive could not be opened\)\. immich is installed as the restore left it; its state from before the restore is kept in \/var\/lib\/youeye\/backups\/\.rollback\//);
  assert.ok(f.installed(), 'the app the restore installed stays');
  assert.equal(f.observed.length, 0, 'no "not installed" issue for an installed app');
  assert.ok(!f.effects.includes('remove-rollback-point'));
});

test('a restore of an app that isn\'t installed can be repeated after its last checks failed: its access record stays, and its AI connection', async () => {
  for (const ai of [undefined, 'lives', 'gone'] as const) {
    const script: Script = { installs: [], healthy: (_name, install) => install !== 1, ownDump: false, ai, access: { state: 'pending' } };
    const f = box(script);
    // A restore was cut before (the record is pending); this one installs the app and fails at its health check.
    await assert.rejects(f.restore(), (error: Error) => /did not pass its health check/.test(error.message) && !/still installed/.test(error.message));
    assert.equal(f.installed(), null, 'what the failed restore installed is gone');
    assert.equal(f.removals.length, 1);
    const { keepData, preserveAdmission, keepVault, preserveManagedAI } = f.removals[0];
    assert.deepEqual([keepData, preserveAdmission, keepVault], [false, true, true]);
    assert.deepEqual([...preserveManagedAI as string[]], ai === 'lives' ? [AI] : [], 'one made for this try is revoked');
    assert.equal(script.access!.state, 'pending', 'closed as deleted, the next restore would be refused');
    await f.restore();
    assert.ok(f.installed(), 'the third try brings it back');
  }
});

test('a failed restore whose app could not be removed says that it is still there, and the log says why', async () => {
  for (const [removal, why] of [['refused', /Restored Pointer connection does not match/], ['unfinished', /DNS record cleanup failed/]] as const) {
    const f = box({ installs: [], healthy: () => false, ownDump: false, access: { state: 'pending' }, removal });
    await assert.rejects(f.restore(), /did not pass its health check within 30 s\. immich is still installed as the restore left it/);
    assert.equal(f.logged.length, 1);
    assert.match(f.logged[0], why);
  }
});

test('an app with AI is refused before it is removed when YouEye AI does not answer', async () => {
  const f = box({ installs: [], healthy: always, ownDump: false, ai: 'down' });
  await assert.rejects(f.restore(), /immich uses YouEye AI, which does not answer now/);
  for (const effect of ['rollback-point', 'uninstall', 'install']) assert.ok(!f.effects.includes(effect), `no ${effect}`);
  assert.ok(f.installed(), 'the app is still installed');
});

test('an app whose AI connection still lives goes on with it: it stays through the removal, and the reinstall takes it over', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: false, ai: 'lives' });
  await f.restore();
  const order = f.effects.filter(effect => ['ai-plan', 'rollback-point', 'ai-note', 'uninstall', 'install'].includes(effect));
  assert.deepEqual(order, ['ai-plan', 'rollback-point', 'ai-note', 'uninstall', 'install'], 'the choice of today is noted before the removal');
  assert.deepEqual([...f.removals[0].preserveManagedAI as string[]], [AI]);
  assert.equal((f.installOptions[0].restoredManagedAI as { externalInstallationId: string }).externalInstallationId, AI);
  assert.equal((f.installConfigs[0].aiSettings as { enabled: boolean }).enabled, true);
  assert.ok(!f.effects.some(effect => effect.startsWith('ai-connect')));
});

test('an app whose AI connection is gone comes back without it and is connected again before its health check', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: false, ai: 'gone' });
  await f.restore();
  assert.deepEqual([...f.removals[0].preserveManagedAI as string[]], []);
  assert.equal(f.installOptions[0].restoredManagedAI, undefined);
  assert.equal('aiSettings' in f.installConfigs[0], false);
  assert.deepEqual(f.effects.filter(effect => ['install', 'credential'].includes(effect) || effect.startsWith('ai-connect')),
    ['install', 'credential', 'ai-connect:immich:group-1:old']);
  assert.deepEqual(f.aiOff, []);
});

test('an app that can\'t be connected again is restored with AI off, and the restore says so', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: false, ai: 'gone', aiNotConnected: 'No AI model group is available for immich' });
  await f.restore();
  assert.deepEqual(f.aiOff, [APP]);
  assert.ok(f.events.includes('immich is back with AI off (No AI model group is available for immich). Turn AI on in its AI settings.'));
  assert.equal(f.events.at(-1), 'immich restored successfully');
  // The way back says it too, in the failed restore's own words: nobody reads its events.
  const back = box({ installs: ['ok', 'ok'], healthy: (_name, install) => install !== 1, ownDump: false, ai: 'gone', aiNotConnected: 'No group' });
  await assert.rejects(back.restore(), /returned to its previous state: .*\. immich is back with AI off \(No group\)/);
  assert.deepEqual(back.aiPlans.map(plan => plan.wayBack), [undefined, true]);
});

test('an app whose household folders this box can\'t give is refused before it is removed', async () => {
  const f = box({ installs: [], healthy: always, ownDump: false, foldersRefused: true });
  await assert.rejects(f.restore(), /No app may change all of Personal/);
  assert.ok(f.effects.includes('folders-check'));
  for (const effect of ['rollback-point', 'uninstall', 'install']) assert.ok(!f.effects.includes(effect), `no ${effect}`);
  assert.ok(f.installed(), 'the app is still installed');
});

test('an app restored stopped runs sso.yaml after its dump, before its credential check stops it', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: true, stopped: true });
  await f.restore();
  assert.equal(f.installOptions[0].ssoSetupAfterDatabase, true, 'the install leaves sso.yaml to the restore');
  const dump = f.effects.indexOf('own-dump');
  const sso = f.effects.indexOf('setup:sso');
  assert.ok(dump >= 0 && sso > dump, `sso.yaml after the dump: ${f.effects.join(', ')}`);
  assert.equal(f.effects.filter(effect => effect === 'setup:sso').length, 1, 'once');
  assert.ok(f.waits.some(wait => wait.name === `app-${APP}-server`), 'after the app answered its health checks');
  assert.equal(f.installed()?.desiredState, 'stopped');
});

test('a failed restore issue belongs to its app, and the next install of the app resolves it', () => {
  const issues = loadModule('health/issues.ts', {});
  assert.equal(issues.issueAppId('app.immich.restore-failed'), 'immich');
  const engine = readFileSync(path.join(process.cwd(), 'src/lib/market/engine.ts'), 'utf8');
  const committed = engine.indexOf("throw new Error('Dashboard registration did not read back after commit')");
  const resolved = engine.indexOf('resolveIssue(`app.${appId}.restore-failed`)');
  assert.ok(committed > 0 && resolved > committed, 'resolved once the install has committed');
});

test('both install gates honour the restore\'s check', async () => {
  for (const checked of [false, true]) {
    let asked = 0;
    const network = loadModule('incus/app-network.ts', {
      '@/lib/health/issues': { INSTALL_GATE_IGNORED_ISSUES: [], assertNoCriticalIssues: async () => { asked++; throw Error('gate'); } },
    });
    for (const call of [
      () => network.preflightAppNetwork(APP, { requiredAddresses: 8, criticalIssuesChecked: checked }),
      () => network.createAppNetwork(APP, { criticalIssuesChecked: checked }),
    ]) {
      // Past the gate the fixture has no Incus: any other error means the gate let the install through.
      await assert.rejects(call(), (error: Error) => (error.message === 'gate') === !checked);
    }
    assert.equal(asked, checked ? 0 : 2);
  }
  const engine = readFileSync(path.join(process.cwd(), 'src/lib/market/engine.ts'), 'utf8');
  assert.match(engine, /preflightAppNetwork\(appId, \{ requiredAddresses, criticalIssuesChecked: restoreOptions\?\.criticalIssuesChecked \}\)/);
  assert.match(engine, /installationId: admission\.installationId,\s*criticalIssuesChecked: restoreOptions\?\.criticalIssuesChecked,/);
});

// A fake clock: every timer fires at once and moves the clock forward by its delay.
function fakeClock() {
  let now = 1_000_000;
  class FakeDate extends Date {
    static now() { return now; }
  }
  return {
    globals: { Date: FakeDate, AbortSignal, setTimeout: (fn: () => void, ms = 0) => { now += ms; setImmediate(fn); } },
    elapsed: (from: number) => now - from, start: now,
  };
}

for (const [answersAfter, passes] of [[150_000, true], [Infinity, false]] as const) {
  test(`a container that answers ${Number.isFinite(answersAfter) ? 'after 150 s passes' : 'never fails at'} its 180 s timeout`, async () => {
    const clock = fakeClock();
    const health = loadModule('market/health.ts', {
      '../infrastructure/oci-deployer': { getContainerIP: async () => '10.0.0.2' },
    }, { ...clock.globals, fetch: async () => {
      if (clock.elapsed(clock.start) < answersAfter) throw Error('connection refused');
      return { status: 200, body: null };
    } });
    const check = healthCheck({ type: 'http', path: '/api/server/ping', timeout: 180_000 });
    assert.equal(await health.waitForHealthCheck('app-immich-server', check, 2283), passes);
    const waited = clock.elapsed(clock.start);
    if (passes) assert.ok(waited >= 150_000 && waited < 180_000, `answered after ${waited} ms`);
    else assert.ok(waited >= 180_000 && waited < 185_000, `gave up after ${waited} ms`);
  });
}

test('the Caddy root CA step waits longer and is tried again once', async () => {
  const calls: Array<{ container: string; timeout: number }> = [];
  let failures = 1;
  const ca = loadModule('market/caddy-ca.ts', {
    '../incus/server': { execShell: async (container: string, _command: string, options: { timeout: number }) => {
      calls.push({ container, timeout: options.timeout });
      if (container === 'youeye-caddy') return { exitCode: 0, stdout: '-----BEGIN CERTIFICATE-----\nx\n', stderr: '' };
      if (failures-- > 0) throw Error('Exec operation timed out');
      return { exitCode: 0, stdout: '', stderr: '' };
    } },
    'fs/promises': {},
  });
  await ca.injectCaddyRootCA('app-immich-server', { ...ca.CADDY_CA_TIMING, retryDelayMs: 0 });
  assert.deepEqual(calls, [
    { container: 'youeye-caddy', timeout: 15_000 },
    { container: 'app-immich-server', timeout: 60_000 },
    { container: 'app-immich-server', timeout: 60_000 },
  ]);
  // A second timeout is the step's failure.
  failures = 2;
  await assert.rejects(ca.injectCaddyRootCA('app-immich-server', { ...ca.CADDY_CA_TIMING, retryDelayMs: 0 }), /Exec operation timed out/);
});

test('an app restore waits for a System update of PostgreSQL to end before anything changes, and frees it after', async () => {
  const f = box({ installs: ['ok'], healthy: always, ownDump: false }, []);
  let finish!: () => void;
  const rebuild = systemContainerLock.withSystemContainerLock('youeye-postgres', () => new Promise<void>(done => { finish = done; }));
  await new Promise(resolve => setImmediate(resolve));
  const restoring = f.restore();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(f.effects, [], 'nothing is checked, opened or removed while PostgreSQL is rebuilt');
  finish();
  await rebuild;
  await restoring;
  assert.ok(f.effects.includes('install'));
  for (const name of ['youeye-caddy', 'youeye-pihole', 'youeye-postgres']) {
    assert.equal(systemContainerLock.systemContainerBusy(name), false, name);
  }
});
