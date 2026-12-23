import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createMissingSecret, credentialRecords, generatedSecretNames, generatedSecretStep, InstalledSecretMissingError,
  lateSecretRecords, lostInstalledSecrets, missingSecrets, neverWrittenSecrets, removeGeneratedSecrets, secretFileWritten,
  recordRestoreGeneratedSecret, removeRestoreGeneratedSecrets, restoredSecrets, secretGenerator, secretsInUse,
} from '../src/lib/market/manifest-secrets';
import { appSecretStoreAt } from '../src/lib/infrastructure/secrets';
import { loadApp } from '../src/lib/market/app-format/compile';
import { AppSecretGenerateError, generateAppSecret } from '../src/lib/market/app-secret-generate';
import { resultFailureMessage } from '../src/lib/market/update-http';
import type { AppManifest, SecretSpec } from '../src/lib/market/types';
import vm from 'node:vm';
import ts from 'typescript';

// An update adds the secrets its release newly declares and shows the release's credentials.

const secret = (name: string, generator: SecretSpec['generator'] = 'password', length = 24): SecretSpec =>
  ({ name, file: `secrets/${name}`, generator, length });

function store(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const writes: string[] = [];
  return {
    files, writes,
    read: async (appId: string, name: string) => files.get(`${appId}/${name}`) ?? null,
    write: async (appId: string, name: string, value: string) => { writes.push(`${appId}/${name}`); files.set(`${appId}/${name}`, value); },
  };
}

test('only the declared secrets the installation lacks are missing; existing and unreadable ones never are', () => {
  const manifest = { secrets: [secret('api_key', 'hexToken', 16), secret('admin_password'), secret('broken')] };
  const installed = { secrets: [] as SecretSpec[] };
  // api_key exists (read), admin_password is new in this release, broken could not be read safely.
  assert.deepEqual(missingSecrets(manifest, installed, { api_key: 'abc' }, new Set(['broken'])).map((s) => s.name), ['admin_password']);
  // A release without secrets (or with all of them present) generates nothing.
  assert.deepEqual(missingSecrets({ secrets: [] }, installed, {}, new Set()), []);
  assert.deepEqual(missingSecrets(manifest, installed, { api_key: 'a', admin_password: 'b', broken: 'c' }, new Set()), []);
});

test('a missing secret is generated per its spec and written once; an existing one is never replaced', async () => {
  const s = store({ 'navidrome/api_key': 'kept' });
  const value = await createMissingSecret('navidrome', secret('admin_password', 'password', 24), s);
  assert.equal(value.length, 24);
  assert.match(value, /^[A-Za-z0-9_-]+$/);
  assert.equal(s.files.get('navidrome/admin_password'), value);
  await assert.rejects(createMissingSecret('navidrome', secret('api_key'), s), /exists already/);
  assert.equal(s.files.get('navidrome/api_key'), 'kept');
  assert.deepEqual(s.writes, ['navidrome/admin_password']);
  // The generators are install's: hex tokens are bytes as hex, secret keys base64, unknown kinds a password.
  assert.match(secretGenerator('hexToken', 16)(), /^[a-f0-9]{32}$/);
  assert.equal(Buffer.from(secretGenerator('secretKey', 32)(), 'base64').length, 32);
  assert.equal(secretGenerator('other', 10)().length, 10);
});

