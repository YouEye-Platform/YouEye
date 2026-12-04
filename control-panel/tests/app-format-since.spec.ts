// "Field, since version" (src/lib/market/app-format/since.ts): every row names a field the strict
// parser knows, the walker finds it, and an app that uses it must require that YouEye version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'yaml';

import { AppFormatError, parseAppSource } from '../src/lib/market/app-format/parse';
import {
  FIELDS_SINCE, FIRST_FORMAT_VERSION, OLDEST_MARKET_READER, compareVersions, hasField, newerFieldsUsed, requiresProblems, youeyeVersionNeeded,
} from '../src/lib/market/app-format/since';
import { PIN, appDocument } from './fixtures/app-format';

const yaml = (value: unknown) => stringify(value, { aliasDuplicateObjects: false });
const installSetup = (extra: Record<string, unknown>) => ({ schema: 'youeye.setup.v1', for: 'install', steps: [{ wait: { http: '/health' } }], ...extra });
const formStep = { http: { method: 'POST', path: '/settings', form: { 'settings-general-enabled': 'true' } } };

/** One example per row: a manifest (+ setup files) that uses the field. A new row needs a new example. */
const EXAMPLES: Record<string, { manifest: Record<string, unknown>; setups?: Record<string, Record<string, unknown>> }> = {
  'app:public_access': { manifest: appDocument({ public_access: true }) },
  'setup:steps[].http.form': { manifest: appDocument(), setups: { 'setup/install.yaml': installSetup({ steps: [formStep] }) } },
  'setup:remove[].http.form': { manifest: appDocument(), setups: { 'setup/install.yaml': installSetup({ remove: [formStep] }) } },
  'app:sidecars[].data[].from': {
    manifest: appDocument({
      data: ['/data'],
      sidecars: [{ name: 'worker', image: `ghcr.io/example/worker${PIN}`, data: ['/cache', { path: '/data', from: 'main' }] }],
    }),
  },
  'app:lan': { manifest: appDocument({ lan: { reason: 'Finds devices on your network', discovery: ['mdns'] } }) },
  'app:lan_access': { manifest: appDocument({ lan_access: { reason: 'Reads films from your NAS' } }) },
  'app:default_access': { manifest: appDocument({ default_access: 'owner' }) },
  'app:manual_update': { manifest: appDocument({ manual_update: { before: '2.0.0', reason: 'Move the uploads by hand first' } }) },
  'app:usb': { manifest: appDocument({ usb: [{ name: 'zigbee', kind: 'serial', label: 'Zigbee stick', path: '/dev/ttyUSB0' }] }) },
  'app:sidecars[].usb': {
    manifest: appDocument({ sidecars: [{ name: 'radio', image: `ghcr.io/example/radio${PIN}`, usb: [{ name: 'sdr', kind: 'raw', label: 'Radio' }] }] }),
  },
  'app:gpu': { manifest: appDocument({ gpu: { use: ['video'] } }) },
  'app:sidecars[].gpu': {
    manifest: appDocument({ sidecars: [{ name: 'ml', image: `ghcr.io/example/ml${PIN}`, gpu: { use: ['compute'], images: { intel: `ghcr.io/example/ml-openvino${PIN}` } } }] }),
  },
  'app:ports': { manifest: appDocument({ ports: [{ name: 'peers', protocol: 'both', container: 6881, host: 6881 }] }) },
  'app:sidecars[].ports': {
    manifest: appDocument({ sidecars: [{ name: 'broker', image: `ghcr.io/example/broker${PIN}`, ports: [{ name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 }] }] }),
  },
  'app:health.tcp': {
    manifest: appDocument({ port: undefined, health: { tcp: 64738 }, ports: [{ name: 'voice', protocol: 'both', container: 64738, host: 64738 }] }),
  },
  'app:listing.web_page': {
    manifest: appDocument({ port: undefined, health: undefined, ports: [{ name: 'voice', protocol: 'both', container: 64738, host: 64738 }],
      listing: { description: 'Voice chat', category: 'social', icon: 'mic', web_page: false } }),
  },
  'app:listing.how_to_connect': {
    manifest: appDocument({ listing: { description: 'Demo app', category: 'utilities', icon: 'box', how_to_connect: 'Open the app on your phone.' } }),
  },
  'app:exec': {
    manifest: appDocument({
      sidecars: [{ name: 'nod-workspace', image: `ghcr.io/example/workspace${PIN}` }],
      exec: ['nod-workspace'],
    }),
  },
  'app:inputs': { manifest: appDocument({ inputs: { api_key: { label: 'API key', secret: true, required: true } }, env: { KEY: '${input.api_key}' } }) },
  'app:database.engine_upgrade': {
    manifest: appDocument({
      database: { sidecar: 'postgres', name: 'demo', user: 'demo', engine_upgrade: 'dump-restore' },
      sidecars: [{ name: 'postgres', image: `ghcr.io/example/postgres${PIN}`, port: 5432, data: ['/var/lib/postgresql/data'] }],
    }),
  },
  'app:source.package': {
    manifest: appDocument({ image: undefined, source: { node: '24', package: {
      url: 'https://github.com/YouEye-Platform/Notes/releases/download/v0.6.4/standalone.tar', sha256: 'b'.repeat(64), size: 1000,
    } } }),
  },
};

