import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';

import {
  AppFormatError, parseApp, parseAppSource, parseBundle, parseCatalog, parseSetup, setupFileNames,
} from '../src/lib/market/app-format/parse';
import { loadApp, loadFrozenApp, quoteArgv } from '../src/lib/market/app-format/compile';
import { manifestDigest } from '../src/lib/market/app-format/digest';
import { readYAML } from '../src/lib/market/app-format/parse';
import { youeyeRequirementProblem } from '../src/lib/market/app-format/requires';
import { APP_VARIABLES, checkVariable } from '../src/lib/market/app-format/variables';
import { resolvePath, resolveVariables, hasVariables } from '../src/lib/market/variables';
import { catalogFromFiles } from '../src/lib/market/app-format/catalog-files';
import { parseFrozenAppManifest } from '../src/lib/market/frozen-manifest';
import { checkInputValue, readInputValues, resolveInputHelp } from '../src/lib/market/app-format/inputs';
import { PIN, appDocument, appFixture, appYAML } from './fixtures/app-format';

const root = process.env.CONTROL_PANEL_ROOT ?? path.resolve(__dirname, '..');

function rejects(run: () => unknown, pattern: RegExp): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof AppFormatError, `expected AppFormatError, got ${String(error)}`);
    assert.match(error.message, pattern);
    return true;
  });
}

const sso = { callback: '/login', env: { OIDC_CLIENT_ID: '${sso.client_id}' } };
const setup = (changes: Record<string, unknown> = {}) => stringify({
  schema: 'youeye.setup.v1', for: 'sso', steps: [{ wait: { http: '/health' } }], ...changes,
});

// ─── Schema ───────────────────────────────────────────────

test('a minimal app parses and compiles into the internal model', () => {
  const manifest = appFixture({ data: ['/app/data', { path: '/config', kind: 'config' }], internet: true });
  assert.equal(manifest.metadata.id, 'demo');
  assert.equal(manifest.integration, 'basic');
  assert.equal(manifest.containers.length, 1);
  const [main] = manifest.containers;
  assert.equal(main.name, 'main');
  assert.equal(main.type, 'oci');
  assert.equal(main.network, 'internet');
  assert.deepEqual(main.volumes.map((volume) => [volume.name, volume.container, volume.type]),
    [['data', '/app/data', 'data'], ['config', '/config', 'config']]);
  assert.deepEqual(main.healthCheck, { type: 'http', path: '/health', timeout: 120_000, retries: 3, startPeriod: 0, autoRestart: true });
  assert.equal(manifest.frozen?.schema, 'youeye.frozen-app.v1');
});

test('lan_access and default_access compile into the model; an old manifest gets neither', () => {
  const asks = appFixture({ lan_access: { reason: 'Reads films from your NAS' }, default_access: 'owner' });
  assert.deepEqual(asks.lanAccess, { reason: 'Reads films from your NAS' });
  assert.equal(asks.defaultAccess, 'owner');
  const old = appFixture({ internet: true });
  assert.equal(old.lanAccess, undefined);
  assert.equal(old.defaultAccess, undefined);
  assert.equal('lanAccess' in old || 'defaultAccess' in old, false);
  rejects(() => appFixture({ lan_access: {} }), /lan_access/);
  rejects(() => appFixture({ lan_access: { reason: 'x', extra: 1 } }), /lan_access/);
  rejects(() => appFixture({ default_access: 'everyone' }), /default_access/);
});

test('manual_update compiles into the model; an old manifest gets none', () => {
  const held = appFixture({ manual_update: { before: '2.0.0', reason: 'Move the uploads folder by hand first' } });
  assert.deepEqual(held.manualUpdate, { before: '2.0.0', reason: 'Move the uploads folder by hand first' });
  const old = appFixture({ internet: true });
  assert.equal('manualUpdate' in old, false);
  rejects(() => appFixture({ manual_update: { reason: 'x' } }), /manual_update/);
  rejects(() => appFixture({ manual_update: { before: '2.0.0' } }), /manual_update/);
  rejects(() => appFixture({ manual_update: { before: '2.0.0', reason: 'x', extra: 1 } }), /manual_update/);
  rejects(() => appFixture({ manual_update: { before: 'not a version!', reason: 'x' } }), /manual_update/);
});

test('an unknown field is refused, at the top level and nested', () => {
  rejects(() => parseApp(appYAML({ bogus: 1 })), /bogus: unknown field "bogus"/);
  rejects(() => parseApp(appYAML({ sso: { ...sso, callback_path: '/x' } })), /sso\.callback_path: unknown field/);
});

test('x- keys are kept and never read', () => {
  const app = parseApp(appYAML({ 'x-notes': { owner: 'me' }, sso: { ...sso, 'x-hint': 1 } }));
  assert.deepEqual((app as Record<string, unknown>)['x-notes'], { owner: 'me' });
  assert.equal((app.sso as Record<string, unknown>)['x-hint'], 1);
});

test('ids follow ^[a-z][a-z0-9-]{0,31}$', () => {
  rejects(() => parseApp(appYAML({ id: '1demo' })), /id must be/);
  rejects(() => parseApp(appYAML({ id: 'a'.repeat(33) })), /id must be/);
  rejects(() => parseApp(appYAML({ id: 'Demo' })), /id must be/);
});

test('an image that is not pinned by digest is refused (tests may allow tags explicitly)', () => {
  rejects(() => parseApp(appYAML({ image: 'ghcr.io/example/demo:latest' })), /image: image must be pinned by digest/);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'redis', image: 'redis:7' }] })), /sidecars\[0\]\.image: image must be pinned/);
  assert.equal(parseApp(appYAML({ image: 'ghcr.io/example/demo:latest' }), { allowUnpinned: true }).image, 'ghcr.io/example/demo:latest');
});

test('native apps take source.node from {22, 24}; there is no app_dir', () => {
  const native = appDocument({ image: undefined, source: { node: '24' } });
  const manifest = loadApp({ manifest: stringify(native) });
  assert.equal(manifest.integration, 'native');
  assert.deepEqual(manifest.containers[0].source, { node: '24' });
  assert.equal(manifest.containers[0].type, 'lxd');
  rejects(() => parseApp(stringify({ ...native, source: { node: '20' } })), /source\.node/);
  rejects(() => parseApp(stringify({ ...native, source: { node: '24.x' } })), /source\.node/);
  rejects(() => parseApp(stringify({ ...native, source: { node: '24', app_dir: '../../etc' } })), /unknown field "app_dir"/);
  rejects(() => parseApp(stringify({ ...native, image: `x/y${PIN}` })), /exactly one of image .* or source/);
});

test('a native app names its package with source.package; a manifest from a market must', () => {
  const pkg = { url: 'https://github.com/YouEye-Platform/Notes/releases/download/v0.6.4/standalone.tar', sha256: 'a'.repeat(64), size: 123456 };
  const native = appDocument({ image: undefined, source: { node: '24', package: pkg } });
  const manifest = loadApp({ manifest: stringify(native) }, { market: true });
  assert.deepEqual(manifest.containers[0].source, { node: '24', package: pkg, artifactSHA256: pkg.sha256 });
  // An app repository's own manifest (no package) still parses; from a market it is refused.
  const bare = stringify(appDocument({ image: undefined, source: { node: '24' } }));
  assert.equal(parseApp(bare).source?.package, undefined);
  rejects(() => parseApp(bare, { market: true }), /source\.package: a native app from a market names its package/);
  // A frozen copy from before the package existed still loads.
  assert.equal(loadFrozenApp({ manifest: bare, setups: {} }).integration, 'native');
  const withPackage = (changes: Record<string, unknown>) => stringify(appDocument({ image: undefined, source: { node: '24', package: { ...pkg, ...changes } } }));
  rejects(() => parseApp(withPackage({ url: 'http://example.org/standalone.tar' })), /package url must be an exact https/);
  rejects(() => parseApp(withPackage({ url: 'https://example.org/standalone.tar?token=1' })), /package url/);
  rejects(() => parseApp(withPackage({ url: 'https://user:pw@example.org/standalone.tar' })), /package url/);
  rejects(() => parseApp(withPackage({ url: 'https://example.org/standalone.tar#x' })), /package url/);
  rejects(() => parseApp(withPackage({ url: 'https://example.org' })), /package url/);
  rejects(() => parseApp(withPackage({ url: 'https://EXAMPLE.org/a/../standalone.tar' })), /package url/);
  rejects(() => parseApp(withPackage({ sha256: 'A'.repeat(64) })), /package sha256 must be 64 lowercase hex/);
  rejects(() => parseApp(withPackage({ sha256: 'a'.repeat(63) })), /package sha256/);
  rejects(() => parseApp(withPackage({ size: 0 })), /source\.package\.size/);
  rejects(() => parseApp(withPackage({ size: 1024 * 1024 * 1024 + 1 })), /package size must be at most 1 GiB/);
  rejects(() => parseApp(withPackage({ size: 1.5 })), /source\.package\.size/);
  rejects(() => parseApp(withPackage({ mirror: 'https://x.org/a.tar' })), /unknown field "mirror"/);
  // A container app has no source and no package.
  rejects(() => parseApp(stringify({ ...appDocument(), source: { node: '24', package: pkg } })), /exactly one of image .* or source/);
});

test('secret names are [a-z0-9_]{1,40}', () => {
  rejects(() => parseApp(appYAML({ secrets: { '../escape': {} } })), /secrets\.\.\.\/escape: Invalid key/);
  rejects(() => parseApp(appYAML({ env: { X: '${secret.Bad-Name}' } })), /unknown variable/);
  assert.ok(parseApp(appYAML({ secrets: { admin_password: { length: 24 } } })));
});

test('container names: [a-z0-9-]{1,30}, main is reserved for the app', () => {
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'main', image: `redis${PIN}` }] })), /reserved for the app/);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'Redis', image: `redis${PIN}` }] })), /container name/);
  rejects(() => parseApp(appYAML({ files: [{ path: '/x/y', container: 'db', template: '' }] })), /unknown container "db"/);
});

test('file paths are absolute and never contain ".."', () => {
  rejects(() => parseApp(appYAML({ files: [{ path: 'relative/file', template: '' }] })), /absolute path/);
  rejects(() => parseApp(appYAML({ files: [{ path: '/config/../etc/passwd', template: '' }] })), /absolute path/);
  rejects(() => parseApp(appYAML({ data: ['/data/../../host'] })), /absolute path/);
});

// ─── Setup files ──────────────────────────────────────────

test('setup http paths must be relative paths on the app itself', () => {
  for (const bad of ['http://169.254.169.254/latest', '//evil.example/x', 'api/x', '/api/../admin', '/a//b', '/x/%2e%2e/y']) {
    rejects(() => parseSetup(setup({ steps: [{ http: { method: 'GET', path: bad } }] })), /path on the app itself/);
  }
  assert.ok(parseSetup(setup({ steps: [{ http: { method: 'DELETE', path: '/api/v3/client/${item.id}', for_each: { path: '/api/v3/client' } } }] })));
});

test('setup HTTP timeouts are whole seconds up to the file limit', () => {
  const withTimeout = (timeout: unknown) => setup({ steps: [{ http: { method: 'POST', path: '/signup', timeout } }] });
  assert.deepEqual(parseSetup(withTimeout(90)).steps, [{ http: { method: 'POST', path: '/signup', timeout: 90 } }]);
  assert.doesNotThrow(() => parseSetup(withTimeout(1200)));
  for (const invalid of [0, -1, 0.5, '90', 1201]) {
    rejects(() => parseSetup(withTimeout(invalid)), /http\.timeout/);
  }
});

test('form: is a field map, exclusive with body; a text body may not interpolate (frozen copies still load)', () => {
  assert.ok(parseSetup(setup({ steps: [{ http: { method: 'POST', path: '/settings', form: { apikey: '${secret.admin_password}' } } }] })));
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'POST', path: '/s', form: { a: 'b' }, body: { a: 1 } } }] })), /form or body/);
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'POST', path: '/s', form: { a: 1 } } }] })), /form\.a/);
  const text = setup({ steps: [{ http: { method: 'POST', path: '/s', body: 'key=${secret.admin_password}' } }] });
  rejects(() => parseSetup(text), /text body must not use/);
  assert.ok(parseSetup(text, { lenient: true }));
  assert.ok(parseSetup(setup({ steps: [{ http: { method: 'POST', path: '/s', body: 'static=1' } }] })));
});

test('exec runs argv only and file steps write absolute paths', () => {
  rejects(() => parseSetup(setup({ steps: [{ exec: { run: 'rm -rf /' } }] })), /steps\.0\.exec\.run/);
  rejects(() => parseSetup(setup({ steps: [{ exec: { run: [] } }] })), /exec\.run/);
  rejects(() => parseSetup(setup({ steps: [{ file: { path: '../x', text: '' } }] })), /absolute path/);
  rejects(() => parseSetup(setup({ steps: [{ file: { path: '/x', text: 'a', json: {} } }] })), /exactly one of json, yaml, ini or text/);
  rejects(() => parseSetup(setup({ steps: [{ wait: { http: '/' }, exec: { run: ['ls'] } }] })), /exactly one of/);
  rejects(() => parseSetup(setup({ for: 'everything' })), /for is sso/);
  rejects(() => parseSetup(setup({ for: 'ai' })), /for is sso, install, url-change, gpu, api-user, notify, notify-user, connect:<app> or connect-type:<type>/);
});

test('set and save keys never reach the prototype chain', () => {
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'PUT', path: '/c', body_from: 'cfg', set: { 'a.__proto__.b': 1 } } }] })), /__proto__/);
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'PUT', path: '/c', body_from: 'cfg', set: { 'constructor.prototype': 1 } } }] })), /__proto__|constructor/);
});

test('__proto__, constructor and prototype keys are refused in strict and lenient mode', () => {
  const text = `${appYAML()}__proto__:\n  polluted: true\n`;
  rejects(() => parseApp(text), /key "__proto__" is not allowed/);
  rejects(() => parseApp(text, { lenient: true }), /key "__proto__" is not allowed/);
  rejects(() => parseApp(appYAML({ env: { constructor: 'x' } }), { lenient: true }), /key "constructor" is not allowed/);
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'POST', path: '/x', body: { prototype: { a: 1 } } } }] })), /key "prototype"/);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('inherited Object property names are unknown keys at every level', () => {
  for (const key of ['toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf']) {
    rejects(() => parseApp(`${appYAML()}${key}: x\n`), new RegExp(`unknown field "${key}"`));
    rejects(() => parseApp(appYAML({ listing: { description: 'Demo', [key]: 'x' } })), new RegExp(`unknown field "${key}"`));
    rejects(() => parseApp(appYAML({ sso: { ...sso, [key]: 'x' } })), new RegExp(`unknown field "${key}"`));
    rejects(() => parseApp(appYAML({ sidecars: [{ name: 'redis', image: `redis${PIN}`, [key]: 1 }] })), new RegExp(`unknown field "${key}"`));
    rejects(() => parseApp(appYAML({ secrets: { api_key: { kind: 'key', [key]: 1 } } })), new RegExp(`unknown field "${key}"`));
    rejects(() => parseSetup(setup({ [key]: 'x' })), new RegExp(`unknown field "${key}"`));
    rejects(() => parseSetup(setup({ steps: [{ [key]: { path: '/x' } }] })), /a step has exactly one of/);
    rejects(() => parseSetup(setup({ steps: [{ http: { path: '/x', [key]: 1 } }] })), new RegExp(`unknown field "${key}"`));
    rejects(() => parseSetup(setup({ steps: [{ http: { path: '/x', if: { empty: 'a', [key]: 'b' } } }] })), new RegExp(`unknown field "${key}"`));
  }
});

