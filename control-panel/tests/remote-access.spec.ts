/**
 * Away-from-home apps (`remote_access:`): the box's home network as values, the app's two switches (one egress
 * choice with what it advertises), the state its status command reports, the keeper that follows an address change,
 * and the watch that tells administrators once when the app needs them.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  applyRemoteAccessInstallChoices, changeRemoteAccess, HOME_NETWORK_PASS_EVERY_MS, runHomeNetworkPass, homeNetworkFrom, homeNetworkInstallRefusal, homeNetworkNeeds, keepHomeNetworkValues, keptRemoteAccessOf,
  networkOf, parseStatusOutput, readRemoteAccessStatus, remoteAccessVariables, remoteAccessView, usesHomeNetwork,
  RemoteAccessError, STATUS_OUTPUT_LIMIT, type HomeNetwork, type KeepDeps, type RemoteAccessDeps, type RemoteAccessStatus,
} from '../src/lib/market/remote-access';
import { appTabFromLink } from '../src/components/settings-shell/app-tabs';
import { awayFromHomeTranslator, noticeUrl, noticeWords, watchRemoteAccessApps, type WatchDeps, type WatchState } from '../src/lib/market/remote-access-watch';
import { remoteAccessConnected } from '../src/lib/market/remote-access-state';
import { changeAppLanAccess, LanAccessError, type LanAccessDeps } from '../src/lib/market/app-lan-access';
import { withConnect } from '../src/lib/market/app-ports';
import type { InputSettingsDeps } from '../src/lib/market/app-inputs-settings';
import { resolveVariables } from '../src/lib/market/variables';
import type { AppManifest, InstallMetadata } from '../src/lib/market/types';
import { appFixture } from './fixtures/app-format';

const HOME: HomeNetwork = { address: '192.168.1.20', cidr: '192.168.1.0/24' };
const NOW = new Date('2026-12-14T10:00:00Z');

const tailscale = (changes: Record<string, unknown> = {}) => appFixture({
  port: undefined, health: { command: ['/usr/local/bin/status'] }, internet: true, requires: { youeye: '>=0.10.0' },
  remote_access: { network: 'Tailscale', routes: 'advertised', console: 'https://login.tailscale.com/admin/machines',
    status: ['/usr/local/bin/status'], exit_node: true, get_app: 'https://tailscale.com/download' },
  env: { TS_ROUTES: '${remote_access.routes}', TS_EXTRA_ARGS: '--advertise-exit-node=${remote_access.exit_node}', TS_HOSTNAME: '${app.subdomain}' },
  files: [{ path: '/config/home.txt', template: 'home ${platform.lan_cidr}\n' }, { path: '/config/other.txt', template: 'name ${app.subdomain}\n' }],
  ...changes,
});

const meta = (changes: Partial<InstallMetadata> = {}) => ({
  appId: 'tailscale', subdomain: 'tailscale', domain: 'box.example.test', lifecycleState: 'active', desiredState: 'running',
  enabled: true, internet: true, containers: [{ name: 'main', containerName: 'app-tailscale', type: 'oci', primary: true }], ...changes,
}) as unknown as InstallMetadata;

// ─── Values ───────────────────────────────────────────────

test('the home network: the address with the prefix Spine reads, only when that is the same network', () => {
  assert.equal(networkOf('192.168.1.20', 24), '192.168.1.0/24');
  assert.equal(networkOf('10.1.2.3', 8), '10.0.0.0/8');
  assert.equal(networkOf('10.1.2.3', 32), '10.1.2.3/32');
  assert.equal(networkOf('10.1.2.3', 0), null);
  assert.equal(networkOf('300.1.2.3', 24), null);
  assert.deepEqual(homeNetworkFrom('192.168.1.20', { address: '192.168.1.20', prefix: 24 }), HOME);
  // A second address on the same network gives the same network.
  assert.deepEqual(homeNetworkFrom('192.168.1.20', { address: '192.168.1.30', prefix: 24 }), HOME);
  // Spine answers for another network, has no prefix (an older Spine), or does not answer: the size is not known.
  assert.deepEqual(homeNetworkFrom('192.168.1.20', { address: '10.0.0.5', prefix: 8 }), { address: '192.168.1.20', cidr: null });
  assert.deepEqual(homeNetworkFrom('192.168.1.20', { address: '192.168.1.20' }), { address: '192.168.1.20', cidr: null });
  assert.deepEqual(homeNetworkFrom('192.168.1.20', null), { address: '192.168.1.20', cidr: null });
  assert.deepEqual(homeNetworkFrom(undefined, { address: '192.168.1.20', prefix: 24 }), { address: null, cidr: null });
});

test('the switches as values: the box alone or the whole home network; an exit node only when the app offers one', () => {
  const off = { homeNetwork: false, exitNode: false };
  assert.deepEqual(remoteAccessVariables({ exitNode: true }, off, HOME), { routes: '192.168.1.20/32', exit_node: 'false' });
  assert.deepEqual(remoteAccessVariables({ exitNode: true }, { homeNetwork: true, exitNode: true }, HOME),
    { routes: '192.168.1.0/24', exit_node: 'true' });
  assert.deepEqual(remoteAccessVariables({}, { homeNetwork: false, exitNode: true }, HOME), { routes: '192.168.1.20/32', exit_node: 'false' });
  // Not known: no value, so a template that uses it fails instead of advertising nothing.
  assert.deepEqual(remoteAccessVariables({}, { homeNetwork: true, exitNode: false }, { address: '192.168.1.20', cidr: null }), { exit_node: 'false' });
  assert.equal(usesHomeNetwork('${remote_access.routes}'), true);
  assert.equal(usesHomeNetwork('x ${ platform.lan_cidr } y'), true);
  assert.equal(usesHomeNetwork('${platform.domain}'), false);
  assert.deepEqual(homeNetworkNeeds(tailscale()), { any: true, address: true, cidr: true });
  assert.deepEqual(homeNetworkNeeds(appFixture()), { any: false, address: false, cidr: false });
});

test('a record kept in a backup or kept data gives its switches; anything else none', () => {
  assert.deepEqual(keptRemoteAccessOf({ remoteAccess: { homeNetwork: true, exitNode: 'yes' } }), { homeNetwork: true, exitNode: false });
  assert.equal(keptRemoteAccessOf({ lanAccess: true }), null);
  assert.equal(keptRemoteAccessOf(null), null);
});

test('an install the box cannot give the values to is refused with a plain message, before anything is made', async () => {
  const refusal = await homeNetworkInstallRefusal(tailscale(), async () => ({ address: '192.168.1.20', cidr: null }));
  assert.equal(refusal?.status, 409);
  assert.equal(refusal?.body.code, 'home-network-unknown');
  assert.match(refusal!.body.error, /cannot tell its home network/);
  assert.equal(await homeNetworkInstallRefusal(tailscale(), async () => HOME), null);
  // Only routes (no network size) need the address alone.
  const routesOnly = tailscale({ files: undefined });
  assert.equal(await homeNetworkInstallRefusal(routesOnly, async () => ({ address: '192.168.1.20', cidr: null })), null);
  assert.equal(await homeNetworkInstallRefusal(appFixture(), async () => { throw new Error('not asked'); }), null);
});

test('an install takes the kept switches, the home-network reach with them, and always the internet', () => {
  const config: Parameters<typeof applyRemoteAccessInstallChoices>[0] = { allowInternet: false, lanAccess: true };
  applyRemoteAccessInstallChoices(config, { exitNode: true }, null);
  assert.deepEqual(config, { allowInternet: true, lanAccess: false, remoteAccess: { homeNetwork: false, exitNode: false } });

  const restored: Parameters<typeof applyRemoteAccessInstallChoices>[0] = { restoredReach: { internet: false, lanAccess: false } };
  applyRemoteAccessInstallChoices(restored, { exitNode: true }, { homeNetwork: true, exitNode: true });
  assert.deepEqual(restored, {
    allowInternet: true, lanAccess: true, remoteAccess: { homeNetwork: true, exitNode: true },
    restoredReach: { internet: true, lanAccess: true },
  });

  // A release that no longer offers an exit node turns it off.
  const updated: Parameters<typeof applyRemoteAccessInstallChoices>[0] = {};
  applyRemoteAccessInstallChoices(updated, {}, { homeNetwork: false, exitNode: true });
  assert.equal(updated.remoteAccess?.exitNode, false);
});

test('an update that adds or drops remote_access: is held: only an install sets the switches and the reach', () => {
  const updater = readFileSync(path.join(process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..'), 'src/lib/market/updater.ts'), 'utf8');
  assert.match(updater, /if \(Boolean\(manifest\.capabilities\?\.remote_access\) !== Boolean\(installMeta\.remoteAccess\)\) \{[^]*?errorCode: 'web-page-changed' \};/);
});

// ─── State ────────────────────────────────────────────────

test('status output: one JSON object as it is; text by its exit code; links only https; text cleaned and cut', () => {
  assert.deepEqual(parseStatusOutput('{"state":"connected","account":"home@example.test"}\n', 0, NOW),
    { state: 'connected', account: 'home@example.test', checkedAt: NOW.toISOString() });
  assert.deepEqual(parseStatusOutput('{"state":"sign-in","url":"https://login.example.test/a/b","message":"Sign in"}', 1, NOW),
    { state: 'sign-in', message: 'Sign in', url: 'https://login.example.test/a/b', checkedAt: NOW.toISOString() });
  // A link that is not https, or carries a password, is dropped.
  assert.equal(parseStatusOutput('{"state":"sign-in","url":"javascript:alert(1)"}', 0, NOW).url, undefined);
  assert.equal(parseStatusOutput('{"state":"sign-in","url":"https://user:pw@example.test/"}', 0, NOW).url, undefined);
  // JSON that names no known state, or is cut, is not known: never "connected" by its exit code.
  assert.equal(parseStatusOutput('{"state":"great"}', 0, NOW).state, 'unknown');
  assert.equal(parseStatusOutput('{"state":"connected","acc', 0, NOW).state, 'unknown');
  assert.equal(parseStatusOutput('{"state":"great"}', 3, NOW).state, 'unknown');
  // Plain text: exit 0 is connected; else the first https link signs in.
  assert.equal(parseStatusOutput('Logged in.', 0, NOW).state, 'connected');
  const plain = parseStatusOutput('Logged out.\nTo authenticate, visit:\n\n\thttps://login.example.test/a/123abc.\n', 1, NOW);
  assert.equal(plain.state, 'sign-in');
  assert.equal(plain.url, 'https://login.example.test/a/123abc');
  assert.equal(parseStatusOutput('Visit http://login.example.test/a', 1, NOW).state, 'error');
  // Control characters and direction marks go; a long text is cut.
  const dirty = parseStatusOutput('{"state":"error","message":"bad\\u001b[31m red\\u202e txt\\u0007"}', 1, NOW);
  assert.equal(dirty.message, 'bad [31m red txt');
  const long = parseStatusOutput('x'.repeat(STATUS_OUTPUT_LIMIT * 3), 1, NOW);
  assert.ok(long.message!.length <= 500);
  // Output past the limit is not read: a JSON object cut there is not known, even with exit 0.
  const huge = `{"state":"connected","message":"${'y'.repeat(STATUS_OUTPUT_LIMIT)}"}`;
  assert.equal(parseStatusOutput(huge, 0, NOW).state, 'unknown');
});

test('the status command runs in main while it runs; stopped, missing or slow says so', async () => {
  const deps = (state: string, exec: () => Promise<{ exitCode: number; stdout: string }>) => ({
    containerState: async () => state, exec: async (name: string, command: string[], timeout: number) => {
      assert.equal(name, 'app-tailscale');
      assert.deepEqual(command, ['/usr/local/bin/status']);
      assert.equal(timeout, 10_000);
      return exec();
    }, now: () => NOW,
  });
  const spec = { status: ['/usr/local/bin/status'] };
  assert.equal((await readRemoteAccessStatus(meta(), spec, deps('Running', async () => ({ exitCode: 0, stdout: '{"state":"waiting"}' })))).state, 'waiting');
  assert.equal((await readRemoteAccessStatus(meta(), spec, deps('Stopped', async () => { throw new Error('not run'); }))).state, 'stopped');
  assert.equal((await readRemoteAccessStatus(meta(), {}, deps('Running', async () => { throw new Error('not run'); }))).state, 'starting');
  const slow = await readRemoteAccessStatus(meta(), spec, deps('Running', async () => { throw new Error('status timed out'); }));
  assert.deepEqual([slow.state, slow.message], ['unknown', 'The app did not answer in time.']);
  assert.equal((await readRemoteAccessStatus(meta({ containers: [] }), spec, deps('Running', async () => ({ exitCode: 0, stdout: '' })))).state, 'unknown');
});

// ─── The switches ─────────────────────────────────────────

function box(options: { meta?: InstallMetadata; home?: HomeNetwork; failWrite?: number; manifest?: AppManifest } = {}) {
  let record = options.meta ?? meta();
  const calls: string[] = [];
  let writes = 0;
  const renders: InputSettingsDeps = {
    readMetadata: async () => record,
    readManifest: async () => options.manifest ?? tailscale(),
    store: { read: async () => null, write: async () => undefined, remove: async () => undefined } as unknown as InputSettingsDeps['store'],
    siteName: async () => 'Home',
    context: async () => ({ app: { subdomain: 'tailscale' }, platform: { domain: 'box.example.test' } } as never),
    writeContainer: async (render) => {
      writes += 1;
      if (options.failWrite === writes) throw new Error('Incus refused the change');
      calls.push(`env:${JSON.stringify(render.env)}`);
    },
    writeFile: async (_render, file, ctx) => { calls.push(`file:${file.path}:${resolveVariables(file.template, ctx).trim()}`); },
    restart: async () => { calls.push('restart'); },
    enforceFile: async () => undefined,
  };
  const deps: RemoteAccessDeps = {
    readMetadata: async (appId) => appId === 'tailscale' ? record : null,
    saveMetadata: async (value) => { record = JSON.parse(JSON.stringify(value)); calls.push(`save:${JSON.stringify(value.remoteAccess)}:${value.lanAccess}`); },
    readManifest: async () => options.manifest ?? tailscale(),
    readHomeNetwork: async () => options.home ?? HOME,
    status: async () => ({ state: 'connected', checkedAt: NOW.toISOString() }),
    applyReach: async (value) => { calls.push(`reach:${value.lanAccess}`); },
    renders,
    changed: (appId) => { calls.push(`changed:${appId}`); },
  };
  return { deps, calls, record: () => record };
}

test('"Your whole home network" sets the egress choice with what the app advertises; only those values are written', async () => {
  const { deps, calls, record } = box({ meta: meta({ remoteAccess: { homeNetwork: false, exitNode: false }, lanAccess: false }) });
  const view = await changeRemoteAccess('tailscale', { homeNetwork: true }, deps);
  assert.equal(view.restarted, true);
  assert.equal(view.homeNetwork, true);
  assert.deepEqual(calls, [
    'save:{"homeNetwork":true,"exitNode":false}:true', 'reach:true',
    'env:{"TS_ROUTES":"192.168.1.0/24","TS_EXTRA_ARGS":"--advertise-exit-node=false"}',
    'file:/config/home.txt:home 192.168.1.0/24',
    'restart', 'changed:tailscale',
  ], 'TS_HOSTNAME and other.txt are left as they are');
  assert.deepEqual(record().remoteAccess, { homeNetwork: true, exitNode: false });
  assert.equal(record().lanAccess, true);

  calls.length = 0;
  await changeRemoteAccess('tailscale', { exitNode: true, homeNetwork: false }, deps);
  assert.ok(calls.includes('env:{"TS_ROUTES":"192.168.1.20/32","TS_EXTRA_ARGS":"--advertise-exit-node=true"}'));
  assert.ok(calls.includes('reach:false'));

  // The same choice again is written again: it finishes a change that was cut short.
  calls.length = 0;
  assert.equal((await changeRemoteAccess('tailscale', { exitNode: true }, deps)).restarted, true);
  assert.ok(calls.includes('env:{"TS_ROUTES":"192.168.1.20/32","TS_EXTRA_ARGS":"--advertise-exit-node=true"}'));
  assert.ok(calls.includes('reach:false'));
});

test('a change whose egress could not be applied is put back too', async () => {
  const { deps, calls, record } = box({ meta: meta({ remoteAccess: { homeNetwork: false, exitNode: false }, lanAccess: false }) });
  let reaches = 0;
  const applyReach = deps.applyReach;
  deps.applyReach = async (value) => {
    reaches += 1;
    if (reaches === 1) throw new Error('the egress policy could not be written');
    await applyReach(value);
  };
  await assert.rejects(changeRemoteAccess('tailscale', { homeNetwork: true }, deps), /egress policy/);
  assert.deepEqual(record().remoteAccess, { homeNetwork: false, exitNode: false });
  assert.equal(record().lanAccess, false);
  assert.ok(calls.includes('reach:false'), 'the earlier egress is applied again');
  assert.ok(!calls.includes('changed:tailscale'));
});

test('a failed change puts the earlier choice back, written and started again', async () => {
  const { deps, calls, record } = box({ meta: meta({ remoteAccess: { homeNetwork: false, exitNode: false }, lanAccess: false }), failWrite: 1 });
  await assert.rejects(changeRemoteAccess('tailscale', { homeNetwork: true }, deps), /Incus refused/);
  assert.deepEqual(record().remoteAccess, { homeNetwork: false, exitNode: false });
  assert.equal(record().lanAccess, false);
  assert.deepEqual(calls.slice(0, 2), ['save:{"homeNetwork":true,"exitNode":false}:true', 'reach:true']);
  assert.ok(calls.includes('save:{"homeNetwork":false,"exitNode":false}:false'));
  assert.ok(calls.includes('env:{"TS_ROUTES":"192.168.1.20/32","TS_EXTRA_ARGS":"--advertise-exit-node=false"}'));
  assert.ok(!calls.includes('changed:tailscale'));
});

test('switches are refused when not offered, not booleans, or the home network is not known', async () => {
  const refused = async (change: Record<string, unknown>, code: string, options = {}) => {
    const { deps, calls } = box(options);
    await assert.rejects(changeRemoteAccess('tailscale', change, deps), (error: unknown) =>
      error instanceof RemoteAccessError && error.code === code);
    assert.deepEqual(calls, [], 'nothing changed');
  };
  await refused({ homeNetwork: 'yes' }, 'remote-access-invalid');
  await refused({ exitNode: true }, 'no-exit-node', { manifest: tailscale({ remote_access: { network: 'NetBird', routes: 'dashboard' }, env: { NB_ROUTES: '${remote_access.routes}' } }) });
  await refused({ homeNetwork: true }, 'home-network-unknown', { home: { address: '192.168.1.20', cidr: null } });
  await refused({ homeNetwork: true }, 'not-remote-access', { manifest: appFixture() });
  await refused({ homeNetwork: true }, 'installing', { meta: meta({ lifecycleState: 'installing' }) });
  const { deps } = box();
  await assert.rejects(changeRemoteAccess('other', { homeNetwork: true }, deps), (error: unknown) =>
    error instanceof RemoteAccessError && error.status === 404);
});

test('the view: switches, the values to enter in the service\'s dashboard, safe links', async () => {
  const { deps } = box({ meta: meta({ remoteAccess: { homeNetwork: true, exitNode: true } }) });
  const view = await remoteAccessView('tailscale', deps);
  assert.deepEqual({ ...view, status: undefined }, {
    appId: 'tailscale', name: view.name, box: 'Home', network: 'Tailscale', routes: 'advertised',
    console: 'https://login.tailscale.com/admin/machines', getApp: 'https://tailscale.com/download', exitNodeOffered: true,
    homeNetwork: true, exitNode: true, boxAddress: '192.168.1.20', homeCidr: '192.168.1.0/24', domain: 'box.example.test',
    status: undefined,
  });
});

test('the generic home-network switch is not used for an away-from-home app', async () => {
  const deps: LanAccessDeps = {
    readMetadata: async () => meta(), saveMetadata: async () => { throw new Error('not saved'); },
    readManifest: async () => tailscale(), readNat: async () => true, applyReach: async () => { throw new Error('not applied'); },
  };
  await assert.rejects(changeAppLanAccess('tailscale', { lanAccess: true }, deps), (error: unknown) =>
    error instanceof LanAccessError && error.code === 'away-from-home');
});

// ─── The box's address changed ────────────────────────────

test('after an address change only the apps whose values differ are written again and restarted', async () => {
  const other = appFixture({ env: { PLAIN: '${app.subdomain}' } });
  const apps: Record<string, { meta: InstallMetadata; manifest: AppManifest; env: Record<string, string>; file: string }> = {
    tailscale: { meta: meta({ remoteAccess: { homeNetwork: false, exitNode: false } }), manifest: tailscale(),
      env: { TS_ROUTES: '192.168.1.99/32', TS_EXTRA_ARGS: '--advertise-exit-node=false' }, file: 'home 192.168.1.0/24\n' },
    same: { meta: meta({ appId: 'same', containers: [{ name: 'main', containerName: 'app-same', type: 'oci', primary: true }] as never }),
      manifest: tailscale(), env: { TS_ROUTES: '192.168.1.20/32', TS_EXTRA_ARGS: '--advertise-exit-node=false' }, file: 'home 192.168.1.0/24\n' },
    other: { meta: meta({ appId: 'other', containers: [{ name: 'main', containerName: 'app-other', type: 'oci', primary: true }] as never }),
      manifest: other, env: {}, file: '' },
  };
  const { deps: change, calls } = box();
  const restarted: string[] = [];
  const deps: KeepDeps = {
    installedApps: async () => Object.values(apps).map((app) => app.meta),
    readApp: async (appId) => apps[appId]?.meta ?? null,
    readManifest: async (appId) => apps[appId].manifest,
    withApp: async (_appId, work) => work(),
    readHomeNetwork: async () => HOME,
    installed: async (value) => ({ env: { main: apps[value.appId].env }, entrypoint: {} }),
    readFile: async (render) => Object.values(apps).find((app) => app.meta.containers[0].containerName === render.containerName)!.file,
    renders: { ...change.renders, restart: async (value) => { restarted.push(value.appId); } },
  };
  assert.deepEqual(await keepHomeNetworkValues(deps), []);
  assert.deepEqual(restarted, ['tailscale']);
  assert.ok(calls.includes('env:{"TS_ROUTES":"192.168.1.20/32","TS_EXTRA_ARGS":"--advertise-exit-node=false"}'));

  // Values not known now: nothing written, the app is tried again later.
  restarted.length = 0;
  const unknown = { ...deps, readHomeNetwork: async () => ({ address: '192.168.1.20', cidr: null }) };
  assert.deepEqual(await keepHomeNetworkValues(unknown), ['tailscale', 'same']);
  assert.deepEqual(restarted, []);
});

test('a keeper pass runs after each host-IP move and every 15 minutes, one at a time; one asked for meanwhile runs once after it', async () => {
  let runs = 0;
  let release!: () => void;
  const first = new Promise<void>((done) => { release = done; });
  const keep = async () => { runs++; if (runs === 1) await first; return []; };
  const a = runHomeNetworkPass(keep);
  const b = runHomeNetworkPass(keep);
  const c = runHomeNetworkPass(keep);
  assert.equal(runs, 1, 'one pass at a time');
  release();
  await Promise.all([a, b, c]);
  assert.equal(runs, 2, 'the passes asked for meanwhile run once, after it');
  assert.deepEqual(await runHomeNetworkPass(async () => { throw new Error('no Incus'); }), ['*'], 'a failed pass is tried again by the keeper');
  assert.equal(HOME_NETWORK_PASS_EVERY_MS, 15 * 60_000);
  const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
  const keeper = readFileSync(path.join(root, 'src/lib/market/remote-access.ts'), 'utf8');
  assert.match(keeper, /setInterval\(\(\) => \{ void runHomeNetworkPass\(\); \}, HOME_NETWORK_PASS_EVERY_MS\)/);
  // A network change that keeps the address and changes only the network size reaches the apps through Spine's move.
  const migrate = readFileSync(path.join(root, 'src/app/api/host-ip/migrate/route.ts'), 'utf8');
  assert.match(migrate, /runHomeNetworkPass\(\)/);
});

// ─── The watch ────────────────────────────────────────────

function watch(states: RemoteAccessStatus['state'][]) {
  let state: WatchState = { apps: {} };
  const log: string[] = [];
  let read = 0;
  let observed = 0;
  const deps: WatchDeps = {
    installedApps: async () => [meta()],
    readManifest: async () => tailscale(),
    status: async () => ({ state: states[Math.min(read++, states.length - 1)], checkedAt: NOW.toISOString() }),
    load: async () => JSON.parse(JSON.stringify(state)),
    save: async (value) => { state = JSON.parse(JSON.stringify(value)); },
    observe: async () => { observed += 1; log.push(`observe:${observed}`); return observed >= 2; },
    resolve: async () => { observed = 0; log.push('resolve'); },
    notify: async ({ title }) => { log.push(`notify:${title}`); return [{ userId: 'u1', id: 'n1' }]; },
    withdraw: async (notices) => { log.push(`withdraw:${notices.map((notice) => notice.id).join(',')}`); },
    words: async ({ network, box: name, state: kind }) => ({ title: `${network} on ${name}: ${kind}`, message: 'Open its settings.' }),
    boxName: async () => 'Home',
    publish: async () => { log.push('publish'); },
  };
  return { deps, log, state: () => state };
}

test('the watch tells admins once after two reads that need them, and withdraws the notice when connected again', async () => {
  const { deps, log, state } = watch(['connected', 'sign-in', 'sign-in', 'sign-in', 'connected']);
  await watchRemoteAccessApps(deps);
  log.length = 0;
  await watchRemoteAccessApps(deps);
  assert.deepEqual(log, ['observe:1', 'publish']);
  assert.equal(remoteAccessConnected('tailscale'), false);
  await watchRemoteAccessApps(deps);
  assert.deepEqual(log.slice(2), ['observe:2', 'notify:Tailscale on Home: sign-in']);
  assert.deepEqual(state().apps.tailscale.notices, [{ userId: 'u1', id: 'n1' }]);
  await watchRemoteAccessApps(deps);
  assert.deepEqual(log.slice(4), ['observe:3'], 'no second notice');
  await watchRemoteAccessApps(deps);
  assert.deepEqual(log.slice(5), ['resolve', 'withdraw:n1', 'publish']);
  assert.equal(state().apps.tailscale.notices, undefined);
  assert.equal(remoteAccessConnected('tailscale'), true);
});

test('a single bad read, or one between waiting reads, never notifies; a removed app\'s notice is withdrawn', async () => {
  const { deps, log } = watch(['connected', 'sign-in', 'starting', 'sign-in', 'connected']);
  for (let index = 0; index < 5; index += 1) await watchRemoteAccessApps(deps);
  assert.ok(!log.some((line) => line.startsWith('notify')));

  const removed = watch(['error']);
  await watchRemoteAccessApps(removed.deps);
  await watchRemoteAccessApps(removed.deps);
  assert.ok(removed.log.some((line) => line.startsWith('notify')));
  removed.deps.installedApps = async () => [];
  await watchRemoteAccessApps(removed.deps);
  assert.deepEqual(removed.log.slice(-2), ['resolve', 'withdraw:n1']);
  assert.deepEqual(removed.state().apps, {});
});

test('a first sign-in is the setup: no notice until the app was connected once; an error before that still tells', async () => {
  const setup = watch(['sign-in', 'sign-in', 'sign-in']);
  for (let index = 0; index < 3; index += 1) await watchRemoteAccessApps(setup.deps);
  assert.ok(!setup.log.some((line) => line.startsWith('observe') || line.startsWith('notify')), setup.log.join(' '));
  assert.equal(setup.state().apps.tailscale.connectedOnce, undefined);

  const refused = watch(['error', 'error']);
  for (let index = 0; index < 2; index += 1) await watchRemoteAccessApps(refused.deps);
  assert.ok(refused.log.some((line) => line.startsWith('notify')));
});

test('a route left waiting once the app was connected (a new address, the whole home network) tells admins', async () => {
  const { deps, log, state } = watch(['connected', 'waiting', 'waiting', 'connected']);
  for (let index = 0; index < 3; index += 1) await watchRemoteAccessApps(deps);
  assert.ok(log.includes('notify:Tailscale on Home: waiting'), log.join(' '));
  assert.ok(state().apps.tailscale.notices);
  await watchRemoteAccessApps(deps);
  assert.ok(log.includes('withdraw:n1'));

  // Waiting for the first approval is the setup the app's settings lead through.
  const setup = watch(['waiting', 'waiting', 'waiting']);
  for (let index = 0; index < 3; index += 1) await watchRemoteAccessApps(setup.deps);
  assert.ok(!setup.log.some((line) => line.startsWith('observe') || line.startsWith('notify')), setup.log.join(' '));
});

test('removed and installed again between two reads: the old notice goes and the new install\'s setup tells nobody', async () => {
  const { deps, log, state } = watch(['connected', 'error', 'error', 'waiting', 'waiting', 'waiting']);
  deps.installedApps = async () => [meta({ installationId: 'first' })];
  for (let index = 0; index < 3; index += 1) await watchRemoteAccessApps(deps);
  assert.deepEqual(state().apps.tailscale.notices, [{ userId: 'u1', id: 'n1' }]);
  deps.installedApps = async () => [meta({ installationId: 'second' })];
  log.length = 0;
  for (let index = 0; index < 3; index += 1) await watchRemoteAccessApps(deps);
  assert.ok(log.includes('withdraw:n1'), log.join(' '));
  assert.ok(!log.some((line) => line.startsWith('notify')), log.join(' '));
  assert.equal(state().apps.tailscale.connectedOnce, undefined);
  assert.equal(state().apps.tailscale.installationId, 'second');
});

test('the notice says what to do: sign in, approve the route, update the resource, or look why, in every language', async () => {
  for (const language of ['en', 'de', 'es', 'fr', 'ru']) {
    const t = await awayFromHomeTranslator(language);
    const seen = new Set<string>();
    for (const [state, routes] of [['sign-in', 'advertised'], ['waiting', 'advertised'], ['waiting', 'dashboard'], ['error', 'dashboard']] as const) {
      const words = noticeWords(t, { network: 'NetX', box: 'Home', state, routes });
      assert.match(words.title, /NetX/, `${language} ${state} ${routes}`);
      assert.match(words.message, /Home/, `${language} ${state} ${routes}`);
      assert.doesNotMatch(`${words.title} ${words.message}`, /notice\.|\{/, `${language}: a missing key or placeholder`);
      seen.add(words.title);
    }
    assert.equal(seen.size, 4, `${language}: four different titles`);
  }
  const t = await awayFromHomeTranslator('en');
  assert.match(noticeWords(t, { network: 'Tailscale', box: 'Home', state: 'waiting', routes: 'advertised' }).message, /approved in the Tailscale admin console: the device, or the route/);
  assert.match(noticeWords(t, { network: 'NetBird', box: 'Home', state: 'waiting', routes: 'dashboard' }).message, /resource in your NetBird dashboard/);
});

test('a notice nobody received (no administrator yet) is sent again at the next read', async () => {
  const { deps, log, state } = watch(['error', 'error', 'error']);
  const notify = deps.notify;
  deps.notify = async () => { throw new Error('No admin users found'); };
  for (let index = 0; index < 2; index += 1) await watchRemoteAccessApps(deps);
  assert.equal(state().apps.tailscale.notices, undefined);
  deps.notify = notify;
  await watchRemoteAccessApps(deps);
  assert.ok(log.some((line) => line.startsWith('notify')));
  assert.deepEqual(state().apps.tailscale.notices, [{ userId: 'u1', id: 'n1' }]);
});

test('the Control Panel side throws when no notice was created', () => {
  const source = readFileSync(path.join(process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..'), 'src/lib/market/remote-access-watch.ts'), 'utf8');
  assert.match(source, /if \(result\.created === 0\) throw/);
});

test('a notice opens the part of the app\'s settings that signs it in', () => {
  const url = new URL(noticeUrl('tailscale'), 'https://box.example');
  assert.equal(url.pathname + url.hash, '/settings/apps/tailscale#away-from-home');
  for (const hasOwnSettings of [false, true]) {
    assert.deepEqual(appTabFromLink(url.searchParams.get('tab'), url.hash, { hasOwnSettings }), { tab: 'access', section: 'away-from-home' });
  }
  const source = readFileSync(path.join(process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..'), 'src/lib/market/remote-access-watch.ts'), 'utf8');
  assert.match(source, /actionUrl: noticeUrl\(appId\)/);
});

test('a notice that could not be withdrawn is kept and withdrawn at the next read', async () => {
  const { deps, log, state } = watch(['connected', 'error', 'error', 'connected', 'connected']);
  for (let index = 0; index < 3; index += 1) await watchRemoteAccessApps(deps);
  assert.ok(state().apps.tailscale.notices);
  const withdraw = deps.withdraw;
  deps.withdraw = async () => { throw new Error('the dashboard is restarting'); };
  await watchRemoteAccessApps(deps);
  assert.deepEqual(state().apps.tailscale.notices, [{ userId: 'u1', id: 'n1' }]);
  deps.withdraw = withdraw;
  await watchRemoteAccessApps(deps);
  assert.equal(state().apps.tailscale.notices, undefined);
  assert.ok(log.includes('withdraw:n1'));

  // A removed app whose notice could not be withdrawn stays in the state until it is.
  const removed = watch(['error', 'error']);
  for (let index = 0; index < 2; index += 1) await watchRemoteAccessApps(removed.deps);
  removed.deps.installedApps = async () => [];
  const kept = removed.deps.withdraw;
  removed.deps.withdraw = async () => { throw new Error('down'); };
  await watchRemoteAccessApps(removed.deps);
  assert.ok(removed.state().apps.tailscale?.notices);
  removed.deps.withdraw = kept;
  await watchRemoteAccessApps(removed.deps);
  assert.deepEqual(removed.state().apps, {});
});

// ─── The dashboard ────────────────────────────────────────

test('the dashboard learns the network, the switch and whether it is connected', () => {
  const manifest = tailscale() as unknown as Record<string, unknown>;
  const connect = withConnect(manifest, meta({ appId: 'not-read-yet', remoteAccess: { homeNetwork: true, exitNode: false } })).connect as Record<string, unknown>;
  assert.deepEqual(connect.remoteAccess, {
    network: 'Tailscale', routes: 'advertised', connected: null, homeNetwork: true, getApp: 'https://tailscale.com/download',
  });
  assert.equal((withConnect(appFixture() as unknown as Record<string, unknown>, meta()).connect as Record<string, unknown> | undefined)?.remoteAccess, undefined);
});

test('the notice reads in the box\'s language', async () => {
  const values = { network: 'Tailscale', box: 'Home' };
  assert.equal((await awayFromHomeTranslator('en'))('notice.signInTitle', values), 'Tailscale on Home needs you to sign in again');
  assert.equal((await awayFromHomeTranslator('de'))('notice.errorTitle', values), 'Tailscale auf Home ist nicht verbunden');
  assert.match((await awayFromHomeTranslator('xx'))('notice.errorMessage', values), /can't reach Home through Tailscale/);
});