function parse(example: (typeof EXAMPLES)[string], requires?: string) {
  const manifest = requires ? { ...example.manifest, requires: { youeye: requires } } : example.manifest;
  return parseAppSource({
    manifest: yaml(manifest),
    setups: Object.fromEntries(Object.entries(example.setups ?? {}).map(([name, value]) => [name, yaml(value)])),
  });
}

/** The example with the field's last key renamed, everywhere the path reaches. */
function renamed(example: (typeof EXAMPLES)[string], document: 'app' | 'setup', field: string) {
  const copy = structuredClone(example);
  const parts = field.split('.');
  const rename = (node: unknown, rest: string[]) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const [head, ...tail] = rest;
    const record = node as Record<string, unknown>;
    if (tail.length === 0) {
      if (Object.hasOwn(record, head)) { record.zz_not_a_field = record[head]; delete record[head]; }
      return;
    }
    const key = head.endsWith('[]') ? head.slice(0, -2) : head;
    const child = record[key];
    if (head.endsWith('[]') && Array.isArray(child)) child.forEach((item) => rename(item, tail));
    else if (!head.endsWith('[]')) rename(child, tail);
  };
  if (document === 'app') rename(copy.manifest, parts);
  else for (const setup of Object.values(copy.setups ?? {})) rename(setup, parts);
  return copy;
}

test('every row of the table names a field of the strict schema, found where it is used', () => {
  assert.ok(FIELDS_SINCE.length >= 3);
  for (const row of FIELDS_SINCE) {
    const key = `${row.document}:${row.field}`;
    const example = EXAMPLES[key];
    assert.ok(example, `${key}: add an example document that uses the field`);
    assert.match(row.since, /^\d+\.\d+\.\d+$/, key);
    assert.ok(compareVersions(row.since, FIRST_FORMAT_VERSION) > 0, `${key}: fields of the first version need no row`);

    // The schema knows the field: an app that uses it parses strictly ...
    const parsed = parse(example, `>=${row.since}`);
    assert.ok(newerFieldsUsed(parsed).some((use) => use.field === row.field && use.document === row.document), `${key}: not found`);
    assert.deepEqual(requiresProblems(parsed), [], key);
    // ... and the same document with the key renamed is refused, so the key itself is what the schema reads.
    assert.throws(() => parse(renamed(example, row.document, row.field), `>=${row.since}`), AppFormatError, `${key}: renamed key accepted`);
  }
});

