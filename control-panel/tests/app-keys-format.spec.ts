// App keys in the format (docs/app-manifest.md, "App keys"): `api.auth[]` values, `for: api-user`, `keep` steps, and that
// an installed app's frozen copy keeps loading whatever it says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'yaml';

import { AppFormatError, parseAppSource, readAppSource, setupFileNames, parseApp } from '../src/lib/market/app-format/parse';
import { loadFrozenApp } from '../src/lib/market/app-format/compile';
import { appDocument } from './fixtures/app-format';

const yaml = (value: unknown) => stringify(value, { aliasDuplicateObjects: false });
const userAuth = (changes: Record<string, unknown> = {}) => ({ id: 'own', principal: 'user', scheme: 'bearer', provision: 'setup', ...changes });
const apiUserFile = (steps: unknown[], extra: Record<string, unknown> = {}) => ({ schema: 'youeye.setup.v1', for: 'api-user', steps, ...extra });
const made = { http: { method: 'POST', path: '/api/keys', body: { owner: '${person.sub}', email: '${person.email}' },
  save: { made: 'secret', made_id: 'apiKey.id' } } };
const keepKey = { keep: { into: 'vault', name: 'key', value: '${vars.made}' } };
const keepId = { keep: { into: 'vault', name: 'key_id', value: '${vars.made_id}' } };
const makeKey = [made, keepKey, keepId];

function parse(manifest: Record<string, unknown>, setups: Record<string, unknown> = {}, lenient = false) {
  return parseAppSource({
    manifest: yaml({ requires: { youeye: '>=0.11.0' }, ...manifest }),
    setups: Object.fromEntries(Object.entries(setups).map(([name, value]) => [name, yaml(value)])),
  }, lenient ? { lenient: true } : {});
}

function refused(run: () => unknown, pattern: RegExp) {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof AppFormatError, String(error));
    assert.match(error.issues.join('\n'), pattern);
    return true;
  });
}

