import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fakeIncus, loadSource, loadUpdateProvider } from './fixtures/update-provider-harness';
import * as imageVolumes from '../src/lib/incus/oci-image-volumes';
import * as connectionEnvironment from '../src/lib/bridges/environment';
import type { Bridge } from '../src/lib/bridges/store';

// Every app container holds the platform variables from its first start, not only after the next settings change:
// a fresh install, a reinstall (from kept data or a backup: the same container loop) and an update.

const PLATFORM = {
  YOUEYE_SITE_NAME: 'Cabin', YOUEYE_TIMEZONE: 'Europe/Berlin', YOUEYE_LOCALE: 'de', YOUEYE_PLATFORM_VERSION: '0.6.21',
};
const KEYS = Object.keys(PLATFORM).sort();

const platformEnv = () => loadSource('lib/market/platform-env.ts', () => ({}));

test('the platform variables are added to an environment; a key the app declares keeps its value', () => {
  const { withPlatformVariables } = platformEnv();
  assert.deepEqual(withPlatformVariables({ PORT: '80' }, PLATFORM, ['PORT']), { PORT: '80', ...PLATFORM });
  // The app's own value wins; an older platform value the container held does not.
  const env = withPlatformVariables({ YOUEYE_LOCALE: 'fr', YOUEYE_SITE_NAME: 'Old name' }, PLATFORM, ['YOUEYE_LOCALE']);
  assert.equal(env.YOUEYE_LOCALE, 'fr');
  assert.equal(env.YOUEYE_SITE_NAME, 'Cabin');
  // The environment it is given is left as it was.
  const given = { A: '1' };
  withPlatformVariables(given, PLATFORM, ['A']);
  assert.deepEqual(given, { A: '1' });
});

test('the settings propagation writes the same four keys the install sets', async () => {
  const propagation = loadSource('lib/market/propagation.ts', (name) =>
    name === './platform-env' ? { platformVariables: async () => PLATFORM } : {});
  assert.deepEqual(await propagation.platformEnvironment(), Object.fromEntries(
    Object.entries(PLATFORM).map(([key, value]) => [`environment.${key}`, value])));
});