test('api_key names a secret the manifest declares or uses; file/regex is gone', () => {
  assert.equal(parseApp(appYAML({ secrets: { api_key: { kind: 'key' } }, api_key: { secret: 'api_key' } })).api_key?.secret, 'api_key');
  assert.ok(parseApp(appYAML({ env: { PW: '${secret.admin_password}' }, api_key: { secret: 'admin_password' } })));
  assert.ok(parseApp(appYAML({ credentials: [{ label: 'Admin', username: 'admin', password: 'admin_pw' }], api_key: { secret: 'admin_pw' } })));
  rejects(() => parseApp(appYAML({ api_key: { secret: 'api_key' } })), /api_key\.secret: "api_key" is not a secret of this app/);
  rejects(() => parseApp(appYAML({ api_key: { file: '/config/config.xml', regex: '<ApiKey>([^<]+)</ApiKey>' } })), /api_key\.secret: Invalid input/);
  rejects(() => parseApp(appYAML({ secrets: { api_key: null }, api_key: { secret: '../x' } })), /secret name/);
});

test('YAML aliases, duplicate keys and documents over 1 MiB are refused', () => {
  rejects(() => parseApp(`${appYAML()}env: &e { A: "1" }\nsmtp: { env: *e }\n`), /alias/i);
  rejects(() => parseApp(`${appYAML()}port: 9090\n`), /unique|duplicate/i);
  rejects(() => parseApp(`${appYAML()}x-pad: "${'a'.repeat(1024 * 1024)}"\n`), /larger than 1 MiB/);
});

// ─── Variables ────────────────────────────────────────────

test('a variable of an undeclared feature is refused', () => {
  rejects(() => parseApp(appYAML({ env: { CLIENT: '${sso.client_id}' } })), /needs `sso:`/);
  rejects(() => parseApp(appYAML({ env: { DB: '${database.url}' } })), /needs `database:`/);
  rejects(() => parseApp(appYAML({ env: { MAIL: '${smtp.host}' } })), /needs `smtp:`/);
  rejects(() => parseApp(appYAML({ env: { KEY: '${ai.api_key}' } })), /needs `ai:`/);
  rejects(() => parseApp(appYAML({ env: { R: '${sidecar.redis.host}' } })), /sidecar the app does not declare/);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'redis', image: `redis${PIN}` }], env: { R: '${sidecar.redis.url}' } })), /needs a port/);
  assert.ok(parseApp(appYAML({ sso, database: 'postgres', env: { DB: '${database.url}' } })));
  assert.ok(parseApp(appYAML({ sidecars: [{ name: 'redis', image: `redis${PIN}`, port: 6379 }], env: { R: '${sidecar.redis.url}' } })));
});

test('an unknown or removed variable is refused', () => {
  for (const name of ['secrets.admin_password', 'containers.redis.internal_host', 'integration.app_token',
    'install.url', 'container.ip', 'wire.to.host', 'installParams.x', 'identity.externalUrl', 'ai.apiKey', 'nope.x']) {
    rejects(() => parseApp(appYAML({ env: { X: `\${${name}}` } })), /unknown variable/);
  }
});

test('sso.public_issuer: a boolean, compiled onto the sso config only when true', () => {
  assert.equal(loadApp({ manifest: appYAML({ sso: { ...sso, public_issuer: true } }) }).sso?.public_issuer, true);
  assert.equal('public_issuer' in loadApp({ manifest: appYAML({ sso: { ...sso, public_issuer: false } }) }).sso!, false);
  assert.equal('public_issuer' in loadApp({ manifest: appYAML({ sso }) }).sso!, false);
  for (const value of ['yes', 1, 'true', null]) {
    rejects(() => parseApp(appYAML({ sso: { ...sso, public_issuer: value } })), /sso\.public_issuer/);
  }
});

test('setup-only variables: vars/item in setup files, peer/self only in connect files', () => {
  rejects(() => parseApp(appYAML({ env: { X: '${vars.token}' } })), /only available in setup files/);
  const app = parseApp(appYAML({ sso }));
  assert.ok(parseSetup(setup({ steps: [{ http: { method: 'GET', path: '/x', headers: { A: '${vars.token}' } } }] }), { app }));
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'GET', path: '/x', headers: { A: '${peer.api_key}' } } }] }), { app }), /connect:<app>/);
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'GET', path: '/x', target: 'peer' } }] }), { app }), /target: peer/);
  rejects(() => parseSetup(setup({ steps: [{ restart: 'db' }] }), { app }), /unknown container "db"/);
});

test('a setup file may use only variables it is given', () => {
  const app = parseApp(appYAML({ sso, ai: { env: { KEY: '${ai.api_key}' } }, env: { TOKEN: '${youeye.app_token}' } }));
  const header = (value: string, kind = 'sso') => setup({ for: kind, steps: [{ http: { method: 'GET', path: '/x', headers: { A: value } } }] });
  // Re-runs (url-change, the sign-in toggle) have no gateway token and no Pointer key.
  for (const name of ['youeye.app_token', 'ai.api_key', 'ai.openai_base_url']) {
    rejects(() => parseSetup(header(`\${${name}}`), { app }), /not available in setup files/);
  }
  assert.ok(parseSetup(header('${sso.client_id} ${platform.domain} ${app.internal_url}'), { app }));
  // A connect file gets the consumer's identity and secrets, and the peer/self values; nothing else.
  for (const ok of ['${app.url}', '${app.fqdn}', '${secret.api_key}', '${self.url}', '${peer.api_key}', '${vars.x}']) {
    assert.ok(parseSetup(header(ok, 'connect:prowlarr'), { app }), ok);
  }
  for (const name of ['app.internal_url', 'platform.domain', 'identity.internal_url', 'sso.client_id', 'youeye.gateway_url']) {
    rejects(() => parseSetup(header(`\${${name}}`, 'connect:prowlarr'), { app }), /not available in connect files/);
  }
});

test('setup files: purpose names, connect references, implicit secrets', () => {
  const manifest = appYAML({
    sso,
    connects: [{ app: 'prowlarr', name: 'Prowlarr', setup: 'setup/connect-prowlarr.yaml' }],
  });
  const connect = stringify({ schema: 'youeye.setup.v1', for: 'connect:prowlarr', steps: [
    { http: { method: 'POST', path: '/api/v1/applications', target: 'peer', headers: { 'X-Api-Key': '${peer.api_key}' }, body: { key: '${secret.api_key}' } } },
  ] });
  const parsed = parseAppSource({ manifest, setups: { 'setup/sso.yaml': setup(), 'setup/connect-prowlarr.yaml': connect } });
  assert.deepEqual(parsed.setups.map((item) => item.setup.for), ['connect:prowlarr', 'sso']);
  const compiled = loadApp({ manifest, setups: { 'setup/sso.yaml': setup(), 'setup/connect-prowlarr.yaml': connect } });
  assert.ok(compiled.secrets.some((secret) => secret.name === 'api_key' && secret.file === 'secrets/api_key'));
  assert.equal(compiled.wants[0].setup, 'setup/connect-prowlarr.yaml');
  rejects(() => parseAppSource({ manifest, setups: { 'setup/login.yaml': setup() } }), /named setup\/sso\.yaml/);
  rejects(() => parseAppSource({ manifest, setups: {} }), /connect-prowlarr\.yaml does not exist/);
  rejects(() => parseAppSource({ manifest: appYAML({ sso }), setups: { 'setup/connect-prowlarr.yaml': connect } }), /no connects entry/);
  rejects(() => parseAppSource({ manifest, setups: { '../sso.yaml': setup() } }), /setup files are named/);
});

// ─── Connections by type, links and pages ────────────────

const typeFile = (type: string, steps: unknown[], extra: Record<string, unknown> = {}) =>
  stringify({ schema: 'youeye.setup.v1', for: `connect-type:${type}`, steps, ...extra });

test('a type entry may name a connect-type file: it parses and compiles, one entry per file', () => {
  const manifest = appYAML({
    connects: [
      { type: 'pvr', name: 'Video managers', many: true, scope: 'service', setup: 'setup/connect-pvr.yaml' },
      { type: 'page', name: 'Pages of other apps', link: true, setup: 'setup/connect-page.yaml' },
    ],
  });
  const pvr = typeFile('pvr', [
    { http: { method: 'POST', path: '/api/clients', target: 'peer', headers: { 'X-Api-Key': '${peer.api_key}' },
      body: { id: '${peer.id}', name: '${peer.name}', url: '${peer.url}', open: '${peer.public_url}', back: '${self.url}' } } },
  ]);
  const page = typeFile('page', [
    { file: { path: '/data/pages/${peer.id}.json', json: { title: '${peer.page.title}', icon: '${peer.page.icon}',
      audience: '${peer.page.audience}', url: '${peer.public_url}', name: '${peer.name}' } } },
  ], { remove: [{ exec: { run: ['rm', '-f', '/data/pages/${peer.id}.json'] } }] });
  const compiled = loadApp({ manifest, setups: { 'setup/connect-pvr.yaml': pvr, 'setup/connect-page.yaml': page } });
  assert.deepEqual(compiled.wants.map((want) => [want.type, want.setup, want.link, want.many]), [
    ['pvr', 'setup/connect-pvr.yaml', undefined, true],
    ['page', 'setup/connect-page.yaml', true, undefined],
  ]);
  assert.deepEqual(compiled.setups.map((file) => file.for).sort(), ['connect-type:page', 'connect-type:pvr']);
  assert.deepEqual(setupFileNames(parseApp(manifest)).filter((name) => name.includes('connect')), ['setup/connect-pvr.yaml', 'setup/connect-page.yaml']);
  // The file is tied to an entry of its type that names it.
  rejects(() => parseAppSource({ manifest: appYAML({ connects: [{ type: 'mqtt', name: 'Broker', setup: 'setup/connect-pvr.yaml' }] }),
    setups: { 'setup/connect-pvr.yaml': pvr } }), /no connects entry of type "pvr" names this file/);
  // Two entries never share one file (its checks follow the entry: a link's file has no network path).
  rejects(() => parseAppSource({
    manifest: appYAML({ connects: [
      { type: 'pvr', name: 'A', setup: 'setup/connect-pvr.yaml' }, { type: 'pvr', name: 'B', setup: 'setup/connect-pvr.yaml' },
    ] }),
    setups: { 'setup/connect-pvr.yaml': pvr },
  }), /named by another connects entry too/);
  // A frozen copy (lenient) is not refused for it: what is installed keeps loading.
  assert.equal(loadFrozenApp({ manifest: appYAML({ connects: [
    { type: 'pvr', name: 'A', setup: 'setup/connect-pvr.yaml' }, { type: 'pvr', name: 'B', setup: 'setup/connect-pvr.yaml' },
  ] }), setups: { 'setup/connect-pvr.yaml': pvr } }).wants.length, 2);
});

test('off_at_install: carried for the install dialog when true, on an entry by app or by type; else nothing changes', () => {
  const wants = (extra: Record<string, unknown>) => loadApp({ manifest: appYAML({ connects: [
    { app: 'sonarr', name: 'Sonarr', ...extra }, { type: 'pvr', name: 'Video managers', many: true, ...extra },
  ] }) }).wants;
  assert.deepEqual(wants({ off_at_install: true }).map((want) => want.offAtInstall), [true, true]);
  assert.deepEqual(wants({ off_at_install: false }), wants({}));
  assert.ok(wants({}).every((want) => !('offAtInstall' in want)));
  rejects(() => parseApp(appYAML({ connects: [{ app: 'sonarr', name: 'Sonarr', off_at_install: 'yes' }] })), /connects\.0\.off_at_install/);
});

test('link and many: what each refuses', () => {
  for (const field of [{ scope: 'service' }, { port: 8123 }, { proxy: { paths: ['/api'] } }, { many: true }, { off_at_install: true }]) {
    rejects(() => parseApp(appYAML({ connects: [{ type: 'page', name: 'Pages', link: true, ...field }] })),
      new RegExp(`connects\\.0\\.${Object.keys(field)[0]}: a link \\(link: true\\) has no ${Object.keys(field)[0]}`));
  }
  rejects(() => parseApp(appYAML({ connects: [{ app: 'sonarr', name: 'Sonarr', many: true }] })), /many is for a connection by type/);
  rejects(() => parseApp(appYAML({ connects: [{ app: 'sonarr', type: 'pvr', name: 'Sonarr' }] })), /names exactly one of app or type/);
  // A link may name an app; false is the same as leaving it out.
  assert.equal(parseApp(appYAML({ connects: [{ app: 'zigbee2mqtt', name: 'Zigbee2MQTT', link: true }] })).connects?.[0].link, true);
  assert.equal(parseApp(appYAML({ connects: [{ app: 'sonarr', name: 'Sonarr', link: false, scope: 'service' }] })).connects?.[0].scope, 'service');
});

test('page: belongs to type: page, whose provider has a web page', () => {
  const page = { title: 'Zigbee2MQTT', icon: 'mdi:zigbee', audience: 'everyone' };
  const compiled = appFixture({ provides: [{ type: 'page', page }] });
  assert.deepEqual(compiled.provides, [{ type: 'page', description: undefined, port: undefined, scope: 'user', page }]);
  assert.equal(appFixture({ provides: [{ type: 'page' }] }).provides[0].page, undefined);
  rejects(() => parseApp(appYAML({ provides: [{ type: 'mqtt', port: 1883, page: { title: 'Broker' } }] })), /provides\.0\.page: page: is for type: page/);
  rejects(() => parseApp(appYAML({ provides: [{ type: 'page', page: { icon: 'zigbee' } }] })), /icon is mdi:<name>/);
  rejects(() => parseApp(appYAML({ provides: [{ type: 'page', page: { audience: 'owner' } }] })), /audience/);
  const noWebPage = { port: undefined, health: { tcp: 1883 }, ports: [{ name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 }] };
  rejects(() => parseApp(appYAML({ ...noWebPage, provides: [{ type: 'page', port: 1883 }] })), /type: page needs a web page: an app without port/);
  rejects(() => parseApp(appYAML({ listing: { description: 'Demo app', category: 'utilities', icon: 'box', web_page: false }, provides: [{ type: 'page' }] })),
    /type: page needs a web page: not with listing\.web_page: false/);
});

