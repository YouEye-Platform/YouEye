// "Field, since version" (src/lib/market/app-format/since.ts): every row names a field the strict
// parser knows, the walker finds it, and an app that uses it must require that YouEye version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'yaml';

import { AppFormatError, parseAppSource } from '../src/lib/market/app-format/parse';
import {
  FIELDS_SINCE, FIRST_FORMAT_VERSION, OLDEST_MARKET_READER, compareVersions, hasField, newerFieldsUsed, requiresProblems, youeyeVersionNeeded,
} from '../src/lib/market/app-format/since';
import { PIN, appDocument, appFixture } from './fixtures/app-format';
import { paperlessAuth, paperlessDrive } from './fixtures/drive-apps';
import * as appRoutes from '../src/lib/market/app-routes';

const yaml = (value: unknown) => stringify(value, { aliasDuplicateObjects: false });
const installSetup = (extra: Record<string, unknown>) => ({ schema: 'youeye.setup.v1', for: 'install', steps: [{ wait: { http: '/health' } }], ...extra });
const formStep = { http: { method: 'POST', path: '/settings', form: { 'settings-general-enabled': 'true' } } };
const timedHttp = { http: { method: 'POST', path: '/settings', timeout: 90 } };

const messageApp = (more: Record<string, unknown>) => appDocument({ opens: { files: [{ types: ['drawio'], url: '/', by: 'message', write: true,
  message: { ready: { event: 'init' }, load: { xml: '${open.text}' }, save: [{ match: { event: 'save' }, field: 'xml' }], ...more } }] } });