test('install: every container the engine creates, OCI or native, fresh or from kept data, gets the platform variables', () => {
  const engine = readFileSync(join(import.meta.dirname, '../src/lib/market/engine.ts'), 'utf8');
  const install = engine.slice(engine.indexOf('export async function installApp('));
  const loop = install.slice(install.indexOf('for (const containerSpec of installStartOrder(manifest))'));
  assert.ok(install.indexOf('const platform = await platformVariables();') < install.indexOf(
    'for (const containerSpec of installStartOrder(manifest))'), 'read once, before the first container');
  // Native: after the instance exists (deployed, imported or copied back from kept data), before its service restarts.
  const native = loop.slice(loop.indexOf("if (containerSpec.type === 'lxd')"), loop.indexOf('// ── OCI container deployment'));
  assert.match(native, /await setPlatformConfig\(containerName, platform, Object\.keys\(fullEnv\)\);\s*\n\s*\/\/ Restart service/);
  assert.ok(native.indexOf('adoptRestoredLXDContainer') < native.indexOf('setPlatformConfig'));
  // OCI: the environment the container is created with (fresh, recovered or a kept runtime all take ociManifest).
  const oci = loop.slice(loop.indexOf('// ── OCI container deployment'));
  assert.match(oci, /const fullEnv = withPlatformVariables\(manifestEnv, platform, Object\.keys\(manifestEnv\)\);/);
  assert.ok(oci.indexOf('const fullEnv = withPlatformVariables') < oci.indexOf('buildOCIManifest('));
  assert.match(oci.slice(oci.indexOf('buildOCIManifest(')), /^buildOCIManifest\([\s\S]*?\n\s*fullEnv,/);
  assert.ok(oci.indexOf('ociManifest') < oci.indexOf('await deployOCIContainer(ociManifest'));
});

test('install: a native container gets the keys in its instance environment, the app\'s own keys left out', async () => {
  const incus = fakeIncus();
  incus.addInstance('app-notes', 'Running');
  const engine = readFileSync(join(import.meta.dirname, '../src/lib/market/engine.ts'), 'utf8');
  const start = engine.indexOf('async function setPlatformConfig(');
  const source = engine.slice(start, engine.indexOf('\n}\n', start) + 3);
  const { withPlatformVariables } = platformEnv();
  const setPlatformConfig = new Function('incusRequest', 'withPlatformVariables',
    `${(await import('typescript')).default.transpile(source)}; return setPlatformConfig;`)(incus.incusRequest, withPlatformVariables);
  await setPlatformConfig('app-notes', PLATFORM, ['YOUEYE_LOCALE', 'PORT']);
  const config = incus.instances.get('app-notes')!.config;
  assert.deepEqual(Object.keys(config).filter(k => k.startsWith('environment.')).sort(),
    ['environment.YOUEYE_PLATFORM_VERSION', 'environment.YOUEYE_SITE_NAME', 'environment.YOUEYE_TIMEZONE']);
  assert.equal(config['environment.YOUEYE_SITE_NAME'], 'Cabin');
});

/** The real update provider's configuration step over a fake Incus, for one OCI app and one native app. */
function updateProvider(bridges: Bridge[] = [], envFile = 'PORT=3000\n') {
  const incus = fakeIncus();
  // Installed before it got the platform variables, with one stale value and one of its own.
  incus.addInstance('app-memos', 'Stopped', { config: { 'environment.MEMOS_PORT': '5230',
    'environment.YOUEYE_SITE_NAME': 'Old name' } });
  incus.addInstance('app-memos-worker', 'Stopped', { config: { 'environment.QUEUE': 'on' } });
  incus.addInstance('app-notes', 'Stopped');
  const uploads = new Map<string, string>();
  const containers = (id: string, specs: { name: string; type: string; primary?: boolean; environment: Record<string, string> }[]) => ({
    metadata: { appId: id, containers: specs.map(s => ({ name: s.name, type: s.type,
      containerName: s.name === 'main' ? `app-${id}` : `app-${id}-${s.name}` })) },
    manifest: { metadata: { id }, containers: specs, env_mapping: {}, configFiles: [] },
  });
  const memos = containers('memos', [
    { name: 'main', type: 'oci', primary: true, environment: { MEMOS_PORT: '5230' } },
    { name: 'worker', type: 'oci', environment: { QUEUE: 'on', YOUEYE_LOCALE: 'en' } },
  ]);
  const notes = containers('notes', [{ name: 'main', type: 'lxd', primary: true, environment: { PORT: '3000' } }]);
  const plans: Record<string, unknown> = {};
  for (const [id, app] of Object.entries({ memos, notes })) {
    plans[id] = { ...app, inventory: { resources: [] },
      instances: [...incus.instances.values()].filter(i => i.name.startsWith(`app-${id}`)) };
  }
  const variables = loadSource('lib/market/variables.ts', () => ({}));
  const provider = loadUpdateProvider(incus, {
    './update-workspace': { updateDigest: () => 'digest', AppUpdateWorkspace: class {
      constructor(_root: unknown, private readonly id: string) {}
      get() { return Buffer.from(JSON.stringify(plans[this.id])); }
    } },
    './platform-env': { ...platformEnv(), platformVariables: async () => PLATFORM },
    './update-configuration': loadSource('lib/market/update-configuration.ts', (name) => name === './variables' ? variables : {}),
    './config-writer': { writeAllConfigFiles: async () => undefined },
    '../bridges/store': { getBridgesForApp: async () => bridges },
    '../bridges/environment': connectionEnvironment,
    '@/lib/incus/oci-image-volumes': imageVolumes,
    '@/lib/incus/server': { incusRequest: incus.incusRequest,
      incusDownloadFile: async () => Buffer.from(envFile),
      incusUploadFile: async (name: string, path: string, bytes: Buffer) => { uploads.set(`${name}:${path}`, bytes.toString()); } },
  });
  const record = (appId: string) => ({ id: appId, appId, metadataBeforeSHA256: 'digest', resources: [] });
  return { incus, uploads, provider: new provider.IncusAppUpdateProvider(), record, memos, notes };
}

test('update: every container starts with the platform variables as they are now; the app\'s own keys win', async () => {
  const f = updateProvider();
  await f.provider.applyConfiguration(f.record('memos'), f.memos.manifest, {});
  const main = f.incus.instances.get('app-memos')!.config;
  assert.equal(main['environment.MEMOS_PORT'], '5230');
  for (const [key, value] of Object.entries(PLATFORM)) assert.equal(main[`environment.${key}`], value, key);
  const worker = f.incus.instances.get('app-memos-worker')!.config;
  assert.equal(worker['environment.QUEUE'], 'on');
  assert.equal(worker['environment.YOUEYE_LOCALE'], 'en', 'a key the manifest declares keeps the manifest\'s value');
  assert.equal(worker['environment.YOUEYE_SITE_NAME'], 'Cabin');
});

test('update: a rebuilt container takes its new image\'s variables; the manifest\'s and the platform\'s still win', async () => {
  const f = updateProvider();
  f.incus.instances.get('app-memos')!.config['environment.PATH'] = '/usr/bin:/opt/old/bin';
  await f.provider.applyConfiguration(f.record('memos'), f.memos.manifest, {}, {
    main: { PATH: '/usr/bin:/opt/new/bin', MEMOS_PORT: '8080', YOUEYE_SITE_NAME: 'Image default', MEMOS_MODE: 'prod' },
  });
  const main = f.incus.instances.get('app-memos')!.config;
  assert.equal(main['environment.PATH'], '/usr/bin:/opt/new/bin');
  assert.equal(main['environment.MEMOS_MODE'], 'prod');
  assert.equal(main['environment.MEMOS_PORT'], '5230', 'the manifest declares it');
  assert.equal(main['environment.YOUEYE_SITE_NAME'], 'Cabin', 'a platform variable');
  // A container whose image gives nothing keeps its environment.
  assert.equal(f.incus.instances.get('app-memos-worker')!.config['environment.QUEUE'], 'on');
});

test('update: only active outgoing connection values survive a render over new image and manifest values', async () => {
  const outgoing: Bridge = {
    id: 'memos-to-search', from: 'memos', to: 'search',
    active: true, approved: true, approvedBy: 'admin', approvedAt: '2026-01-01T00:00:00Z', direction: 'one-way',
    envMappings: [
      { container: 'main', key: 'SEARCH_URL', template: 'x', resolved: 'https://search.example.test' },
      { container: 'main', key: 'MEMOS_PORT', template: 'x', resolved: '1980' },
    ],
  };
  const inactive = { ...outgoing, active: false, envMappings: [
    { container: 'main', key: 'REMOVED_URL', template: 'x', resolved: 'https://removed.example.test' },
  ] };
  const incoming = { ...outgoing, from: 'search', to: 'memos', envMappings: [
    { container: 'main', key: 'OTHER_URL', template: 'x', resolved: 'https://other.example.test' },
  ] };
  const f = updateProvider([outgoing, inactive, incoming]);
  await f.provider.applyConfiguration(f.record('memos'), f.memos.manifest, {}, {
    main: { SEARCH_URL: 'http://image-default', MEMOS_PORT: '8080' },
  });
  const main = f.incus.instances.get('app-memos')!.config;
  assert.equal(main['environment.SEARCH_URL'], 'https://search.example.test');
  assert.equal(main['environment.MEMOS_PORT'], '1980');
  assert.equal(main['user.youeye.bridge-env-base.MEMOS_PORT'], '"5230"');
  assert.equal(main['user.youeye.bridge-env-base.SEARCH_URL'], '"http://image-default"');
  assert.equal(main['environment.REMOVED_URL'], undefined);
  assert.equal(main['environment.OTHER_URL'], undefined);
  assert.equal(f.incus.instances.get('app-memos-worker')!.config['environment.SEARCH_URL'], undefined);

  const disconnected = updateProvider([{ ...outgoing, active: false }]);
  await disconnected.provider.applyConfiguration(disconnected.record('memos'), disconnected.memos.manifest, {});
  const config = disconnected.incus.instances.get('app-memos')!.config;
  assert.equal(config['environment.SEARCH_URL'], undefined);
  assert.equal(config['environment.MEMOS_PORT'], '5230');
});

test('update from a system container to an OCI one: a connection\'s value from the env file is never saved as the app\'s own', async () => {
  const connection = 'https://searxng.example.test';
  const outgoing: Bridge = {
    id: 'notes-to-searxng', from: 'notes', to: 'searxng', active: true, approved: true, approvedBy: 'admin',
    approvedAt: '2026-01-01T00:00:00Z', direction: 'one-way',
    envMappings: [{ container: 'main', key: 'SEARX_URL', template: 'x', resolved: connection }],
  };
  // What the new version declares for the key: nothing, or its own default.
  for (const [declared, base] of [[{}, null], [{ SEARX_URL: 'https://searx.example.test/default' }, 'https://searx.example.test/default']] as const) {
    const f = updateProvider([outgoing], `OWN=x\nSEARX_URL=${connection}\n`);
    const spec = f.notes.manifest.containers[0];
    const target = { ...f.notes.manifest, containers: [{ ...spec, type: 'oci', environment: { ...spec.environment, ...declared } }] };
    await f.provider.applyConfiguration(f.record('notes'), target, {});
    const config = f.incus.instances.get('app-notes')!.config;
    assert.equal(config['environment.OWN'], 'x');
    assert.equal(config['environment.SEARX_URL'], connection, 'the connection still works');
    assert.equal(config['user.youeye.bridge-env-base.SEARX_URL'], JSON.stringify(base));
    const environment = loadSource('lib/bridges/environment.ts', (name) => name === '../incus/server' ? { incusRequest: f.incus.incusRequest } : {});
    await (await environment.prepareConnectionEnvironment('app-notes', true, outgoing.envMappings, new Map())).apply();
    const after = f.incus.instances.get('app-notes')!.config;
    assert.equal(after['environment.SEARX_URL'] || null, base, 'a disconnect leaves the app its own value, or none');
    assert.equal(after['environment.OWN'], 'x');
  }
});

test('update that gives the app sign-in: each OCI container\'s CA variables point at the bundle, unless the manifest sets them', async () => {
  const f = updateProvider();
  f.memos.manifest.containers[1].environment = { ...f.memos.manifest.containers[1].environment, NODE_EXTRA_CA_CERTS: '/own.pem' };
  await f.provider.applyConfiguration(f.record('memos'), f.memos.manifest, {}, {}, { trustBundle: '/etc/youeye/trust/ca-bundle.crt' });
  const main = f.incus.instances.get('app-memos')!.config;
  for (const key of ['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS']) {
    assert.equal(main[`environment.${key}`], '/etc/youeye/trust/ca-bundle.crt', key);
  }
  const worker = f.incus.instances.get('app-memos-worker')!.config;
  assert.equal(worker['environment.NODE_EXTRA_CA_CERTS'], '/own.pem', 'the manifest\'s own value');
  assert.equal(worker['environment.SSL_CERT_FILE'], '/etc/youeye/trust/ca-bundle.crt');
  // Without the option (any other update): none added.
  const plain = updateProvider();
  await plain.provider.applyConfiguration(plain.record('memos'), plain.memos.manifest, {});
  assert.equal(plain.incus.instances.get('app-memos')!.config['environment.SSL_CERT_FILE'], undefined);
});

test('update: a native runtime gets them in its instance environment, its env file stays the app\'s own', async () => {
  const f = updateProvider();
  await f.provider.applyConfiguration(f.record('notes'), f.notes.manifest, {});
  assert.deepEqual(Object.keys(f.incus.instances.get('app-notes')!.config).filter(k => k.startsWith('environment.'))
    .map(k => k.slice(12)).sort(), KEYS);
  assert.equal(f.uploads.get('app-notes:/etc/app-notes.env'), 'PORT=3000\n');
  // Once it holds them, a second update writes nothing more to the instance.
  const puts: string[] = [];
  f.incus.faults.put = (name) => { puts.push(name); return false; };
  await f.provider.applyConfiguration(f.record('notes'), f.notes.manifest, {});
  assert.deepEqual(puts, []);
});

test('the platform zone is the box\'s, read through one helper; a zone written since is read again at once', async () => {
  let zone = 'Europe/Prague';
  let writes = 0;
  let reads = 0;
  const env = loadSource('lib/market/platform-env.ts', (name) => {
    if (name === '@/lib/updates/auto-settings') {
      return { readPlatformTimezone: async () => { reads += 1; return zone; }, timezoneWriteCount: () => writes };
    }
    if (name === '@/lib/settings') return { settingsService: { getAll: async () => ({ siteName: 'Cabin', domain: 'box.example', language: 'de' }) } };
    if (name === '@/lib/releases/installed-release') return { installedRelease: async () => ({ version: '0.6.25' }) };
    if (name === './engine-helpers') return { getContainerName: (appId: string) => `app-${appId}` };
    if (name === '@/lib/identity/provider') return { getIdentityProviderConfig: async () => ({ name: 'Cabin ID', externalUrl: 'https://id.box.example', internalUrl: '' }) };
    return {};
  });
  assert.equal((await env.getPlatformContext()).timezone, 'Europe/Prague');
  assert.deepEqual(await env.platformVariables(), {
    YOUEYE_SITE_NAME: 'Cabin', YOUEYE_TIMEZONE: 'Europe/Prague', YOUEYE_LOCALE: 'de', YOUEYE_PLATFORM_VERSION: '0.6.25',
  });
  assert.deepEqual(await env.platformRenderContext(), { domain: 'box.example', version: '0.6.25', locale: 'de', timezone: 'Europe/Prague', site_name: 'Cabin' });
  // Cached for a few seconds while nothing writes the zone ...
  zone = 'Asia/Tokyo';
  const before = reads;
  assert.equal((await env.getPlatformContext()).timezone, 'Europe/Prague');
  assert.equal(reads, before);
  // ... and read again as soon as this Control Panel writes it.
  writes += 1;
  assert.equal((await env.getPlatformContext()).timezone, 'Asia/Tokyo');
  // An install renders ${platform.timezone} with it.
  const ctx = await env.buildCanonicalContext({ metadata: { name: 'Vikunja' }, containers: [{ name: 'main', primary: true, port: 3456 }] },
    { appId: 'vikunja', subdomain: 'tasks', domain: 'box.example' });
  assert.equal(ctx.platform.timezone, 'Asia/Tokyo');
});

test('a reconfigure renders the zone through the same platform context', () => {
  const source = readFileSync(join(import.meta.dirname, '../src/lib/reconfigure/index.ts'), 'utf8');
  // The install's own context (`buildCanonicalContext`, which reads `getPlatformContext`), read fresh.
  assert.match(source, /clearPlatformContextCache\(\);\n\s+const canonical = await buildCanonicalContext\(manifest,/);
  assert.match(readFileSync(join(import.meta.dirname, '../src/lib/market/app-inputs-settings.ts'), 'utf8'), /await buildCanonicalContext\(manifest,/);
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, '../src/lib/market/platform-env.ts'), 'utf8'), /\/etc\/timezone'/);
});