test('connect-file variables: the public address in connect files only, no network values in a link, page values for pages', () => {
  rejects(() => parseApp(appYAML({ env: { OPEN: '${peer.public_url}' } })), /only available in connect files/);
  rejects(() => parseAppSource({ manifest: appYAML(), setups: { 'setup/install.yaml': stringify({ schema: 'youeye.setup.v1', for: 'install',
    steps: [{ exec: { run: ['echo', '${peer.name}'] } }] }) } }), /only available in connect files/);
  const link = (steps: unknown[], type = 'page') => () => parseAppSource({
    manifest: appYAML({ connects: [{ type, name: 'Pages', link: true, setup: 'setup/connect-page.yaml' }] }),
    setups: { 'setup/connect-page.yaml': typeFile(type, steps) },
  });
  for (const name of ['peer.host', 'peer.url', 'peer.api_key', 'self.host', 'self.url', 'self.api_key']) {
    rejects(link([{ exec: { run: ['echo', `\${${name}}`] } }]), new RegExp(`\\$\\{${name.replace('.', '\\.')}\\} is not available in a link's file`));
  }
  rejects(link([{ http: { method: 'GET', path: '/x', target: 'peer' } }]), /target: peer is not allowed in a link's file/);
  link([{ exec: { run: ['echo', '${peer.id}', '${peer.name}', '${peer.public_url}', '${peer.page.title}', '${secret.api_key}', '${app.url}'] } }])();
  // A link by app (`connect:<app>`) is a link too.
  rejects(() => parseAppSource({
    manifest: appYAML({ connects: [{ app: 'zigbee2mqtt', name: 'Zigbee2MQTT', link: true, setup: 'setup/connect-zigbee2mqtt.yaml' }] }),
    setups: { 'setup/connect-zigbee2mqtt.yaml': stringify({ schema: 'youeye.setup.v1', for: 'connect:zigbee2mqtt', steps: [{ http: { method: 'GET', path: '/x', target: 'peer' } }] }) },
  }), /target: peer is not allowed in a link's file/);
  // `${peer.page.*}` only in a type: page entry's file.
  rejects(link([{ exec: { run: ['echo', '${peer.page.title}'] } }], 'mqtt'), /only available in the connect file of a type: page entry/);
  rejects(() => parseAppSource({
    manifest: appYAML({ connects: [{ app: 'sonarr', name: 'Sonarr', setup: 'setup/connect-sonarr.yaml' }] }),
    setups: { 'setup/connect-sonarr.yaml': stringify({ schema: 'youeye.setup.v1', for: 'connect:sonarr', steps: [{ exec: { run: ['echo', '${peer.page.icon}'] } }] }) },
  }), /only available in the connect file of a type: page entry/);
  // A network file still has every value, the new ones included.
  parseAppSource({
    manifest: appYAML({ connects: [{ app: 'sonarr', name: 'Sonarr', setup: 'setup/connect-sonarr.yaml' }] }),
    setups: { 'setup/connect-sonarr.yaml': stringify({ schema: 'youeye.setup.v1', for: 'connect:sonarr',
      steps: [{ http: { method: 'POST', path: '/x', target: 'peer', body: { a: '${peer.url}', b: '${self.url}', c: '${peer.public_url}', d: '${peer.name}' } } }] }) },
  });
});

test('the variable registry and docs/app-environment.md list exactly the same names', () => {
  const doc = readFileSync(path.join(root, '..', 'docs', 'app-environment.md'), 'utf8');
  const documented = new Set<string>();
  for (const line of doc.split('\n')) {
    if (!line.startsWith('| `')) continue;
    const cell = line.split('|')[1];
    let base = '';
    for (const token of cell.match(/`[^`]+`/g) ?? []) {
      const value = token.slice(1, -1);
      if (value.startsWith('${')) {
        const name = value.slice(2, -1);
        documented.add(name);
        base = name.slice(0, name.lastIndexOf('.'));
      } else if (value.startsWith('.')) {
        documented.add(`${base}${value}`);
      }
    }
  }
  assert.deepEqual([...documented].sort(), APP_VARIABLES.map((variable) => variable.doc).sort());
});

test('variable resolution walks own properties only and has no shared regex state', () => {
  const ctx = { app: { id: 'demo' }, secret: { a: '1' } };
  assert.equal(resolvePath('app.constructor', ctx), undefined);
  assert.equal(resolvePath('app.__proto__', ctx), undefined);
  assert.equal(resolvePath('app.toString', ctx), undefined);
  assert.throws(() => resolveVariables('${app.constructor}', ctx), /Unresolved/);
  assert.equal(hasVariables('${app.id}'), true);
  assert.equal(hasVariables('${app.id}'), true, 'a second call must not depend on lastIndex');
  assert.equal(resolveVariables('${app.id}-${secret.a}', ctx), 'demo-1');
  assert.equal(checkVariable('sso.client_id', { sidecars: new Map(), database: false, sso: true, smtp: false, ai: false, exec: false }), null);
});

// ─── Compile ──────────────────────────────────────────────

test('compile maps database, shared folders, sidecars, sso/ai/smtp env and connections', () => {
  const manifest = appFixture({
    database: { sidecar: 'db', name: 'immich', user: 'immich' },
    sidecars: [
      { name: 'db', image: `postgres${PIN}`, port: 5432, data: ['/var/lib/postgresql/data'], env: { POSTGRES_PASSWORD: '${secret.db_password}' } },
      { name: 'redis', image: `valkey${PIN}`, command: ['valkey-server', '--save', '60 1'] },
    ],
    shared: { media: '/data' },
    env: { URL: '${app.url}', PORT: 8080 },
    sso: { callback: '/auth/${sso.slug}', extra_callbacks: ['/oauth2/cb'], env: { OIDC: '${sso.discovery_url}' } },
    ai: { env: { OPENAI_API_KEY: '${ai.api_key}' } },
    smtp: { env: { SMTP_HOST: '${smtp.host}' } },
    forward_auth: false,
    provides: [{ type: 'pvr', port: 8080, scope: 'service' }],
    connects: [{ type: 'indexer', name: 'Indexer', port: 9696, proxy: { paths: ['/api/*'] } }],
    secrets: { api_key: { kind: 'key' } },
    api_key: { secret: 'api_key' },
  });
  // Sidecars deploy (and pass their health checks) before main; main stays primary.
  assert.deepEqual(manifest.containers.map((container) => [container.name, container.primary]), [['db', false], ['redis', false], ['main', true]]);
  const container = (name: string) => manifest.containers.find((spec) => spec.name === name)!;
  assert.equal(container('redis').command, "valkey-server --save '60 1'");
  assert.deepEqual(container('main').volumes[0], { name: 'media', container: '/data', type: 'media', read_only: false, storageGroup: 'media' });
  assert.deepEqual(manifest.database, { mode: 'own', container: 'db', name: 'immich', user: 'immich' });
  assert.deepEqual(manifest.backup?.ownPostgres, { container: 'app-demo-db', database: 'immich', user: 'immich' });
  assert.ok(manifest.secrets.some((secret) => secret.name === 'db_password'));
  assert.deepEqual(manifest.env_mapping, {
    URL: '${app.url}', PORT: '8080', SMTP_HOST: '${smtp.host}', OPENAI_API_KEY: '${ai.api_key}', OIDC: '${sso.discovery_url}',
  });
  assert.deepEqual(container('db').environment, { POSTGRES_PASSWORD: '${secret.db_password}' });
  assert.equal(manifest.capabilities?.smtp, true);
  assert.equal(manifest.capabilities?.ai_api, true);
  assert.equal(manifest.forwardAuth, 'disabled');
  assert.deepEqual(manifest.sso, { callback_path: '/auth/${sso.slug}', entry_url: undefined, additional_callbacks: ['/oauth2/cb'], backchannel_logout_path: undefined, admin_group: 'admin', role_claim: undefined });
  assert.deepEqual(manifest.wants[0], { appId: undefined, type: 'indexer', name: 'Indexer', description: undefined, defaultPort: 9696, proxy: { paths: ['/api/*'], methods: ['GET'] }, scope: 'user', setup: undefined });
  assert.deepEqual(manifest.apiKey, { secret: 'api_key' });
  // Incus can't pass `'` in a word, so the container's shell decodes the argv (app-command-argv.spec.ts).
  assert.equal(quoteArgv(["it's"]), `/bin/sh -c 'eval "$(printf %b "$1")"' sh ' exec \\0047it\\0047\\\\\\0047\\0047s\\0047'`);
});

test('database: postgres is the shared database named after the app', () => {
  const manifest = appFixture({ id: 'paperless-ngx', database: 'postgres' });
  assert.deepEqual(manifest.database, { mode: 'shared', name: 'paperless_ngx', user: 'paperless_ngx' });
  assert.ok(manifest.secrets.some((secret) => secret.name === 'db_password'));
});

test('database.engine_upgrade: dump-restore moves an own database to a new engine image; never the shared one', () => {
  const own = (engine_upgrade: unknown) => ({
    database: { sidecar: 'db', name: 'immich', user: 'immich', engine_upgrade },
    sidecars: [{ name: 'db', image: `postgres${PIN}`, port: 5432, data: ['/var/lib/postgresql/data'] }],
  });
  const manifest = appFixture(own('dump-restore'));
  assert.deepEqual(manifest.database, { mode: 'own', container: 'db', name: 'immich', user: 'immich', engineUpgrade: 'dump-restore' });
  // Without the field the update keeps the engine's image exactly, as before.
  assert.equal(Object.hasOwn(appFixture({ ...own(undefined), database: { sidecar: 'db', name: 'immich', user: 'immich' } }).database!, 'engineUpgrade'), false);
  rejects(() => parseApp(appYAML(own('pg_upgrade'))), /engine_upgrade: unknown engine_upgrade "pg_upgrade" \(the one way is "dump-restore"\)/);
  rejects(() => parseApp(appYAML({ database: { postgres: { name: 'immich', user: 'immich' }, engine_upgrade: 'dump-restore' } })),
    /engine_upgrade: engine_upgrade is for a database the app runs itself/);
});

// ─── Digest and frozen copies ─────────────────────────────

test('the digest ignores listing: and follows the manifest and setup files', () => {
  const digest = (changes: Record<string, unknown>, setups: Array<{ name: string; raw: unknown }> = []) =>
    manifestDigest(readYAML(appYAML(changes)), setups);
  const base = digest({});
  assert.match(base, /^sha256:[0-9a-f]{64}$/);
  assert.equal(digest({ listing: { description: 'Other words', tags: ['x'] } }), base);
  assert.notEqual(digest({ port: 8081 }), base);
  assert.notEqual(digest({}, [{ name: 'setup/sso.yaml', raw: { steps: [] } }]), base);
  // Key order does not matter.
  const reordered = Object.fromEntries(Object.entries(appDocument()).reverse());
  assert.equal(manifestDigest(readYAML(stringify(reordered))), base);
  assert.equal(appFixture().frozen?.digest, base);
});

test('frozen copies are read leniently and compiled', () => {
  const frozen = { schema: 'youeye.frozen-app.v1', manifest: appYAML({ image: 'example/demo:old-tag' }), setups: {}, digest: 'x' };
  const manifest = parseFrozenAppManifest(JSON.stringify({ name: 'demo', frozen }), 'demo', '1.0.0');
  assert.equal(manifest.containers[0].image, 'example/demo:old-tag');
  assert.throws(() => parseFrozenAppManifest(JSON.stringify({ frozen }), 'other'), /frozen installed manifest/);
  assert.throws(() => parseFrozenAppManifest(JSON.stringify({ metadata: { id: 'demo' } }), 'demo'), /frozen installed manifest/);
  assert.throws(() => parseFrozenAppManifest(JSON.stringify({ frozen }), 'demo', '2.0.0'), /disagree/);
  assert.equal(loadFrozenApp({ manifest: frozen.manifest, setups: {}, version: '1.0.0-dev.3' }).version, '1.0.0-dev.3');
});

test('a frozen copy must match the install record digest', () => {
  const frozen = { schema: 'youeye.frozen-app.v1', manifest: appYAML(), setups: {}, digest: 'stored-values-are-not-trusted' };
  const recorded = loadFrozenApp(frozen).frozen!.digest;
  assert.match(recorded, /^sha256:[0-9a-f]{64}$/);
  assert.equal(parseFrozenAppManifest(JSON.stringify({ frozen }), 'demo', undefined, recorded).frozen!.digest, recorded);
  // Listing text is outside the digest; anything else is a change.
  const relisted = { ...frozen, manifest: appYAML({ listing: { description: 'New text' } }) };
  assert.ok(parseFrozenAppManifest(JSON.stringify({ frozen: relisted }), 'demo', undefined, recorded));
  const changed = { ...frozen, manifest: appYAML({ env: { EXTRA: '1' } }) };
  assert.throws(() => parseFrozenAppManifest(JSON.stringify({ frozen: changed }), 'demo', undefined, recorded),
    (error: { code?: string; message: string }) => error.code === 'frozen-digest-mismatch' && /does not match its install record/.test(error.message));
  const withSetup = { ...frozen, setups: { 'setup/install.yaml': setup({ for: 'install' }) } };
  assert.throws(() => parseFrozenAppManifest(JSON.stringify({ frozen: withSetup }), 'demo', undefined, recorded), /does not match/);
  assert.throws(() => parseFrozenAppManifest(JSON.stringify({ frozen }), 'demo', undefined, ''), /does not match/);
});

// ─── requires.youeye ──────────────────────────────────────

test('requires.youeye refuses older platforms with a clear message', () => {
  assert.equal(youeyeRequirementProblem(undefined, '0.0.0'), null);
  assert.equal(youeyeRequirementProblem({ youeye: '>=0.6.0' }, '0.6.0'), null);
  assert.equal(youeyeRequirementProblem({ youeye: '>=0.6.0' }, '0.6.1-dev.4'), null);
  assert.equal(youeyeRequirementProblem({ youeye: '>=0.6.0' }, '1.0.0'), null);
  // Versions as screens show them (0.Y.Z: "0.7" for 0.7.0); a label other than dev, alpha or beta stays as it is.
  assert.equal(youeyeRequirementProblem({ youeye: '>=9.0.0' }, '0.6.2-rc.1'), 'This app needs YouEye ≥ 9.0; this box runs 0.6.2-rc.1.');
  assert.equal(youeyeRequirementProblem({ youeye: '>=0.7.1' }, '0.7.0-beta.2'), 'This app needs YouEye ≥ 0.7.1; this box runs 0.7 Beta 2.');
  assert.match(youeyeRequirementProblem({ youeye: '>=0.6.2' }, 'unknown') ?? '', /needs YouEye ≥ 0\.6\.2/);
  rejects(() => parseApp(appYAML({ requires: { youeye: '^0.6.0' } })), /requires\.youeye must be ">=X\.Y\.Z"/);
  assert.equal(appFixture({ requires: { youeye: '>=9.0.0' } }).requires?.youeye, '>=9.0.0');
});

// ─── Other kinds and catalog discovery ────────────────────

test('bundles and catalog.yaml use their own strict kinds', () => {
  const bundle = parseBundle(stringify({ schema: 'youeye.bundle.v1', id: 'media', name: 'Media', description: 'd', members: ['sonarr'], connections: [{ from: 'sonarr', to: 'prowlarr' }], shared: ['media'] }));
  assert.deepEqual(bundle.members, ['sonarr']);
  rejects(() => parseBundle(stringify({ schema: 'youeye.bundle.v1', id: 'media', name: 'M', description: 'd', members: ['a'], storageGroups: [] })), /unknown field "storageGroups"/);
  rejects(() => parseCatalog(stringify({ apiVersion: 'v1', kind: 'catalog', apps: [] })), /schema/);
  rejects(() => parseCatalog(stringify({ schema: 'youeye.catalog.v1', apps: [{ id: 'x' }] })), /unknown field "apps"/);
});

test('the catalog app list is discovered from the folders', () => {
  const catalogYaml = stringify({
    schema: 'youeye.catalog.v1',
    categories: [{ id: 'media', label: 'Media', order: 2 }],
    curation: { spotlight: { apps: ['notes'] } },
  });
  const catalog = catalogFromFiles(catalogYaml, [
    'catalog.yaml',
    'apps/sonarr/youeye-app.yaml', 'apps/sonarr/icon.svg', 'apps/sonarr/setup/connect-prowlarr.yaml',
    'apps/mealie/youeye-app.yaml', 'apps/mealie/screenshots/a.png', 'apps/notes/youeye-app.yaml',
    'apps/Bad/youeye-app.yaml', 'apps/stray.yaml',
    'bundles/media-automation/bundle.yaml',
    'system/caddy.yaml', 'system/postgresql.yaml',
  ]);
  assert.deepEqual(catalog.apps, [
    { id: 'mealie', integration: 'basic', path: 'apps/mealie' },
    { id: 'notes', integration: 'basic', path: 'apps/notes' },
    { id: 'sonarr', integration: 'basic', path: 'apps/sonarr' },
  ]);
  assert.deepEqual(catalog.bundles, ['media-automation']);
  // system/*.yaml files are not Market items: the core container images ship with the Control Panel.
  assert.deepEqual(Object.keys(catalog).sort(), ['apps', 'bundles', 'categories', 'curation']);
  assert.deepEqual(catalog.curation, { spotlight: { title: undefined, apps: ['notes'] }, collections: [] });
  // From 0.6.20 a native app is an app folder too: a `native:` list is refused.
  rejects(() => parseCatalog(stringify({ schema: 'youeye.catalog.v1', native: ['mealie'] })), /native: is gone; a native app is an apps\/<id>\/ folder/);
});

// ─── Gaps found by the catalog conversion ─────────────────

test('proxy hosts may have one leading wildcard label', () => {
  const native = (host: string) => parseApp(stringify(appDocument({ image: undefined, source: { node: '24' }, proxy: [{ host, paths: ['/w/api.php*'] }] })));
  assert.equal(native('*.wikipedia.org').proxy?.[0].host, '*.wikipedia.org');
  rejects(() => native('*.*.wikipedia.org'), /proxy host/);
  rejects(() => native('en.*.org'), /proxy host/);
  rejects(() => native('*'), /proxy host/);
  const manifest = loadApp({ manifest: stringify(appDocument({ image: undefined, source: { node: '24' }, proxy: [{ host: '*.wikipedia.org', paths: ['/api/*'] }] })) });
  assert.deepEqual(manifest.internet?.proxy, [{ host: '*.wikipedia.org', paths: ['/api/*'], methods: ['GET'] }]);
  // A proxy host has no scope: every one is granted per user (the never-working `scope: service` is gone).
  rejects(() => parseApp(stringify(appDocument({ image: undefined, source: { node: '24' }, proxy: [{ host: 'api.example.org', paths: ['/x'], scope: 'service' }] }))), /unknown field "scope"/);
});

test('sso.role_claim marks admins by a claim value and excludes admin_group', () => {
  const role = { claim: 'immich_role', admin_value: 'admin', default_value: 'user' };
  assert.deepEqual(appFixture({ sso: { callback: '/auth/login', role_claim: role } }).sso?.role_claim, role);
  rejects(() => parseApp(appYAML({ sso: { callback: '/x', admin_group: 'admin', role_claim: role } })), /admin_group or role_claim, not both/);
  rejects(() => parseApp(appYAML({ sso: { callback: '/x', role_claim: { claim: 'r' } } })), /role_claim\.admin_value/);
  const roles = { claim: 'kavita_roles', admin_value: ['Admin', 'Login'], default_value: ['Login', 'Change Password'] };
  assert.deepEqual(appFixture({ sso: { callback: '/x', role_claim: roles } }).sso?.role_claim, roles);
  rejects(() => parseApp(appYAML({ sso: { callback: '/x', role_claim: { ...roles, default_value: 'user' } } })),
    /both strings or both lists/);
  rejects(() => parseApp(appYAML({ sso: { callback: '/x', role_claim: { ...roles, admin_value: [] } } })), /role_claim/);
  for (const claim of ['sub', 'groups', 'is_admin', 'email', 'Email', 'openid']) {
    rejects(() => parseApp(appYAML({ sso: { callback: '/x', role_claim: { ...role, claim } } })), /standard claim or scope/);
  }
});

test('sso.extra_callbacks are app paths or custom-scheme URIs, never http(s) URLs', () => {
  const manifest = appFixture({ sso: { callback: '/auth/login', extra_callbacks: ['/user-settings', 'app.immich:///oauth-callback'] } });
  assert.deepEqual(manifest.sso?.additional_callbacks, ['/user-settings', 'app.immich:///oauth-callback']);
  for (const bad of ['https://evil.example/cb', 'http://10.0.0.1/cb', 'javascript:alert(1)', '//evil.example/cb', 'cb']) {
    rejects(() => parseApp(appYAML({ sso: { callback: '/x', extra_callbacks: [bad] } })), /extra callbacks/);
  }
});

test('an Immich-like app deploys its sidecars, healthy, before main', () => {
  const manifest = appFixture({
    id: 'immich',
    port: 2283,
    health: { path: '/api/server/ping', timeout: 120 },
    env: { DB_HOSTNAME: '${sidecar.postgres.host}', REDIS_HOSTNAME: '${sidecar.redis.host}' },
    database: { sidecar: 'postgres', name: 'immich', user: 'immich' },
    sidecars: [
      { name: 'postgres', image: `postgres${PIN}`, port: 5432, data: ['/var/lib/postgresql/data'], health: { postgres: 'postgres', timeout: 60 } },
      { name: 'redis', image: `valkey${PIN}`, port: 6379 },
      { name: 'machine-learning', image: `ml${PIN}`, port: 3003 },
    ],
  });
  // The engine creates, starts and health-checks containers in start order (database, cache, sidecar, worker,
  // main last; engine.ts installStartOrder), which for this manifest is its own order.
  assert.deepEqual(manifest.containers.map((spec) => spec.name), ['postgres', 'redis', 'machine-learning', 'main']);
  assert.deepEqual(manifest.containers.filter((spec) => spec.primary).map((spec) => spec.name), ['main']);
  assert.equal(manifest.containers.at(-1)!.healthCheck?.path, '/api/server/ping');
  assert.equal(manifest.containers[0].healthCheck?.type, 'postgres');
  assert.deepEqual(manifest.database, { mode: 'own', container: 'postgres', name: 'immich', user: 'immich' });
  const engine = readFileSync(path.join(root, 'src/lib/market/engine.ts'), 'utf8');
  const loop = engine.indexOf('for (const containerSpec of installStartOrder(manifest)) {', engine.indexOf('async function installAppLocked'));
  assert.ok(loop !== -1 && loop < engine.indexOf('Health check failed for ${containerName}', loop));
});

test('a sidecar health check may be pg_isready as a user', () => {
  const manifest = appFixture({ sidecars: [{ name: 'db', image: `postgres${PIN}`, health: { postgres: 'postgres', timeout: 60 } }] });
  assert.deepEqual(manifest.containers.find((spec) => spec.name === 'db')!.healthCheck, { type: 'postgres', user: 'postgres', timeout: 60_000, retries: 3, startPeriod: 0, autoRestart: true });
  rejects(() => parseApp(appYAML({ health: { postgres: 'postgres' } })), /health/);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'db', image: `postgres${PIN}`, health: { postgres: 'bad user' } }] })), /health/);
});