/** One example per row: a manifest (+ setup files) that uses the field. A new row needs a new example. */
const EXAMPLES: Record<string, { manifest: Record<string, unknown>; setups?: Record<string, Record<string, unknown>> }> = {
  'app:opens': { manifest: appDocument({ opens: { wopi: { discovery: '/hosting/discovery' } } }) },
  'app:opens.files[].message.changed': { manifest: messageApp({ changed: { event: 'dirty' } }) },
  'app:opens.files[].message.clean': { manifest: messageApp({ clean: { event: 'pristine' } }) },
  'app:data[].backup': { manifest: appDocument({ data: [{ path: '/models', backup: false }] }) },
  'app:sidecars[].data[].backup': { manifest: appDocument({
    sidecars: [{ name: 'worker', image: `ghcr.io/example/worker${PIN}`, data: [{ path: '/models', backup: false }] }],
  }) },
  'app:public_access': { manifest: appDocument({ public_access: true }) },
  'setup:steps[].http.form': { manifest: appDocument(), setups: { 'setup/install.yaml': installSetup({ steps: [formStep] }) } },
  'setup:remove[].http.form': { manifest: appDocument(), setups: { 'setup/install.yaml': installSetup({ remove: [formStep] }) } },
  'setup:steps[].http.timeout': { manifest: appDocument(), setups: { 'setup/install.yaml': installSetup({ steps: [timedHttp] }) } },
  'setup:remove[].http.timeout': { manifest: appDocument(), setups: { 'setup/install.yaml': installSetup({ remove: [timedHttp] }) } },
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
  'app:aliases': { manifest: appDocument({ aliases: ['server'], sidecars: [{ name: 'redis', image: `docker.io/valkey/valkey${PIN}` }] }) },
  'app:sidecars[].aliases': { manifest: appDocument({ sidecars: [{ name: 'redis', image: `docker.io/valkey/valkey${PIN}`, aliases: ['cache'] }] }) },
  'app:health.command': { manifest: appDocument({ health: { command: ['/usr/local/bin/check'] } }) },
  'app:sidecars[].health.command': {
    manifest: appDocument({ sidecars: [{ name: 'redis', image: `docker.io/valkey/valkey${PIN}`, health: { command: ['valkey-cli', 'ping'] } }] }),
  },
  'app:jobs': {
    manifest: appDocument({ data: ['/data'], jobs: [{ name: 'migrate', image: `docker.io/library/busybox${PIN}`, data: [{ path: '/data', from: 'main' }] }] }),
  },
  'app:routes': {
    manifest: appDocument({ routes: [{ name: 'docs', port: 8081 }] }),
  },
  'app:connects[].link': { manifest: appDocument({ connects: [{ type: 'page', name: 'Pages of other apps', link: true }] }) },
  'app:connects[].off_at_install': { manifest: appDocument({ connects: [{ app: 'sonarr', name: 'Sonarr', off_at_install: true }] }) },
  'app:notify': { manifest: appDocument({ notify: { audience: 'admins', env: { NTFY_URL: '${notify.ntfy_url}' } } }) },
  'app:connects[].many': { manifest: appDocument({ connects: [{ type: 'pvr', name: 'Video managers', many: true }] }) },
  'app:connects[].key': {
    manifest: appDocument({ connects: [{ app: 'immich', name: 'Immich', key: 'person', setup: 'setup/connect-immich.yaml' }] }),
    setups: { 'setup/connect-immich.yaml': { schema: 'youeye.setup.v1', for: 'connect:immich',
      steps: [{ http: { target: 'peer', path: '/api/users/me', headers: { 'X-Api-Key': '${peer.api_key}' } } }] } },
  },
  'app:provides[].page': { manifest: appDocument({ provides: [{ type: 'page', page: { title: 'Demo', icon: 'mdi:zigbee' } }] }) },
  'app:provides[].type=page': { manifest: appDocument({ provides: [{ type: 'page' }] }) },
  'app:provides[].type=ai-models': { manifest: appDocument({ provides: [{ type: 'ai-models', port: 11434 }] }) },
  'setup:for=connect-type:*': {
    manifest: appDocument({ connects: [{ type: 'pvr', name: 'Video managers', setup: 'setup/connect-pvr.yaml' }] }),
    setups: { 'setup/connect-pvr.yaml': { schema: 'youeye.setup.v1', for: 'connect-type:pvr', steps: [{ exec: { run: ['register', '${peer.id}'] } }] } },
  },
  'app:platform': { manifest: appDocument({ platform: 'native' }) },
  'app:image_file': {
    manifest: appDocument({ image_file: { url: 'https://github.com/YouEye-Platform/Notes/releases/download/v0.8.0/image.tar', sha256: 'b'.repeat(64), size: 1000 } }),
  },
  'app:sso.public_issuer': {
    manifest: appDocument({ sso: { callback: '/oidc/callback', public_issuer: true, env: { OIDC_ISSUER: '${sso.issuer}' } } }),
  },
  'app:gate_bypass': {
    manifest: appDocument({ gate_bypass: [{ paths: ['/api/*'], methods: ['GET'], why: 'The app checks its own API key.' }],
      env: { AUTH_OFF: '${access.youeye_sign_in}' } }),
  },
  'app:gate_bypass[].paths[]=*{int}*': {
    manifest: appDocument({ gate_bypass: [{ paths: ['/api/v1/*', '/{int}/api'], methods: ['GET'], why: 'The app checks its own API key.' }],
      env: { AUTH_OFF: '${access.youeye_sign_in}' } }),
  },
  'app:sidecars[].shared': {
    manifest: appDocument({ sidecars: [{ name: 'kavita', image: `ghcr.io/example/kavita${PIN}`, shared: { media: '/books' } }] }),
  },
  'app:folders': {
    manifest: appDocument({ folders: { movies: '/movies', downloads: { path: '/downloads', write: true } } }),
  },
  'app:sidecars[].folders': {
    manifest: appDocument({ sidecars: [{ name: 'reader', image: `ghcr.io/example/reader${PIN}`, folders: { books: '/books' } }] }),
  },
  'app:remote_access': {
    manifest: appDocument({ port: undefined, health: { command: ['tailscale', 'status'] }, internet: true,
      remote_access: { network: 'Tailscale', routes: 'advertised' } }),
  },
  'app:credentials[].id': {
    manifest: appDocument({ credentials: [{ label: 'Dashboard', username: 'admin', password: 'admin_password', id: 'signin' }],
      env: { DASHBOARD_USER: '${credential.signin.username}' } }),
  },
  'app:credentials[].choose': {
    manifest: appDocument({ credentials: [{ label: 'Dashboard', username: 'admin', password: 'admin_password', id: 'signin',
      choose: { password: true, change: 'restart' } }], env: { DASHBOARD_PASSWORD: '${secret.admin_password}' } }),
  },
  'app:api.auth[].hint': { manifest: appDocument({ api: { auth: [{ id: 'own', principal: 'user', scheme: 'bearer', provision: 'manual',
    hint: 'Open Account settings, then API keys.' }] } }) },
  'app:api.auth[].check': { manifest: appDocument({ api: { auth: [{ id: 'own', principal: 'user', scheme: 'bearer', provision: 'manual',
    check: '/api/users/me' }] } }) },
  'app:api.tools': { manifest: appDocument({ api: { auth: [{ id: 'own', principal: 'user', scheme: 'token', provision: 'manual' }],
    tools: [{ name: 'list_albums', description: 'The person\'s albums.', access: 'read', method: 'GET', path: '/api/albums' }] } }) },
  'app:api.mcp': { manifest: appDocument({ api: { auth: [{ id: 'own', principal: 'user', scheme: 'bearer', provision: 'manual' }],
    mcp: { path: '/mcp' } } }) },
  'app:drive': { manifest: appDocument({ api: { auth: [{ ...paperlessAuth, provision: 'manual' }] },
    drive: { ...paperlessDrive, tree: [paperlessDrive.tree[0]] } }) },
  'setup:steps[].keep': {
    manifest: appDocument({ secrets: { api_key: null } }),
    setups: { 'setup/install.yaml': installSetup({ steps: [{ http: { method: 'POST', path: '/api/keys', save: { made: 'secret' } } },
      { keep: { into: 'secret', name: 'api_key', value: '${vars.made}' } }] }) },
  },
  'setup:steps[].exec.save': {
    manifest: appDocument(),
    setups: { 'setup/install.yaml': installSetup({ steps: [{ exec: { run: ['make-key'], save: { made: '$' } } }] }) },
  },
  'setup:remove[].exec.save': {
    manifest: appDocument(),
    setups: { 'setup/install.yaml': installSetup({ remove: [{ exec: { run: ['list-keys'], save: { keys: 'items' } } }] }) },
  },
  'setup:for=api-user': {
    manifest: appDocument({ api: { auth: [{ id: 'own', principal: 'user', scheme: 'header:X-Api-Key', provision: 'setup' }] } }),
    setups: { 'setup/api-user.yaml': { schema: 'youeye.setup.v1', for: 'api-user',
      steps: [{ http: { method: 'POST', path: '/api/keys', body: { user: '${person.email}' }, save: { made: 'secret' } } },
        { keep: { into: 'vault', name: 'key', value: '${vars.made}' } }] } },
  },
  'app:source.package': {
    manifest: appDocument({ image: undefined, source: { node: '24', package: {
      url: 'https://github.com/YouEye-Platform/Notes/releases/download/v0.6.4/standalone.tar', sha256: 'b'.repeat(64), size: 1000,
    } } }),
  },
};

