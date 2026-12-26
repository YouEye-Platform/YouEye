/**
 * The start-up repair of values an older release cut down to the bare language (control-panel/src/lib/market/
 * propagation.ts `repairLocaleValues`, `startLocaleRepair`), over a box whose installed manifest reads can fail for a
 * while (the database still starting after an update's reboot). cases.md beside this file names what each test holds.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { containerOrder, fakeIncus, loadSnapshot, loadSource } from '../../../control-panel/tests/fixtures/update-provider-harness';
import { box, type Case } from '../../../control-panel/tests/fixtures/rename-box';
import * as variables from '../../../control-panel/src/lib/market/variables';

const CUT = 'en';
const WHOLE = '--user _youeye --language en';
/** FreshRSS's shape: its user and language in one value. `legacy` was installed before manifests were kept. */
const apps = [
  { appId: 'freshrss', manifestDigest: 'sha256:freshrss', containers: [{ name: 'main', containerName: 'app-freshrss', primary: true }] },
  { appId: 'legacy', containers: [{ name: 'main', containerName: 'app-legacy', primary: true }] },
];
const manifest = {
  env_mapping: { FRESHRSS_USER: '--user _youeye --language ${platform.locale}' },
  containers: [{ name: 'main', type: 'oci', primary: true, environment: {} }],
};

/** `fails`: how many more reads of FreshRSS's installed manifest fail, as one does while the database starts. */
function load() {
  const incus = fakeIncus();
  incus.addInstance('app-freshrss', 'Running', { config: { 'environment.FRESHRSS_USER': CUT } });
  incus.addInstance('app-legacy', 'Running');
  const state = { fails: 0, reads: [] as string[] };
  const warnings: string[] = [];
  const stubs: Record<string, unknown> = {
    '@/lib/incus/server': { incusRequest: incus.incusRequest },
    '@/lib/incus/snapshot': loadSnapshot(incus),
    '@/lib/apps/container-order': containerOrder(),
    './metadata': { listInstalledApps: async () => apps, listReadableInstalledApps: async () => apps },
    './platform-env': {
      platformVariables: async () => ({ YOUEYE_SITE_NAME: 'Home', YOUEYE_TIMEZONE: 'UTC', YOUEYE_LOCALE: 'en', YOUEYE_PLATFORM_VERSION: '0.11.0' }),
      platformRenderContext: async () => ({ domain: 'box.example', version: '0.11.0', locale: 'en', timezone: 'UTC', site_name: 'Home' }),
    },
    './variables': variables,
    './frozen-manifest': { readInstalledAppManifest: async (appId: string) => {
      state.reads.push(appId);
      if (appId === 'legacy') throw new Error('The install record of legacy has no manifest digest, so its installed copy cannot be checked.');
      if (state.fails > 0) { state.fails -= 1; throw new Error('The installed app manifest could not be read.'); }
      return structuredClone(manifest);
    } },
    './update-admission': { withAppLifecycle: async (_appId: string, work: () => unknown) => work() },
    '@/lib/incus/readiness': { waitForIncusReady: async () => undefined },
  };
  const quiet = { ...console, log: () => undefined, warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); } };
  const propagation = loadSource('lib/market/propagation.ts', name => stubs[name] ?? {}, { console: quiet });
  const value = () => incus.instances.get('app-freshrss')!.config['environment.FRESHRSS_USER'];
  return { incus, state, warnings, propagation, value };
}

test('0.11 range review: an installed manifest that cannot be read at start leaves the app failed and logged, and the retry puts it right', async () => {
  const f = load();
  f.state.fails = 1;
  assert.deepEqual(await f.propagation.repairLocaleValues(), { repaired: [], failed: ['freshrss'] },
    'a read that failed is not taken for an app with nothing from the language');
  assert.equal(f.value(), CUT);
  assert.match(f.warnings.join('\n'), /freshrss: its values from the language could not be checked: The installed app manifest could not be read/);
  assert.ok(!f.warnings.some(line => line.includes('legacy')), 'an app with no manifest kept is not named');
  assert.deepEqual(await f.propagation.repairLocaleValues(undefined, ['freshrss']), { repaired: ['app-freshrss'], failed: [] });
  assert.equal(f.value(), WHOLE);
});