test('files take mode and dir_mode as octal strings', () => {
  const manifest = appFixture({ data: ['/config'], files: [
    { path: '/config/a.sh', mode: '0755', dir_mode: '0750', template: 'x' },
    { path: '/config/b.conf', template: 'y' },
  ] });
  assert.deepEqual(manifest.configFiles.map((file) => [file.permission, file.directoryPermission]), [['0o755', '0o750'], ['0o644', '0o700']]);
  rejects(() => parseApp(appYAML({ files: [{ path: '/c/a', dir_mode: '777x', template: '' }] })), /octal/);
});

test('setup conditions: equals, not_equals, empty, not_empty (exactly one)', () => {
  for (const condition of [{ equals: ['a', 'b'] }, { not_equals: ['a', 'b'] }, { empty: '${vars.x}' }, { not_empty: '${vars.x}' }]) {
    assert.ok(parseSetup(setup({ steps: [{ http: { method: 'GET', path: '/x', if: condition } }] })));
  }
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'GET', path: '/x', if: { empty: 'a', not_empty: 'b' } } }] })), /exactly one of equals/);
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'GET', path: '/x', if: {} } }] })), /exactly one of equals/);
});

test('for_each.items and save take "$" or a dotted response path', () => {
  assert.ok(parseSetup(setup({ steps: [
    { http: { method: 'GET', path: '/config', save: { config: '$', token: 'data.items[0].token' } } },
    { http: { method: 'DELETE', path: '/idp/${item.id}', for_each: { path: '/config', items: 'identityProviders', where: { name: 'YouEye' } } } },
  ] })));
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'GET', path: '/x', save: { all: '' } } }] })), /"\$" or a dotted path/);
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'GET', path: '/x', save: { a: 'x.__proto__' } } }] })), /__proto__/);
  rejects(() => parseSetup(setup({ steps: [{ http: { method: 'GET', path: '/x', for_each: { path: '/x', items: '../x' } } }] })), /"\$" or a dotted path/);
});

test('public_access: true compiles to publicAccess; false or absent leaves it unset', () => {
  assert.equal(appFixture({ public_access: true }).publicAccess, true);
  assert.equal(appFixture({ public_access: false }).publicAccess, undefined);
  assert.equal(appFixture({}).publicAccess, undefined);
  assert.throws(() => appFixture({ public_access: 'yes' }));
});

test('a sidecar mounts main\'s data volume with from: main (not a cache path or a shared folder)', () => {
  const doc = (data: unknown[]) => stringify(appDocument({
    data: ['/root/.gramps', { path: '/app/cache', kind: 'cache' }], shared: { media: '/app/media' },
    sidecars: [{ name: 'worker', image: `redis${PIN}`, data }],
  }));
  const manifest = loadApp({ manifest: doc([{ path: '/root/.gramps', from: 'main' }, { path: '/w/users', from: 'main', main_path: '/root/.gramps' }, '/own']) });
  const worker = manifest.containers.find(c => c.name === 'worker')!;
  const main = manifest.containers.find(c => c.name === 'main')!;
  const source = main.volumes.find(v => v.container === '/root/.gramps')!;
  assert.deepEqual(worker.volumes.filter(v => v.sourceVolume).map(v => [v.container, v.sourceVolume, v.sourceContainer, v.sourcePath]),
    [['/root/.gramps', source.name, 'main', undefined], ['/w/users', source.name, 'main', undefined]]);
  assert.ok(worker.volumes.some(v => v.container === '/own' && !v.sourceVolume));
  rejects(() => loadApp({ manifest: doc([{ path: '/nowhere', from: 'main' }]) }), /main has no data volume at \/nowhere/);
  rejects(() => loadApp({ manifest: doc([{ path: '/app/cache', from: 'main' }]) }), /kind: cache/);
  rejects(() => loadApp({ manifest: doc([{ path: '/app/media', from: 'main' }]) }), /shared folder/);
  // The refusal says how a sidecar gets the folder instead.
  rejects(() => loadApp({ manifest: doc([{ path: '/srv/books', from: 'main', main_path: '/app/media' }]) }),
    /main's shared folder media; a sidecar mounts a shared folder itself \(shared: \{ media: \/srv\/books \} on the sidecar\)/);
  // from: is for sidecars only.
  rejects(() => parseApp(stringify(appDocument({ data: [{ path: '/x', from: 'main' }] }))), /data/);
});

test('folders: a path folder is a read-only volume of its kind unless it writes; a whole-space folder is no volume', () => {
  const manifest = loadApp({ manifest: stringify(appDocument({
    data: ['/config'],
    folders: { movies: '/data/media/movies', tv: { path: '/data/media/tv' }, music: { path: '/music', write: true } },
    sidecars: [{ name: 'mover', image: `redis${PIN}`, shared: { media: '/data' }, folders: { downloads: {} } }],
  })) });
  const main = manifest.containers.find(c => c.name === 'main')!;
  assert.deepEqual(main.volumes.filter(v => v.householdFolder).map(v => [v.householdFolder, v.container, v.type, v.read_only, v.storageGroup, v.sourcePath]),
    [['movies', '/data/media/movies', 'media', true, undefined, undefined], ['tv', '/data/media/tv', 'media', true, undefined, undefined],
      ['music', '/music', 'media', false, undefined, undefined]]);
  // The other volumes keep their names: folders come last and take names of their own.
  assert.equal(main.volumes[0].container, '/config');
  assert.equal(new Set(main.volumes.map(v => v.name)).size, main.volumes.length);
  assert.deepEqual(main.folders, [{ kind: 'movies', path: '/data/media/movies', write: false }, { kind: 'tv', path: '/data/media/tv', write: false },
    { kind: 'music', path: '/music', write: true }]);
  const mover = manifest.containers.find(c => c.name === 'mover')!;
  assert.deepEqual(mover.folders, [{ kind: 'downloads', write: false }]);
  assert.equal(mover.volumes.some(v => v.householdFolder), false);

  // Refused: a path inside or above another mount, write without a path, a relative path, an unknown key, a bad kind.
  rejects(() => loadApp({ manifest: stringify(appDocument({ data: ['/data'], folders: { movies: '/data/movies' } })) }),
    /folders\.movies: \/data\/movies is inside or above \/data, another mount of the container/);
  rejects(() => loadApp({ manifest: stringify(appDocument({ shared: { media: '/data' }, folders: { movies: '/data/media/movies' } })) }),
    /folders\.movies: \/data\/media\/movies is inside or above \/data/);
  rejects(() => loadApp({ manifest: stringify(appDocument({ folders: { movies: '/media', tv: '/media/tv' } })) }), /folders\.tv: \/media\/tv is inside or above \/media/);
  rejects(() => loadApp({ manifest: stringify(appDocument({ folders: { movies: '/media', tv: '/media' } })) }), /folders\.tv: \/media is the same as \/media, another mount/);
  rejects(() => loadApp({ manifest: stringify(appDocument({ folders: { movies: { write: true } } })) }), /write is for a folder mounted alone/);
  rejects(() => loadApp({ manifest: stringify(appDocument({ folders: { movies: 'movies' } })) }), /folders\.movies/);
  rejects(() => loadApp({ manifest: stringify(appDocument({ folders: { movies: { path: '/m', read_only: true } } })) }), /folders\.movies/);
  rejects(() => loadApp({ manifest: stringify(appDocument({ folders: { Movies: '/m' } })) }), /folders\.Movies/);
  rejects(() => loadApp({ manifest: stringify(appDocument({ sidecars: [{ name: 'w', image: `redis${PIN}`, data: ['/w'], folders: { movies: '/w/movies' } }] })) }),
    /sidecars\.0\.folders\.movies: \/w\/movies is inside or above \/w/);
  // A sidecar never takes main's folder with from: main; it declares the folder itself.
  rejects(() => loadApp({ manifest: stringify(appDocument({ folders: { movies: '/movies' },
    sidecars: [{ name: 'w', image: `redis${PIN}`, data: [{ path: '/movies', from: 'main' }] }] })) }),
    /main's household folder movies; a sidecar declares a household folder itself/);
});

test('a sidecar mounts a shared folder with its own shared: (Kavita in a sidecar, main a web server)', () => {
  const manifest = loadApp({ manifest: stringify(appDocument({
    data: ['/config'],
    sidecars: [{ name: 'kavita', image: `redis${PIN}`, data: ['/kavita/config'], shared: { media: '/books', downloads: '/incoming' } }],
  })) });
  const kavita = manifest.containers.find(c => c.name === 'kavita')!;
  assert.deepEqual(kavita.volumes.filter(v => v.storageGroup).map(v => [v.name, v.container, v.type, v.storageGroup, v.read_only]),
    [['media', '/books', 'media', 'media', false], ['downloads', '/incoming', 'media', 'downloads', false]]);
  assert.ok(kavita.volumes.some(v => v.container === '/kavita/config' && !v.storageGroup));
  // Main and a sidecar on the same group: one folder, each mounts it at its own path.
  const both = loadApp({ manifest: stringify(appDocument({
    shared: { media: '/media' },
    sidecars: [{ name: 'worker', image: `redis${PIN}`, shared: { media: '/data/media' } }],
  })) });
  assert.deepEqual(both.containers.map(c => [c.name, c.volumes.filter(v => v.storageGroup).map(v => `${v.storageGroup}:${v.container}`)]),
    [['worker', ['media:/data/media']], ['main', ['media:/media']]]);
  // The group name and path rules are main's.
  rejects(() => loadApp({ manifest: stringify(appDocument({ sidecars: [{ name: 'w', image: `redis${PIN}`, shared: { Media: '/m' } }] })) }), /sidecars.0.shared.Media/);
  rejects(() => loadApp({ manifest: stringify(appDocument({ sidecars: [{ name: 'w', image: `redis${PIN}`, shared: { media: 'm' } }] })) }), /sidecars.0.shared.media/);
});

// ─── Home network and USB devices ────────────────

const zigbee = { name: 'zigbee', kind: 'serial', label: 'Zigbee stick', path: '/dev/ttyUSB0',
  match: [{ vendorid: '10c4', productid: 'ea60' }, { vendorid: '1a86' }] };

test('lan: and usb: compile into the model; usb on main and on sidecars', () => {
  const manifest = appFixture({
    lan: { reason: 'Finds your smart-home devices', discovery: ['mdns', 'ssdp'] },
    usb: [zigbee, { name: 'sdr', kind: 'raw', label: 'Radio receiver' }],
    sidecars: [{ name: 'zwave', image: `ghcr.io/example/zwave${PIN}`, usb: [{ name: 'zwave', kind: 'serial', label: 'Z-Wave stick', path: '/dev/zwave' }] }],
    requires: { youeye: '>=0.6.21' },
  });
  assert.deepEqual(manifest.lan, { reason: 'Finds your smart-home devices', discovery: ['mdns', 'ssdp'] });
  const main = manifest.containers.find((container) => container.primary)!;
  assert.deepEqual(main.usb, [
    { name: 'zigbee', kind: 'serial', label: 'Zigbee stick', path: '/dev/ttyUSB0', match: [{ vendorid: '10c4', productid: 'ea60' }, { vendorid: '1a86' }] },
    { name: 'sdr', kind: 'raw', label: 'Radio receiver', match: [] },
  ]);
  assert.deepEqual(manifest.containers.find((container) => container.name === 'zwave')!.usb,
    [{ name: 'zwave', kind: 'serial', label: 'Z-Wave stick', path: '/dev/zwave', match: [] }]);
  // An app without them compiles exactly as before: no lan or usb keys at all.
  const plain = appFixture();
  assert.equal(Object.hasOwn(plain, 'lan'), false);
  assert.equal(Object.hasOwn(plain.containers[0], 'usb'), false);
});

test('usb: serial needs a /dev path, raw has none; names are unique in the app; ids are 4 hex digits', () => {
  rejects(() => parseApp(appYAML({ usb: [{ ...zigbee, path: undefined }] })), /usb\.0\.path: a serial device needs path/);
  rejects(() => parseApp(appYAML({ usb: [{ name: 'sdr', kind: 'raw', label: 'Radio', path: '/dev/sdr' }] })), /a raw device appears under \/dev\/bus\/usb/);
  rejects(() => parseApp(appYAML({ usb: [{ ...zigbee, path: '/etc/passwd' }] })), /path must be a device path under \/dev\//);
  rejects(() => parseApp(appYAML({ usb: [{ ...zigbee, path: '/dev/../etc/x' }] })), /absolute path/);
  rejects(() => parseApp(appYAML({ usb: [{ ...zigbee, kind: 'bluetooth' }] })), /usb\.0\.kind/);
  rejects(() => parseApp(appYAML({ usb: [{ ...zigbee, match: [{ vendorid: '10C4' }] }] })), /4 lowercase hex digits/);
  rejects(() => parseApp(appYAML({ usb: [zigbee, { ...zigbee, path: '/dev/ttyUSB1' }] })), /duplicate USB device "zigbee"/);
  rejects(() => parseApp(appYAML({ usb: [zigbee, { ...zigbee, name: 'other' }] })), /two USB devices at \/dev\/ttyUSB0/);
  rejects(() => parseApp(appYAML({
    usb: [zigbee],
    sidecars: [{ name: 'side', image: `ghcr.io/example/side${PIN}`, usb: [{ ...zigbee }] }],
  })), /duplicate USB device "zigbee"/);
  rejects(() => parseApp(appYAML({ usb: [] })), /usb/);
  rejects(() => parseApp(appYAML({ usb: [{ ...zigbee, bogus: 1 }] })), /unknown field "bogus"/);
  // The same path in two containers is two devices, not a clash.
  parseApp(appYAML({ usb: [zigbee], sidecars: [{ name: 'side', image: `ghcr.io/example/side${PIN}`, usb: [{ ...zigbee, name: 'z2' }] }] }));
});

test('lan: needs a reason; discovery is mdns, ssdp or broadcast; native apps take neither lan nor usb', () => {
  rejects(() => parseApp(appYAML({ lan: {} })), /lan\.reason/);
  rejects(() => parseApp(appYAML({ lan: { reason: 'x', discovery: ['bluetooth'] } })), /lan\.discovery/);
  rejects(() => parseApp(appYAML({ lan: { reason: 'x', host_network: true } })), /unknown field "host_network"/);
  const native = { image: undefined, source: { node: '24' } };
  rejects(() => parseApp(appYAML({ ...native, lan: { reason: 'x' } })), /lan: is for container apps/);
  rejects(() => parseApp(appYAML({ ...native, usb: [zigbee] })), /usb: is for container apps/);
});

// ─── inputs: values the owner types at install ───────────

/** An app that asks for a music service's client ID and secret (its redirect address is on the app). */
const musicInputs = {
  client_id: {
    label: 'Client ID',
    help: 'Create an app at the service and set its redirect address to ${app.url}/api/oauth/callback.',
    link: 'https://developer.example.com/dashboard',
    required: true,
  },
  client_secret: { label: 'Client secret', secret: true, required: true },
  country: { label: 'Country code', default: 'US' },
};

test('inputs: the declarations parse and compile; ${input.<name>} is usable in env, command, files and setup files', () => {
  const manifest = appYAML({
    requires: { youeye: '>=0.6.21' },
    inputs: musicInputs,
    env: { CLIENT_ID: '${input.client_id}', CLIENT_SECRET: '${input.client_secret}', REDIRECT: '${app.url}/api/oauth/callback' },
    command: ['server', '--country', '${input.country}'],
    files: [{ path: '/config/app.ini', template: 'country=${input.country}\n' }],
  });
  const install = stringify({ schema: 'youeye.setup.v1', for: 'install', steps: [
    { http: { method: 'POST', path: '/setup', body: { client: '${input.client_id}' } } },
  ] });
  const compiled = loadApp({ manifest, setups: { 'setup/install.yaml': install } });
  assert.deepEqual(compiled.inputs, [
    { name: 'client_id', label: 'Client ID', help: musicInputs.client_id.help, link: musicInputs.client_id.link, secret: false, required: true },
    { name: 'client_secret', label: 'Client secret', secret: true, required: true },
    { name: 'country', label: 'Country code', secret: false, required: false, default: 'US' },
  ]);
  // An app without inputs has no inputs key in its model.
  assert.equal('inputs' in appFixture(), false);
  assert.equal(resolveVariables('${input.client_id}/${input.country}', { input: { client_id: 'abc', country: '' } }), 'abc/');
});

test('inputs: undeclared names, connect files, help variables, defaults and counts are refused', () => {
  const inputs = { client_id: { label: 'Client ID', required: true } };
  rejects(() => parseApp(appYAML({ inputs, env: { X: '${input.client_secret}' } })), /\$\{input\.client_secret\} names an input the app does not declare/);
  rejects(() => parseApp(appYAML({ env: { X: '${input.client_id}' } })), /names an input the app does not declare/);
  // A connect file never gets the owner's values.
  const manifest = appYAML({ inputs, connects: [{ app: 'prowlarr', name: 'Indexers', setup: 'setup/connect-prowlarr.yaml' }] });
  const connect = stringify({ schema: 'youeye.setup.v1', for: 'connect:prowlarr', steps: [
    { http: { target: 'peer', method: 'POST', path: '/api', body: { key: '${input.client_id}' } } },
  ] });
  rejects(() => parseAppSource({ manifest, setups: { 'setup/connect-prowlarr.yaml': connect } }), /\$\{input\.client_id\} is not available in connect files/);
  // help: only the address and the box's name.
  rejects(() => parseApp(appYAML({ inputs: { a: { label: 'A', help: 'key ${secret.api_key}' } } })), /help may use only/);
  rejects(() => parseApp(appYAML({ inputs: { a: { label: 'A', help: 'see ${input.b}' }, b: { label: 'B' } } })), /help may use only/);
  for (const help of ['${app.url}', '${app.fqdn}', '${app.subdomain}', '${app.name}', '${platform.domain}', '${platform.site_name}']) {
    parseApp(appYAML({ inputs: { a: { label: 'A', help } } }));
  }
  // default: plain optional inputs only, one line, no variables.
  rejects(() => parseApp(appYAML({ inputs: { a: { label: 'A', secret: true, default: 'x' } } })), /a secret input has no default/);
  rejects(() => parseApp(appYAML({ inputs: { a: { label: 'A', required: true, default: 'x' } } })), /a required input has no default/);
  rejects(() => parseApp(appYAML({ inputs: { a: { label: 'A', default: 'x\ny' } } })), /one line/);
  rejects(() => parseApp(appYAML({ inputs: { a: { label: 'A', default: '${app.url}' } } })), /a default holds no variables/);
  // Names, labels, links, unknown fields, count.
  rejects(() => parseApp(appYAML({ inputs: { Client: { label: 'A' } } })), /input name/);
  rejects(() => parseApp(appYAML({ inputs: { '1a': { label: 'A' } } })), /input name/);
  rejects(() => parseApp(appYAML({ inputs: { a: {} } })), /inputs\.a\.label/);
  rejects(() => parseApp(appYAML({ inputs: { a: { label: 'x'.repeat(81) } } })), /inputs\.a\.label/);
  rejects(() => parseApp(appYAML({ inputs: { a: { label: 'A', link: 'http://example.com' } } })), /inputs\.a\.link/);
  rejects(() => parseApp(appYAML({ inputs: { a: { label: 'A', pattern: '^x$' } } })), /unknown field "pattern"/);
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`input_${index}`, { label: `Input ${index}` }]));
  rejects(() => parseApp(appYAML({ inputs: many })), /at most 16 inputs/);
  delete many.input_16;
  parseApp(appYAML({ inputs: many }));
});