/** A row's key in EXAMPLES: a value row (`value`) names its value too. */
const rowKey = (row: { document: string; field: string; value?: string }) => `${row.document}:${row.field}${row.value ? `=${row.value}` : ''}`;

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
      const last = head.endsWith('[]') ? head.slice(0, -2) : head;
      if (Object.hasOwn(record, last)) { record.zz_not_a_field = record[last]; delete record[last]; }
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
    const key = rowKey(row);
    const example = EXAMPLES[key];
    assert.ok(example, `${key}: add an example document that uses the field`);
    assert.match(row.since, /^\d+\.\d+\.\d+$/, key);
    assert.ok(compareVersions(row.since, FIRST_FORMAT_VERSION) > 0, `${key}: fields of the first version need no row`);

    // The schema knows the field: an app that uses it parses strictly ...
    const parsed = parse(example, `>=${row.since}`);
    assert.ok(newerFieldsUsed(parsed).some((use) => use.field === row.field && use.document === row.document && use.value === row.value), `${key}: not found`);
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

test('an HTTP timeout in setup or removal requires YouEye 0.11.0 in the Market', () => {
  for (const steps of ['steps', 'remove']) {
    const field = `${steps}[].http.timeout`;
    const example = EXAMPLES[`setup:${field}`];
    const needs = `setup/install.yaml: ${field} needs YouEye 0.11.0`;
    const requirement = '(write requires: { youeye: ">=0.11.0" })';
    assert.deepEqual(requiresProblems(parse(example), OLDEST_MARKET_READER), [
      `${needs}, but requires.youeye is missing ${requirement}`,
    ]);
    assert.deepEqual(requiresProblems(parse(example, '>=0.10.0'), OLDEST_MARKET_READER), [
      `${needs}, but requires.youeye is ">=0.10.0" ${requirement}`,
    ]);
    assert.deepEqual(requiresProblems(parse(example, '>=0.11.0'), OLDEST_MARKET_READER), []);
  }
});