test('an app needs the highest version its fields need, and must require it', () => {
  const example = EXAMPLES['setup:steps[].http.form'];
  const parsed = parse(example);
  assert.deepEqual(youeyeVersionNeeded(parsed), { document: 'setup', field: 'steps[].http.form', since: '0.6.9', file: 'setup/install.yaml' });
  assert.match(requiresProblems(parsed).join('\n'), /setup\/install\.yaml: steps\[\]\.http\.form needs YouEye 0\.6\.9, but requires\.youeye is missing/);
  assert.match(requiresProblems(parse(example, '>=0.6.8')).join('\n'), /requires\.youeye is ">=0\.6\.8"/);
  assert.deepEqual(requiresProblems(parse(example, '>=0.6.9')), []);
  assert.deepEqual(requiresProblems(parse(example, '>=0.7.0')), []);

  const plain = parseAppSource({ manifest: yaml(appDocument({ sidecars: [{ name: 'worker', image: `ghcr.io/example/worker${PIN}`, data: ['/cache'] }] })) });
  assert.equal(youeyeVersionNeeded(plain), null);
  assert.deepEqual(requiresProblems(plain), []);
});

test('public_access is a row: stable 0.6.3 (build 0.6.3-dev.20) did not read it, 0.6.4 does', () => {
  const parsed = parse(EXAMPLES['app:public_access']);
  assert.deepEqual(youeyeVersionNeeded(parsed), { document: 'app', field: 'public_access', since: '0.6.4', file: 'youeye-app.yaml' });
  assert.match(requiresProblems(parsed).join('\n'), /youeye-app\.yaml: public_access needs YouEye 0\.6\.4, but requires\.youeye is missing/);
});

test('rows at or below the floor are not enforced: no box that old reads where the app is published', () => {
  assert.equal(OLDEST_MARKET_READER, '0.6.11');
  for (const row of FIELDS_SINCE) {
    const parsed = parse(EXAMPLES[`${row.document}:${row.field}`]);
    assert.notDeepEqual(requiresProblems(parsed), [], `${row.field}: enforced from the first format version`);
    const enforced = compareVersions(row.since, OLDEST_MARKET_READER) > 0;
    assert.equal(requiresProblems(parsed, OLDEST_MARKET_READER).length > 0, enforced, row.field);
    // At the row's own version as the floor it is not enforced; just below, it is.
    assert.deepEqual(requiresProblems(parsed, row.since), []);
  }
  const example = EXAMPLES['setup:steps[].http.form'];
  assert.deepEqual(requiresProblems(parse(example), '0.6.9'), []);
  assert.equal(requiresProblems(parse(example), '0.6.8').length, 1);
});

test('the walker reads only keys of objects, through lists', () => {
  assert.equal(hasField({ steps: [{ http: { form: {} } }] }, 'steps[].http.form'), true);
  assert.equal(hasField({ steps: [{ http: { body: 'form' } }, 'form'] }, 'steps[].http.form'), false);
  assert.equal(hasField({ steps: { http: { form: {} } } }, 'steps[].http.form'), false);
  assert.equal(hasField({ sidecars: [{ data: ['/from'] }] }, 'sidecars[].data[].from'), false);
  assert.equal(hasField({ 'x-steps': [{ http: { form: {} } }] }, 'steps[].http.form'), false);
});

test('a variable newer than the first format needs its YouEye version, like a field', async () => {
  const { VARIABLES_SINCE } = await import('../src/lib/market/app-format/since');
  const { findVariable } = await import('../src/lib/market/app-format/variables');
  assert.deepEqual(VARIABLES_SINCE, [
    { variable: 'app.network_cidr', since: '0.6.15' },
    { variable: 'exec.docker_host', since: '0.6.21' },
    { variable: 'gpu.vendor', since: '0.6.22' },
    { variable: 'gpu.render', since: '0.6.22' },
    { variable: 'gpu.on', since: '0.6.22' },
  ]);
  for (const row of VARIABLES_SINCE) assert.ok(findVariable(row.variable), row.variable);
  const example = { manifest: appDocument({ env: { ND_REVERSEPROXYWHITELIST: '${app.network_cidr}' } }) };
  assert.deepEqual(requiresProblems(parse(example), OLDEST_MARKET_READER), [
    'youeye-app.yaml: ${app.network_cidr} needs YouEye 0.6.15, but requires.youeye is missing (write requires: { youeye: ">=0.6.15" })',
  ]);
  assert.deepEqual(requiresProblems(parse(example, '>=0.6.14'), OLDEST_MARKET_READER).length, 1);
  assert.deepEqual(requiresProblems(parse(example, '>=0.6.15'), OLDEST_MARKET_READER), []);
  assert.equal(youeyeVersionNeeded(parse(example))?.since, '0.6.15');
  // In a setup file too.
  const setup = { manifest: appDocument(), setups: { 'setup/install.yaml': installSetup({ steps: [{ http: { method: 'POST', path: '/x', body: { trusted: '${app.network_cidr}' } } }] }) } };
  assert.equal(newerFieldsUsed(parse(setup)).find(use => use.field === '${app.network_cidr}')?.file, 'setup/install.yaml');
});