test('inputs: checkInputValue keeps one trimmed line of at most 4096 bytes', () => {
  assert.equal(checkInputValue('  abc  '), 'abc');
  assert.equal(checkInputValue(''), '');
  assert.equal(checkInputValue('é'.repeat(2048)), 'é'.repeat(2048));
  assert.throws(() => checkInputValue('é'.repeat(2049)), /at most 4096 bytes/);
  for (const bad of ['a\nb', 'a\rb', 'a\u0000b', 'a\u001bb', 'a b', 'a\u0085b']) assert.throws(() => checkInputValue(bad, 'key'), /^.*key: must be one line/);
  assert.throws(() => checkInputValue(42), /must be text/);
  assert.deepEqual(readInputValues({ a: ' x ', b: null }, { allowNull: true }), { a: 'x', b: null });
  assert.throws(() => readInputValues({ b: null }), /must be text/);
  assert.throws(() => readInputValues(['x']), /object/);
  assert.throws(() => readInputValues({ Bad: 'x' }), /input name/);
  assert.throws(() => readInputValues(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`a${i}`, 'x']))), /at most 16/);
  assert.equal(resolveInputHelp('Redirect: ${app.url}/cb on ${ platform.domain } (${secret.x})', {
    url: 'https://music.example.test', fqdn: 'music.example.test', subdomain: 'music', name: 'Music', domain: 'example.test', siteName: 'Home',
  }), 'Redirect: https://music.example.test/cb on example.test (${secret.x})');
});

// ─── Host ports and apps with no web page ─────────────────

const voice = { name: 'voice', protocol: 'both', container: 64738, host: 64738, description: 'Voice and text chat' };
const mumbleLike = (changes: Record<string, unknown> = {}) => ({
  port: undefined, health: { tcp: 64738 }, ports: [voice],
  listing: { description: 'Voice chat', category: 'social', icon: 'mic', web_page: false,
    how_to_connect: 'Install Mumble on your computer or phone and add this server.' },
  requires: { youeye: '>=0.6.21' }, ...changes,
});

test('a Mumble-shaped app (no web page, one port for TCP and UDP) parses and compiles', () => {
  const manifest = appFixture(mumbleLike());
  assert.equal(manifest.noWebAddress, true);
  assert.equal(manifest.webPage, false);
  assert.equal(manifest.howToConnect, 'Install Mumble on your computer or phone and add this server.');
  const [main] = manifest.containers;
  assert.equal(main.port, undefined);
  assert.deepEqual(main.ports, [{ name: 'voice', protocol: 'both', containerPort: 64738, host: 64738, flexible: false, description: 'Voice and text chat' }]);
  assert.equal(main.healthCheck?.type, 'tcp');
  assert.equal((main.healthCheck as { port: number }).port, 64738);
  // No health: the first TCP port is checked; with only UDP ports there is no check.
  assert.equal(appFixture(mumbleLike({ health: undefined })).containers[0].healthCheck?.type, 'tcp');
  const udpOnly = appFixture(mumbleLike({ health: undefined, ports: [{ name: 'game', protocol: 'udp', container: 27015, host: 27015 }] }));
  assert.equal(udpOnly.containers[0].healthCheck, undefined);
  // An app with a web page compiles as before: no noWebAddress, no ports key.
  const plain = appFixture();
  assert.equal(Object.hasOwn(plain, 'noWebAddress'), false);
  assert.equal(Object.hasOwn(plain.containers[0], 'ports'), false);
  // A web app may declare extra ports (a torrent client's peers); a sidecar may too (flexible kept).
  const both = appFixture({ ports: [{ name: 'peers', protocol: 'both', container: 6881, host: 6881, flexible: true }],
    sidecars: [{ name: 'broker', image: `ghcr.io/example/broker${PIN}`, ports: [{ name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 }] }],
    requires: { youeye: '>=0.6.21' } });
  assert.equal(both.noWebAddress, undefined);
  assert.equal(both.containers.find((container) => container.primary)!.ports![0].flexible, true);
  assert.equal(both.containers.find((container) => container.name === 'broker')!.ports![0].host, 1883);
});

test('an app that may join the home network declares ports only on its sidecars', () => {
  rejects(() => parseApp(appYAML({ ports: [{ name: 'web-alt', protocol: 'tcp', container: 8081, host: 8081 }], lan: { reason: 'finds devices' },
    requires: { youeye: '>=0.6.21' } })), /an app with lan: is reached at its own address on the home network/);
  parseApp(appYAML({ lan: { reason: 'finds devices' }, requires: { youeye: '>=0.6.21' },
    sidecars: [{ name: 'broker', image: `ghcr.io/example/broker${PIN}`, ports: [{ name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 }] }] }));
});

test('an app without port provides only with a port: connections never guess one', () => {
  const mqtt = { name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 };
  rejects(() => parseApp(appYAML(mumbleLike({ health: undefined, ports: [mqtt], provides: [{ type: 'mqtt' }] }))),
    /provides\.0\.port.*an app without port is reached on the port of what it provides: provides needs port/);
  const broker = appFixture(mumbleLike({ health: undefined, ports: [mqtt], provides: [{ type: 'mqtt', port: 1883 }] }));
  assert.deepEqual(broker.provides, [{ type: 'mqtt', description: undefined, port: 1883, scope: 'user' }]);
  // An app with a web page provides without a port as before (connections use its web page's port).
  parseApp(appYAML({ provides: [{ type: 'indexer' }] }));
});

test('an app provides ai-models once, on the port of its OpenAI-compatible API', () => {
  const ollama = appFixture({ provides: [{ type: 'ai-models', port: 11434 }], requires: { youeye: '>=0.10.0' } });
  assert.deepEqual(ollama.provides, [{ type: 'ai-models', description: undefined, port: 11434, scope: 'user' }]);
  rejects(() => parseApp(appYAML({ provides: [{ type: 'ai-models', port: 11434 }, { type: 'ai-models', port: 4000 }], requires: { youeye: '>=0.10.0' } })),
    /provides\.1\.type.*an app provides ai-models once/);
  rejects(() => parseApp(appYAML({ provides: [{ type: 'ai-models' }], requires: { youeye: '>=0.10.0' } })),
    /provides\.0\.port.*type: ai-models needs port/);
  // Beside other things it provides.
  parseApp(appYAML({ provides: [{ type: 'indexer' }, { type: 'ai-models', port: 8080 }], requires: { youeye: '>=0.10.0' } }));
});

