/**
 * The start-up repair of values an older release cut down to the bare language (control-panel/src/lib/market/
 * propagation.ts `repairLocaleValues`, `startLocaleRepair`), over a box whose installed manifest reads can fail for a
 * while (the database still starting after an update's reboot). cases.md beside this file names what each test holds.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { containerOrder, fakeIncus, loadSnapshot, loadSource } from '../../../control-panel/tests/fixtures/update-provider-harness';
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
