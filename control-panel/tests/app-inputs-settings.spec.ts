/**
 * Settings → Apps → the app: the owner changes the values typed at install. Only what uses an input is rendered, the
 * app restarts unless stopped, a failure puts the old values back, and a secret value never leaves the box's store.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  changeAppInputs, appInputStatus, inputRenders, InputSettingsError, parseEnvFile, setEnvFileValues, type InputSettingsDeps,
} from '../src/lib/market/app-inputs-settings';
import { resolveVariables } from '../src/lib/market/variables';
import * as inputRules from '../src/lib/market/app-format/inputs';
import type { InstallMetadata } from '../src/lib/market/types';
import { appFixture } from './fixtures/app-format';
import { load } from './fixtures/market-world';

const manifest = () => appFixture({
  requires: { youeye: '>=0.6.21' },
  inputs: {
    client_id: { label: 'Client ID', required: true },
    client_secret: { label: 'Client secret', secret: true, required: true },
    region: { label: 'Region', default: 'eu' },
  },
  env: { CLIENT_ID: '${input.client_id}', CLIENT_SECRET: '${input.client_secret}', TOKEN: '${secret.token}', REGION: 'region-${input.region}' },
  command: ['serve', '--region', '${input.region}'],
  files: [
    { path: '/config/service.yaml', template: 'id: ${input.client_id}\nsecret: ${input.client_secret}\n' },
    { path: '/config/other.yaml', template: 'url: ${app.url}\n' },
  ],
});

const meta = (changes: Partial<InstallMetadata> = {}) => ({
  appId: 'demo', subdomain: 'demo', domain: 'box.example.test', lifecycleState: 'active', desiredState: 'running', enabled: true,
  containers: [{ name: 'main', containerName: 'app-demo', type: 'oci', primary: true }], ...changes,
}) as unknown as InstallMetadata;

function box(options: { meta?: InstallMetadata; stored?: Record<string, string>; failWrite?: number; manifest?: () => ReturnType<typeof manifest> } = {}) {
  const files = new Map(Object.entries(options.stored ?? { client_id: 'abc', client_secret: 'old-secret' }));
  const calls: string[] = [];
  let writes = 0;
  const deps: InputSettingsDeps = {
    readMetadata: async (appId) => appId === 'demo' ? options.meta ?? meta() : null,
    readManifest: async () => (options.manifest ?? manifest)(),
    store: {
      read: async (_app: string, name: string) => files.get(name) ?? null,
      write: async (_app: string, name: string, value: string) => { files.set(name, value); calls.push(`store:${name}`); },
      remove: async (_app: string, name: string) => { files.delete(name); calls.push(`remove:${name}`); },
    } as unknown as InputSettingsDeps['store'],
    siteName: async () => 'Home',
    context: async () => ({ app: { url: 'https://demo.box.example.test' }, secret: { token: 'tok' } } as never),
    writeContainer: async (render) => {
      writes += 1;
      if (options.failWrite === writes) throw new Error('Incus refused the change');
      calls.push(`env:${render.containerName}:${JSON.stringify(render.env)}:${render.entrypoint}`);
    },
    writeFile: async (_render, file, ctx) => { calls.push(`file:${file.path}:${resolveVariables(file.template, ctx).trim().replace(/\n/g, '|')}`); },
    restart: async () => { calls.push('restart'); },
    enforceFile: async (_render, file) => { calls.push(`enforce:${file.path}`); },
  };
  return { deps, files, calls };
}

test('only what uses an input is rendered, resolved before anything is written', () => {
  const ctx = { app: { url: 'https://demo.box.example.test' }, secret: { token: 'tok' }, input: { client_id: 'abc', client_secret: 's', region: 'eu' } };
  const renders = inputRenders(manifest(), meta(), ctx as never);
  assert.equal(renders.length, 1);
  assert.deepEqual(renders[0].env, { CLIENT_ID: 'abc', CLIENT_SECRET: 's', REGION: 'region-eu' }, 'TOKEN is left as it is');
  assert.equal(renders[0].entrypoint, 'serve --region eu');
  assert.deepEqual(renders[0].files.map((file) => file.path), ['/config/service.yaml']);
  // An app without inputs in its templates renders nothing.
  assert.deepEqual(inputRenders(appFixture(), meta(), ctx as never), []);
});

test('a change is stored, rendered and the app restarted; a secret value is never returned', async () => {
  const { deps, files, calls } = box();
  const result = await changeAppInputs('demo', { client_secret: 'new-secret', region: 'us' }, deps);
  assert.equal(files.get('client_secret'), 'new-secret');
  assert.equal(files.get('region'), 'us');
  assert.equal(result.restarted, true);
  assert.deepEqual(calls, [
    'store:client_secret', 'store:region',
    'env:app-demo:{"CLIENT_SECRET":"new-secret","REGION":"region-us"}:serve --region us',
    'file:/config/service.yaml:id: abc|secret: new-secret',
    'restart',
    'enforce:/config/service.yaml',
  ]);
  assert.equal(JSON.stringify(result).includes('new-secret'), false);
  assert.deepEqual(result.inputs.map((input) => [input.name, input.set, input.value]),
    [['client_id', true, 'abc'], ['client_secret', true, undefined], ['region', true, 'us']]);
  const status = await appInputStatus('demo', deps);
  assert.equal(JSON.stringify(status).includes('new-secret'), false);
});

test('a stopped app is rendered and not started; nothing changed does nothing', async () => {
  const stopped = box({ meta: meta({ desiredState: 'stopped' }) });
  assert.equal((await changeAppInputs('demo', { region: 'us' }, stopped.deps)).restarted, false);
  assert.ok(!stopped.calls.includes('restart'));
  const same = box();
  assert.equal((await changeAppInputs('demo', { client_id: 'abc' }, same.deps)).restarted, false);
  assert.deepEqual(same.calls, []);
  // Clearing an optional input goes back to its default.
  const cleared = box({ stored: { client_id: 'abc', client_secret: 's', region: 'us' } });
  await changeAppInputs('demo', { region: null }, cleared.deps);
  assert.equal(cleared.files.has('region'), false);
  assert.match(cleared.calls.find((call) => call.startsWith('env:'))!, /"REGION":"region-eu"/);
});

test('only what uses a changed input is rendered; a change nothing renders again (a setup file\'s input) restarts nothing', async () => {
  // client_id alone: CLIENT_ID and the file that uses it; not REGION, not the command.
  const one = box();
  assert.equal((await changeAppInputs('demo', { client_id: 'new-id' }, one.deps)).restarted, true);
  assert.deepEqual(one.calls, ['store:client_id', 'env:app-demo:{"CLIENT_ID":"new-id"}:undefined',
    'file:/config/service.yaml:id: new-id|secret: old-secret', 'restart', 'enforce:/config/service.yaml']);

  // An input only a setup file uses: stored, and the running app is left alone (setup files are not run again).
  const withSetup = () => appFixture({
    requires: { youeye: '>=0.6.21' },
    inputs: { client_id: { label: 'Client ID', required: true }, webhook: { label: 'Webhook secret', secret: true } },
    env: { CLIENT_ID: '${input.client_id}' },
  }, { 'setup/install.yaml': { schema: 'youeye.setup.v1', for: 'install', steps: [{ http: { method: 'POST', path: '/hooks', body: { secret: '${input.webhook}' } } }] } });
  const setupOnly = box({ manifest: withSetup, stored: { client_id: 'abc' } });
  const result = await changeAppInputs('demo', { webhook: 'hook-secret' }, setupOnly.deps);
  assert.equal(result.restarted, false);
  assert.deepEqual(setupOnly.calls, ['store:webhook'], 'no env, no file, no restart, no enforce');
  assert.equal(setupOnly.files.get('webhook'), 'hook-secret');
});

test('refusals: unknown name, a required input cleared, a bad value, no such app, an install in progress', async () => {
  const { deps, calls } = box();
  const refused = async (values: Record<string, string | null>, status: number, pattern: RegExp, d = deps) =>
    assert.rejects(changeAppInputs('demo', values, d), (error: unknown) =>
      error instanceof InputSettingsError && error.status === status && pattern.test(error.message));
  await refused({ other: 'x' }, 400, /other: this app has no such input/);
  await refused({ client_secret: null }, 400, /required and cannot be cleared/);
  await refused({ client_id: 'a\nB=1' }, 400, /one line/);
  await assert.rejects(changeAppInputs('missing', {}, deps), (error: unknown) => error instanceof InputSettingsError && error.status === 404);
  await refused({ region: 'x' }, 409, /still being installed/, box({ meta: meta({ lifecycleState: 'installing' }) }).deps);
  assert.deepEqual(calls, [], 'nothing was written');
  // A template that needs a credential the box cannot read back changes nothing.
  const withCredential = box();
  withCredential.deps.readManifest = async () => appFixture({ requires: { youeye: '>=0.6.21' }, sso: { callback: '/cb' },
    inputs: { client_id: { label: 'Client ID' } }, env: { MIXED: '${input.client_id}:${sso.client_secret}' } });
  await refused({ client_id: 'x' }, 409, /cannot read back/, withCredential.deps);
  assert.deepEqual(withCredential.calls, []);
});

test('a failed apply writes the old values back, renders them and restarts the app', async () => {
  const { deps, files, calls } = box({ failWrite: 1 });
  await assert.rejects(changeAppInputs('demo', { client_secret: 'new-secret' }, deps), /Incus refused the change/);
  assert.equal(files.get('client_secret'), 'old-secret');
  assert.deepEqual(calls, [
    'store:client_secret', 'store:client_secret',
    'env:app-demo:{"CLIENT_SECRET":"old-secret"}:undefined',
    'file:/config/service.yaml:id: abc|secret: old-secret',
    'restart', 'enforce:/config/service.yaml',
  ]);
});

test('env files: other lines stay, values are set in place or added', () => {
  const content = '# kept\nCLIENT_ID=old\nOTHER=1\n';
  assert.equal(setEnvFileValues(content, { CLIENT_ID: 'new', REGION: 'eu' }), '# kept\nCLIENT_ID=new\nOTHER=1\nREGION=eu\n');
  assert.deepEqual(parseEnvFile('A=1\n# c\nB=x=y\n'), { A: '1', B: 'x=y' });
  assert.equal(setEnvFileValues('', { A: '1' }), 'A=1\n');
});

function route(change: (...args: unknown[]) => unknown, session: unknown = { isAdmin: true }, csrf = true, locks: string[] = []) {
  return load('src/app/api/apps/[name]/inputs/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    '@/lib/auth': { getSession: async () => session, verifyCSRFToken: async () => csrf },
    '@/lib/market/app-format/inputs': inputRules,
    '@/lib/market/app-inputs-settings': {
      InputSettingsError, appInputStatus: async () => ({ appId: 'demo', inputs: [] }), changeAppInputs: change,
    },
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

const put = (body: unknown) => new Request('https://cp.example.test/api/apps/demo/inputs', {
  method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 't' }, body: JSON.stringify(body),
});
const params = { params: Promise.resolve({ name: 'demo' }) };

test('the route: administrators with a CSRF token only; values checked before the app is touched', async () => {
  const changes: unknown[] = [];
  const change = async (_app: string, values: unknown) => { changes.push(values); return { appId: 'demo', inputs: [], restarted: true }; };
  assert.equal((await route(change, { isAdmin: false }).GET(put({}), params)).status, 403);
  assert.equal((await route(change, null).PUT(put({ inputs: {} }), params)).status, 401);
  assert.equal((await route(change, { isAdmin: false }).PUT(put({ inputs: { region: 'x' } }), params)).status, 403);
  assert.equal((await route(change, { isAdmin: true }, false).PUT(put({ inputs: { region: 'x' } }), params)).status, 403);
  const ok = route(change);
  assert.equal((await ok.GET(put({}), params)).status, 200);
  assert.equal((await ok.PUT(put({ inputs: { region: 'x\ny' } }), params)).status, 400);
  assert.equal((await ok.PUT(put({ inputs: { 'Bad-Name': 'x' } }), params)).status, 400);
  assert.equal((await ok.PUT(put({ region: 'x' }), params)).status, 400);
  assert.equal((await ok.PUT(put({ inputs: { region: 'x' } }), { params: Promise.resolve({ name: '../x' }) })).status, 400);
  assert.deepEqual(changes, []);
  assert.equal((await ok.PUT(put({ inputs: { region: ' us ', note: null } }), params)).status, 200);
  assert.deepEqual(changes, [{ region: 'us', note: null }]);
  // Under the user operation lock, the app's lifecycle and its network lock (as a credential change), in that order.
  const locks: string[] = [];
  assert.equal((await route(change, { isAdmin: true }, true, locks).PUT(put({ inputs: { region: 'us' } }), params)).status, 200);
  assert.deepEqual(locks, ['user', 'lifecycle:demo', 'network:demo:inputs']);
  const refusing = route(async () => { throw new InputSettingsError(400, 'client_secret: is required and cannot be cleared', 'input-invalid'); });
  const answer = await refusing.PUT(put({ inputs: { client_secret: null } }), params);
  assert.equal(answer.status, 400);
  assert.equal((await answer.json()).code, 'input-invalid');
  // An unfinished update holds the app: 409, not a failure to apply.
  const recovering = route(async () => { throw Object.assign(new Error('App resources are reserved by an unfinished update'), { name: 'AppLifecycleAdmissionError' }); });
  const held = await recovering.PUT(put({ inputs: { region: 'x' } }), params);
  assert.equal(held.status, 409);
  assert.equal((await held.json()).code, 'recovery_required');
});