test('the journal names the generated secrets; the rollback deletes exactly those, intended or completed', async () => {
  const record = {
    appId: 'changedetection',
    steps: [
      { id: 'initialize-recovery-plan' },
      { id: generatedSecretStep('admin_password') },
      { id: 'generate-secret-session_key' },
      { id: 'generate-secret-../../etc' },
      { id: 'apply-generated-configuration' },
    ],
  };
  assert.deepEqual(generatedSecretNames(record), ['admin_password', 'session_key']);
  const removed: string[] = [];
  assert.deepEqual(await removeGeneratedSecrets(record, async (appId, name) => { removed.push(`${appId}/${name}`); }),
    ['admin_password', 'session_key']);
  assert.deepEqual(removed, ['changedetection/admin_password', 'changedetection/session_key']);
  // An update that generated nothing (every update before 0.6.20, too) deletes nothing.
  assert.deepEqual(await removeGeneratedSecrets({ appId: 'x', steps: [{ id: 'apply-generated-configuration' }] },
    async () => { throw new Error('nothing to delete'); }), []);
  assert.throws(() => generatedSecretStep('Bad-Name'), /Invalid app secret name/);
  // A step id stays a journal identifier (letters, digits, _ . -; at most 128).
  assert.match(generatedSecretStep('a'.repeat(40)), /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
});

test('the shown credentials follow the manifest: added, changed, removed and unchanged', () => {
  const admin = { label: 'Administrator', username: 'admin', passwordSecret: 'api_key' };
  assert.deepEqual(credentialRecords({ credentials: [admin] }), [admin]);
  assert.deepEqual(credentialRecords({ credentials: [{ ...admin, username: 'owner' }] }), [{ ...admin, username: 'owner' }]);
  assert.equal(credentialRecords({ credentials: [] }), undefined);
  assert.equal(credentialRecords({}), undefined);
  // Only the three recorded fields (the record format is unchanged).
  assert.deepEqual(Object.keys(credentialRecords({ credentials: [{ ...admin, extra: 1 } as typeof admin] })![0]),
    ['label', 'username', 'passwordSecret']);
});

test('the updater generates missing secrets inside the transaction before rendering, and records the credentials', () => {
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  const transaction = updater.indexOf('runAppUpdateTransaction(appUpdateJournalStore()');
  const generate = updater.indexOf('missingSecrets(manifest, preflight.old, ctx.secret');
  const render = updater.indexOf("transaction.mutate('apply-generated-configuration'");
  assert.ok(transaction > 0 && transaction < generate && generate < render, 'generated in the transaction, before rendering');
  assert.match(updater, /transaction\.mutate\(generatedSecretStep\(secret\.name\), \(\) => createMissingSecret\(appId, secret\)\)/);
  // A secret that could not be read is never treated as missing.
  assert.match(updater, /catch \{\s*unreadableSecrets\.add\(secret\.name\);/);
  const credentials = updater.indexOf('installMeta.credentials = credentialRecords(manifest);');
  assert.ok(credentials > 0 && credentials < updater.indexOf("transaction.mutate('publish-install-metadata'"));
  // Install writes the same mapping.
  const engine = readFileSync(new URL('../src/lib/market/engine.ts', import.meta.url), 'utf8');
  assert.equal(engine.match(/credentials: credentialRecords\(manifest\),/g)?.length, 2);
  // The rollback restores the shown credentials and deletes the generated secrets before comparing security state.
  const provider = readFileSync(new URL('../src/lib/market/update-provider.ts', import.meta.url), 'utf8');
  assert.match(provider, /'nativeArtifacts', 'containers', 'credentials', 'lateSecrets',\s+'lan', 'usbDevices', 'gpu', 'execSidecars', 'ports',\s+'jobContainers', 'jobImages', 'routes', 'storageVolumes', 'sharedFolders', 'householdFolders'\] as const/);
  assert.ok(provider.indexOf('await removeGeneratedSecrets(record)') < provider.indexOf('await this.securityChanges(record)'));
});

// ── Never a new value for a secret the installed version declared ──

// A manifest whose environment uses each of its secrets (the installed version ran with them).
const using = (secrets: SecretSpec[]): Pick<AppManifest, 'secrets' | 'env_mapping'> =>
  ({ secrets, env_mapping: Object.fromEntries(secrets.map((s) => [s.name.toUpperCase(), `\${secret.${s.name}}`])) });

test('a name new in this release is generated; a name the installed version declared never is', () => {
  const installed = using([secret('encryption_key', 'secretKey', 32)]);
  const target = { secrets: [secret('encryption_key', 'secretKey', 32), secret('admin_password')] };
  // New name: generated. Old name present: kept, nothing to generate, nothing lost.
  assert.deepEqual(missingSecrets(target, installed, { encryption_key: 'kept' }, new Set()).map((s) => s.name), ['admin_password']);
  assert.deepEqual(lostInstalledSecrets(target, installed, { encryption_key: 'kept' }), []);
  // Old name missing (null read: absent, empty or whitespace): never generated, and the update stops on it.
  assert.deepEqual(missingSecrets(target, installed, {}, new Set()).map((s) => s.name), ['admin_password']);
  assert.deepEqual(lostInstalledSecrets(target, installed, {}), ['encryption_key']);
  // An unreadable old name has no value either, so it stops the update too; a name only the installed version had is no concern.
  assert.deepEqual(lostInstalledSecrets(target, installed, {}), ['encryption_key']);
  assert.deepEqual(lostInstalledSecrets({ secrets: [secret('admin_password')] }, installed, {}), []);
  // An installed manifest without a secrets list declares none.
  assert.deepEqual(lostInstalledSecrets(target, {} as { secrets: SecretSpec[] }, {}), []);
  assert.deepEqual(neverWrittenSecrets(target, installed, {}, new Set()), [], 'used in env: never generated');
});

test('an empty, whitespace or pre-0.6.3 secret reads as missing and stops the update without its value', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'ye217-'));
  try {
    const store = appSecretStoreAt(base);
    const installed = using([secret('n8n_key', 'secretKey', 32), secret('session_secret')]);
    const target = installed;
    // Empty and whitespace-only files in today's place.
    await store.write('n8n', 'n8n_key', '');
    await store.write('n8n', 'session_secret', '  \n\t ');
    // Before 0.6.3 an install kept a secret at app-<id>/<file>; today's store reads app-<id>/secrets/<name>.
    mkdirSync(path.join(base, 'app-old'), { recursive: true });
    writeFileSync(path.join(base, 'app-old', 'n8n_key'), 'the-old-key-value', { mode: 0o600 });
    for (const appId of ['n8n', 'old']) {
      const existing: Record<string, string> = {};
      for (const s of target.secrets) {
        const value = await store.read(appId, s.name);
        if (value) existing[s.name] = value;
      }
      assert.deepEqual(missingSecrets(target, installed, existing, new Set()), [], `${appId}: nothing is generated`);
      const lost = lostInstalledSecrets(target, installed, existing);
      assert.deepEqual(lost, ['n8n_key', 'session_secret'], `${appId}: both stop the update`);
      const error = new InstalledSecretMissingError(appId, lost);
      assert.equal(error.code, 'installed-secret-missing');
      assert.match(error.message, /stopped before changing anything.*n8n_key, session_secret.*makes no new one/s);
      assert.doesNotMatch(error.message, /the-old-key-value/);
      assert.deepEqual(neverWrittenSecrets(target, installed, existing, new Set()), [], `${appId}: used, so never generated`);
    }
    // The old file stays where it was: nothing writes over it.
    assert.equal((await import('node:fs')).readFileSync(path.join(base, 'app-old', 'n8n_key'), 'utf8'), 'the-old-key-value');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the updater stops on a lost installed secret right after preflight, before the transaction', () => {
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  const check = updater.indexOf('const lost = lostInstalledSecrets(manifest, preflight.old, ctx.secret ?? {}, unusableSecrets);');
  const transaction = updater.indexOf('runAppUpdateTransaction(appUpdateJournalStore()');
  assert.ok(check > 0 && check < transaction, 'checked before anything is changed');
  assert.match(updater, /if \(lost\.length\) throw new InstalledSecretMissingError\(appId, lost\);/);
  // The failure answer carries the error's code (`installed-secret-missing`) and message, never a value.
  assert.match(updater, /'code' in error && typeof error\.code === 'string' \? error\.code/);
});