test('an app with neither port nor ports is refused', () => {
  rejects(() => parseApp(appYAML({ port: undefined, health: undefined })), /port is required: the app's web page, or ports:/);
});

test('host ports below 1024 or kept for the box are refused', () => {
  rejects(() => parseApp(appYAML(mumbleLike({ ports: [{ ...voice, host: 80 }] }))), /ports\.0\.host.*ports below 1024 are kept for the box itself/);
  rejects(() => parseApp(appYAML(mumbleLike({ ports: [{ ...voice, host: 5432 }] }))), /ports\.0\.host.*port 5432 is kept for the box's own services/);
  rejects(() => parseApp(appYAML(mumbleLike({ ports: [{ ...voice, host: 47443 }] }))), /port 47443 is kept/);
  rejects(() => parseApp(appYAML(mumbleLike({ ports: [{ ...voice, host: 70000 }] }))), /ports/);
  // The container side may be any port (a game server on 27015, a broker on 1883, a service on 80 inside).
  parseApp(appYAML(mumbleLike({ health: undefined, ports: [{ ...voice, container: 80, host: 8080 }] })));
});

test('port names are unique in the app (sidecars included), host ports per protocol too; at most 16 ports', () => {
  rejects(() => parseApp(appYAML(mumbleLike({ ports: [voice, { ...voice, host: 64739 }] }))), /duplicate port "voice"/);
  rejects(() => parseApp(appYAML(mumbleLike({
    sidecars: [{ name: 'side', image: `ghcr.io/example/side${PIN}`, ports: [{ ...voice, host: 64739 }] }],
  }))), /duplicate port "voice"/);
  rejects(() => parseApp(appYAML(mumbleLike({ ports: [voice, { name: 'other', protocol: 'udp', container: 1, host: 64738 }] }))),
    /two ports of the app use host port 64738 \(udp\)/);
  // The same number for TCP on one port and UDP on another is two ports, not a clash.
  parseApp(appYAML(mumbleLike({ ports: [{ ...voice, protocol: 'tcp' }, { name: 'voice-udp', protocol: 'udp', container: 64738, host: 64738 }] })));
  const many = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `p${index}`, protocol: 'tcp', container: 2000 + index, host: 20000 + index }));
  parseApp(appYAML(mumbleLike({ health: undefined, ports: many(16) })));
  rejects(() => parseApp(appYAML(mumbleLike({ health: undefined, ports: many(17) }))), /ports/);
  rejects(() => parseApp(appYAML(mumbleLike({ health: undefined, ports: many(10),
    sidecars: [{ name: 'side', image: `ghcr.io/example/side${PIN}`, ports: many(7).map((port) => ({ ...port, name: `s${port.name}`, host: port.host + 100 })) }],
  }))), /an app declares at most 16 ports/);
  rejects(() => parseApp(appYAML(mumbleLike({ ports: [{ ...voice, name: 'Voice' }] }))), /a port name is 1–24 chars/);
  rejects(() => parseApp(appYAML(mumbleLike({ ports: [{ ...voice, protocol: 'sctp' }] }))), /ports\.0\.protocol/);
});

test('without port: no sign-in, gate, public access, surfaces, API or proxy; web_page: true and path health refused', () => {
  rejects(() => parseApp(appYAML(mumbleLike({ sso }))), /sso needs a web page: an app without port cannot have it/);
  rejects(() => parseApp(appYAML(mumbleLike({ public_access: true }))), /public_access needs a web page/);
  rejects(() => parseApp(appYAML(mumbleLike({ listing: { description: 'x', web_page: true } }))), /web_page: true needs port/);
  rejects(() => parseApp(appYAML(mumbleLike({ health: '/health' }))), /an app without port has no web page to check/);
  rejects(() => parseApp(appYAML(mumbleLike({ health: { tcp: 1234 } }))), /health\.tcp must be a TCP port of the app's own ports/);
  rejects(() => parseApp(appYAML(mumbleLike({ health: { tcp: 27015 }, ports: [{ name: 'game', protocol: 'udp', container: 27015, host: 27015 }] }))),
    /health\.tcp must be a TCP port/);
  rejects(() => parseApp(appYAML({ health: { tcp: 8080 }, ports: [{ name: 'web', protocol: 'tcp', container: 8080, host: 18080 }] })),
    /health\.tcp is for an app without port/);
  rejects(() => parseApp(appYAML(mumbleLike({ image: undefined, source: { node: '24' }, health: undefined }))), /an app with source: has a web page/);
  rejects(() => parseApp(appYAML(mumbleLike({ listing: { description: 'x', how_to_connect: 'x'.repeat(1001) } }))), /how_to_connect/);
});

// ─── Away from home (`remote_access:`) ─────────────────────

const tailscaleLike = (remote: Record<string, unknown> = {}, changes: Record<string, unknown> = {}) => ({
  port: undefined, internet: true, health: { command: ['tailscale', 'status', '--json', '--peers=false'] },
  remote_access: { network: 'Tailscale', routes: 'advertised', console: 'https://login.tailscale.com/admin/machines',
    status: ['/usr/local/bin/status'], exit_node: true, get_app: 'https://tailscale.com/download', ...remote },
  env: { TS_ROUTES: '${remote_access.routes}', TS_EXTRA_ARGS: '--advertise-exit-node=${remote_access.exit_node}' },
  requires: { youeye: '>=0.10.0' }, ...changes,
});

test('remote_access: an app with no port and no ports parses and compiles with it; its main container has no port', () => {
  const manifest = appFixture(tailscaleLike());
  assert.deepEqual(manifest.capabilities?.remote_access, {
    network: 'Tailscale', routes: 'advertised', console: 'https://login.tailscale.com/admin/machines',
    status: ['/usr/local/bin/status'], exitNode: true, getApp: 'https://tailscale.com/download',
  });
  assert.equal(manifest.noWebAddress, true);
  const [main] = manifest.containers;
  assert.equal(main.port, undefined);
  assert.equal(main.ports, undefined);
  assert.equal(main.network, 'internet');
  assert.equal(main.healthCheck?.type, 'command');
  // Only network and routes are required; dashboard apps need no exit node.
  const minimal = appFixture(tailscaleLike({ console: undefined, status: undefined, exit_node: undefined, get_app: undefined },
    { env: undefined, health: undefined }));
  assert.deepEqual(minimal.capabilities?.remote_access, { network: 'Tailscale', routes: 'advertised' });
  assert.equal(minimal.containers[0].healthCheck, undefined);
  // An app without it compiles as before.
  assert.equal(Object.hasOwn(appFixture().capabilities ?? {}, 'remote_access'), false);
});

test('remote_access: needs internet, never lan:, lan_access:, a web page or public access; its fields are checked', () => {
  rejects(() => parseApp(appYAML(tailscaleLike({}, { internet: undefined }))), /internet.*needs internet: true/);
  rejects(() => parseApp(appYAML(tailscaleLike({}, { internet: false }))), /needs internet: true/);
  rejects(() => parseApp(appYAML(tailscaleLike({}, { lan: { reason: 'x' } }))), /lan.*never joins the home network/);
  rejects(() => parseApp(appYAML(tailscaleLike({}, { public_access: true }))), /public_access/);
  rejects(() => parseApp(appYAML(tailscaleLike({}, { port: 8080, health: '/health' }))), /port: an app with remote_access: has no web page/);
  rejects(() => parseApp(appYAML(tailscaleLike({}, { lan_access: { reason: 'x' } }))), /lan_access: .*"Your whole home network" switch/);
  rejects(() => parseApp(appYAML(tailscaleLike({}, { sso }))), /sso needs a web page/);
  rejects(() => parseApp(appYAML(tailscaleLike({}, { health: '/health' }))), /an app without port has no web page to check/);
  rejects(() => parseApp(appYAML(tailscaleLike({ routes: 'everything' }))), /remote_access\.routes/);
  rejects(() => parseApp(appYAML(tailscaleLike({ routes: undefined }))), /remote_access\.routes/);
  rejects(() => parseApp(appYAML(tailscaleLike({ network: '' }))), /remote_access\.network/);
  rejects(() => parseApp(appYAML(tailscaleLike({ console: 'http://login.example.test' }))), /remote_access\.console/);
  rejects(() => parseApp(appYAML(tailscaleLike({ get_app: 'javascript:alert(1)' }))), /remote_access\.get_app/);
  rejects(() => parseApp(appYAML(tailscaleLike({ exit_node: false }))), /remote_access\.exit_node/);
  rejects(() => parseApp(appYAML(tailscaleLike({ status: [] }))), /remote_access\.status/);
  rejects(() => parseApp(appYAML(tailscaleLike({ extra: 1 }))), /remote_access/);
  rejects(() => parseApp(appYAML(tailscaleLike({ status: ['/bin/sh', '-c', 'echo ${app.id}'] }))),
    /remote_access\.status\[2\]: remote_access: is read as written, with no variables/);
  rejects(() => parseApp(appYAML(mumbleLike({ image: undefined, source: { node: '24' }, health: undefined, ports: undefined, port: 3000,
    internet: true, remote_access: { network: 'X', routes: 'dashboard' } }))), /remote_access: is for container apps/);
});

test('the away-from-home variables: platform.lan_* for any app, remote_access.* only with it, all only where a change renders again', () => {
  const lan = appFixture({ env: { LAN: '${platform.lan_address}', NET: '${platform.lan_cidr}' } });
  assert.equal(lan.env_mapping.LAN, '${platform.lan_address}');
  rejects(() => parseApp(appYAML({ env: { R: '${remote_access.routes}' } })), /needs `remote_access:` in the manifest/);
  rejects(() => parseApp(appYAML(tailscaleLike({ exit_node: undefined }))),
    /\$\{remote_access\.exit_node\} needs `exit_node: true` under remote_access:/);
  parseApp(appYAML(tailscaleLike({ exit_node: undefined }, { env: { TS_ROUTES: '${remote_access.routes}' } })));
  // Not in a job, a setup file or anywhere a change does not render again.
  rejects(() => parseApp(appYAML({ health: { command: ['check', '${platform.lan_address}'] } })),
    /health\.command\[1\]: \$\{platform\.lan_address\} works only in env, command and files\[\]\.template/);
  rejects(() => parseApp(appYAML({ data: ['/data'], jobs: [{ name: 'prep', image: `ghcr.io/example/prep${PIN}`, env: { A: '${platform.lan_cidr}' } }] })),
    /jobs\[0\]\.env\.A: .* not a job's/);
  assert.match(checkVariable('platform.lan_address', { sidecars: new Map(), database: false, sso: false, smtp: false, ai: false, exec: false,
    setupFor: 'install' }) ?? '', /not available in setup files/);
  assert.match(checkVariable('remote_access.routes', { sidecars: new Map(), database: false, sso: false, smtp: false, ai: false, exec: false,
    remoteAccess: { exitNode: false }, setupFor: 'install' }) ?? '', /not available in setup files/);
  // Files and sidecars may use them.
  parseApp(appYAML(tailscaleLike({}, { files: [{ path: '/etc/ts/routes', template: '${remote_access.routes}' }],
    sidecars: [{ name: 'side', image: `ghcr.io/example/side${PIN}`, env: { R: '${remote_access.routes}' } }] })));
});

// ─── The GPU ─────────────────────────────────────

const openvino = `ghcr.io/example/ml-openvino${PIN}`;
const gpuSetup = (changes: Record<string, unknown> = {}) => stringify({
  schema: 'youeye.setup.v1', for: 'gpu',
  steps: [{ http: { method: 'POST', path: '/config', body: { accel: '${gpu.vendor}', device: '${gpu.render}', on: '${gpu.on}' } } }],
  ...changes,
});

test('gpu: compiles into the model on the app and on sidecars; an app without it compiles as before', () => {
  const manifest = appFixture({
    gpu: { use: ['video'] },
    sidecars: [{ name: 'ml', image: `ghcr.io/example/ml${PIN}`,
      gpu: { use: ['compute'], need: 'optional', images: { intel: openvino }, gid: 44, mode: '660', memory: 6144 } }],
    requires: { youeye: '>=0.6.22' },
  });
  const main = manifest.containers.find((container) => container.primary)!;
  assert.deepEqual(main.gpu, { use: ['video'], need: 'optional' });
  assert.deepEqual(manifest.containers.find((container) => container.name === 'ml')!.gpu,
    { use: ['compute'], need: 'optional', images: { intel: openvino }, gid: 44, mode: '0660', memory: 6144 });
  const plain = appFixture();
  assert.equal(Object.hasOwn(plain.containers[0], 'gpu'), false);
  assert.deepEqual(plain, appFixture(), 'an old manifest parses unchanged');
});

test('gpu: use is video and/or compute, images are pinned and for sidecars only, native apps and own databases take none', () => {
  rejects(() => parseApp(appYAML({ gpu: { use: [] } })), /gpu\.use/);
  rejects(() => parseApp(appYAML({ gpu: { use: ['mining'] } })), /gpu\.use/);
  rejects(() => parseApp(appYAML({ gpu: { use: ['video', 'video'] } })), /at most once/);
  rejects(() => parseApp(appYAML({ gpu: { use: ['video'], need: 'always' } })), /gpu\.need/);
  rejects(() => parseApp(appYAML({ gpu: { use: ['video'], vendor: 'nvidia' } })), /unknown field "vendor"/);
  rejects(() => parseApp(appYAML({ gpu: { use: ['video'], images: { intel: openvino } } })), /images is for sidecars/);
  rejects(() => parseApp(appYAML({ gpu: { use: ['video'], memory: 256 } })), /gpu\.memory/);
  rejects(() => parseApp(appYAML({ gpu: { use: ['video'], memory: 6144.5 } })), /gpu\.memory/);
  rejects(() => parseApp(appYAML({ gpu: { use: ['video'], need: 'required', memory: 6144 } })), /cannot go with need: required/);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'ml', image: `ghcr.io/example/ml${PIN}`, gpu: { use: ['compute'], images: {} } }] })),
    /images names an image for intel or amd/);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'ml', image: `ghcr.io/example/ml${PIN}`, gpu: { use: ['compute'], images: { nvidia: openvino } } }] })),
    /unknown field "nvidia"/);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'ml', image: `ghcr.io/example/ml${PIN}`, gpu: { use: ['compute'], images: { intel: 'ghcr.io/example/ml:openvino' } } }] })),
    /sidecars\[0\]\.gpu\.images\.intel: image must be pinned/);
  rejects(() => parseApp(appYAML({ image: undefined, source: { node: '24' }, gpu: { use: ['video'] } })), /gpu: is for container apps/);
  rejects(() => parseApp(appYAML({
    database: { sidecar: 'db', name: 'demo', user: 'demo' },
    sidecars: [{ name: 'db', image: `ghcr.io/example/postgres${PIN}`, gpu: { use: ['compute'] } }],
  })), /own database sidecar does not use the GPU/);
});

test('setup/gpu.yaml: for an app with gpu:, the only file that reads ${gpu.*}', () => {
  const parsed = parseAppSource({ manifest: appYAML({ gpu: { use: ['video'] }, requires: { youeye: '>=0.6.22' } }), setups: { 'setup/gpu.yaml': gpuSetup() } });
  assert.equal(parsed.setups[0].setup.for, 'gpu');
  // Without gpu: the file is refused, and so are the variables.
  rejects(() => parseAppSource({ manifest: appYAML(), setups: { 'setup/gpu.yaml': gpuSetup() } }), /gpu/);
  rejects(() => parseAppSource({ manifest: appYAML(), setups: { 'setup/gpu.yaml': gpuSetup({ steps: [{ wait: { http: '/health' } }] }) } }),
    /a for: gpu file needs gpu: in the manifest/);
  // Only there: not in the manifest, not in another setup file.
  rejects(() => parseApp(appYAML({ gpu: { use: ['video'] }, env: { ACCEL: '${gpu.vendor}' } })), /only available in the gpu setup file/);
  rejects(() => parseAppSource({
    manifest: appYAML({ gpu: { use: ['video'] } }),
    setups: { 'setup/install.yaml': setup({ for: 'install', steps: [{ http: { method: 'POST', path: '/x', body: { a: '${gpu.on}' } } }] }) },
  }), /only available in the gpu setup file/);
  // A source that cannot list folders fetches setup/gpu.yaml only for an app that asks.
  assert.ok(setupFileNames(parseApp(appYAML({ gpu: { use: ['video'] } }))).includes('setup/gpu.yaml'));
  assert.ok(!setupFileNames(parseApp(appYAML())).includes('setup/gpu.yaml'));
});

// ─── Notifications into YouEye ────────────────────────────

const personKey = { auth: [{ id: 'own', principal: 'user', scheme: 'header:X-Api-Key', provision: 'setup' }] };
const apiUserSetup = (keep: Array<Record<string, unknown>> = []) => setup({ for: 'api-user', steps: [
  { http: { path: '/me', save: { made: 'key', account: 'id' } } },
  { keep: { into: 'vault', name: 'key', value: '${vars.made}' } }, ...keep.map((item) => ({ keep: item })),
] });