test('0.11 range review: the start-up repair tries an app whose manifest read failed again until it reads', async () => {
  const f = load();
  f.state.fails = 2;
  f.propagation.startLocaleRepair(undefined, 1, 10);
  for (let i = 0; i < 200 && f.value() !== WHOLE; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(f.value(), WHOLE, 'put right by the third try');
  assert.deepEqual(f.state.reads.filter(appId => appId === 'freshrss').length >= 3, true);
});

test('0.11 range review: the settings propagation names an app whose manifest read failed, never writes it as one that declares nothing', async () => {
  const f = load();
  f.state.fails = 1;
  const result = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(result.appsFailed, ['freshrss']);
  assert.match(result.errors.join('\n'), /^freshrss: .*could not be read/m);
  assert.equal(f.incus.instances.get('app-freshrss')!.config['environment.YOUEYE_SITE_NAME'], undefined, 'not written');
  // An app with no manifest kept gets the platform keys, as before.
  assert.equal(f.incus.instances.get('app-legacy')!.config['environment.YOUEYE_SITE_NAME'], 'Home');
  // The next propagation, once it reads, writes it whole.
  const next = await f.propagation.propagateSettingsToApps();
  assert.deepEqual(next.appsFailed, []);
  assert.equal(f.value(), WHOLE);
  assert.equal(f.incus.instances.get('app-freshrss')!.config['environment.YOUEYE_SITE_NAME'], 'Home');
});

// ─── A cut value that mixes the language with the app's own values ───────

const PASSWORD = 'pw-stored-7';
const SIGN_IN = 'environment.FRESHRSS_USER';
const FULL = `--user admin --password ${PASSWORD} --language de`;
/** FreshRSS as installed before Market 0.6.2: user, password and language in one value. */
const old: Case = { oldDomain: 'first.test', newDomain: 'next.test', oldSite: 'Home', newSite: 'Home', password: PASSWORD,
  username: 'owner@example.com', sso: 'off', native: false, subdomain: 'demo',
  env: { FRESHRSS_USER: '--user admin --password ${secret.password} --language ${platform.locale}' } };

/**
 * The real repair over a box whose app renders with the real `applyLanguageToApp` (tests/fixtures/rename-box.ts), its
 * saved language German. `held`: what the main container holds as FRESHRSS_USER.
 */
async function oldBox(held: string, { status = 'Stopped' } = {}) {
  const b = box(old);
  await b.install();
  await b.language('de');
  const main = b.incus.instances.get(b.primary())!;
  b.meta.desiredState = 'running';
  for (const container of b.meta.containers) {
    if (container.containerName === b.primary()) Object.assign(container, { primary: true });
    b.incus.instances.get(container.containerName)!.status = status;
  }
  main.config[SIGN_IN] = held;
  Object.assign(b.meta, { manifestDigest: 'sha256:demo' });
  const said: string[] = [];
  const state = { busy: false, starts: 0, resets: 0 };
  let locked = false;
  const lock = async (_appId: string, work: () => unknown) => {
    if (state.busy) throw Object.assign(new Error('Another operation on this app is in progress'), { name: 'AppLifecycleBusyError' });
    locked = true;
    try { return await work(); } finally { locked = false; }
  };
  const reconciler = loadSource('lib/apps/app-reconciler.ts', (name) => name.endsWith('container-order') ? containerOrder() : {});
  const metadata = { listReadableInstalledApps: async () => [structuredClone(b.meta)], readInstallMetadata: async () => structuredClone(b.meta) };
  const stubs: Record<string, unknown> = {
    '@/lib/incus/server': { incusRequest: b.incus.incusRequest },
    '@/lib/incus/snapshot': loadSnapshot(b.incus),
    '@/lib/apps/container-order': containerOrder(),
    './metadata': metadata,
    './platform-env': { platformRenderContext: async () => ({ domain: 'first.test', version: '0.11.0', locale: b.settings.language, timezone: 'UTC', site_name: 'Home' }) },
    './variables': variables,
    './frozen-manifest': { readInstalledAppManifest: async () => structuredClone(b.manifest) },
    './update-admission': { withAppLifecycle: lock },
    '@/lib/incus/readiness': { waitForIncusReady: async () => undefined },
    '../reconfigure': { applyLanguageToApp: (_appId: string, locale: string) => lock('demo', () => b.language(locale, { saved: false })) },
    '@/lib/apps/app-reconciler': {
      shouldSuppressAppRecovery: reconciler.shouldSuppressAppRecovery, startOrder: reconciler.startOrder,
      appReconciler: () => ({ resetCrashLoop: () => { state.resets += 1; } }),
      restartApp: async () => {
        assert.equal(locked, true, 'started under the app\'s lock');
        state.starts += 1;
        for (const { containerName } of b.meta.containers) b.incus.instances.get(containerName)!.status = 'Running';
        return { started: [], restarted: b.primary() };
      },
    },
  };
  const say = (...args: unknown[]) => { said.push(args.map(String).join(' ')); };
  const propagation = loadSource('lib/market/propagation.ts', name => stubs[name] ?? {}, { console: { log: say, warn: say, error: say } });
  b.incus.log.length = 0;
  b.restarts.length = 0;
  return { b, main, state, said, propagation };
}

test('an old FreshRSS cut to the bare language gets its whole line back, with the stored password and the saved language, and starts', async () => {
  const f = await oldBox('en');
  assert.deepEqual(await f.propagation.repairLocaleValues(), { repaired: [f.b.primary()], failed: [] });
  assert.equal(f.main.config[SIGN_IN], FULL);
  assert.equal(f.main.status, 'Running', 'it had stopped over the cut value');
  assert.deepEqual([f.state.starts, f.state.resets], [1, 1], 'also when its automatic starts were paused after a crash loop');
  // A second run (the next Control Panel start) writes and restarts nothing.
  f.b.incus.log.length = 0;
  assert.deepEqual(await f.propagation.repairLocaleValues(), { repaired: [], failed: [] });
  assert.deepEqual(f.b.incus.log, []);
  assert.deepEqual([f.state.starts, f.b.restarts], [1, []]);
  assert.ok(!f.said.join('\n').includes(PASSWORD), 'the value holds the password: never logged');
});

test('a whole value that mixes the language with a password is left alone, whatever language it names', async () => {
  for (const held of [FULL, `--user admin --password ${PASSWORD} --language en`, '--user admin --password another --language de']) {
    const f = await oldBox(held);
    assert.deepEqual(await f.propagation.repairLocaleValues(), { repaired: [], failed: [] });
    assert.equal(f.main.config[SIGN_IN], held);
    assert.deepEqual([f.state.starts, f.b.incus.log, f.main.status], [0, [], 'Stopped']);
  }
});

test('an app its owner turned off gets the whole value and stays off; one that runs is restarted once with it', async () => {
  const off = await oldBox('en');
  off.b.meta.desiredState = 'stopped';
  assert.deepEqual(await off.propagation.repairLocaleValues(), { repaired: [off.b.primary()], failed: [] });
  assert.equal(off.main.config[SIGN_IN], FULL);
  assert.deepEqual([off.state.starts, off.main.status], [0, 'Stopped']);
  const running = await oldBox('en', { status: 'Running' });
  await running.propagation.repairLocaleValues();
  assert.equal(running.main.config[SIGN_IN], FULL);
  assert.deepEqual(running.b.restarts, [`stop:${running.b.primary()}`, `start:${running.b.primary()}`]);
  assert.equal(running.state.starts, 0);
});

test('an old FreshRSS another operation holds is named and tried again until it is whole and started', async () => {
  const f = await oldBox('en');
  f.state.busy = true;
  assert.deepEqual(await f.propagation.repairLocaleValues(), { repaired: [], failed: ['demo'] });
  assert.deepEqual([f.main.config[SIGN_IN], f.state.starts], ['en', 0]);
  f.propagation.startLocaleRepair(undefined, 5, 10);
  setTimeout(() => { f.state.busy = false; }, 15);
  for (let i = 0; i < 200 && f.state.starts === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(f.main.config[SIGN_IN], FULL);
  assert.equal(f.main.status, 'Running');
});

test('a value a connection sets is not taken for a cut one: the app\'s own value under it is compared', async () => {
  const f = await oldBox('from-the-connection');
  f.main.config['user.youeye.bridge-env-base.FRESHRSS_USER'] = JSON.stringify(FULL);
  assert.deepEqual(await f.propagation.repairLocaleValues(), { repaired: [], failed: [] });
  assert.deepEqual(f.b.incus.log, []);
});