test('a connection offered switched off requires YouEye 0.14.0: builds called 0.13.0 refuse the field', () => {
  const example = EXAMPLES['app:connects[].off_at_install'];
  assert.deepEqual(requiresProblems(parse(example), OLDEST_MARKET_READER), [
    'youeye-app.yaml: connects[].off_at_install needs YouEye 0.14.0, but requires.youeye is missing (write requires: { youeye: ">=0.14.0" })',
  ]);
  assert.equal(requiresProblems(parse(example, '>=0.13.0'), OLDEST_MARKET_READER).length, 1);
  assert.deepEqual(requiresProblems(parse(example, '>=0.14.0'), OLDEST_MARKET_READER), []);
});

test('notifications into YouEye require 0.14.0', () => {
  const example = EXAMPLES['app:notify'];
  assert.deepEqual(requiresProblems(parse(example), OLDEST_MARKET_READER), [
    'youeye-app.yaml: notify needs YouEye 0.14.0, but requires.youeye is missing (write requires: { youeye: ">=0.14.0" })',
  ]);
  assert.equal(requiresProblems(parse(example, '>=0.13.0'), OLDEST_MARKET_READER).length, 1);
  assert.deepEqual(requiresProblems(parse(example, '>=0.14.0'), OLDEST_MARKET_READER), []);
});