test('the app network variable is the lease of the app; without a lease a template that uses it fails to render', async () => {
  const { readFileSync } = await import('node:fs');
  const { createRequire } = await import('node:module');
  const vm = await import('node:vm');
  const ts = (await import('typescript')).default;
  const variables = await import('../src/lib/market/variables');
  const nodeRequire = createRequire(import.meta.url);
  const load = (lease: { cidr: string } | null) => {
    const exports: Record<string, any> = {};
    const mocks: Record<string, unknown> = {
      '@/lib/settings': { settingsService: { getAll: async () => ({ domain: 'box.test' }) } },
      '@/lib/smtp/secrets': { readSmtpPassword: async () => '' },
      '@/lib/identity/provider': { getIdentityProviderConfig: async () => ({ name: 'YouEye ID', internalUrl: 'http://id' }) },
      '@/lib/identity/issuer': { getAppInternalIdentityBase: () => '' },
      '@/lib/releases/installed-release': { installedRelease: async () => ({ version: '0.6.15' }) },
      '@/lib/incus/app-network': { getAppBridgeGatewayIP: async () => '10.76.0.1', getAppNetworkLease: async () => lease },
      './constants': { CONTAINER_DOMAIN: 'incus' },
      './engine-helpers': { getContainerName: (app: string) => `app-${app}` },
      './update-admission': { withAppLifecycle: async (_app: string, fn: () => unknown) => fn() },
      './variables': variables,
      './app-format/requires': { youeyeRequirementProblem: () => null },
    };
    vm.runInNewContext(ts.transpileModule(readFileSync('src/lib/market/platform-env.ts', 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText, { exports, console: { log() {}, warn() {}, error() {} }, process, require(name: string) {
      if (name in mocks) return mocks[name];
      if (name === 'fs' || name.startsWith('node:')) return nodeRequire(name);
      throw new Error(`Unexpected module ${name}`);
    } });
    return exports;
  };
  const manifest = { metadata: { id: 'navidrome', name: 'Navidrome' }, containers: [{ name: 'main', primary: true, port: 4533 }] };
  const config = { appId: 'navidrome', subdomain: 'music', domain: 'box.test' };
  const leased = await load({ cidr: '10.76.0.32/27' }).buildCanonicalContext(manifest, config, undefined, undefined, undefined, true);
  assert.equal(variables.resolveVariables('${app.network_cidr}', leased), '10.76.0.32/27');
  for (const ctx of [
    await load(null).buildCanonicalContext(manifest, config, undefined, undefined, undefined, true),
    await load({ cidr: '10.76.0.32/27' }).buildCanonicalContext(manifest, config),
  ]) {
    assert.equal(variables.resolveVariables('${app.url}', ctx), 'https://music.box.test', 'other variables still render');
    assert.throws(() => variables.resolveVariables('trusted: ${app.network_cidr}', ctx),
      /Unresolved variable: \$\{app\.network_cidr\}: the app network lease was not found/);
  }
  const reconfigure = readFileSync('src/lib/reconfigure/index.ts', 'utf8');
  assert.match(reconfigure, /getAppNetworkLease\(meta\.appId\)\)\.catch\(\(\) => null\);\n\s+const networkCidr = lease\?\.cidr \|\| undefined;/);
  assert.match(reconfigure, /\.\.\.\(networkCidr \? \{ network_cidr: networkCidr \} : \{\}\)/);
});