// ── A secret no YouEye ever wrote (an update before 0.6.20 did not generate one its release added) ──

const openWebUI = (version: string): AppManifest => {
  const dir = new URL(`./fixtures/open-webui/${version}/`, import.meta.url);
  return loadApp({
    manifest: readFileSync(new URL('youeye-app.yaml', dir), 'utf8'),
    setups: { 'setup/install.yaml': readFileSync(new URL('setup/install.yaml', dir), 'utf8') },
  });
};

/** The updater's secret decisions for one update, against a real secret store under `base`. */
async function secretDecisions(base: string, appId: string, target: AppManifest, installed: AppManifest) {
  const store = appSecretStoreAt(base);
  const existing: Record<string, string> = {};
  const unreadable = new Set<string>();
  for (const s of target.secrets) {
    try {
      const value = await store.read(appId, s.name);
      if (value) existing[s.name] = value;
    } catch {
      unreadable.add(s.name);
    }
  }
  return {
    store, existing, unreadable,
    lost: lostInstalledSecrets(target, installed, existing, unreadable),
    generate: [...missingSecrets(target, installed, existing, unreadable), ...neverWrittenSecrets(target, installed, existing, unreadable)],
  };
}

test('Open WebUI 0.13.5 → 0.14.0 with admin_password never written: it updates and generates it once', async () => {
  const installed = openWebUI('0.13.5');
  const target = openWebUI('0.14.0');
  // The real manifests: admin_password feeds only setup/install.yaml (and the shown credential); webui_secret_key the env.
  assert.deepEqual([...secretsInUse(installed)].sort(), ['webui_secret_key']);
  assert.ok(installed.setups.some((setup) => setup.for === 'install' && JSON.stringify(setup).includes('${secret.admin_password}')));
  const base = mkdtempSync(path.join(tmpdir(), 'ye526-'));
  try {
    const store = appSecretStoreAt(base);
    await store.write('open-webui', 'webui_secret_key', 'kept-session-key');
    const first = await secretDecisions(base, 'open-webui', target, installed);
    assert.deepEqual(first.lost, [], 'nothing stops the update');
    assert.deepEqual(first.generate.map((s) => s.name), ['admin_password']);
    // The updater's step: one journaled generate, then the value is there (0600), the other secret untouched.
    const record = { appId: 'open-webui', steps: [{ id: 'initialize-recovery-plan' }, { id: generatedSecretStep('admin_password') }] };
    const value = await createMissingSecret('open-webui', first.generate[0], store);
    assert.equal(value.length, 24);
    assert.equal(await store.read('open-webui', 'admin_password'), value);
    assert.equal((await import('node:fs')).statSync(store.path('open-webui', 'admin_password')).mode & 0o777, 0o600);
    assert.equal(await store.read('open-webui', 'webui_secret_key'), 'kept-session-key');
    // Once: the next update finds it and generates nothing.
    const again = await secretDecisions(base, 'open-webui', target, installed);
    assert.deepEqual([again.lost, again.generate], [[], []]);
    await assert.rejects(createMissingSecret('open-webui', first.generate[0], store), /exists already/);
    // A rollback after the generate step deletes only that file.
    await removeGeneratedSecrets(record, (appId, name) => store.remove(appId, name));
    assert.equal(await store.read('open-webui', 'admin_password'), null);
    assert.equal(await store.read('open-webui', 'webui_secret_key'), 'kept-session-key');
    // The credential on it is recorded as never set up on this box.
    assert.deepEqual(lateSecretRecords(target, undefined, first.generate.map((s) => s.name)), ['admin_password']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a file that reads as missing but was written (empty, or where an install before 0.6.3 kept it) is no never-written secret', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'ye526-'));
  try {
    const store = appSecretStoreAt(base);
    assert.equal(await secretFileWritten('open-webui', 'admin_password', base), false);
    await store.write('open-webui', 'admin_password', '  \n');
    assert.equal(await store.read('open-webui', 'admin_password'), null, 'reads as missing');
    assert.equal(await secretFileWritten('open-webui', 'admin_password', base), true);
    await store.remove('open-webui', 'admin_password');
    writeFileSync(path.join(base, 'app-open-webui', 'admin_password'), 'the-old-value', { mode: 0o600 });
    assert.equal(await secretFileWritten('open-webui', 'admin_password', base), true);
    // The updater counts such a secret as unusable: it stops the update instead of being generated.
    const installed = openWebUI('0.13.5');
    const target = openWebUI('0.14.0');
    const unusable = new Set(['admin_password']);
    assert.deepEqual(neverWrittenSecrets(target, installed, { webui_secret_key: 'k' }, unusable), []);
    assert.deepEqual(lostInstalledSecrets(target, installed, { webui_secret_key: 'k' }, unusable), ['admin_password']);
    const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
    assert.match(updater, /if \(!ctx\.secret\?\.\[secret\.name\] && await secretFileWritten\(appId, secret\.name\)\) unusableSecrets\.add\(secret\.name\);/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the same secret used anywhere a running install ran still refuses; an unreadable one too', async () => {
  const installed = openWebUI('0.13.5');
  const target = openWebUI('0.14.0');
  const withUse = (manifest: AppManifest, change: (m: AppManifest) => void): AppManifest => {
    const copy = structuredClone(manifest);
    change(copy);
    return copy;
  };
  const uses: Array<[string, (m: AppManifest) => void]> = [
    ['env', (m) => { m.env_mapping.WEBUI_ADMIN_PASSWORD = '${secret.admin_password}'; }],
    ['a sidecar', (m) => { m.containers.push({ ...m.containers[0], name: 'helper', environment: { PASS: 'x-${secret.admin_password}' } }); }],
    ['a config template', (m) => { m.configFiles.push({ container: 'main', path: '/etc/x', permission: '0600', directoryPermission: '0700',
      template: 'password = ${ secret.admin_password }' }); }],
    ['a setup file other than install', (m) => { m.setups.push({ ...m.setups[0], name: 'setup/sso.yaml', for: 'sso' }); }],
    ['api_key', (m) => { m.apiKey = { secret: 'admin_password' }; }],
  ];
  const base = mkdtempSync(path.join(tmpdir(), 'ye526-'));
  try {
    const store = appSecretStoreAt(base);
    await store.write('open-webui', 'webui_secret_key', 'kept');
    for (const [where, change] of uses) {
      const decided = await secretDecisions(base, 'open-webui', target, withUse(installed, change));
      assert.deepEqual(decided.lost, ['admin_password'], `used in ${where}: refused`);
      assert.deepEqual(decided.generate, [], `used in ${where}: nothing generated`);
      assert.equal(new InstalledSecretMissingError('open-webui', decided.lost).code, 'installed-secret-missing');
    }
    // A database's password is used by the database whatever the manifest says.
    assert.ok(secretsInUse({ secrets: [secret('db_password')], database: { mode: 'own' } as never }).has('db_password'));
    // Unreadable (here: a directory where the file belongs): refused, never generated.
    mkdirSync(store.path('open-webui', 'admin_password'), { recursive: true });
    const unreadable = await secretDecisions(base, 'open-webui', target, installed);
    assert.deepEqual([...unreadable.unreadable], ['admin_password']);
    assert.deepEqual(unreadable.lost, ['admin_password']);
    assert.deepEqual(unreadable.generate, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the refusal says what to do in plain words: a backup, or the CLI when nothing used it', () => {
  const one = new InstalledSecretMissingError('n8n', ['n8n_key']);
  assert.match(one.message, /Restore n8n from a backup made before it went missing/);
  assert.match(one.message, /if you know nothing used it, run youeye app secret generate n8n n8n_key on the box, then update again\.$/);
  assert.doesNotMatch(one.message, /Restore the secret file|0\.6\.3/);
  const two = new InstalledSecretMissingError('n8n', ['a', 'b']);
  assert.match(two.message, /the secrets a, b, but they are missing.*before they went missing.*nothing used them/s);
  assert.match(two.message, /youeye app secret generate n8n <name> for each of them on the box/);
  // The owner sees it as it is (the CLI, the dashboard), also when the operation was rolled back; any other text in
  // that code's `error` is not shown.
  for (const operation of [null, { id: 'op', rolledBack: true }]) {
    assert.equal(resultFailureMessage({ errorCode: one.code, error: one.message, operationId: 'op' }, operation), one.message);
  }
  assert.equal(resultFailureMessage({ errorCode: 'installed-secret-missing', error: 'connect ECONNREFUSED 10.0.0.1' }, null),
    'Update failed. Check the operation status.');
});

test('lateSecrets: generated secrets only the install setup uses; dropped once a release uses them or stops declaring them', () => {
  const target = openWebUI('0.14.0');
  assert.deepEqual(lateSecretRecords(target, undefined, []), undefined, 'nothing generated, nothing late');
  // A secret generated for env (the app uses it as it starts) is not late.
  assert.deepEqual(lateSecretRecords(target, undefined, ['webui_secret_key']), undefined);
  // Kept through a later update that generates nothing, also one whose release uses it elsewhere: only a new install
  // runs the install setup that makes the account.
  assert.deepEqual(lateSecretRecords(target, ['admin_password'], []), ['admin_password']);
  const usesIt = structuredClone(target);
  usesIt.env_mapping.WEBUI_ADMIN_PASSWORD = '${secret.admin_password}';
  usesIt.setups.push({ ...usesIt.setups[0], name: 'setup/sso.yaml', for: 'sso' });
  assert.deepEqual(lateSecretRecords(usesIt, ['admin_password'], []), ['admin_password']);
  const dropsIt = structuredClone(target);
  dropsIt.secrets = dropsIt.secrets.filter((s) => s.name !== 'admin_password');
  assert.deepEqual(lateSecretRecords(dropsIt, ['admin_password'], []), undefined);
});

test('the updater generates a never-written secret in the same journaled step, logs why, and records lateSecrets', () => {
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  const decided = updater.indexOf('const neverWritten = neverWrittenSecrets(manifest, preflight.old, ctx.secret ?? {}, unusableSecrets);');
  const transaction = updater.indexOf('runAppUpdateTransaction(appUpdateJournalStore()');
  const generate = updater.indexOf('...missingSecrets(manifest, preflight.old, ctx.secret ?? {}, unreadableSecrets), ...neverWritten]');
  const render = updater.indexOf("transaction.mutate('apply-generated-configuration'");
  assert.ok(decided > 0 && decided < transaction && transaction < generate && generate < render);
  assert.match(updater, /`Generated \$\{secret\.name\}: no earlier YouEye wrote it, and nothing used it`/);
  const late = updater.indexOf('installMeta.lateSecrets = lateSecretRecords(manifest, installMeta.lateSecrets, generatedSecrets);');
  assert.ok(late > 0 && late < updater.indexOf("transaction.mutate('publish-install-metadata'"));
});

// ── The credentials route: a credential on a late secret is not offered ──

function credentialsRoute(metadata: Record<string, unknown>) {
  const source = readFileSync(new URL('../src/app/api/market/credentials/route.ts', import.meta.url), 'utf8');
  const exports: { GET?: (request: { nextUrl: URL }) => Promise<Response> } = {};
  const reads: string[] = [];
  const mocks: Record<string, unknown> = {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/auth/rbac': { requireAdmin: async () => ({ session: { isAdmin: true } }) },
    '@/lib/market/metadata': { readInstallMetadata: async () => metadata },
    '@/lib/market/public-access': { youeyeSignInOn: (record: { gateBypass?: unknown[]; youeyeSignIn?: boolean } | null) =>
      Boolean(record?.gateBypass?.length) && record?.youeyeSignIn !== false },
    '@/lib/infrastructure/secrets': {
      isAppSecretName: (name: string) => /^[a-z0-9_]+$/.test(name),
      readAppSecret: async (_appId: string, name: string) => { reads.push(name); return `value-of-${name}`; },
    },
    '@/lib/market/app-format/sign-in': { signInPrompt: () => null },
    '@/lib/market/app-sign-in': { signInUsername: async (_appId: string, entry: { username: string }) => entry.username },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
    .outputText, { exports, Response, URL, require: (name: string) => mocks[name] });
  return { GET: exports.GET!, reads };
}

test('the Credentials card does not offer a credential built on a late secret as a working sign-in', async () => {
  const credentials = credentialRecords(openWebUI('0.14.0'));
  const late = credentialsRoute({ credentials, lateSecrets: ['admin_password'] });
  const answer = await (await late.GET({ nextUrl: new URL('http://cp.test/api/market/credentials?app=open-webui') })).json();
  assert.deepEqual(answer.credentials, [{ label: credentials![0].label, username: 'admin@localhost', password: '', notSetUp: true }]);
  assert.deepEqual(late.reads, [], 'its value is not even read');
  // Installed fresh (no lateSecrets): the password is shown as before.
  const fresh = credentialsRoute({ credentials });
  const shown = await (await fresh.GET({ nextUrl: new URL('http://cp.test/api/market/credentials?app=open-webui') })).json();
  assert.deepEqual(shown.credentials, [{ label: credentials![0].label, username: 'admin@localhost', password: 'value-of-admin_password' }]);
  const card = readFileSync(new URL('../src/components/market/app-management.tsx', import.meta.url), 'utf8');
  assert.match(card, /cred\.notSetUp \? \(\s*<p[^>]*>\{t\('defaultSignIn\.notSetUp'\)\}<\/p>/);
  for (const language of ['en', 'ru', 'es', 'de', 'fr']) {
    const messages = JSON.parse(readFileSync(new URL(`../messages/${language}.json`, import.meta.url), 'utf8'));
    assert.ok(messages.settingsApps.defaultSignIn.notSetUp, `${language}: the card's text`);
  }
});

// ── youeye app secret generate: the route and its rules ──

function generateDeps(declared: string[], initial: Record<string, string | Error> = {}, installed = true) {
  const files = new Map(Object.entries(initial));
  const writes: string[] = [];
  return {
    files, writes,
    deps: {
      installed: async () => installed,
      manifest: async () => ({ secrets: declared.map((name) => secret(name)) }),
      store: {
        read: async (_appId: string, name: string) => {
          const value = files.get(name);
          if (value instanceof Error) throw value;
          return value ?? null;
        },
        write: async (_appId: string, name: string, value: string) => { writes.push(name); files.set(name, value); },
      },
    },
  };
}

test('generate: once, only a declared secret without a value, and never the value in the answer', async () => {
  const fake = generateDeps(['n8n_key', 'session_secret'], { session_secret: 'kept' });
  assert.deepEqual(await generateAppSecret('n8n', 'n8n_key', fake.deps), { generated: 'n8n_key' });
  assert.equal((fake.files.get('n8n_key') as string).length, 24);
  const refused = async (promise: Promise<unknown>, status: number, code: string) => {
    await assert.rejects(promise, (error: unknown) => error instanceof AppSecretGenerateError && error.status === status && error.code === code);
  };
  // Exists (just generated, or kept): 409, never replaced.
  await refused(generateAppSecret('n8n', 'n8n_key', fake.deps), 409, 'secret-exists');
  await refused(generateAppSecret('n8n', 'session_secret', fake.deps), 409, 'secret-exists');
  // Not declared by the installed version: 409.
  await refused(generateAppSecret('n8n', 'other', fake.deps), 409, 'secret-not-declared');
  // Unreadable: 409, never written over.
  const broken = generateDeps(['n8n_key'], { n8n_key: new Error('App secret could not be read safely') });
  await refused(generateAppSecret('n8n', 'n8n_key', broken.deps), 409, 'secret-unreadable');
  await refused(generateAppSecret('n8n', '../x', fake.deps), 400, 'secret-invalid');
  await refused(generateAppSecret('n8n', 'n8n_key', generateDeps(['n8n_key'], {}, false).deps), 404, 'app-not-installed');
  assert.deepEqual(fake.writes, ['n8n_key']);
  assert.deepEqual(broken.writes, []);
});

function generateRoute(administrator: boolean, result: () => Promise<unknown>) {
  const source = readFileSync(new URL('../src/app/api/apps/[name]/secrets/route.ts', import.meta.url), 'utf8');
  const exports: { POST?: (request: Request, context: { params: Promise<{ name: string }> }) => Promise<Response> } = {};
  const calls: string[] = [];
  const mocks: Record<string, unknown> = {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/auth': {
      getSession: async () => ({ isAdmin: administrator }),
      verifyCSRFToken: async (token: string) => token === 'valid',
    },
    '@/lib/market/app-secret-generate': {
      AppSecretGenerateError,
      generateAppSecret: async (appId: string, name: string) => { calls.push(`${appId}/${name}`); return result(); },
    },
    '@/lib/market/update-admission': {
      withUserOperationLockWait: (work: () => unknown) => work(),
      withAppLifecycle: (appId: string, work: () => unknown) => { calls.push(`lifecycle ${appId}`); return work(); },
    },
    '@/lib/market/install-tracker': { logOperationFailure: () => {} },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
    .outputText, { exports, Response, Error, require: (name: string) => mocks[name] });
  const post = (body: unknown, app = 'open-webui', csrf = 'valid') => exports.POST!(new Request('http://cp.test/x', {
    method: 'POST', headers: { 'X-CSRF-Token': csrf }, body: JSON.stringify(body) }), { params: Promise.resolve({ name: app }) });
  return { post, calls };
}

test('the generate route: admin only, CSRF, under the app lifecycle, refusals as 409 with their code', async () => {
  const standard = generateRoute(false, async () => ({ generated: 'admin_password' }));
  assert.equal((await standard.post({ generate: 'admin_password' })).status, 403);
  assert.deepEqual(standard.calls, []);
  const admin = generateRoute(true, async () => ({ generated: 'admin_password' }));
  assert.equal((await admin.post({ generate: 'admin_password' }, 'open-webui', 'wrong')).status, 403);
  assert.equal((await admin.post({ generate: 1 })).status, 400);
  assert.equal((await admin.post({ generate: 'admin_password' }, 'Bad App')).status, 400);
  assert.deepEqual(admin.calls, []);
  const ok = await admin.post({ generate: 'admin_password' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { generated: 'admin_password' });
  assert.deepEqual(admin.calls, ['lifecycle open-webui', 'open-webui/admin_password']);
  for (const [error, status, code] of [
    [new AppSecretGenerateError('exists', 409, 'secret-exists'), 409, 'secret-exists'],
    [new AppSecretGenerateError('undeclared', 409, 'secret-not-declared'), 409, 'secret-not-declared'],
    [Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' }), 409, 'app-busy'],
    [Object.assign(new Error('recover first'), { name: 'AppLifecycleAdmissionError' }), 409, 'recovery_required'],
    [Object.assign(new Error('no install record'), { name: 'AppUpdatePreflightError', code: 'frozen-manifest-unavailable' }), 409,
      'frozen-manifest-unavailable'],
    [new Error('disk full /var/lib/x'), 500, 'secret-generate-failed'],
  ] as const) {
    const answer = await generateRoute(true, async () => { throw error; }).post({ generate: 'admin_password' });
    assert.equal(answer.status, status);
    const body = await answer.json();
    assert.equal(body.code, code);
    assert.doesNotMatch(JSON.stringify(body), /\/var\/lib/);
  }
});

test('a restore or a reinstall from kept data keeps lateSecrets: neither runs the install setup', () => {
  const engine = readFileSync(new URL('../src/lib/market/engine.ts', import.meta.url), 'utf8');
  assert.equal(engine.match(/lateSecrets: restoreOptions\?\.lateSecrets \? lateSecretRecords\(manifest, restoreOptions\.lateSecrets, \[\]\) : undefined,/g)
    ?.length, 1, 'the recovery record');
  // The install record adds those this restore generated (the next test).
  assert.match(engine, /lateSecrets: lateSecretRecords\(manifest, restoreOptions\?\.lateSecrets, rollbackCtx\.restoreGeneratedSecrets \?\? \[\]\),/);
  const retained = readFileSync(new URL('../src/lib/admission/retained-data.ts', import.meta.url), 'utf8');
  assert.match(retained, /lateSecrets: metadata\.lateSecrets,/);
  const restore = readFileSync(new URL('../src/lib/backup/app-restore.ts', import.meta.url), 'utf8');
  assert.match(restore, /lateSecrets: Array\.isArray\(backedUpInstallMeta\?\.lateSecrets\)/);
  // The new release keeps only names it still declares and uses nowhere but its install setup.
  assert.deepEqual(lateSecretRecords(openWebUI('0.14.0'), ['admin_password', 'gone'], []), ['admin_password']);
});

// ── A restore of a backup from a box where an update before 0.6.20 never wrote a secret ──

test('a restored Open WebUI 0.13.5 without admin_password restores: it is generated once and marked late; a used one still stops it', async () => {
  // A box on the OCI line cannot update in place from before 0.6.20: its Open WebUI comes back by a backup restore,
  // which installs the backed-up (frozen) 0.13.5 with the restored secret files and runs no install setup.
  const restoredManifest = openWebUI('0.13.5');
  const base = mkdtempSync(path.join(tmpdir(), 'ye526-restore-'));
  try {
    const store = appSecretStoreAt(base);
    await store.write('open-webui', 'webui_secret_key', 'kept-session-key');
    const told: string[] = [];
    const first = await restoredSecrets('open-webui', restoredManifest, (name) => told.push(name), store, base);
    assert.deepEqual([first.generated, told], [['admin_password'], ['admin_password']]);
    assert.equal(first.values.webui_secret_key, 'kept-session-key');
    assert.equal(first.values.admin_password, await store.read('open-webui', 'admin_password'));
    assert.equal((await import('node:fs')).statSync(store.path('open-webui', 'admin_password')).mode & 0o777, 0o600);
    // The install record marks it late, so the credentials card says the account is not set up on this box.
    assert.deepEqual(lateSecretRecords(restoredManifest, undefined, first.generated), ['admin_password']);
    // Once: restored again (the file is there now), nothing is generated.
    const again = await restoredSecrets('open-webui', restoredManifest, (name) => told.push(name), store, base);
    assert.deepEqual([again.generated, told.length], [[], 1]);
    // A missing secret the app used (webui_secret_key feeds the env) still stops the restore, before anything is written.
    await store.remove('open-webui', 'webui_secret_key');
    await store.remove('open-webui', 'admin_password');
    await assert.rejects(restoredSecrets('open-webui', restoredManifest, () => {}, store, base), /Restored secret webui_secret_key is missing/);
    assert.equal(await store.read('open-webui', 'admin_password'), null, 'nothing generated before the refusal');
    // A file in the place an install before 0.6.3 used, or an empty one, was written: that stops it too.
    await store.write('open-webui', 'webui_secret_key', 'kept-session-key');
    writeFileSync(path.join(base, 'app-open-webui', 'admin_password'), 'old-place');
    await assert.rejects(restoredSecrets('open-webui', restoredManifest, () => {}, store, base), /Restored secret admin_password is missing/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a restore cut off before it finished: the generated secret was recorded first, and the cleanup removes it', async () => {
  const restoredManifest = openWebUI('0.13.5');
  const base = mkdtempSync(path.join(tmpdir(), 'ye526-cut-'));
  try {
    const store = appSecretStoreAt(base);
    await store.write('open-webui', 'webui_secret_key', 'kept-session-key');
    // The recovery record is written before the file: when that fails, nothing is generated.
    await assert.rejects(restoredSecrets('open-webui', restoredManifest, async () => { throw new Error('record unavailable'); }, store, base),
      /record unavailable/);
    assert.equal(await store.read('open-webui', 'admin_password'), null);
    // The install's recovery record names it, and marks it late, while the file is still missing.
    const record: { restoreGeneratedSecrets?: string[]; lateSecrets?: string[] } = {};
    await restoredSecrets('open-webui', restoredManifest, async (name) => {
      assert.equal(await store.read('open-webui', name), null, 'recorded before it is written');
      recordRestoreGeneratedSecret(record, restoredManifest, name);
      recordRestoreGeneratedSecret(record, restoredManifest, name);
    }, store, base);
    assert.deepEqual(record, { restoreGeneratedSecrets: ['admin_password'], lateSecrets: ['admin_password'] });
    // A restart cuts the install off; its cleanup keeps the app's data and removes only what the restore generated.
    await removeRestoreGeneratedSecrets('open-webui', [...record.restoreGeneratedSecrets!, '../escape'], store.remove);
    assert.equal(await store.read('open-webui', 'admin_password'), null);
    assert.equal(await store.read('open-webui', 'webui_secret_key'), 'kept-session-key');
    await removeRestoreGeneratedSecrets('open-webui', undefined, async () => { throw new Error('nothing to remove'); });
    // The next restore sees it as never written again: generated, and its account marked not set up.
    const told: string[] = [];
    const next = await restoredSecrets('open-webui', restoredManifest, (name) => { told.push(name); }, store, base);
    assert.deepEqual([next.generated, told], [['admin_password'], ['admin_password']]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('the restore install uses that rule, records each generated secret before writing it, and every cleanup that keeps the data removes it', () => {
  const engine = readFileSync(new URL('../src/lib/market/engine.ts', import.meta.url), 'utf8');
  const step = engine.slice(engine.indexOf("'Reading restored secrets...'"), engine.indexOf("'Secrets read from backup'"));
  assert.match(step, /restoredSecrets\(appId, manifest, async \(name\) => \{\s*\(rollbackCtx\.restoreGeneratedSecrets \?\?= \[\]\)\.push\(name\);/);
  assert.match(step, /const recovery = await readInstallMetadata\(appId\);[\s\S]*recordRestoreGeneratedSecret\(recovery, manifest, name\);\s*await saveInstallMetadata\(recovery\);/);
  assert.doesNotMatch(engine, /if \(secretValue === null\) throw new Error\(`Restored secret/);
  assert.match(engine, /lateSecrets: lateSecretRecords\(manifest, restoreOptions\?\.lateSecrets, rollbackCtx\.restoreGeneratedSecrets \?\? \[\]\),/);
  assert.match(engine, /if \(ctx\.preserveData && ctx\.restoreGeneratedSecrets\?\.length\) \{\s*try \{\s*await removeRestoreGeneratedSecrets\(ctx\.appId, ctx\.restoreGeneratedSecrets\);/);
  // The final record is built anew: it carries lateSecrets, never the recovery-only list.
  const finalRecord = engine.slice(engine.indexOf('const meta: InstallMetadata = {'), engine.indexOf('await saveInstallMetadata(meta);'));
  assert.ok(finalRecord.length > 0);
  assert.doesNotMatch(finalRecord, /restoreGeneratedSecrets:/);
  // The cleanup of an install a restart cut off, keeping the data: the generated secrets go before the record.
  const reconciler = readFileSync(new URL('../src/lib/market/reconciler.ts', import.meta.url), 'utf8');
  assert.match(reconciler, /if \(preserveData && interruptedInstall\) await removeRestoreGeneratedSecrets\(appId, recoveryMetadata\.restoreGeneratedSecrets\);\s*if \(preserveData\) await removeInstallMetadataRecord\(appId\);/);
});