test('notify: its env joins the app\'s, and the audience is everyone unless the manifest says admins', () => {
  const compiled = appFixture({ env: { A: '1' }, notify: { env: { NTFY: '${notify.ntfy_url}', TOKEN: '${notify.token}' } } });
  assert.deepEqual(compiled.notify, { audience: 'everyone' });
  assert.deepEqual(compiled.env_mapping, { A: '1', NTFY: '${notify.ntfy_url}', TOKEN: '${notify.token}' });
  assert.deepEqual(appFixture({ notify: { audience: 'admins' } }).notify, { audience: 'admins' });
  assert.equal('notify' in appFixture(), false);
  rejects(() => appFixture({ notify: { audience: 'all' } }), /notify\.audience/);
  rejects(() => appFixture({ notify: { to: 'x' } }), /unknown field "to"/);
});

test('${notify.*} needs notify:, and works only where turning them on renders again', () => {
  rejects(() => parseApp(appYAML({ env: { A: '${notify.url}' } })), /needs `notify:` in the manifest/);
  assert.ok(parseApp(appYAML({ notify: {}, sidecars: [{ name: 'worker', image: `worker${PIN}`, env: { A: '${notify.webhook_url}' } }] })));
  rejects(() => parseApp(appYAML({ notify: {}, jobs: [{ name: 'migrate', image: `demo${PIN}`, env: { A: '${notify.url}' } }] })), /not a job's/);
  const http = { http: { method: 'POST', path: '/x', body: { url: '${notify.webhook_url}' } } };
  rejects(() => parseAppSource({ manifest: appYAML({ notify: {} }), setups: { 'setup/install.yaml': setup({ for: 'install', steps: [http] }) } }),
    /only available in the manifest and in setup\/notify\.yaml/);
  assert.equal(parseAppSource({ manifest: appYAML({ notify: {} }), setups: { 'setup/notify.yaml': setup({ for: 'notify', steps: [http], remove: [structuredClone(http)] }) } })
    .setups[0].setup.for, 'notify');
});

test('setup/notify.yaml and setup/notify-user.yaml: only with notify:, the second with a person\'s key, and neither keeps', () => {
  const file = (purpose: string, steps: unknown[] = [{ wait: { http: '/health' } }]) => setup({ for: purpose, steps });
  rejects(() => parseAppSource({ manifest: appYAML(), setups: { 'setup/notify.yaml': file('notify') } }), /a for: notify file needs notify:/);
  rejects(() => parseAppSource({ manifest: appYAML({ notify: {} }), setups: { 'setup/notify-user.yaml': file('notify-user') } }), /it needs an api\.auth entry/);
  const own = { manifest: appYAML({ notify: {}, api: personKey }) };
  const person = { http: { method: 'PUT', path: '/me', headers: { 'X-Api-Key': '${vault.key}' }, body: { name: '${person.username}', url: '${notify.webhook_url}' } } };
  assert.ok(parseAppSource({ ...own, setups: { 'setup/api-user.yaml': apiUserSetup(), 'setup/notify-user.yaml': file('notify-user', [person]) } }));
  rejects(() => parseAppSource({ ...own, setups: { 'setup/api-user.yaml': apiUserSetup(), 'setup/notify-user.yaml': file('notify-user', [{ http: { path: '/${person.username}' } }]) } }),
    /person\.username/);
  rejects(() => parseAppSource({ manifest: appYAML({ notify: {} }), setups: { 'setup/notify.yaml': file('notify', [{ http: { path: '/x', headers: { A: '${vault.key}' } } }]) } }), /vault/);
  rejects(() => parseAppSource({ ...own, setups: { 'setup/api-user.yaml': apiUserSetup(),
    'setup/notify-user.yaml': file('notify-user', [{ keep: { into: 'vault', name: 'x', value: '1' } }]) } }), /has no keep step/);
  assert.ok(setupFileNames(parseApp(appYAML({ notify: {} }))).includes('setup/notify.yaml'));
  assert.ok(!setupFileNames(parseApp(appYAML())).includes('setup/notify.yaml'));
});

test('notify.account, items and inbox read with a person\'s own key', () => {
  const inbox = { path: '/api/notifications?all=false', list: 'data', id: 'id', changed: 'updated_at', when: { unread: true }, title: '{subject.title}', link: '{subject.html_url}' };
  for (const field of [{ items: { path: '/Items/{id}' } }, { inbox }]) {
    rejects(() => parseApp(appYAML({ notify: field })), /each person's own key/);
    assert.ok(parseApp(appYAML({ notify: field, api: personKey })));
  }
  const manifest = appYAML({ notify: { account: 'account' }, api: personKey });
  rejects(() => parseAppSource({ manifest, setups: { 'setup/api-user.yaml': apiUserSetup() } }), /keeps no vault value named "account"/);
  const parsed = parseAppSource({ manifest, setups: { 'setup/api-user.yaml': apiUserSetup([{ into: 'vault', name: 'account', value: '${vars.account}' }]) } });
  assert.equal(parsed.app.notify?.account, 'account');
  const bad = (change: Record<string, unknown>) => parseApp(appYAML({ notify: { inbox: { ...inbox, ...change } }, api: personKey }));
  rejects(() => bad({ path: 'https://elsewhere.example/x' }), /inbox\.path/);
  rejects(() => bad({ path: '/x/${secret.a}' }), /inbox\.path/);
  rejects(() => bad({ title: undefined }), /title or titles/);
  rejects(() => bad({ titles: { 1: 'New video' } }), /kind and titles go together/);
  rejects(() => bad({ title: '{a b}' }), /inbox\.title/);
  assert.ok(bad({ title: undefined, kind: 'type', titles: { 1: 'New video: {video.name}' } }));
  assert.ok(bad({ when: { read_at: null } }));
  for (const path of ['/Items', '/Items/{id}/{id}', '//x/{id}', '/../{id}']) rejects(() => parseApp(appYAML({ notify: { items: { path } }, api: personKey })), /items\.path/);
});

// ─── Compose features: short names, command health ─────────

const valkey = (changes: Record<string, unknown> = {}) => ({ name: 'redis', image: `docker.io/valkey/valkey${PIN}`, ...changes });

test('aliases: more short names for main and sidecars; id, localhost, main and a name used twice are refused', () => {
  const compiled = appFixture({ aliases: ['server'], sidecars: [valkey({ aliases: ['cache'] })] });
  assert.deepEqual(compiled.containers.find((c) => c.name === 'redis')?.aliases, ['cache']);
  assert.deepEqual(compiled.containers.find((c) => c.name === 'main')?.aliases, ['server']);
  assert.equal(appFixture({ sidecars: [valkey()] }).containers[0].aliases, undefined);
  for (const reserved of ['id', 'localhost', 'main']) {
    rejects(() => parseApp(appYAML({ sidecars: [valkey({ aliases: [reserved] })] })), /alias cannot be id/);
  }
  rejects(() => parseApp(appYAML({ sidecars: [valkey({ aliases: ['app-other'] })] })), /cannot start with app- or youeye-/);
  rejects(() => parseApp(appYAML({ sidecars: [valkey(), { name: 'db', image: `postgres${PIN}`, aliases: ['redis'] }] })),
    /sidecars\.1\.aliases\.0: the name "redis" is used twice/);
  rejects(() => parseApp(appYAML({ aliases: ['cache'], sidecars: [valkey({ aliases: ['cache'] })] })), /"cache" is used twice/);
  rejects(() => parseApp(appYAML({ sidecars: [valkey({ aliases: ['a', 'b', 'c', 'd', 'e'] })] })), /aliases/);
  rejects(() => parseApp(appYAML({ aliases: ['server'] })), /an app without sidecars has none/);
});

test('health.command: on main (with or without a web page) and on sidecars; empty or with a NUL refused', () => {
  const compiled = appFixture({ sidecars: [valkey({ health: { command: ['valkey-cli', 'ping'], timeout: 60 } })] });
  assert.deepEqual(compiled.containers[0].healthCheck,
    { type: 'command', command: ['valkey-cli', 'ping'], timeout: 60_000, retries: 3, startPeriod: 0, autoRestart: true });
  assert.equal(appFixture({ health: { command: ['/bin/check'] } }).containers[0].healthCheck?.type, 'command');
  const noPort = appFixture({ port: undefined, health: { command: ['mosquitto_sub', '-t', '$SYS/#', '-C', '1'] },
    ports: [{ name: 'mqtt', protocol: 'tcp', container: 1883, host: 1883 }] });
  assert.deepEqual(noPort.containers[0].healthCheck && 'command' in noPort.containers[0].healthCheck
    ? noPort.containers[0].healthCheck.command : null, ['mosquitto_sub', '-t', '$SYS/#', '-C', '1']);
  assert.equal(noPort.containers[0].healthCheck?.timeout, 120_000);
  rejects(() => parseApp(appYAML({ health: { command: [] } })), /health/);
  rejects(() => parseApp(appYAML({ sidecars: [valkey({ health: { command: ['a\0b'] } })] })), /health/);
  rejects(() => parseApp(appYAML({ health: { command: ['x'], path: '/health' } })), /health/);
});

test('jobs: compile apart from the containers, with main\'s data at their own paths; pinned, from main only, unique names', () => {
  const job = (changes: Record<string, unknown> = {}) => ({ name: 'migrate', image: `docker.io/library/busybox${PIN}`, ...changes });
  const compiled = appFixture({
    data: ['/data', { path: '/tmp/cache', kind: 'cache' }],
    sidecars: [valkey()],
    jobs: [job({ command: ['/bin/migrate', '${secret.key}'], env: { MODE: 'up' }, data: [{ path: '/srv', from: 'main', main_path: '/data' }], when: ['update'], timeout: 60 }),
      job({ name: 'seed', data: [{ path: '/data', from: 'main' }] })],
    secrets: { key: {} },
  });
  // Jobs never count as containers (names, inventory, backups and the prober see only main and the sidecars).
  assert.deepEqual(compiled.containers.map((c) => c.name).sort(), ['main', 'redis']);
  assert.deepEqual(compiled.jobs, [
    { name: 'migrate', image: `docker.io/library/busybox${PIN}`, command: ['/bin/migrate', '${secret.key}'],
      environment: { MODE: 'up' }, data: [{ path: '/srv', mainPath: '/data' }], when: ['update'], timeout: 60_000 },
    { name: 'seed', image: `docker.io/library/busybox${PIN}`, environment: {}, data: [{ path: '/data', mainPath: '/data' }],
      when: ['install', 'update'], timeout: 600_000 },
  ]);
  assert.equal(appFixture({}).jobs, undefined);
  rejects(() => parseApp(appYAML({ jobs: [job({ image: 'docker.io/library/busybox:latest' })] })), /pin|digest|sha256/i);
  rejects(() => parseApp(appYAML({ data: ['/data'], jobs: [job({ data: [{ path: '/data', from: 'redis' }] })] })), /jobs\.0\.data/);
  rejects(() => parseApp(appYAML({ sidecars: [valkey()], jobs: [job({ name: 'redis' })] })), /"redis" is used twice/);
  rejects(() => parseApp(appYAML({ jobs: [job(), job()] })), /"migrate" is used twice/);
  rejects(() => parseApp(appYAML({ jobs: [job({ name: 'main' })] })), /reserved/);
  rejects(() => parseApp(appYAML({ jobs: [job({ when: ['install', 'install'] })] })), /when/);
  rejects(() => parseApp(appYAML({ jobs: [job({ timeout: 7200 })] })), /timeout/);
  rejects(() => parseApp(appYAML({ jobs: [job(), job({ name: 'b' }), job({ name: 'c' }), job({ name: 'd' }), job({ name: 'e' })] })), /jobs/);
  rejects(() => appFixture({ data: ['/data'], jobs: [job({ data: [{ path: '/data', from: 'main', main_path: '/elsewhere' }] })] }),
    /main has no data volume at \/elsewhere/);
  rejects(() => appFixture({ data: [{ path: '/tmp/cache', kind: 'cache' }], jobs: [job({ data: [{ path: '/c', from: 'main', main_path: '/tmp/cache' }] })] }),
    /cache/);
  rejects(() => parseApp(appYAML({ image: undefined, source: { node: '24', package: {
    url: 'https://example.com/app.tar', sha256: 'b'.repeat(64), size: 1000 } }, jobs: [job()] })), /container apps/);
});

test('routes: other web addresses compile with main as the default container; unique names, a known container, a web page', () => {
  const compiled = appFixture({
    sidecars: [valkey()],
    routes: [{ name: 'docs', port: 8081, description: 'The API documentation' }, { name: 'cache-ui', container: 'redis', port: 6380 }],
    env: { DOCS_URL: '${route.docs.url}', DOCS_HOST: '${route.docs.fqdn}' },
  });
  assert.deepEqual(compiled.routes, [
    { name: 'docs', container: 'main', port: 8081, description: 'The API documentation' },
    { name: 'cache-ui', container: 'redis', port: 6380 },
  ]);
  assert.equal(appFixture({}).routes, undefined);
  rejects(() => parseApp(appYAML({ routes: [{ name: 'docs', port: 8081 }], port: undefined })), /web page/);
  rejects(() => parseApp(appYAML({ routes: [{ name: 'docs', container: 'nope', port: 8081 }] })), /nope/);
  rejects(() => parseApp(appYAML({ routes: [{ name: 'docs', port: 8081 }, { name: 'docs', port: 8082 }] })), /docs/);
  rejects(() => parseApp(appYAML({ routes: [{ name: 'a-much-too-long-name', port: 8081 }] })), /routes\.0\.name/);
  rejects(() => parseApp(appYAML({ routes: [{ name: 'Docs', port: 8081 }] })), /routes\.0\.name/);
  rejects(() => parseApp(appYAML({ routes: [{ name: 'docs-', port: 8081 }] })), /routes\.0\.name/);
  rejects(() => parseApp(appYAML({ routes: ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name, port: 8081 })) })), /routes/);
  // A variable of a route the app does not declare is refused.
  rejects(() => parseApp(appYAML({ env: { X: '${route.docs.url}' } })), /route\.docs\.url/);
  rejects(() => parseApp(appYAML({ routes: [{ name: 'docs', port: 8081 }], env: { X: '${route.other.url}' } })), /route\.other\.url/);
});

// ─── credentials[].choose: a sign-in the owner chooses ───

/** A Hermes-shaped app: basic auth whose user name and password come from env and may be chosen and changed. */
const hermesCredentials = [{
  label: 'Dashboard', username: 'admin', password: 'admin_password', id: 'signin',
  choose: { username: 'name', password: true, change: 'restart' },
}];
const hermesEnv = { DASHBOARD_USER: '${credential.signin.username}', DASHBOARD_PASSWORD: '${secret.admin_password}' };

test('credentials: a Hermes-shaped entry parses and compiles; ${credential.<id>.username} renders the chosen user name', () => {
  const manifest = loadApp({ manifest: appYAML({ requires: { youeye: '>=0.10.0' }, credentials: hermesCredentials, env: hermesEnv }) });
  assert.deepEqual(manifest.credentials, [{
    label: 'Dashboard', username: 'admin', passwordSecret: 'admin_password', id: 'signin',
    choose: { username: 'name', password: true, change: 'restart', minLength: 8 },
  }]);
  // An entry without id or choose compiles as it always did.
  const plain = loadApp({ manifest: appYAML({ credentials: [{ label: 'Admin', username: 'admin', password: 'admin_password' }] }) });
  assert.deepEqual(plain.credentials, [{ label: 'Admin', username: 'admin', passwordSecret: 'admin_password' }]);
  // Password-only, install-only, url-safe with a longer minimum.
  const only = loadApp({ manifest: appYAML({
    credentials: [{ label: 'Admin', username: 'admin', password: 'pw', id: 'admin', choose: { password: true, password_chars: 'url-safe', min_length: 12 } }],
  }) });
  assert.deepEqual(only.credentials[0].choose, { password: true, change: 'none', passwordChars: 'url-safe', minLength: 12 });
  assert.equal(resolveVariables('${credential.signin.username}', { credential: { signin: { username: 'maria' } } }), 'maria');
  // Usable in command, files and setup files too.
  const install = stringify({ schema: 'youeye.setup.v1', for: 'install', steps: [
    { http: { method: 'POST', path: '/setup', body: { user: '${credential.signin.username}', pass: '${secret.admin_password}' } } },
  ] });
  loadApp({ manifest: appYAML({
    credentials: [{ ...hermesCredentials[0], username: 'admin@example.com', choose: { username: 'email', password: true } }],
    command: ['server', '--user', '${credential.signin.username}'],
    files: [{ path: '/config/users', template: '${credential.signin.username}:${secret.admin_password}\n' }],
  }), setups: { 'setup/install.yaml': install } });
});

