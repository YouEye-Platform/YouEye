/**
 * The values the owner types for an app (`inputs:`, `${input.<name>}`): the install refuses until every required one
 * has a value, values live in the app's private folder (0700/0600), updates keep them and wait for a new required one,
 * a rollback deletes only what it wrote, and a secret value is never shown again.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  appInputStoreAt, checkUpdateInputs, findInputRequiredError, InputRequiredError, inputViews, installInputsRefusal, missingRequiredInputs,
  planInputChange, planInstallInputs, readAppInputs, readStoredInputs, removeSetInputs, setInputNames, setInputStep,
} from '../src/lib/market/app-inputs';
import { checkInputValue, InputValueError, isInputName, usesInput } from '../src/lib/market/app-format/inputs';
import { appSecretStoreAt, deleteAllAppSecretsAt } from '../src/lib/infrastructure/secrets';
import { parseApp } from '../src/lib/market/app-format/parse';
import { secretTerms, redactSetupText } from '../src/lib/market/setup-output';
import { appFixture } from './fixtures/app-format';

const INPUTS = {
  client_id: { label: 'Client ID', help: 'Create an app at the service and use ${app.url}/callback as its address.', link: 'https://developer.example.com/apps', required: true },
  client_secret: { label: 'Client secret', secret: true, required: true },
  region: { label: 'Region', default: 'eu' },
  note: { label: 'Note' },
};
const manifest = () => appFixture({
  requires: { youeye: '>=0.6.21' },
  inputs: INPUTS,
  env: { CLIENT_ID: '${input.client_id}', CLIENT_SECRET: '${input.client_secret}', REGION: '${input.region}' },
});
const source = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');

test('the install plan: given values win, kept values count, a missing required input refuses with what to ask', () => {
  const app = manifest();
  const plan = planInstallInputs(app, { client_id: ' abc ', client_secret: 's3cret-value', note: '' }, {});
  assert.deepEqual(plan.write, { client_id: 'abc', client_secret: 's3cret-value' }, 'trimmed; an empty value is no value');
  assert.deepEqual(plan.values, { client_id: 'abc', client_secret: 's3cret-value', region: 'eu', note: '' });

  // A restore or kept data supplies the stored ones; a given value replaces a stored one.
  const kept = planInstallInputs(app, { client_id: 'new' }, { client_id: 'old', client_secret: 'kept', region: null, note: 'n' });
  assert.deepEqual(kept.write, { client_id: 'new' });
  assert.deepEqual(kept.values, { client_id: 'new', client_secret: 'kept', region: 'eu', note: 'n' });

  assert.throws(() => planInstallInputs(app, { client_id: 'abc' }, {}), (error: unknown) => {
    assert.ok(error instanceof InputRequiredError);
    assert.equal(error.code, 'input-required');
    assert.deepEqual(error.inputs, [{ name: 'client_secret', label: 'Client secret', secret: true, required: true }]);
    assert.match(error.message, /Demo needs a value before it can be installed: Client secret \(client_secret\)\. .*youeye app install demo --set client_secret=…/);
    return true;
  });
  // With the address being installed at, the refusal's help names it.
  const help = { url: 'https://music.box.example.test', fqdn: 'music.box.example.test', subdomain: 'music', name: 'Demo', domain: 'box.example.test', siteName: 'Home' };
  assert.throws(() => planInstallInputs(app, { client_secret: 'b' }, {}, 'install', help), (error: unknown) =>
    error instanceof InputRequiredError && error.inputs[0].help === 'Create an app at the service and use https://music.box.example.test/callback as its address.');
  assert.match(source('lib/market/engine.ts'), /planInstallInputs\(manifest, config\.inputs, storedInputs, restoringBackup && !config\.inputs \? 'restore' : 'install', inputHelp\)/);
  assert.throws(() => planInstallInputs(app, {}, {}, 'restore'), /Demo cannot be restored: the backup has no value for Client ID \(client_id\), Client secret/);
  // A cause chain finds it (the engine wraps stage errors).
  const wrapped = new Error('stage failed', { cause: new InputRequiredError('demo', 'Demo', [app.inputs![0]]) });
  assert.equal(findInputRequiredError(wrapped)?.inputs[0].name, 'client_id');

  // Only declared names, only one-line values; the message names the input, never the value.
  assert.throws(() => planInstallInputs(app, { other: 'x', client_id: 'a', client_secret: 'b' }, {}), (error: unknown) =>
    error instanceof InputValueError && error.code === 'input-invalid' && /other: this app has no such input/.test(error.message));
  assert.throws(() => planInstallInputs(app, { client_id: 'line\nINJECTED=1', client_secret: 'b' }, {}), (error: unknown) =>
    error instanceof InputValueError && !error.message.includes('INJECTED'));
  // An app without inputs takes none and needs none.
  assert.deepEqual(planInstallInputs(appFixture(), undefined, {}), { values: {}, write: {} });
  assert.throws(() => planInstallInputs(appFixture(), { a: 'b' }, {}), /no such input/);
});

test('an input named like a property every object has ("constructor") is refused, never taken as a given value', () => {
  const image = 'docker.io/library/alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f';
  assert.throws(() => parseApp(`schema: youeye.app.v1
id: t
version: 1.0.0
name: T
requires: { youeye: ">=0.6.21" }
image: ${image}
port: 8080
inputs: { constructor: { label: Key, secret: true, required: true } }
env: { KEY: "\${input.constructor}" }
`), /inputs: key "constructor" is not allowed/, 'the YAML reader refuses the key');
  // The name rule refuses it too (the schema and every given value use it), and a declaration that got past both
  // finds no value in an empty plan: the install refuses.
  assert.equal(isInputName('constructor'), false);
  assert.equal(isInputName('construct'), true);
  const app = appFixture({ requires: { youeye: '>=0.6.21' }, inputs: { key: { label: 'Key', secret: true, required: true } } });
  const forged = { ...app, inputs: [{ ...app.inputs![0], name: 'constructor' }] };
  assert.throws(() => planInstallInputs(forged, {}, {}), (error: unknown) => error instanceof InputRequiredError);
  assert.deepEqual(missingRequiredInputs(forged, {}).map((input) => input.name), ['constructor']);
  assert.throws(() => planInstallInputs(forged, { constructor: 'x' }, {}), /constructor: this app has no such input/);
});

test('the install routes\' refusal (400 input-required) fills each input\'s help with the address being installed at', async () => {
  const answer = await installInputsRefusal(manifest(), { appId: 'demo', inputs: { client_secret: 'b' }, subdomain: 'music', domain: 'box.example.test' });
  assert.equal(answer?.status, 400);
  const body = await answer!.json();
  assert.equal(body.code, 'input-required');
  assert.equal(body.inputs[0].help, 'Create an app at the service and use https://music.box.example.test/callback as its address.');
  assert.equal(await installInputsRefusal(manifest(), { appId: 'demo', inputs: { client_id: 'a', client_secret: 'b' } }), null);
});

test('the store: the app folder\'s inputs/ (0700, files 0600), read back for every later render', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'app-inputs-'));
  try {
    const store = appInputStoreAt(base);
    await store.write('demo', 'client_secret', 's3cret-value');
    const folder = path.join(base, 'app-demo', 'inputs');
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(folder, 'client_secret')).mode & 0o777, 0o600);
    const app = manifest();
    assert.deepEqual(await readStoredInputs('demo', app, store), { client_id: null, client_secret: 's3cret-value', region: null, note: null });
    assert.deepEqual(await readAppInputs('demo', app, store), { client_id: '', client_secret: 's3cret-value', region: 'eu', note: '' });
    await assert.rejects(store.write('demo', '../secrets/x', 'v'));
    await assert.rejects(appInputStoreAt(base).read('../x', 'a'), /Invalid app ID/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a delete-data removal deletes inputs/ with secrets/ (deleteAllAppSecrets); the rest of the app folder stays', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'app-inputs-'));
  try {
    await appInputStoreAt(base).write('demo', 'client_secret', 's3cret-value');
    await appSecretStoreAt(base).write('demo', 'token', 'generated');
    await appInputStoreAt(base).write('other', 'client_secret', 'not-this-one');
    writeFileSync(path.join(base, 'app-demo', 'install.json'), '{}');
    await deleteAllAppSecretsAt(base, 'demo');
    assert.equal(existsSync(path.join(base, 'app-demo', 'inputs')), false);
    assert.equal(existsSync(path.join(base, 'app-demo', 'secrets')), false);
    assert.equal(existsSync(path.join(base, 'app-demo', 'install.json')), true);
    assert.equal(await appInputStoreAt(base).read('other', 'client_secret'), 'not-this-one');
    await deleteAllAppSecretsAt(base, 'demo'); // again: nothing left is no error
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
  // The uninstaller calls it only for a delete-data removal, after the data is gone (market-installed-safety.spec.ts
  // checks the calls); a keep-data removal leaves inputs/ for the reinstall that adopts the data.
  assert.match(source('lib/infrastructure/secrets.ts'), /export async function deleteAllAppSecrets\(appId: string, options: \{ keepVault\?: boolean \} = \{\}\): Promise<void> \{\n  await deleteAllAppSecretsAt\(BASE_DIR, appId, options\);/);
});

test('an update: a required input the new version adds waits for its value; a value it had is never replaced', () => {
  const target = manifest();
  const stored = { client_id: 'abc', client_secret: null, region: null, note: null };
  assert.deepEqual(missingRequiredInputs(target, stored).map((input) => input.name), ['client_secret']);
  const given = checkUpdateInputs(target, stored, { client_secret: 'new-secret' });
  assert.deepEqual(given, { client_secret: 'new-secret' });
  assert.deepEqual(missingRequiredInputs(target, { ...stored, ...given }), []);
  assert.throws(() => checkUpdateInputs(target, stored, { client_id: 'other' }), /client_id: already has a value/);
  assert.throws(() => checkUpdateInputs(target, stored, { unknown: 'x' }), /no such input/);
  assert.deepEqual(checkUpdateInputs(target, stored, undefined), {});
});

test('the journal names the inputs an update wrote; the rollback deletes exactly those', async () => {
  const record = { appId: 'demo', steps: [
    { id: 'initialize-recovery-plan' }, { id: setInputStep('client_secret') }, { id: 'set-input-Bad' },
    { id: 'set-input-../../etc' }, { id: 'generate-secret-client_id' }, { id: 'apply-generated-configuration' },
  ] };
  assert.deepEqual(setInputNames(record), ['client_secret']);
  const removed: string[] = [];
  assert.deepEqual(await removeSetInputs(record, async (appId, name) => { removed.push(`${appId}/${name}`); }), ['client_secret']);
  assert.deepEqual(removed, ['demo/client_secret']);
  assert.deepEqual(await removeSetInputs({ appId: 'x', steps: [] }, async () => { throw new Error('nothing to delete'); }), []);
  assert.throws(() => setInputStep('Bad-Name'), /Invalid input name/);
  assert.match(setInputStep('a'.repeat(40)), /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
});

test('Settings: a secret value is never shown; help uses the app\'s address; a required input cannot be cleared', () => {
  const app = manifest();
  const stored = { client_id: 'abc', client_secret: 's3cret-value', region: null, note: null };
  const views = inputViews(app, stored, { subdomain: 'music', domain: 'box.example.test', siteName: 'Home' });
  assert.equal(JSON.stringify(views).includes('s3cret-value'), false);
  assert.deepEqual(views.map((view) => [view.name, view.set, view.value]),
    [['client_id', true, 'abc'], ['client_secret', true, undefined], ['region', false, 'eu'], ['note', false, '']]);
  assert.equal(views[0].help, 'Create an app at the service and use https://music.box.example.test/callback as its address.');
  assert.equal(views[0].link, 'https://developer.example.com/apps');

  assert.deepEqual(planInputChange(app, stored, { client_secret: 'rotated', note: 'hello' }),
    { next: { ...stored, client_secret: 'rotated', note: 'hello' }, changed: ['client_secret', 'note'] });
  assert.deepEqual(planInputChange(app, { ...stored, note: 'hello' }, { note: null, client_id: 'abc' }),
    { next: { ...stored, note: null }, changed: ['note'] }, 'null clears an optional input; the same value is no change');
  assert.throws(() => planInputChange(app, stored, { client_secret: '' }), /client_secret: is required and cannot be cleared/);
  assert.throws(() => planInputChange(app, stored, { client_secret: null }), /cannot be cleared/);
  assert.throws(() => planInputChange(app, stored, { other: 'x' }), /no such input/);
  assert.throws(() => planInputChange(app, stored, { note: 'a\u2028b' }), /one line/);
});

test('a value reaches a native app\'s env file as typed: no backslash, no leading quote', () => {
  assert.equal(checkInputValue('  ab"c\'d=e  '), 'ab"c\'d=e', 'quotes inside are fine');
  for (const bad of ['a\\b', '"quoted"', "'quoted'", 'end\\']) {
    assert.throws(() => checkInputValue(bad, 'key'), (error: unknown) => error instanceof InputValueError && /backslash/.test(error.message), bad);
  }
  assert.equal(usesInput('x ${ input.k } y'), true);
  assert.equal(usesInput('${secret.k}'), false);
  assert.equal(usesInput('a ${input.k} b ${ input.other }', ['other']), true);
  assert.equal(usesInput('a ${input.k}', ['other']), false);
  assert.equal(usesInput('a ${input.key}', ['k']), false, 'a whole name, not a prefix');
});

test('${input.*} works only where a change in Settings renders it again: env, command and file templates', () => {
  const image = 'docker.io/library/alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f';
  const app = (extra: string) => parseApp(`schema: youeye.app.v1
id: t
version: 1.0.0
name: T
requires: { youeye: ">=0.6.21" }
image: ${image}
port: 8080
inputs: { k: { label: K } }
${extra}`);
  app('env: { A: "${input.k}" }\nsso: { callback: /cb, env: { B: "x${input.k}" } }\ncommand: [serve, "${input.k}"]\n'
    + `sidecars: [{ name: s, image: "${image}", env: { C: "\${input.k}" }, command: [run, "\${input.k}"] }]\n`
    + 'files: [{ path: /a, template: "k: ${input.k}" }]\n');
  assert.throws(() => app('files: [{ path: "/a/${input.k}", template: x }]\n'), /files\[0\]\.path: \$\{input\.k\} works only in env, command and files\[\]\.template/);
  assert.throws(() => app('sso: { callback: "/cb/${input.k}" }\n'), /sso\.callback: .*works only in/);
});

test('setup output redacts every input value, secret or not', () => {
  const terms = secretTerms({ input: { client_id: 'plain-client-id', client_secret: 's3cret-value' }, app: { url: 'https://music.example.test' } });
  assert.deepEqual(terms.sort(), ['plain-client-id', 's3cret-value']);
  assert.equal(redactSetupText('got s3cret-value and plain-client-id', terms).includes('s3cret'), false);
  // A notification token is part of an address, also of one inside another address.
  const token = `yena_${'Zk3-'.repeat(10)}Zk3`;
  for (const said of [`curl http://10.88.0.1:3001/api/apps/v1/notify/webhook/${token}: 502`, `urls=json%3A%2F%2F10.88.0.1%2F${token}`]) {
    assert.equal(redactSetupText(said, []).includes('Zk3'), false);
  }
});

test('the engine decides the inputs before it creates anything, and renders with them beside the secrets', () => {
  const engine = source('lib/market/engine.ts');
  const plan = engine.indexOf('const inputPlan = planInstallInputs(');
  assert.ok(plan > 0, 'planned in installApp');
  assert.ok(plan < engine.indexOf('await ensureAppAdmission('), 'before admission');
  assert.ok(plan < engine.indexOf('await createAppNetwork('), 'before the app network');
  assert.match(engine, /ctx\.secret = secrets;\n\s*ctx\.input = inputPlan\.values;/);
  assert.match(engine, /prelimCtx\.input = inputPlan\.values;/);
  // A rollback of a kept-data install writes back what was there; a new install's folder goes with deleteAllAppSecrets.
  assert.match(engine, /rollbackCtx\.inputsBefore = /);
  const secrets = source('lib/infrastructure/secrets.ts');
  assert.match(secrets, /appSecretStoreAt\(baseDir, 'inputs'\)\.removeAll\(appId\)/);
  // Every later render reads the stored values.
  assert.match(source('lib/market/setup-context.ts'), /ctx\.input = await readAppInputs\(meta\.appId, manifest\)/);
  assert.match(source('lib/reconfigure/index.ts'), /readAppInputs\(meta\.appId, manifest\)/);
  assert.match(source('lib/market/managed-ai.ts'), /input: await readAppInputs\(meta\.appId, manifest\)/);
  assert.match(source('lib/apps/service-credential-operations.ts'), /ctx\.input = await \(await import\('\.\.\/market\/app-inputs'\)\)\.readAppInputs\(appId, manifest\)/);
  // Kept or restored configuration is kept, except the files that use an input: written again from the store, so a
  // failed install that put the old values back leaves no file with the value it took back.
  assert.match(engine, /restoreOptions\?\.skipConfigFiles\s*\? containerConfigFiles\.filter\(\(item\) => usesInput\(item\.template\)\s*\|\|/);
});

test('the updater checks the inputs before the transaction and writes given ones, journaled, before rendering', () => {
  const updater = source('lib/market/updater.ts');
  const check = updater.indexOf('givenInputs = checkUpdateInputs(manifest, storedInputs, config.inputs);');
  const missing = updater.indexOf('const missingInputs = missingRequiredInputs(');
  const transaction = updater.indexOf('runAppUpdateTransaction(appUpdateJournalStore()');
  const write = updater.indexOf('transaction.mutate(setInputStep(name), () => appInputStore.write(appId, name, value))');
  const render = updater.indexOf("transaction.mutate('apply-generated-configuration'");
  assert.ok(check > 0 && check < missing && missing < transaction && transaction < write && write < render);
  assert.match(updater, /errorCode: required\.code, inputs: required\.inputs/);
  // Stored values render the env again: an update keeps them.
  assert.match(updater, /ctx\.input = Object\.fromEntries\(\(manifest\.inputs \?\? \[\]\)\.map\(\(input\) => \[input\.name, storedInputs\[input\.name\] \?\? input\.default \?\? ''\]\)\)/);
  const provider = source('lib/market/update-provider.ts');
  assert.ok(provider.indexOf('await removeSetInputs(record)') > 0);
  assert.ok(provider.indexOf('await removeSetInputs(record)') < provider.indexOf('await this.securityChanges(record)'));
});
