/**
 * The switch "Sign in with YouEye (the app's own login off)" in an installed app's Access settings: on closes the gate
 * before the app runs with its login off; off brings the app's own login back, then removes the list, and never opens the
 * gate itself. A failed restart puts the earlier choice back; nothing changes when a template cannot be rendered.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { changeYouEyeSignIn, usesAccess, type YouEyeSignInDeps } from '../src/lib/market/youeye-sign-in';
import { InputSettingsError } from '../src/lib/market/app-inputs-settings';
import { resolveVariables } from '../src/lib/market/variables';
import type { InstallMetadata } from '../src/lib/market/types';
import { appFixture } from './fixtures/app-format';

const API = { paths: ['/api/*'], methods: ['GET', 'POST'] as never, why: 'The app checks its API key' };
const manifest = (changes: Record<string, unknown> = {}) => appFixture({
  requires: { youeye: '>=0.9.0' },
  public_access: true,
  secrets: { api_key: { kind: 'key' } },
  credentials: [{ label: 'Admin', username: 'admin', password: 'api_key' }],
  gate_bypass: [API],
  env: { AUTH_OFF: '${access.youeye_sign_in}', OTHER: 'x' },
  files: [
    { path: '/config/auth.sh', template: 'youeye=${access.youeye_sign_in}\n' },
    { path: '/config/other', template: 'url=${app.url}\n' },
  ],
  ...changes,
});

const meta = (changes: Partial<InstallMetadata> = {}) => ({
  appId: 'demo', subdomain: 'demo', domain: 'box.example.test', lifecycleState: 'active', desiredState: 'running', enabled: true,
  sourceId: 'official', forwardAuthEnabled: true, protectWithAccountLogin: true,
  containers: [{ name: 'main', containerName: 'app-demo', type: 'oci', primary: true }], gateBypass: [API], ...changes,
}) as unknown as InstallMetadata;

function box(options: { meta?: InstallMetadata; manifest?: ReturnType<typeof manifest>; failRestart?: boolean; publicAccess?: boolean } = {}) {
  const record = options.meta ?? meta();
  const calls: string[] = [];
  let publicAccess = options.publicAccess ?? false;
  let restarts = 0;
  const deps: YouEyeSignInDeps = {
    readMetadata: async (appId) => appId === 'demo' ? record : null,
    readManifest: async () => options.manifest ?? manifest(),
    store: { read: async () => null, write: async () => undefined, remove: async () => undefined } as never,
    siteName: async () => 'Home',
    context: async () => ({ app: { url: 'https://demo.box.example.test' }, secret: { api_key: 'k' },
      // The record's value, as buildCanonicalContext gives it: the switch replaces it.
      access: { youeye_sign_in: 'stale' } } as never),
    writeContainer: async (render) => { calls.push(`env:${JSON.stringify(render.env)}`); },
    writeFile: async (_render, file, ctx) => { calls.push(`file:${file.path}:${resolveVariables(file.template, ctx).trim()}`); },
    restart: async () => {
      restarts += 1;
      if (options.failRestart && restarts === 1) throw new Error('the app did not start');
      calls.push('restart');
    },
    enforceFile: async () => undefined,
    saveMetadata: async (saved) => { calls.push(`save:${saved.youeyeSignIn}`); },
    switchGate: async ({ on }) => {
      calls.push(`gate:${on ? 'on' : 'off'}`);
      if (on) publicAccess = false;
      return { publicAccess };
    },
    setBypass: async (_meta, entries) => { calls.push(`bypass:${entries.length}`); },
    afterGate: async (_appId, onlyUsers) => { calls.push(`after:${onlyUsers}`); },
  };
  return { deps, calls, record };
}

test('on: the gate closes and the list applies before the app restarts with its own login off', async () => {
  const { deps, calls, record } = box({ meta: meta({ youeyeSignIn: false, forwardAuthEnabled: false, protectWithAccountLogin: false }),
    publicAccess: true });
  const result = await changeYouEyeSignIn('demo', true, 'admin-id', deps);
  assert.deepEqual(result, { changed: true, restarted: true, publicAccess: false });
  assert.deepEqual(calls, ['gate:on', 'after:true', 'bypass:1', 'save:true', 'save:true',
    'env:{"AUTH_OFF":"true"}', 'file:/config/auth.sh:youeye=true', 'restart']);
  assert.equal(record.youeyeSignIn, true);
  assert.equal(record.forwardAuthEnabled, true);
});

test('off: the app\'s own login comes back first, then the record and the list follow; the gate stays as it is', async () => {
  const { deps, calls, record } = box();
  const result = await changeYouEyeSignIn('demo', false, 'admin-id', deps);
  assert.deepEqual(result, { changed: true, restarted: true, publicAccess: false });
  assert.deepEqual(calls, ['env:{"AUTH_OFF":"false"}', 'file:/config/auth.sh:youeye=false', 'restart',
    'save:false', 'bypass:0', 'gate:off', 'after:true']);
  assert.equal(record.youeyeSignIn, false);
  // Never opened by the switch (an administrator opens it with "Only users"), and the record keeps the gate's flag.
  assert.equal(record.forwardAuthEnabled, true);
  // A failed restart on the way off: back to YouEye sign-in, the record never said off.
  const failing = box({ failRestart: true });
  await assert.rejects(changeYouEyeSignIn('demo', false, 'admin-id', failing.deps), /did not start/);
  assert.notEqual(failing.record.youeyeSignIn, false);
  assert.ok(!failing.calls.some((call) => call.startsWith('gate:') || call === 'bypass:0'));
  assert.deepEqual(failing.calls.slice(-3), ['env:{"AUTH_OFF":"true"}', 'file:/config/auth.sh:youeye=true', 'restart']);
});

test('a failed restart puts the earlier choice back; the gate stays closed', async () => {
  const { deps, calls, record } = box({ meta: meta({ youeyeSignIn: false }), failRestart: true });
  await assert.rejects(changeYouEyeSignIn('demo', true, 'admin-id', deps), /did not start/);
  assert.equal(record.youeyeSignIn, false);
  assert.deepEqual(calls.filter((call) => call.startsWith('gate:')), ['gate:on'], 'never opened again');
  assert.deepEqual(calls.slice(-5), ['save:false', 'bypass:0', 'env:{"AUTH_OFF":"false"}', 'file:/config/auth.sh:youeye=false', 'restart']);
});

test('nothing to do, nothing to switch, or a template that cannot render: nothing changes', async () => {
  const same = box();
  assert.deepEqual(await changeYouEyeSignIn('demo', true, 'admin-id', same.deps), { changed: false, restarted: false });
  assert.deepEqual(same.calls, []);
  const none = box({ meta: meta({ gateBypass: undefined }) });
  await assert.rejects(changeYouEyeSignIn('demo', false, 'admin-id', none.deps),
    (error: unknown) => error instanceof InputSettingsError && error.status === 400);
  const missing = box();
  await assert.rejects(changeYouEyeSignIn('other', false, 'admin-id', missing.deps),
    (error: unknown) => error instanceof InputSettingsError && error.status === 404);
  const broken = box({ manifest: manifest({ env: { AUTH_OFF: '${access.youeye_sign_in}${secret.api_key}' } }) });
  broken.deps.context = async () => ({ app: {}, secret: {} } as never);
  await assert.rejects(changeYouEyeSignIn('demo', false, 'admin-id', broken.deps),
    (error: unknown) => error instanceof InputSettingsError && error.status === 409);
  assert.deepEqual(broken.calls, []);
  assert.equal(usesAccess('a ${ access.youeye_sign_in } b'), true);
  assert.equal(usesAccess('${app.url}'), false);
});