test('credentials: id, choose and their places are checked', () => {
  const entry = (changes: Record<string, unknown>) => [{ ...hermesCredentials[0], ...changes }];
  rejects(() => parseApp(appYAML({ credentials: entry({ id: undefined }), env: hermesEnv })), /an entry with choose: has an id/);
  rejects(() => parseApp(appYAML({ credentials: entry({ id: 'Sign-in' }), env: hermesEnv })), /credentials\.0\.id: an id is/);
  rejects(() => parseApp(appYAML({ credentials: entry({ id: 'constructor' }), env: hermesEnv })), /an id is/);
  rejects(() => parseApp(appYAML({ credentials: [...hermesCredentials, { label: 'B', username: 'b', password: 'b', id: 'signin' }], env: hermesEnv })),
    /id "signin" is used by another credentials entry/);
  rejects(() => parseApp(appYAML({ credentials: entry({ choose: { change: 'restart' } }), env: hermesEnv })), /choose names username, password or both/);
  rejects(() => parseApp(appYAML({ credentials: entry({ choose: { username: 'name', min_length: 10 } }), env: hermesEnv })), /need password: true/);
  rejects(() => parseApp(appYAML({ credentials: entry({ choose: { password: true, min_length: 7 } }), env: hermesEnv })), /min_length/);
  rejects(() => parseApp(appYAML({ credentials: entry({ choose: { password: true, min_length: 129 } }), env: hermesEnv })), /min_length/);
  rejects(() => parseApp(appYAML({ credentials: entry({ choose: { username: 'handle' } }), env: hermesEnv })), /choose\.username/);
  rejects(() => parseApp(appYAML({ credentials: entry({ choose: { password: true, change: 'later' } }), env: hermesEnv })), /choose\.change/);
  rejects(() => parseApp(appYAML({ credentials: entry({ choose: { password: true, extra: 1 } }), env: hermesEnv })), /unknown field "extra"/);
  // The default user name must be one the owner could type.
  rejects(() => parseApp(appYAML({ credentials: entry({ username: 'admin user' }), env: hermesEnv })), /with choose\.username, the default must be/);
  rejects(() => parseApp(appYAML({ credentials: entry({ username: 'admin', choose: { username: 'email' } }), env: hermesEnv })), /the default must be an email/);
  // ${credential.<id>.username} needs a declared id, never in connect files, only where a change renders again.
  rejects(() => parseApp(appYAML({ env: { U: '${credential.signin.username}' } })), /names a credentials entry the app does not declare/);
  rejects(() => parseApp(appYAML({ credentials: hermesCredentials, env: { ...hermesEnv, X: '${credential.other.username}' } })), /does not declare/);
  rejects(() => parseApp(appYAML({ credentials: hermesCredentials, env: hermesEnv, health: { path: '/${credential.signin.username}' } })),
    /works only in env, command and files\[\]\.template/);
  const connects = [{ app: 'prowlarr', name: 'Indexers', setup: 'setup/connect-prowlarr.yaml' }];
  const connect = stringify({ schema: 'youeye.setup.v1', for: 'connect:prowlarr', steps: [
    { http: { target: 'peer', method: 'POST', path: '/api', body: { user: '${credential.signin.username}' } } },
  ] });
  rejects(() => parseAppSource({ manifest: appYAML({ credentials: hermesCredentials, env: hermesEnv, connects }), setups: { 'setup/connect-prowlarr.yaml': connect } }),
    /\$\{credential\.signin\.username\} is not available in connect files/);
});

test('credentials: a chosen user name on an API key, an unused one and a restart that changes nothing are refused', () => {
  // qBittorrent: the password is the API key connected apps sign in with, as the fixed user name.
  const qbit = [{ label: 'Web UI', username: 'admin', password: 'admin_password', id: 'webui', choose: { username: 'name', password: true, change: 'restart' } }];
  rejects(() => parseApp(appYAML({ credentials: qbit, api_key: { secret: 'admin_password' }, env: { U: '${credential.webui.username}', P: '${secret.admin_password}' } })),
    /only the password may be chosen/);
  parseApp(appYAML({ credentials: [{ ...qbit[0], choose: { password: true, change: 'restart' } }], api_key: { secret: 'admin_password' },
    env: { P: '${secret.admin_password}' } }));
  // change: restart with the password only in a setup file (an account in the app's database).
  rejects(() => parseApp(appYAML({ credentials: [{ label: 'A', username: 'admin', password: 'pw', id: 'a', choose: { password: true, change: 'restart' } }] })),
    /\$\{secret\.pw\} is in no env value, command or files\[\]\.template/);
  rejects(() => parseApp(appYAML({ credentials: hermesCredentials, env: { P: '${secret.admin_password}' } })),
    /\$\{credential\.signin\.username\} is in no env value/);
  // change: none may keep both in a setup file; a chosen user name must still reach the app somewhere.
  const install = stringify({ schema: 'youeye.setup.v1', for: 'install', steps: [
    { http: { method: 'POST', path: '/setup', form: { user: '${credential.a.username}', pass: '${secret.pw}' } } },
  ] });
  const db = [{ label: 'A', username: 'admin', password: 'pw', id: 'a', choose: { username: 'name', password: true } }];
  parseAppSource({ manifest: appYAML({ credentials: db }), setups: { 'setup/install.yaml': install } });
  rejects(() => parseAppSource({ manifest: appYAML({ credentials: db }), setups: {} }), /\$\{credential\.a\.username\} is used nowhere/);
  // A job runs once: a password only in a job's env is not applied by a restart.
  const restart = [{ label: 'A', username: 'admin', password: 'pw', id: 'a', choose: { password: true, change: 'restart' } }];
  rejects(() => parseApp(appYAML({ credentials: restart, data: ['/data'],
    jobs: [{ name: 'admin', image: `ghcr.io/example/admin${PIN}`, env: { P: '${secret.pw}' } }] })),
  /\$\{secret\.pw\} is in no env value, command or files\[\]\.template/);
  // The database's own password is never an account the owner chooses.
  rejects(() => parseApp(appYAML({ database: 'postgres', credentials: [{ ...restart[0], password: 'db_password' }],
    env: { P: '${secret.db_password}', DB: '${database.url}' } })), /db_password is the app database's own password/);
  // One secret, two entries: both choose it the same way, or neither may.
  const shared = [restart[0], { label: 'B', username: 'root', password: 'pw' }];
  rejects(() => parseApp(appYAML({ credentials: shared, env: { P: '${secret.pw}' } })), /credentials\[1\] uses the same secret \(pw\)/);
  parseApp(appYAML({ credentials: [restart[0], { ...restart[0], label: 'B', id: 'b' }], env: { P: '${secret.pw}' } }));
});

test('credentials: checkSignInValue and readSignInRequest', async () => {
  const { checkSignInValue, readSignInRequest, SignInValueError } = await import('../src/lib/market/app-format/sign-in');
  const both = { username: 'name' as const, password: true, change: 'restart' as const, minLength: 8 };
  const refused = (run: () => unknown, pattern: RegExp) => assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof SignInValueError);
    assert.equal(error.code, 'sign-in-invalid');
    assert.match(error.message, pattern);
    return true;
  });
  assert.equal(checkSignInValue(both, 'password', 'Corr3ct-horse!', 'signin'), 'Corr3ct-horse!');
  assert.equal(checkSignInValue(both, 'username', '  maria.k_1 ', 'signin'), 'maria.k_1');
  refused(() => checkSignInValue(both, 'password', 'seven77', 'signin'), /^signin password: must be 8–128 characters/);
  refused(() => checkSignInValue(both, 'password', "it's-a-pass", 'signin'), /no spaces, quotes, \$ or backslash/);
  refused(() => checkSignInValue(both, 'password', 'pa$$word123', 'signin'), /password/);
  refused(() => checkSignInValue(both, 'password', 'pass word 1', 'signin'), /password/);
  refused(() => checkSignInValue(both, 'password', 'back\\slash1', 'signin'), /password/);
  refused(() => checkSignInValue(both, 'password', 'x'.repeat(129), 'signin'), /password/);
  refused(() => checkSignInValue({ ...both, passwordChars: 'url-safe' }, 'password', 'mail@example', 'signin'), /letters, digits, dashes/);
  assert.equal(checkSignInValue({ ...both, passwordChars: 'url-safe' }, 'password', 'a-b_c.d~e9', 'signin'), 'a-b_c.d~e9');
  refused(() => checkSignInValue({ ...both, minLength: 12 }, 'password', 'elevenchars', 'signin'), /12–128/);
  refused(() => checkSignInValue(both, 'username', 'a:b', 'signin'), /^signin user name: must be/);
  refused(() => checkSignInValue(both, 'username', '.hidden', 'signin'), /user name/);
  refused(() => checkSignInValue(both, 'username', 'x'.repeat(65), 'signin'), /user name/);
  refused(() => checkSignInValue({ ...both, username: 'email' }, 'username', 'maria.example.com', 'signin'), /an email address/);
  refused(() => checkSignInValue({ ...both, username: 'email' }, 'username', 'maria@example', 'signin'), /an email address/);
  refused(() => checkSignInValue({ ...both, username: 'email' }, 'username', 'a:b@example.com', 'signin'), /an email address/);
  for (const unsafe of ["o'brien@example.com", 'a"b@example.com', '$(id)@example.com', 'a`id`@example.com', 'a\\b@example.com', 'a;b|c@example.com', '${secret.x}@example.com']) {
    refused(() => checkSignInValue({ ...both, username: 'email' }, 'username', unsafe, 'signin'), /an email address/);
  }
  assert.equal(checkSignInValue({ ...both, username: 'email' }, 'username', 'maria.k+box@mail.example.org', 'signin'), 'maria.k+box@mail.example.org');
  assert.equal(checkSignInValue({ ...both, username: 'email' }, 'username', 'maria@example.com', 'signin'), 'maria@example.com');
  refused(() => checkSignInValue({ password: true, change: 'restart', minLength: 8 }, 'username', 'maria', 'signin'), /cannot be chosen/);
  refused(() => checkSignInValue(both, 'password', 12345678, 'signin'), /must be text/);
  // The request's shape: entries by id, empty values dropped, nothing else.
  assert.deepEqual(readSignInRequest({ signin: { username: 'maria', password: '' }, other: { username: '' } }), { signin: { username: 'maria' } });
  assert.deepEqual(readSignInRequest(undefined), {});
  refused(() => readSignInRequest([]), /must be an object/);
  refused(() => readSignInRequest({ 'Bad-Id': { username: 'x' } }), /an entry id is/);
  refused(() => readSignInRequest({ signin: 'maria' }), /must be an object with username and password/);
  refused(() => readSignInRequest({ signin: { email: 'x' } }), /unknown field "email"/);
  refused(() => readSignInRequest({ signin: { password: 5 } }), /must be text/);
  // A refusal never holds the value.
  try { checkSignInValue(both, 'password', 'secret$value', 'signin'); } catch (error) { assert.doesNotMatch(String(error), /secret\$value/); }
});

test('persistent private folders opt out of backup, aliases and caches do not', () => {
  const excluded = { path: '/models', kind: 'config', backup: false };
  const file = { path: '/models/start.sh', mode: '0755', dir_mode: '0755', template: 'exec v2' };
  rejects(() => parseApp(appYAML({ data: [excluded], files: [file] })), /backed-up folder/);
  rejects(() => parseApp(appYAML({ data: [excluded], sidecars: [{ name: 'worker', image: `worker${PIN}`,
    data: [{ path: '/alias', from: 'main', main_path: '/models' }] }],
    files: [{ ...file, container: 'worker', path: '/alias/start.sh' }] })), /backed-up folder/);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'worker', image: `worker${PIN}`, data: [excluded] }],
    files: [{ ...file, container: 'worker' }] })), /backed-up folder/);
  const nested = { ...excluded, path: '/data/demo' };
  const dynamic = { ...file, path: '/data/${app.id}/start.sh' };
  rejects(() => parseApp(appYAML({ id: 'demo', data: ['/data', nested], files: [dynamic] })), /backed-up folder/);
  rejects(() => parseApp(appYAML({ id: 'demo', data: [nested], sidecars: [{ name: 'worker', image: `worker${PIN}`,
    data: ['/data', { path: '/data/demo', from: 'main' }] }],
    files: [{ ...dynamic, container: 'worker' }] })), /backed-up folder/);
  assert.doesNotThrow(() => parseApp(appYAML({ id: 'demo', data: ['/data', excluded], files: [dynamic] })));
  for (const kind of ['config', 'data', 'media']) {
    const app = loadApp({ manifest: appYAML({ data: [{ path: '/models', kind, backup: false }] }) });
    assert.equal(app.containers[0].volumes[0].backup, false);
  }
  rejects(() => parseApp(appYAML({ data: [{ path: '/tmp', kind: 'cache', backup: false }] })), /cache/);
  rejects(() => parseApp(appYAML({ shared: { media: { path: '/media', backup: false } } })), /shared folder/);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'worker', image: `worker${PIN}`,
    data: [{ path: '/models', from: 'main', backup: false }] }] })), /main/);
});

test('registry ports are preserved, a combined sidecar pin gives its digest-only replacement', async () => {
  const { freezeUpdateOCIImage } = await import('../src/lib/market/update-oci');
  const image = 'registry.example.org:5000/example/worker';
  const bad = image + ':3.106.0' + PIN;
  const replacement = new RegExp(image + PIN);
  rejects(() => parseApp(appYAML({ sidecars: [{ name: 'worker', image: bad }] })), replacement);
  await assert.rejects(freezeUpdateOCIImage(bad), replacement);
  assert.equal(parseApp(appYAML({ image: image + PIN })).image, image + PIN);
  const frozen = await freezeUpdateOCIImage(image + ':3.106.0', async () => new Response('{}'));
  assert.match(frozen.image, /^registry.example.org:5000\/example\/worker@sha256:[a-f0-9]{64}$/);
});

test('a helper update keeps the version in a comment and the same sidecar identity', async () => {
  const { createHash } = await import('node:crypto');
  const { addedSharedFolders } = await import('../src/lib/market/update-inventory');
  const { freezeUpdateOCIImage } = await import('../src/lib/market/update-oci');
  const repo = 'docker.io/ghostfolio/ghostfolio';
  const digest = createHash('sha256').update('{}').digest('hex');
  const pin = repo + '@sha256:' + digest;
  const manifest = (image: string, version: string) => loadApp({ manifest: appYAML({
    version, sidecars: [{ name: 'ghostfolio', image }],
  }).replace('    image:', '    # ' + version + '\n    image:') }, { market: true });
  rejects(() => manifest(repo + ':3.106.0@sha256:' + digest, '3.106.0'), new RegExp(pin));
  const before = manifest(repo + PIN, '3.105.0');
  const after = manifest(pin, '3.106.0');
  assert.deepEqual(addedSharedFolders(before, after), []);
  const helper = after.containers.find(c => c.name === 'ghostfolio')!;
  assert.equal((await freezeUpdateOCIImage(helper.image!, async () => new Response('{}'))).image, pin);
});

test('root-owned files are checked for the actual process user before start', async () => {
  const { checkConfigAccess } = await import('../src/lib/market/app-format/oci');
  const app = loadApp({ manifest: appYAML({ data: ['/youeye'], files: [{ path: '/youeye/start.sh', template: 'run' }] }) });
  assert.throws(() => checkConfigAccess(app, 'main', '65532'), /\/youeye.*65532.*0700/);
  for (const user of ['0:65532', 'root', undefined]) checkConfigAccess(app, 'main', user);
  app.configFiles[0].directoryPermission = '0o755';
  checkConfigAccess(app, 'main', '65532');
  app.configFiles[0].permission = '0o600';
  assert.throws(() => checkConfigAccess(app, 'main', 'app:app'), /file mode is 0600/);
});