test('rows at or below the floor are not enforced: no box that old reads where the app is published', () => {
  assert.equal(OLDEST_MARKET_READER, '0.6.11');
  for (const row of FIELDS_SINCE) {
    const parsed = parse(EXAMPLES[rowKey(row)]);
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

test('an app that serves AI models must require the YouEye that reads ai-models', () => {
  const app = (requires?: string) => parseAppSource({ manifest: yaml({ ...appDocument({ provides: [{ type: 'mqtt', port: 1883 }, { type: 'ai-models', port: 11434 }] }),
    ...(requires ? { requires: { youeye: requires } } : {}) }), setups: {} });
  assert.match(requiresProblems(app()).join('\n'), /provides\[\]\.type: ai-models needs YouEye 0\.10\.0, but requires\.youeye is missing/);
  assert.match(requiresProblems(app('>=0.9.0')).join('\n'), /needs YouEye 0\.10\.0/);
  assert.deepEqual(requiresProblems(app('>=0.10.0')), []);
});

test('a value row counts only that value of a field older boxes read', () => {
  assert.equal(hasField({ provides: [{ type: 'mqtt' }, { type: 'page' }] }, 'provides[].type', 'page'), true);
  assert.equal(hasField({ provides: [{ type: 'mqtt' }, { type: 'pages' }] }, 'provides[].type', 'page'), false);
  assert.equal(hasField({ for: 'connect-type:pvr' }, 'for', 'connect-type:*'), true);
  assert.equal(hasField({ for: 'connect:sonarr' }, 'for', 'connect-type:*'), false);
  assert.equal(hasField({ for: { x: 'connect-type:pvr' } }, 'for', 'connect-type:*'), false);
  // An app that provides another type, or a connect file for an app, needs nothing new.
  const mqtt = parseAppSource({ manifest: yaml(appDocument({ provides: [{ type: 'mqtt', port: 1883 }] })) });
  assert.deepEqual(requiresProblems(mqtt), []);
  const byApp = parseAppSource({
    manifest: yaml(appDocument({ connects: [{ app: 'sonarr', name: 'Sonarr', setup: 'setup/connect-sonarr.yaml' }] })),
    setups: { 'setup/connect-sonarr.yaml': yaml({ schema: 'youeye.setup.v1', for: 'connect:sonarr', steps: [{ exec: { run: ['true'] } }] }) },
  });
  assert.deepEqual(requiresProblems(byApp), []);
  // A connect file for a type entry needs 0.6.24: an older box refuses a setup file on a type entry.
  const byType = parse(EXAMPLES['setup:for=connect-type:*']);
  assert.deepEqual(requiresProblems(byType, OLDEST_MARKET_READER), [
    'setup/connect-pvr.yaml: for: connect-type:* needs YouEye 0.6.24, but requires.youeye is missing (write requires: { youeye: ">=0.6.24" })',
  ]);
  assert.deepEqual(requiresProblems(parse(EXAMPLES['setup:for=connect-type:*'], '>=0.6.24'), OLDEST_MARKET_READER), []);
  // A bypass path with {int} needs 0.10.0 (an older box refuses the path); a list without one needs only gate_bypass's.
  assert.equal(hasField({ gate_bypass: [{ paths: ['/api/*', '/{int}/download'] }] }, 'gate_bypass[].paths[]', '*{int}*'), true);
  assert.equal(hasField({ gate_bypass: [{ paths: ['/api/*', '/1/download'] }] }, 'gate_bypass[].paths[]', '*{int}*'), false);
  assert.deepEqual(requiresProblems(parse(EXAMPLES['app:gate_bypass'], '>=0.9.0'), OLDEST_MARKET_READER), []);
  assert.deepEqual(requiresProblems(parse(EXAMPLES['app:gate_bypass[].paths[]=*{int}*'], '>=0.9.0'), OLDEST_MARKET_READER), [
    'youeye-app.yaml: gate_bypass[].paths[]: *{int}* needs YouEye 0.10.0, but requires.youeye is ">=0.9.0" (write requires: { youeye: ">=0.10.0" })',
  ]);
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
    { variable: 'peer.name', since: '0.6.24' },
    { variable: 'peer.public_url', since: '0.6.24' },
    { variable: 'peer.page.title', since: '0.6.24' },
    { variable: 'peer.page.icon', since: '0.6.24' },
    { variable: 'peer.page.audience', since: '0.6.24' },
    { variable: 'access.youeye_sign_in', since: '0.9.0' },
    { variable: 'platform.lan_address', since: '0.10.0' },
    { variable: 'platform.lan_cidr', since: '0.10.0' },
    { variable: 'remote_access.routes', since: '0.10.0' },
    { variable: 'remote_access.exit_node', since: '0.10.0' },
    { variable: 'person.sub', since: '0.11.0' },
    { variable: 'person.username', since: '0.11.0' },
    { variable: 'person.email', since: '0.11.0' },
    { variable: 'person.name', since: '0.11.0' },
    { variable: 'opens.wopi_host', since: '0.11.0' },
    { variable: 'ai.image_model', since: '0.14.0' },
    { variable: 'ai.video_model', since: '0.14.0' },
    { variable: 'ai.stt_model', since: '0.14.0' },
    { variable: 'ai.tts_model', since: '0.14.0' },
    { variable: 'ai.tts_voice', since: '0.14.0' },
    { variable: 'ai.embedding_model', since: '0.14.0' },
    { variable: 'ai.rerank_model', since: '0.14.0' },
    { variable: 'ai.decision_model', since: '0.14.0' },
    { variable: 'item', since: '0.14.0' },
    { variable: 'app.proxy_address', since: '0.14.0' },
  ]);
  for (const row of VARIABLES_SINCE) assert.ok(findVariable(row.variable), row.variable);
  const example = { manifest: appDocument({ env: { ND_REVERSEPROXYWHITELIST: '${app.network_cidr}' } }) };
  assert.deepEqual(requiresProblems(parse(example), OLDEST_MARKET_READER), [
    'youeye-app.yaml: ${app.network_cidr} needs YouEye 0.6.15, but requires.youeye is missing (write requires: { youeye: ">=0.6.15" })',
  ]);
  assert.deepEqual(requiresProblems(parse(example, '>=0.6.14'), OLDEST_MARKET_READER).length, 1);
  assert.deepEqual(requiresProblems(parse(example, '>=0.6.15'), OLDEST_MARKET_READER), []);
  assert.equal(youeyeVersionNeeded(parse(example))?.since, '0.6.15');
  const proxy = { manifest: appDocument({ env: { TRUSTED_PROXY: '${app.proxy_address}' } }) };
  assert.deepEqual(requiresProblems(parse(proxy, '>=0.13.0'), OLDEST_MARKET_READER), [
    'youeye-app.yaml: ${app.proxy_address} needs YouEye 0.14.0, but requires.youeye is ">=0.13.0" (write requires: { youeye: ">=0.14.0" })',
  ]);
  assert.deepEqual(requiresProblems(parse(proxy, '>=0.14.0'), OLDEST_MARKET_READER), []);
  // In a setup file too.
  const setup = { manifest: appDocument(), setups: { 'setup/install.yaml': installSetup({ steps: [{ http: { method: 'POST', path: '/x', body: { trusted: '${app.network_cidr}' } } }] }) } };
  assert.equal(newerFieldsUsed(parse(setup)).find(use => use.field === '${app.network_cidr}')?.file, 'setup/install.yaml');
});

test('each AI job value is read from an app, and an app that names one without its YouEye version is refused', async () => {
  const { VARIABLES_SINCE } = await import('../src/lib/market/app-format/since');
  const jobs = VARIABLES_SINCE.filter((row) => row.variable.startsWith('ai.'));
  assert.equal(jobs.length, 8);
  for (const { variable, since } of jobs) {
    for (const app of [
      { ai: { env: { OPENAI_API_KEY: '${ai.api_key}', JOB: `\${${variable}}` } } },
      { ai: { env: { OPENAI_API_KEY: '${ai.api_key}' } }, sidecars: [{ name: 'worker', image: `ghcr.io/example/worker@sha256:${'a'.repeat(64)}`, env: { JOB: `\${${variable}}` } }] },
    ]) {
      const example = { manifest: appDocument(app) };
      assert.deepEqual(requiresProblems(parse(example), OLDEST_MARKET_READER), [
        `youeye-app.yaml: \${${variable}} needs YouEye ${since}, but requires.youeye is missing (write requires: { youeye: ">=${since}" })`,
      ]);
      assert.deepEqual(requiresProblems(parse(example, `>=${since}`), OLDEST_MARKET_READER), [], variable);
    }
  }
});

test('the app network variable is the lease of the app; without a lease a template that uses it fails to render', async () => {
  const { readFileSync } = await import('node:fs');
  const { createRequire } = await import('node:module');
  const vm = await import('node:vm');
  const ts = (await import('typescript')).default;
  const variables = await import('../src/lib/market/variables');
  const aiJobs = await import('../src/lib/market/ai-jobs');
  const registry = await import('../src/lib/market/app-format/variables');
  const nodeRequire = createRequire(import.meta.url);
  const load = (lease: { cidr: string } | null) => {
    const exports = {} as Pick<typeof import('../src/lib/market/platform-env'), 'buildCanonicalContext'>;
    const mocks: Record<string, unknown> = {
      '@/lib/settings': { settingsService: { getAll: async () => ({ domain: 'box.test' }) } },
      '@/lib/smtp/secrets': { readSmtpPassword: async () => '' },
      '@/lib/identity/provider': { getIdentityProviderConfig: async () => ({ name: 'YouEye ID', internalUrl: 'http://id' }) },
      '@/lib/identity/issuer': { getAppInternalIdentityBase: () => '' },
      '@/lib/releases/installed-release': { installedRelease: async () => ({ version: '0.6.15' }) },
      '@/lib/updates/auto-settings': { readPlatformTimezone: async () => 'UTC', timezoneWriteCount: () => 0 },
      '@/lib/incus/app-network': { getAppBridgeGatewayIP: async () => '10.76.0.1', recordedAppNetwork: async () => lease },
      './constants': { CONTAINER_DOMAIN: 'incus' },
      './engine-helpers': { getContainerName: (app: string) => `app-${app}` },
      './update-admission': { withAppLifecycle: async (_app: string, fn: () => unknown) => fn() },
      './variables': variables,
      './ai-jobs': aiJobs,
      './app-format/variables': registry,
      './app-format/requires': { youeyeRequirementProblem: () => null },
      './app-routes': appRoutes,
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
  const manifest = appFixture({ id: 'navidrome', name: 'Navidrome', port: 4533 });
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
  // A rename renders through the same context as the install, with the app's own network (`renameRender`).
  const reconfigure = readFileSync('src/lib/reconfigure/index.ts', 'utf8');
  assert.match(reconfigure, /await buildCanonicalContext\(manifest,[\s\S]{0,200}sso, dbPassword, appToken, meta\.usePerAppBridge === true\)/);
  assert.match(readFileSync('src/lib/market/app-inputs-settings.ts', 'utf8'),
    /buildCanonicalContext\(manifest, \{ appId: meta\.appId, subdomain: meta\.subdomain, domain: meta\.domain,[\s\S]{0,120}sso, dbPassword, undefined, meta\.usePerAppBridge === true\)/);
});
