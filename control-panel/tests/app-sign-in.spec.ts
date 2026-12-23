/**
 * The sign-in the owner chooses (`credentials[].choose`): the store beside secrets and inputs, the install's plan
 * (decided before anything is created), the change in Settings (only what uses the changed value is rendered, a
 * failure puts the old values back, an API key re-wires connections) and its route. No value reaches an answer.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appSecretStoreAt, deleteAllAppSecretsAt } from '../src/lib/infrastructure/secrets';
import {
  appSignInStoreAt, assertKeptSignIn, choosableEntry, installSignInRefusal, planInstallSignIn, readSignIn, settleKeptSignIn, signInUsername,
} from '../src/lib/market/app-sign-in';
import { changeAppSignIn, type SignInSettingsDeps } from '../src/lib/market/app-sign-in-settings';
import { InputSettingsError } from '../src/lib/market/app-inputs-settings';
import * as signInRules from '../src/lib/market/app-format/sign-in';
import { resolveVariables } from '../src/lib/market/variables';
import type { InstallMetadata } from '../src/lib/market/types';
import { appFixture } from './fixtures/app-format';
import { load } from './fixtures/market-world';
import { containerOrder, loadSource } from './fixtures/update-provider-harness';

const signin = {
  label: 'Dashboard', username: 'admin', password: 'admin_password', id: 'signin',
  choose: { username: 'name', password: true, change: 'restart' },
};
const manifest = (changes: Record<string, unknown> = {}) => appFixture({
  requires: { youeye: '>=0.10.0' },
  credentials: [signin, { label: 'Owner', username: 'owner', password: 'owner_password', id: 'owner', choose: { password: true } }],
  env: { DASHBOARD_USER: '${credential.signin.username}', DASHBOARD_PASSWORD: '${secret.admin_password}', TOKEN: '${secret.token}' },
  files: [
    { path: '/config/users', template: '${credential.signin.username}:${secret.admin_password}\n' },
    { path: '/config/other.yaml', template: 'url: ${app.url}\n' },
  ],
  ...changes,
});

test('the store: sign-in/ beside secrets, 0700 and 0600; removed with the app\'s secrets', async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'sign-in-'));
  try {
    const store = appSignInStoreAt(base);
    await store.write('demo', 'signin', 'maria');
    const folder = path.join(base, 'app-demo', 'sign-in');
    assert.equal((await stat(folder)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(folder, 'signin'))).mode & 0o777, 0o600);
    // The render context reads it back, only for an entry whose user name may be chosen.
    assert.deepEqual(await readSignIn('demo', manifest(), store), { signin: { username: 'maria' }, owner: { username: 'owner' } });
    await store.write('demo', 'owner', 'ignored');
    assert.equal((await readSignIn('demo', manifest(), store)).owner.username, 'owner');
    assert.equal(await signInUsername('demo', manifest().credentials[0], store), 'maria');
    assert.equal(await signInUsername('other', manifest().credentials[0], store), 'admin');
    // No entry with an id: nothing read, nothing in the context.
    assert.deepEqual(await readSignIn('demo', appFixture(), store), {});

    await appSecretStoreAt(base).write('demo', 'admin_password', 'secret-value');
    await deleteAllAppSecretsAt(base, 'demo');
    assert.deepEqual(await readdir(path.join(base, 'app-demo')).catch(() => []), []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('the install plan: checked before anything is created, refusals name the entry and never the value', () => {
  const plan = planInstallSignIn(manifest(), { signin: { username: ' maria ', password: 'correct-horse' }, owner: { password: 'battery-staple' } });
  assert.deepEqual(plan, { usernames: { signin: 'maria' }, passwords: { admin_password: 'correct-horse', owner_password: 'battery-staple' } });
  assert.deepEqual(planInstallSignIn(manifest(), undefined), { usernames: {}, passwords: {} });
  assert.deepEqual(planInstallSignIn(manifest(), { signin: { username: '', password: '' } }), { usernames: {}, passwords: {} });

  const refused = (given: Record<string, { username?: string; password?: string }>, pattern: RegExp) => {
    assert.throws(() => planInstallSignIn(manifest(), given), (error: unknown) => {
      assert.ok(error instanceof signInRules.SignInValueError);
      assert.match(error.message, pattern);
      for (const value of Object.values(given).flatMap((values) => Object.values(values))) {
        if (value && value.length > 3) assert.equal(error.message.includes(value), false, 'no value in the message');
      }
      return true;
    });
  };
  refused({ other: { password: 'correct-horse' } }, /no sign-in of that id/);
  refused({ signin: { password: 'seven77' } }, /signin password: .*8/);
  refused({ owner: { username: 'someone' } }, /owner user name/);
  refused({ signin: { username: 'two words' } }, /signin user name/);
  refused({ signin: { password: 'has space here' } }, /signin password/);

  // Two entries on one secret take one value.
  const shared = manifest({ credentials: [signin, { ...signin, label: 'API', id: 'api', username: 'api' }],
    env: { U: '${credential.signin.username}', V: '${credential.api.username}', P: '${secret.admin_password}' }, files: [] });
  assert.throws(() => planInstallSignIn(shared, { signin: { password: 'correct-horse' }, api: { password: 'battery-staple' } }), /same password/);
  assert.deepEqual(planInstallSignIn(shared, { signin: { password: 'correct-horse' }, api: { password: 'correct-horse' } }).passwords,
    { admin_password: 'correct-horse' });
});

test('over kept data only an entry the app renders again takes a value; the routes answer 400 before an install starts', async () => {
  const keep = planInstallSignIn(manifest(), { owner: { password: 'battery-staple' } });
  assert.throws(() => assertKeptSignIn(manifest(), keep), /keeps this sign-in in its own data/);
  assertKeptSignIn(manifest(), planInstallSignIn(manifest(), { signin: { password: 'correct-horse' } }));

  assert.equal(installSignInRefusal(manifest(), { signIn: { owner: { password: 'battery-staple' } } }), null);
  const kept = installSignInRefusal(manifest(), { signIn: { owner: { password: 'battery-staple' } }, adoptRetainedData: true })!;
  assert.equal(kept.status, 400);
  const body = await kept.json();
  assert.equal(body.code, 'sign-in-invalid');
  assert.equal(JSON.stringify(body).includes('battery-staple'), false);
  assert.equal(installSignInRefusal(manifest(), { signIn: { signin: { password: 'short' } } })!.status, 400);
  assert.throws(() => choosableEntry(appFixture(), 'signin'), /no sign-in of that id/);
});

test('entries sharing a chosen password must require the same length and alphabet', () => {
  for (const rules of [{ min_length: 16 }, { password_chars: 'url-safe' }]) {
    assert.throws(() => manifest({ credentials: [signin,
      { ...signin, id: 'api', label: 'API', choose: { ...signin.choose, username: undefined, ...rules } }] }), /same min_length and password_chars/);
  }
});

test('the install engine writes chosen values where generated ones go, and puts the old ones back over kept data', () => {
  const engine = readFileSync(path.join(__dirname, '../src/lib/market/engine.ts'), 'utf8');
  // Decided before the first container: the plan comes before installAppLocked runs.
  assert.match(engine, /const signInPlan = planInstallSignIn\(manifest, config\.signIn\)/);
  assert.ok(engine.indexOf('planInstallSignIn(manifest, config.signIn)') < engine.indexOf('await installAppLocked('));
  assert.match(engine, /assertKeptSignIn\(manifest, signInPlan\)/);
  // A chosen secret is not generated; chosen values are written to the secret file and the sign-in store.
  assert.match(engine, /signInPlan\.passwords/);
  assert.match(engine, /appSignInStore\.write\(/);
  assert.match(engine, /recordFailure\('chosen sign-in'/);
  const tracker = readFileSync(path.join(__dirname, '../src/lib/market/install-tracker.ts'), 'utf8');
  assert.match(tracker, /SignInValueError/);
});

const meta = (changes: Partial<InstallMetadata> = {}) => ({
  appId: 'demo', subdomain: 'demo', domain: 'box.example.test', lifecycleState: 'active', desiredState: 'running', enabled: true,
  containers: [{ name: 'main', containerName: 'app-demo', type: 'oci', primary: true }], ...changes,
}) as unknown as InstallMetadata;

function box(options: { meta?: InstallMetadata; manifest?: () => ReturnType<typeof manifest>; failWrite?: number;
  secrets?: Record<string, string>; names?: Record<string, string> } = {}) {
  const secrets = new Map(Object.entries(options.secrets ?? { admin_password: 'old-password', owner_password: 'owner-old', token: 'tok' }));
  const names = new Map(Object.entries(options.names ?? {}));
  const calls: string[] = [];
  let writes = 0;
  const store = (map: Map<string, string>, prefix: string) => ({
    read: async (_app: string, name: string) => map.get(name) ?? null,
    write: async (_app: string, name: string, value: string) => { map.set(name, value); calls.push(`${prefix}:${name}`); },
    remove: async (_app: string, name: string) => { map.delete(name); calls.push(`${prefix}-remove:${name}`); },
  });
  const deps: SignInSettingsDeps = {
    readMetadata: async (appId) => appId === 'demo' ? options.meta ?? meta() : null,
    readManifest: async () => (options.manifest ?? manifest)(),
    store: store(new Map(), 'input') as unknown as SignInSettingsDeps['store'],
    siteName: async () => 'Home',
    context: async () => ({
      app: { url: 'https://demo.box.example.test' }, secret: Object.fromEntries(secrets),
      credential: { signin: { username: names.get('signin') ?? 'admin' }, owner: { username: 'owner' } },
    } as never),
    writeContainer: async (render) => {
      writes += 1;
      if (options.failWrite === writes) throw new Error('Incus refused the change');
      calls.push(`env:${render.containerName}:${JSON.stringify(render.env)}`);
    },
    writeFile: async (_render, file, ctx) => { calls.push(`file:${file.path}:${resolveVariables(file.template, ctx).trim()}`); },
    restart: async () => { calls.push('restart'); },
    enforceFile: async (_render, file) => { calls.push(`enforce:${file.path}`); },
    signIn: {
      ...store(names, 'name'),
      write: async (_app: string, key: string, value: string) => {
        names.set(key, value);
        if (key !== '_pending') calls.push(`name:${key}`);
      },
      remove: async (_app: string, key: string) => {
        names.delete(key);
        if (key !== '_pending') calls.push(`name-remove:${key}`);
      },
    } as unknown as SignInSettingsDeps['signIn'],
    readSecret: async (_app, name) => secrets.get(name) ?? null,
    writeSecret: async (_app, name, value) => { secrets.set(name, value); calls.push(`secret:${name}`); },
    runningContainers: async (current) => current.containers.map(container => container.containerName),
    keyChanged: async (appId) => { calls.push(`key-changed:${appId}`); },
  };
  return { deps, secrets, names, calls };
}

test('a change renders only what uses the changed values and restarts; the answer carries no password', async () => {
  const { deps, secrets, names, calls } = box();
  const result = await changeAppSignIn('demo', { id: 'signin', username: 'maria', password: 'correct-horse' }, deps);
  assert.deepEqual(result, { appId: 'demo', id: 'signin', username: 'maria', restarted: true, rewired: false });
  assert.equal(secrets.get('admin_password'), 'correct-horse');
  assert.equal(names.get('signin'), 'maria');
  assert.deepEqual(calls, [
    'name:signin', 'secret:admin_password',
    'env:app-demo:{"DASHBOARD_USER":"maria","DASHBOARD_PASSWORD":"correct-horse"}',
    'file:/config/users:maria:correct-horse',
    'restart',
    'enforce:/config/users',
  ]);

  // The password alone: the user name stays, TOKEN and the other file are left alone.
  const one = box({ names: { signin: 'maria' } });
  await changeAppSignIn('demo', { id: 'signin', password: 'battery-staple' }, one.deps);
  assert.deepEqual(one.calls, ['secret:admin_password', 'env:app-demo:{"DASHBOARD_PASSWORD":"battery-staple"}',
    'file:/config/users:maria:battery-staple', 'restart', 'enforce:/config/users']);

  // The same values: nothing written, nothing restarted. A stopped app is rendered and left stopped.
  const same = box();
  assert.equal((await changeAppSignIn('demo', { id: 'signin', username: 'admin', password: 'old-password' }, same.deps)).restarted, false);
  assert.deepEqual(same.calls, []);
  const stopped = box({ meta: meta({ desiredState: 'stopped' }) });
  assert.equal((await changeAppSignIn('demo', { id: 'signin', password: 'battery-staple' }, stopped.deps)).restarted, false);
  assert.ok(!stopped.calls.includes('restart'));
});

test('refusals: no such entry, nothing given, a bad value, chosen at install only, never set up; nothing is written', async () => {
  const refuses = async (deps: SignInSettingsDeps, change: Parameters<typeof changeAppSignIn>[1], status: number, code: string | undefined) => {
    await assert.rejects(changeAppSignIn('demo', change, deps), (error: unknown) => {
      assert.ok(error instanceof InputSettingsError);
      assert.equal(error.status, status);
      assert.equal(error.code, code);
      if (change.password) assert.equal(error.message.includes(change.password), false);
      return true;
    });
  };
  const { deps, calls } = box();
  await refuses(deps, { id: 'nope', password: 'correct-horse' }, 400, 'sign-in-invalid');
  await refuses(deps, { id: 'signin' }, 400, 'sign-in-invalid');
  await refuses(deps, { id: 'signin', password: 'seven77' }, 400, 'sign-in-invalid');
  await refuses(deps, { id: 'signin', username: 'two words' }, 400, 'sign-in-invalid');
  await refuses(deps, { id: 'owner', password: 'correct-horse' }, 409, 'sign-in-fixed');
  await refuses(box({ meta: meta({ lateSecrets: ['admin_password'] }) }).deps, { id: 'signin', password: 'correct-horse' }, 409, 'sign-in-not-set-up');
  await refuses(box({ secrets: { token: 'tok' } }).deps, { id: 'signin', password: 'correct-horse' }, 409, 'sign-in-not-set-up');
  await refuses(box({ meta: meta({ lifecycleState: 'installing' } as never) }).deps, { id: 'signin', password: 'correct-horse' }, 409, undefined);
  await assert.rejects(changeAppSignIn('other', { id: 'signin', password: 'correct-horse' }, deps), (error: unknown) => (error as InputSettingsError).status === 404);
  assert.deepEqual(calls, []);
});

test('a failure after the first write puts the old values back, rendered and restarted', async () => {
  const { deps, secrets, names, calls } = box({ failWrite: 1 });
  await assert.rejects(changeAppSignIn('demo', { id: 'signin', username: 'maria', password: 'correct-horse' }, deps), (error: unknown) => {
    assert.ok(error instanceof InputSettingsError);
    assert.equal(error.status, 500);
    assert.equal(error.code, 'sign-in-apply-failed');
    assert.equal(error.message.includes('correct-horse'), false);
    return true;
  });
  assert.equal(secrets.get('admin_password'), 'old-password');
  assert.equal(names.has('signin'), false, 'no user name was chosen before: the store goes back to empty');
  assert.deepEqual(calls, [
    'name:signin', 'secret:admin_password',
    'name-remove:signin', 'secret:admin_password',
    'env:app-demo:{"DASHBOARD_USER":"admin","DASHBOARD_PASSWORD":"old-password"}',
    'file:/config/users:admin:old-password', 'restart', 'enforce:/config/users',
  ]);
});

test('a new API key re-wires connections; a dashboard password does not', async () => {
  const keyed = () => appFixture({
    requires: { youeye: '>=0.10.0' },
    credentials: [{ label: 'Web UI', username: 'admin', password: 'api_key', id: 'webui', choose: { password: true, change: 'restart' } }],
    api_key: { secret: 'api_key' },
    env: { WEBUI_PASSWORD: '${secret.api_key}' },
  });
  const { deps, calls } = box({ manifest: keyed as never, secrets: { api_key: 'old-key-value' } });
  const result = await changeAppSignIn('demo', { id: 'webui', password: 'correct-horse' }, deps);
  assert.equal(result.rewired, true);
  assert.deepEqual(calls.slice(-1), ['key-changed:demo']);
  const plain = box();
  assert.equal((await changeAppSignIn('demo', { id: 'signin', password: 'correct-horse' }, plain.deps)).rewired, false);
  assert.ok(!plain.calls.some((call) => call.startsWith('key-changed')));

  // Not the API key, but the app's own connect file hands the password to another app: that connection runs again.
  const handed = () => ({ ...manifest(), setups: [{ name: 'setup/connect-b.yaml', for: 'connect:b',
    steps: [{ http: { method: 'POST', path: '/api/admin', body: { password: '${secret.admin_password}' } } }] }] });
  const connect = box({ manifest: handed as never });
  assert.equal((await changeAppSignIn('demo', { id: 'signin', password: 'correct-horse' }, connect.deps)).rewired, true);
  assert.deepEqual(connect.calls.slice(-1), ['key-changed:demo']);
  // A user name alone changes no password: no re-wire.
  const named = box({ manifest: handed as never });
  assert.equal((await changeAppSignIn('demo', { id: 'signin', username: 'maria' }, named.deps)).rewired, false);
});

test('an incomplete username undo still restores the password and leaves a retry record', async () => {
  const { deps, secrets, names, calls } = box({ failWrite: 1 });
  const remove = deps.signIn.remove;
  let fail = true;
  deps.signIn.remove = async (appId, name) => {
    if (fail && name === 'signin') throw new Error('temporary user name store failure');
    await remove(appId, name);
  };
  const change = { id: 'signin', username: 'maria', password: 'correct-horse' };
  await assert.rejects(changeAppSignIn('demo', change, deps), { code: 'sign-in-rollback-pending' });
  assert.equal(secrets.get('admin_password'), 'old-password');
  assert.equal(names.get('signin'), 'maria');
  assert.equal(JSON.parse(names.get('_pending')!).username, null);
  assert.ok(calls.includes('file:/config/users:admin:old-password'));

  fail = false;
  await changeAppSignIn('demo', change, deps);
  assert.equal(names.has('_pending'), false);
  assert.equal(names.get('signin'), 'maria');
  assert.equal(secrets.get('admin_password'), 'correct-horse');
});

test('submitting the saved API key again retries failed connection marks without restarting the app', async () => {
  const keyed = () => appFixture({
    requires: { youeye: '>=0.10.0' },
    credentials: [{ label: 'Web UI', username: 'admin', password: 'api_key', id: 'webui', choose: { password: true, change: 'restart' } }],
    api_key: { secret: 'api_key' }, env: { WEBUI_PASSWORD: '${secret.api_key}' },
  });
  const { deps, secrets, calls } = box({ manifest: keyed as never, secrets: { api_key: 'old-key-value' } });
  const mark = deps.keyChanged;
  deps.keyChanged = async () => { throw new Error('bridge store write failed'); };
  const change = { id: 'webui', password: 'correct-horse' };
  await assert.rejects(changeAppSignIn('demo', change, deps), { code: 'sign-in-rewire-pending' });
  assert.equal(secrets.get('api_key'), change.password);
  deps.keyChanged = mark;
  calls.length = 0;
  assert.deepEqual(await changeAppSignIn('demo', change, deps),
    { appId: 'demo', id: 'webui', username: 'admin', restarted: false, rewired: true });
  assert.deepEqual(calls, ['key-changed:demo']);
});

test('kept-data adoption finishes a pending undo before writing a replacement password', async () => {
  const install = meta({ installationId: 'same-installation' });
  const { deps, names, secrets } = box({ meta: install, failWrite: 1 });
  const write = deps.writeSecret;
  deps.writeSecret = async (appId, name, value) => {
    if (value === 'old-password') throw new Error('temporary password store failure');
    await write(appId, name, value);
  };
  await assert.rejects(changeAppSignIn('demo', { id: 'signin', password: 'unused-password' }, deps), { code: 'sign-in-rollback-pending' });
  assert.ok(names.has('_pending'));
  deps.writeSecret = write;
  await settleKeptSignIn('demo', install.installationId, deps.signIn, deps.writeSecret);
  const replacement = planInstallSignIn(manifest(), { signin: { password: 'replacement-password' } });
  await write('demo', 'admin_password', replacement.passwords.admin_password);
  await changeAppSignIn('demo', { id: 'signin', username: 'maria' }, deps);
  assert.equal(names.has('_pending'), false);
  assert.equal(secrets.get('admin_password'), 'replacement-password');
  const engine = readFileSync(path.join(__dirname, '../src/lib/market/engine.ts'), 'utf8');
  const settle = engine.indexOf('await settleKeptSignIn(appId, restoreOptions.keptInstallationId');
  assert.ok(settle >= 0 && settle < engine.indexOf('rollbackCtx.signInBefore ='));
});

test('undo restarts a previously running app after a failed Incus start and leaves a stopped app stopped', async () => {
  let state = 'Running';
  let starts = 0;
  const production = loadSource('lib/market/app-inputs-settings.ts', name => {
    if (name === '@/lib/incus/snapshot') return {
      containerState: async () => state,
      stopContainerOrForce: async () => { state = 'Stopped'; },
      stopTimeoutSec: () => 60,
      startContainer: async () => {
        if (++starts === 1) throw new Error('first start refused');
        state = 'Running';
      },
      waitForRunning: async () => assert.equal(state, 'Running'),
    };
    if (name === '@/lib/apps/container-order') return containerOrder();
    if (name === './propagation') return { clearEnvRestartPending: async () => {} };
    return {};
  });
  const restart = (await production.serverDeps()).restart;
  const { deps, names, secrets } = box();
  deps.runningContainers = production.runningAppContainers;
  deps.restart = restart;
  await assert.rejects(changeAppSignIn('demo', { id: 'signin', password: 'unused-password' }, deps), { code: 'sign-in-apply-failed' });
  assert.equal(starts, 2);
  assert.equal(state, 'Running');
  assert.equal(secrets.get('admin_password'), 'old-password');
  assert.equal(names.has('_pending'), false);

  state = 'Stopped';
  const stopped = box({ meta: meta({ desiredState: 'stopped' }) });
  stopped.deps.runningContainers = production.runningAppContainers;
  stopped.deps.restart = restart;
  assert.equal((await changeAppSignIn('demo', { id: 'signin', password: 'replacement-password' }, stopped.deps)).restarted, false);
  assert.equal(state, 'Stopped');
  assert.equal(starts, 2);
});

test('a state read failure leaves the sign-in untouched and the same change can restart the app on retry', async () => {
  let first = true;
  const snapshot = loadSource('lib/incus/snapshot.ts', name => name === './server' ? {
    incusRequest: async () => {
      if (first) { first = false; throw new Error('Incus state timeout'); }
      return { metadata: { status: 'Running' } };
    },
  } : {});
  const production = loadSource('lib/market/app-inputs-settings.ts', name => {
    if (name === '@/lib/incus/snapshot') return snapshot;
    if (name === '@/lib/apps/container-order') return containerOrder();
    return {};
  });
  const fixture = box({ manifest: () => manifest({ env: {} }) });
  fixture.deps.runningContainers = production.runningAppContainers;
  const change = { id: 'signin', password: 'replacement-password' };
  await assert.rejects(changeAppSignIn('demo', change, fixture.deps), { status: 503, code: 'app-state-unavailable' });
  assert.deepEqual(fixture.calls, []);
  assert.equal(fixture.secrets.get('admin_password'), 'old-password');
  assert.equal(fixture.names.has('_pending'), false);
  assert.equal((await changeAppSignIn('demo', change, fixture.deps)).restarted, true);
  assert.ok(fixture.calls.includes('restart'));
  assert.equal(fixture.secrets.get('admin_password'), change.password);
});

test('a kept configuration file is written again when it uses a sign-in YouEye keeps; a connect file\'s secret reaches connections', async () => {
  const { usesRestartSignIn, passwordReachesConnections } = await import('../src/lib/market/app-format/sign-in');
  const users = '${credential.signin.username}:${secret.admin_password}';
  const restart = { id: 'signin', passwordSecret: 'admin_password', choose: { username: 'name' as const, password: true, change: 'restart' as const } };
  assert.equal(usesRestartSignIn(users, [restart]), true, 'user name and password YouEye keeps');
  assert.equal(usesRestartSignIn('${secret.admin_password}', [{ ...restart, choose: { password: true, change: 'restart' } }]), true, 'the password alone');
  assert.equal(usesRestartSignIn('${credential.signin.username}', [{ ...restart, choose: { password: true, change: 'restart' } }]), false,
    'a user name that cannot be chosen is the fixed one: the kept file stays');
  assert.equal(usesRestartSignIn(users, [{ ...restart, choose: { ...restart.choose, change: 'none' } }]), false,
    'chosen at install only: the app keeps it in its own data');
  assert.equal(usesRestartSignIn(users, [{ id: 'signin', passwordSecret: 'admin_password' }]), false, 'nothing may be chosen');
  assert.equal(usesRestartSignIn('token: ${secret.token}', [restart]), false);
  assert.equal(usesRestartSignIn(users, undefined), false);
  // The engine writes those files again at every install over kept data (whether or not new values were chosen: a
  // failed reinstall puts the old secret back, and the next one brings the kept file back in line).
  const engine = readFileSync(path.join(process.cwd(), 'src/lib/market/engine.ts'), 'utf8');
  assert.match(engine, /usesInput\(item\.template\)\s*\|\| usesRestartSignIn\(item\.template, manifest\.credentials\)/);

  assert.equal(passwordReachesConnections({ apiKey: { secret: 'k' } }, 'k'), true);
  const setups = [{ name: 'setup/connect-b.yaml', for: 'connect:b', steps: [{ exec: { run: ['x', '${ secret.pw }'] } }] },
    { name: 'setup/install.yaml', for: 'install', steps: [{ exec: { run: ['${secret.other}'] } }] }];
  assert.equal(passwordReachesConnections({ setups }, 'pw'), true);
  assert.equal(passwordReachesConnections({ setups, wants: [{ setup: 'setup/connect-b.yaml' }] }, 'pw'), true);
  assert.equal(passwordReachesConnections({ setups }, 'other'), false, 'an install file is not a connection');
  assert.equal(passwordReachesConnections({ setups: [{ name: 'setup/connect-media.yaml', for: 'connect-type:media', steps: [],
    remove: [{ exec: { run: ['${secret.pw}'] } }] }] }, 'pw'), true);
  // A file only a link uses: a re-wire runs network connections, not links.
  assert.equal(passwordReachesConnections({ setups, wants: [{ setup: 'setup/connect-b.yaml', link: true }] }, 'pw'), false);
  assert.equal(passwordReachesConnections({ setups, wants: [{ setup: 'setup/connect-b.yaml', link: true }, { setup: 'setup/connect-b.yaml' }] }, 'pw'), true);
  assert.equal(passwordReachesConnections({}, 'pw'), false);
});

function route(change: (...args: unknown[]) => unknown, session: unknown = { isAdmin: true }, csrf = true, locks: string[] = []) {
  return load('src/app/api/apps/[name]/sign-in/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    '@/lib/auth': { getSession: async () => session, verifyCSRFToken: async () => csrf },
    '@/lib/market/app-format/sign-in': signInRules,
    '@/lib/market/app-inputs-settings': { InputSettingsError },
    '@/lib/market/app-sign-in-settings': { changeAppSignIn: change },
    '@/lib/market/update-admission': {
      withUserOperationLockWait: (run: () => unknown) => { locks.push('user'); return run(); },
      withAppLifecycle: (app: string, run: () => unknown) => { locks.push(`lifecycle:${app}`); return run(); },
    },
    '@/lib/incus/app-network-ipam': {
      withAppNetworkOperationLock: (app: string, operation: string, run: () => unknown) => { locks.push(`network:${app}:${operation}`); return run(); },
    },
    '@/lib/market/install-tracker': { logOperationFailure() {} },
  });
}

const put = (body: unknown) => new Request('https://cp.example.test/api/apps/demo/sign-in', {
  method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 't' }, body: JSON.stringify(body),
});
const params = { params: Promise.resolve({ name: 'demo' }) };

test('the route: administrators with a CSRF token only; the request checked before the app is touched', async () => {
  const changes: unknown[] = [];
  const change = async (_app: string, value: unknown) => { changes.push(value); return { appId: 'demo', id: 'signin', username: 'maria', restarted: true, rewired: false }; };
  assert.equal((await route(change, null).PUT(put({ id: 'signin', password: 'correct-horse' }), params)).status, 401);
  assert.equal((await route(change, { isAdmin: false }).PUT(put({ id: 'signin', password: 'correct-horse' }), params)).status, 403);
  assert.equal((await route(change, { isAdmin: true }, false).PUT(put({ id: 'signin', password: 'correct-horse' }), params)).status, 403);
  const ok = route(change);
  assert.equal((await ok.PUT(put({ password: 'correct-horse' }), params)).status, 400);
  assert.equal((await ok.PUT(put({ id: 'Sign In', password: 'correct-horse' }), params)).status, 400);
  assert.equal((await ok.PUT(put({ id: 'signin', password: 7 }), params)).status, 400);
  assert.equal((await ok.PUT(put({ id: 'signin', password: 'x'.repeat(1025) }), params)).status, 400);
  assert.equal((await ok.PUT(put([]), params)).status, 400);
  assert.equal((await ok.PUT(put({ id: 'signin', password: 'correct-horse' }), { params: Promise.resolve({ name: '../x' }) })).status, 400);
  assert.deepEqual(changes, []);
  const locks: string[] = [];
  const answer = await route(change, { isAdmin: true }, true, locks).PUT(put({ id: 'signin', username: '', password: 'correct-horse' }), params);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(changes, [{ id: 'signin', password: 'correct-horse' }], 'an empty field is left as it is');
  assert.deepEqual(locks, ['user', 'lifecycle:demo', 'network:demo:sign-in']);

  const fixed = route(async () => { throw new InputSettingsError(409, 'chosen at install', 'sign-in-fixed'); });
  const refused = await fixed.PUT(put({ id: 'owner', password: 'correct-horse' }), params);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'sign-in-fixed');
  const busy = route(async () => { throw Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' }); });
  assert.equal((await (await busy.PUT(put({ id: 'signin', password: 'correct-horse' }), params)).json()).code, 'app-busy');
  const recovering = route(async () => { throw Object.assign(new Error('reserved'), { name: 'AppLifecycleAdmissionError' }); });
  assert.equal((await (await recovering.PUT(put({ id: 'signin', password: 'correct-horse' }), params)).json()).code, 'recovery_required');
  const broken = route(async () => { throw new Error('incus said correct-horse'); });
  const failed = await broken.PUT(put({ id: 'signin', password: 'correct-horse' }), params);
  assert.equal(failed.status, 500);
  assert.equal(JSON.stringify(await failed.json()).includes('correct-horse'), false);
});

test('a new API key marks every active network connection of the app, either side, and they are wired again', async () => {
  const connectPeer = await import('../src/lib/market/connect-peer');
  const record = (from: string, to: string, changes: Record<string, unknown> = {}) => ({ id: `${from}-to-${to}`, from, to,
    direction: 'one-way', approved: true, active: true, envMappings: [], approvedBy: 'admin', approvedAt: '2026-12-14T00:00:00Z',
    accessMode: 'network', ...changes });
  type Row = ReturnType<typeof record> & Record<string, unknown>;
  let bridges: Row[] = [record('sonarr', 'qbittorrent'), record('qbittorrent', 'tracker'), record('radarr', 'qbittorrent', { active: false }),
    record('sonarr', 'prowlarr')];
  const wired: string[] = [];
  const store = {
    loadBridges: async () => structuredClone(bridges),
    getBridgesForApp: async (appId: string) => structuredClone(bridges.filter((b) => b.from === appId || b.to === appId)),
    getBridge: async (id: string) => structuredClone(bridges.find((b) => b.id === id) ?? null),
    updateBridge: async (id: string, updates: Partial<Row>) => { bridges = bridges.map((b) => (b.id === id ? { ...b, ...updates } : b)); return bridges.find((b) => b.id === id); },
    updateBridgeIf: async (id: string, decide: (current: Row | undefined) => Partial<Row> | null) => {
      const updates = decide(structuredClone(bridges.find((b) => b.id === id)));
      if (!updates) return null;
      bridges = bridges.map((b) => (b.id === id ? { ...b, ...updates } : b));
      return bridges.find((b) => b.id === id);
    },
  };
  const manager = load('src/lib/bridges/manager.ts', {
    './store': store,
    '../market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => appFixture({ id: appId }) },
    '../market/connect-peer': connectPeer,
    '../market/metadata': { readInstallMetadata: async (appId: string) => ({ appId, containers: [{ name: 'main', containerName: `app-${appId}` }] }) },
    '../market/update-admission': { isAppHeld: () => false, outsideOperation: (work: () => unknown) => work(), withAppLifecycle: async (_id: string, work: () => unknown) => work() },
    '../incus/app-network': { withAppNetworkOperationLock: async (_lock: string, _op: string, work: () => unknown) => work() },
    '../incus/server': { incusRequest: async (_method: string, route: string) => (/\/state$/.test(route)
      ? { type: 'sync', metadata: { status: 'Running' } }
      : { type: 'sync', metadata: ['sonarr', 'qbittorrent', 'tracker', 'prowlarr'].map((app) => ({ name: `app-${app}`, status: 'Running' })) }) },
    '../market/wire-runner': { runConnectionWiring: async (from: string, to: string) => { wired.push(`${from} -> ${to}`); return { ran: true }; } },
    '../market/install-tracker': { describeErrorChainForLog: (error: Error) => error.message },
  });
  assert.deepEqual(await manager.markConnectionsForKeyChange('qbittorrent'), ['sonarr-to-qbittorrent', 'qbittorrent-to-tracker']);
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(wired.sort(), ['qbittorrent -> tracker', 'sonarr -> qbittorrent']);
  assert.equal(bridges.find((b) => b.id === 'sonarr-to-prowlarr')!.rewirePending, undefined, 'another app\'s connection is left alone');
  const write = store.updateBridgeIf;
  let failMark = true;
  store.updateBridgeIf = async (id, decide) => {
    if (failMark && id === 'sonarr-to-qbittorrent') throw new Error('temporary write failure');
    return write(id, decide);
  };
  await assert.rejects(manager.markConnectionsForKeyChange('qbittorrent'), /could not be marked/);
  failMark = false;
  assert.ok((await manager.markConnectionsForKeyChange('qbittorrent')).includes('sonarr-to-qbittorrent'));

  // An unreadable store must be reported to the caller so it can repeat the request.
  store.getBridgesForApp = async () => { throw new Error('store unreadable'); };
  await assert.rejects(manager.markConnectionsForKeyChange('qbittorrent'), /store unreadable/);
});

test('the dialogs send a typed password and a user name only when it differs from the one shown; problems are the box\'s', async () => {
  const { signInDraftProblems, signInRequest } = await import('../src/components/market/app-sign-in');
  const prompt = { id: 'signin', label: 'Dashboard', username: 'admin', choose: { username: 'name' as const, password: true, change: 'restart' as const, minLength: 8 } };
  const passwordOnly = { id: 'owner', label: 'Owner', username: 'owner', choose: { password: true, change: 'none' as const, minLength: 12 } };
  const atInstall = (drafts: Record<string, { username?: string; password?: string }>) =>
    signInRequest([prompt, passwordOnly], drafts, (entry) => entry.username);
  // Untouched, or the default typed again: nothing sent (the default name and a generated password).
  assert.deepEqual(atInstall({}), {});
  assert.deepEqual(atInstall({ signin: { username: ' admin ', password: '' } }), {});
  assert.deepEqual(atInstall({ signin: { username: 'maria' }, owner: { password: 'a-long-password' } }),
    { signin: { username: 'maria' }, owner: { password: 'a-long-password' } });
  // A field the entry doesn't let be chosen is never sent.
  assert.deepEqual(atInstall({ owner: { username: 'someone' } }), {});
  // Over kept data nothing is shown: any typed name replaces the kept one.
  assert.deepEqual(signInRequest([prompt], { signin: { username: 'admin' } }, () => null), { signin: { username: 'admin' } });

  assert.deepEqual(signInDraftProblems(prompt, undefined), []);
  assert.deepEqual(signInDraftProblems(prompt, { username: '', password: '' }), []);
  assert.deepEqual(signInDraftProblems(prompt, { username: '   ', password: '         ' }), ['password'], 'spaces are typed, not empty');
  assert.deepEqual(signInDraftProblems(prompt, { username: 'two words', password: 'seven77' }), ['username', 'password']);
  assert.deepEqual(signInDraftProblems(passwordOnly, { password: 'elevenchars' }), ['password'], 'its own minimum');
  assert.deepEqual(signInDraftProblems(passwordOnly, { password: 'twelve-chars' }), []);
});