test('an app whose person keys YouEye makes has setup/api-user.yaml, which keeps the key in the vault', () => {
  const parsed = parse(appDocument({ api: { auth: [userAuth({ hint: 'Account settings → API keys', check: '/api/users/me' })] } }),
    { 'setup/api-user.yaml': apiUserFile(makeKey) });
  assert.equal(parsed.setups[0].setup.for, 'api-user');
  assert.ok(setupFileNames(parsed.app).includes('setup/api-user.yaml'));
  // Without the file, with a file for an app that makes no keys, and with a file that keeps no key: refused.
  refused(() => parse(appDocument({ api: { auth: [userAuth()] } })), /provision: setup for a person's key needs setup\/api-user\.yaml/);
  refused(() => parse(appDocument({ api: { auth: [userAuth({ provision: 'manual' })] } }), { 'setup/api-user.yaml': apiUserFile(makeKey) }),
    /a for: api-user file needs an api\.auth entry with principal: user and provision: setup/);
  refused(() => parse(appDocument({ api: { auth: [userAuth()] } }),
    { 'setup/api-user.yaml': apiUserFile([made, keepId]) }), /keeps the person's key: - keep: \{ into: vault, name: key/);
  // Only apps that make keys fetch the file.
  assert.ok(!setupFileNames(parse(appDocument()).app).includes('setup/api-user.yaml'));
});

test('an exec step saves what it printed; a keep step keeps a saved value when its if: holds', () => {
  const app = appDocument({ api: { auth: [userAuth()] } });
  const sql = { exec: { container: 'main', run: ['psql', '-tAc', "select make_key('${person.sub}')"], save: { made: '$' } } };
  parse(app, { 'setup/api-user.yaml': apiUserFile([sql, keepKey]) });
  // Checked before it is kept: the key's owner is the person; the same value from two steps only as alternatives.
  const owner = { http: { path: '/api/users/me', headers: { Authorization: 'Bearer ${vars.made}' }, save: { owner: 'oauthId' } } };
  const guarded = (value: string) => ({ keep: { ...keepKey.keep, value, if: { equals: ['${vars.owner}', '${person.sub}'] } } });
  parse(app, { 'setup/api-user.yaml': apiUserFile([sql, owner, guarded('${vars.made}'), guarded('${vars.made}')]) });
  refused(() => parse(app, { 'setup/api-user.yaml': apiUserFile([sql, keepKey, guarded('${vars.made}')]) }),
    /key is kept into vault by two steps without if:/);
  refused(() => parse(app, { 'setup/api-user.yaml': apiUserFile([sql, { keep: { into: 'vault', name: 'key' } }]) }), /keep\.value/);
  refused(() => parse(app, { 'setup/api-user.yaml': apiUserFile([{ exec: { ...sql.exec, keep: { into: 'vault', name: 'key' } } }, keepKey]) }),
    /exec/);
  refused(() => parse(app, { 'setup/api-user.yaml': apiUserFile([{ http: { ...made.http, keep: { into: 'vault', name: 'key' } } }, keepKey]) }),
    /http/);
  refused(() => parse(app, { 'setup/api-user.yaml': apiUserFile([sql, { keep: { into: 'vault', name: 'Key!', value: 'x' } }, keepKey]) }),
    /1–40 chars/);
});

test('a person\'s free-text values reach an app only encoded; ${person.sub} goes anywhere', () => {
  const app = appDocument({ api: { auth: [userAuth()] } });
  const withStep = (step: unknown) => ({ 'setup/api-user.yaml': apiUserFile([step, ...makeKey]) });
  parse(app, withStep({ exec: { run: ['manage.py', 'token', '${person.sub}'] } }));
  parse(app, withStep({ http: { method: 'GET', path: '/api/users/${person.sub}', if: { not_empty: '${person.email}' } } }));
  parse(app, withStep({ http: { method: 'POST', path: '/api/users', form: { email: '${person.email}', name: '${person.name}' } } }));
  parse(app, withStep({ keep: { into: 'vault', name: 'shown_as', value: '${person.name}', if: { not_empty: '${person.email}' } } }));
  refused(() => parse(app, withStep({ exec: { run: ['psql', '-c', "select '${person.name}'"] } })), /\$\{person\.name\} in a command/);
  refused(() => parse(app, withStep({ http: { path: '/api/users?email=${person.email}' } })), /\$\{person\.email\} in an http step's path/);
  refused(() => parse(app, withStep({ file: { path: '/config/user', text: '${person.username}' } })), /\$\{person\.username\} in a file/);
  // Person values are for api-user files only; vault values too.
  refused(() => parse(appDocument(), { 'setup/install.yaml': { schema: 'youeye.setup.v1', for: 'install', steps: [{ exec: { run: ['x', '${person.sub}'] } }] } }),
    /only available in the files run for one person/);
  refused(() => parse(appDocument(), { 'setup/install.yaml': { schema: 'youeye.setup.v1', for: 'install', steps: [{ exec: { run: ['x', '${vault.key}'] } }] } }),
    /only available in the files run for one person/);
});

test('keep into a secret the app declares, from steps: only, never from a person\'s run', () => {
  const install = (steps: unknown[], extra: Record<string, unknown> = {}) => ({
    'setup/install.yaml': { schema: 'youeye.setup.v1', for: 'install', steps, ...extra },
  });
  const save = { http: { method: 'POST', path: '/api/keys', save: { made: 'key' } } };
  const keepSecret = { keep: { into: 'secret', name: 'api_key', value: '${vars.made}' } };
  parse(appDocument({ secrets: { api_key: null }, api_key: { secret: 'api_key' } }), install([save, keepSecret]));
  refused(() => parse(appDocument(), install([save, keepSecret])), /keep into: secret names "api_key", which is not a secret of this app/);
  refused(() => parse(appDocument({ secrets: { api_key: null } }), install([{ wait: { http: '/health' } }], { remove: [save, keepSecret] })),
    /keep is for steps:, not remove:/);
  refused(() => parse(appDocument({ secrets: { api_key: null } }), install([save, keepKey])),
    /keep into: vault is only for a for: api-user file/);
  refused(() => parse(appDocument({ secrets: { api_key: null }, api: { auth: [userAuth()] } }),
    { 'setup/api-user.yaml': apiUserFile([...makeKey, keepSecret]) }), /keeps into: vault \(the person's key\), never an app secret/);
  refused(() => parse(appDocument({ api: { auth: [userAuth()] } }), { 'setup/api-user.yaml': apiUserFile([...makeKey, keepKey]) }),
    /key is kept into vault by two steps without if:/);
});

test('api.auth values: the strict parser takes only known ones; a frozen copy loads whatever it says', () => {
  const manual = (changes: Record<string, unknown>) => appDocument({ api: { auth: [userAuth({ provision: 'manual', ...changes })] } });
  for (const scheme of ['bearer', 'basic', 'token', 'header:X-Api-Key']) parse(manual({ scheme }));
  refused(() => parse(manual({ scheme: 'cookie' })), /scheme: "cookie" is not bearer, basic, token or header:<Name>/);
  refused(() => parse(manual({ principal: 'robot' })), /principal: "robot" is not one of user, admin/);
  refused(() => parse(manual({ provision: 'generated' })), /provision: "generated" is not one of setup, manual, identity/);
  refused(() => parse(appDocument({ api: { auth: [{ id: 'admin', principal: 'admin', scheme: 'bearer', provision: 'setup', hint: 'x' }] } })),
    /hint: a hint is for a person's own key/);
  refused(() => parse(appDocument({ api: { auth: [userAuth({ provision: 'manual' }), userAuth({ id: 'other', provision: 'manual' })] } })),
    /one entry for a person's own key/);
  refused(() => parse(appDocument({ api: { auth: [userAuth({ provision: 'manual' }), userAuth({ provision: 'identity' })] } })), /"own" is listed twice/);
  // The first format's example: an admin key YouEye makes; identity entries beside a person key.
  parse(appDocument({ api: { auth: [{ id: 'admin', principal: 'admin', scheme: 'bearer', provision: 'setup' },
    userAuth({ provision: 'manual' }), { id: 'oidc', principal: 'user', scheme: 'bearer', provision: 'identity' }] } }));

  // An installed app's frozen copy written before these meanings (free text) still loads.
  const old = yaml(appDocument({ api: { auth: [{ id: 'x', principal: 'robot', scheme: 'cookie', provision: 'generated' }] } }));
  assert.equal(parseApp(old, { lenient: true }).api?.auth?.[0].principal, 'robot');
  assert.equal(loadFrozenApp({ manifest: old, setups: {} }).api?.auth?.[0].provision, 'generated');
});

test('a source that cannot list folders fetches setup/api-user.yaml only for an app that makes keys', async () => {
  const asked: string[] = [];
  const manifest = yaml({ requires: { youeye: '>=0.11.0' }, ...appDocument({ api: { auth: [userAuth()] } }) });
  const parsed = await readAppSource(manifest, async (name) => {
    asked.push(name);
    return name === 'setup/api-user.yaml' ? yaml(apiUserFile(makeKey)) : null;
  });
  assert.ok(asked.includes('setup/api-user.yaml'));
  assert.equal(parsed.setups.length, 1);
});
