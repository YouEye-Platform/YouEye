/**
 * An app's notifications into YouEye, on and off (docs/app-notifications.md): the app's settings and setup files, what
 * the dashboard is told, an update, a restore, a person's own address, and who may change any of it.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as nextServer from 'next/server';
import * as zod from 'zod';
import { appNotifyDigest, parseAppNotifyProjection, type AppNotifyProjection } from '../../shared/app-notify';
import { appNotifyStoreAt, notifyTokenHash, readNotifyVariables, type NotifyVariables } from '../src/lib/market/app-notify';
import * as managed from '../src/lib/market/managed-notify';
import type { AppInputStore } from '../src/lib/market/app-inputs';
import { NotifyBridgeError, type NotifyBridge } from '../src/lib/market/notify-bridge';
import { resolveVariables } from '../src/lib/market/variables';
import type { AppManifest, InstallMetadata } from '../src/lib/market/types';
import { appFixture } from './fixtures/app-format';
import { load } from './fixtures/market-world';

const { isUnsettled, managedNotify, ManagedNotifyError } = managed;
const GATEWAY = '10.99.7.1';
const ANA = '11111111-1111-4111-8111-111111111111';
const BEN = '22222222-2222-4222-8222-222222222222';

const withEnv = () => appFixture({
  notify: { env: { NTFY_URL: '${notify.ntfy_url}' } }, env: { OTHER: '${secret.token}' },
  files: [{ path: '/config/notify.json', template: '{"token":"${notify.token}"}' }, { path: '/config/plain.json', template: '{"url":"${app.url}"}' }],
});
const step = { http: { method: 'POST', path: '/hooks', body: { url: '${notify.webhook_url}' } } };
const withSetup = () => appFixture({ notify: { audience: 'admins' } }, {
  'setup/notify.yaml': { schema: 'youeye.setup.v1', for: 'notify', steps: [step], remove: [{ http: { method: 'DELETE', path: '/hooks/youeye' } }] },
});
const personal = () => appFixture({
  notify: { account: 'account' }, api: { auth: [{ id: 'own', principal: 'user', scheme: 'header:X-Api-Key', provision: 'setup' }] },
}, {
  'setup/api-user.yaml': { schema: 'youeye.setup.v1', for: 'api-user', steps: [
    { http: { path: '/me', save: { made: 'key', account: 'id' } } },
    { keep: { into: 'vault', name: 'key', value: '${vars.made}' } }, { keep: { into: 'vault', name: 'account', value: '${vars.account}' } },
  ] },
});

async function box(t: { after(work: () => unknown): void }, manifest: AppManifest, options: { meta?: Partial<InstallMetadata>; accounts?: Record<string, string>; inputs?: Record<string, string> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'app-notify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = appNotifyStoreAt(dir);
  const meta = {
    appId: `demo-${Math.random().toString(36).slice(2, 8)}`, subdomain: 'demo', domain: 'box.example.test', lifecycleState: 'active', desiredState: 'running', enabled: true,
    containers: [{ name: 'main', containerName: 'app-demo', type: 'oci', primary: true }], ...options.meta,
  } as unknown as InstallMetadata;
  const state = { manifest, running: true, down: false, held: null as number | null, setupFails: '' as string, writeFails: '' as string, calls: [] as string[], told: [] as AppNotifyProjection[], sent: [] as unknown[] };
  const bridge: NotifyBridge = {
    state: async () => ({ apps: [], people: null }),
    publish: async (projection) => {
      if (state.down) throw new NotifyBridgeError('the dashboard did not answer');
      assert.ok(parseAppNotifyProjection(JSON.parse(JSON.stringify(projection))), 'what is told is a valid document');
      if (state.held !== null && projection.revision <= state.held) return state.held;
      state.told.push(projection);
      state.calls.push(`tell:${projection.enabled}`);
      return null;
    },
    remove: async () => undefined, savePeople: async () => undefined, waiting: async () => [], deliver: async () => undefined,
    sendTest: async (...args) => { state.sent.push(args); },
  };
  const notify = managedNotify({
    store, bridge,
    readMetadata: async (appId) => appId === meta.appId ? meta : null,
    readManifest: async () => state.manifest,
    gateway: async () => GATEWAY,
    accounts: async () => new Map(Object.entries(options.accounts ?? {})),
    running: async () => state.running,
    runSetup: async (_app, variables: NotifyVariables, remove) => {
      state.calls.push(`${remove ? 'remove' : 'setup'}:${variables.webhook_url}`);
      if (state.setupFails) throw new Error(state.setupFails);
    },
    render: async () => ({
      context: async () => ({ app: { url: 'https://demo.box.example.test' }, secret: { token: 'tok' } }) as never,
      writeContainer: async (render) => {
        if (state.writeFails) throw new Error(state.writeFails);
        state.calls.push(`env:${JSON.stringify(render.env)}`);
      },
      writeFile: async (_render, file, ctx) => { state.calls.push(`file:${file.path}:${resolveVariables(file.template, ctx)}`); },
      restart: async () => { state.calls.push('restart'); },
      enforceFile: async () => undefined,
      store: { read: async (_app: string, name: string) => options.inputs?.[name] ?? null } as unknown as AppInputStore,
    }),
  });
  const take = () => state.calls.splice(0);
  return { appId: meta.appId, meta, store, state, notify, take, app: () => ({ meta, manifest: state.manifest }) };
}

const base = `http://${GATEWAY}:3001/api/apps/v1/notify`;

test('on: the dashboard gets the token\'s hash only, then what uses the addresses is written and the app restarts; off: every address is empty and the token is gone', async (t) => {
  const { appId, notify, state, store, take } = await box(t, withEnv());
  assert.deepEqual(await notify.status(appId), { appId, enabled: false, audience: 'everyone', automatic: true, pending: null, problem: null, addresses: null });

  const on = await notify.change(appId, { enabled: true });
  const { token } = (await store.state(appId))!;
  assert.match(token!, /^yena_[\w-]{43}$/);
  assert.equal(on.enabled, true);
  assert.equal(on.pending, null);
  assert.equal(on.addresses!.webhook_url, `${base}/webhook/${token}`);
  assert.deepEqual(take(), ['tell:true', `env:{"NTFY_URL":"${base}/ntfy"}`, `file:/config/notify.json:{"token":"${token}"}`, 'restart'],
    'only what uses ${notify.*}, after the dashboard knows the token');
  assert.equal(state.told[0].tokenSha256, notifyTokenHash(token!));
  assert.equal(JSON.stringify(state.told).includes(token!), false);

  assert.equal((await notify.change(appId, { enabled: true })).enabled, true);
  assert.deepEqual(take(), [], 'on already: nothing is written, the token stays');
  assert.equal((await store.state(appId))!.token, token);

  const off = await notify.change(appId, { enabled: false });
  assert.deepEqual([off.enabled, off.addresses, off.pending], [false, null, null]);
  assert.deepEqual(take(), ['tell:false', 'env:{"NTFY_URL":""}', 'file:/config/notify.json:{"token":""}', 'restart']);
  assert.equal((await store.state(appId))!.token, undefined);
  assert.equal((await readNotifyVariables(appId, GATEWAY, store)).url, '');
});

test('a file with an address and a value the owner gave: on and off each write it with that value', async (t) => {
  const manifest = appFixture({
    notify: { audience: 'everyone' }, inputs: { sender: { label: 'Sender' }, tone: { label: 'Tone', default: 'soft' } },
    files: [{ path: '/config/notify.json', template: '{"token":"${notify.token}","from":"${input.sender}","tone":"${input.tone}"}' }],
  });
  const { appId, notify, store, take } = await box(t, manifest, { inputs: { sender: 'Kitchen' } });
  const on = await notify.change(appId, { enabled: true });
  assert.deepEqual([on.enabled, on.pending, on.problem], [true, null, null]);
  const { token } = (await store.state(appId))!;
  assert.deepEqual(take(), ['tell:true', `file:/config/notify.json:{"token":"${token}","from":"Kitchen","tone":"soft"}`, 'restart']);
  const off = await notify.change(appId, { enabled: false });
  assert.deepEqual([off.enabled, off.pending, off.problem], [false, null, null]);
  assert.deepEqual(take(), ['tell:false', 'file:/config/notify.json:{"token":"","from":"Kitchen","tone":"soft"}', 'restart']);
});

test('an update renders the same token again; one that comes with notify: later leaves the app off', async (t) => {
  const { appId, notify, store } = await box(t, withEnv());
  await notify.change(appId, { enabled: true });
  const before = (await store.state(appId))!.token;
  // The update's context reads the store (platform-env.ts), whatever the new manifest is.
  assert.equal((await readNotifyVariables(appId, GATEWAY, store)).token, before);

  const old = await box(t, appFixture());
  old.state.manifest = withEnv();
  assert.equal((await old.notify.status(old.appId)).enabled, false);
  assert.deepEqual(await readNotifyVariables(old.appId, GATEWAY, old.store), { url: '', ntfy_url: '', gotify_url: '', webhook_url: '', apprise_url: '', apprise_api_url: '', token: '' });
});

test('an app turned on by hand that gets notify: and a setup file with an update: the audience stays, and the file runs', async (t) => {
  const { appId, app, notify, state, store, take } = await box(t, appFixture());
  await notify.change(appId, { enabled: true });
  assert.equal(isUnsettled(app(), await store.state(appId)), false);
  take();
  state.manifest = { ...withSetup(), notify: { audience: 'everyone' } };
  assert.equal((await notify.status(appId)).audience, 'admins', 'what the admin saw when they turned them on');
  assert.equal(isUnsettled(app(), await store.state(appId)), true);
  state.setupFails = 'HTTP 500';
  await assert.rejects(notify.settle(app()));
  assert.equal((await notify.status(appId)).pending, 'setup');
  state.setupFails = '';
  await notify.settle(app());
  assert.deepEqual(take().map((call) => call.split(':')[0]), ['setup', 'setup']);
  assert.equal(isUnsettled(app(), await store.state(appId)), false);
  await notify.settle(app());
  assert.deepEqual(take(), [], 'once');
});

test('an app without notify: is given an address and left alone; unnamed messages go to admins unless the admin says otherwise', async (t) => {
  const { appId, notify, state, take } = await box(t, appFixture());
  const on = await notify.change(appId, { enabled: true });
  assert.deepEqual([on.automatic, on.audience], [false, 'admins']);
  assert.ok(on.addresses!.gotify_url);
  assert.deepEqual(take(), ['tell:true']);
  assert.equal((await notify.change(appId, { audience: 'everyone' })).audience, 'everyone');
  assert.deepEqual(state.told.map((told) => [told.revision, told.audience]), [[1, 'admins'], [2, 'everyone']]);
});

test('an app set up through its own API: the file runs on and its remove off, with the same address', async (t) => {
  const { appId, notify, store, take } = await box(t, withSetup());
  await notify.change(appId, { enabled: true });
  const { token } = (await store.state(appId))!;
  assert.deepEqual(take(), ['tell:true', `setup:${base}/webhook/${token}`]);
  await notify.change(appId, { enabled: false });
  assert.deepEqual(take(), ['tell:false', `remove:${base}/webhook/${token}`]);
});

test('a setup that failed stays on and is finished later; a stopped app is set up once it runs', async (t) => {
  const { appId, app, notify, state, store, take } = await box(t, withSetup());
  state.setupFails = 'HTTP 500';
  const on = await notify.change(appId, { enabled: true });
  assert.deepEqual([on.enabled, on.pending, on.problem], [true, 'setup', 'HTTP 500']);
  state.setupFails = '';
  await notify.settle(app());
  assert.deepEqual([(await notify.status(appId)).pending, (await notify.status(appId)).problem], [null, null]);
  take();

  // Off while it is stopped: refused at once by the dashboard, cleared when it runs, and only then the token goes.
  state.running = false;
  const off = await notify.change(appId, { enabled: false });
  assert.deepEqual([off.enabled, off.pending], [false, 'remove']);
  assert.deepEqual(take(), ['tell:false']);
  const { token } = (await store.state(appId))!;
  assert.ok(token);
  // On again meanwhile: the address still in the app keeps working.
  state.running = true;
  await notify.change(appId, { enabled: true });
  assert.equal((await store.state(appId))!.token, token);
});

test('nothing changes when the dashboard does not answer, and settings that cannot be written turn it off again', async (t) => {
  const { appId, notify, state, store, take } = await box(t, withEnv());
  state.down = true;
  await assert.rejects(notify.change(appId, { enabled: true }), (error: unknown) => error instanceof ManagedNotifyError && error.status === 503 && error.code === 'dashboard-unavailable');
  assert.equal(await store.state(appId), null);
  assert.deepEqual(take(), []);
  state.down = false;
  state.writeFails = 'Incus refused the change';
  await assert.rejects(notify.change(appId, { enabled: true }), /Incus refused/);
  assert.equal((await store.state(appId))!.enabled, false);
  assert.deepEqual(state.told.map((told) => told.enabled), [true, false]);
  // The empty addresses are written once the box takes changes again.
  state.writeFails = '';
  take();
  await notify.settle({ meta: { appId, containers: [{ name: 'main', containerName: 'app-demo' }], desiredState: 'running' } as unknown as InstallMetadata, manifest: withEnv() });
  assert.deepEqual(take(), ['env:{"NTFY_URL":""}', 'file:/config/notify.json:{"token":""}', 'restart']);
});

test('install and restore: a new app that asks has them on; data that came back keeps what it had and is set up again', async (t) => {
  const fresh = await box(t, withSetup());
  await fresh.notify.beforeInstall(fresh.appId, withSetup(), false);
  assert.deepEqual([(await fresh.store.state(fresh.appId))!.enabled, (await fresh.store.state(fresh.appId))!.pending], [true, 'setup']);
  await fresh.notify.installedSetup(fresh.appId);
  assert.equal((await fresh.store.state(fresh.appId))!.pending, undefined);
  const { token } = (await fresh.store.state(fresh.appId))!;

  // A restore: the same token, the address may be another one.
  await fresh.store.saveInbox(fresh.appId, ANA, { id: 'one', seen: ['1'] });
  await fresh.notify.beforeInstall(fresh.appId, withSetup(), true);
  assert.deepEqual([(await fresh.store.state(fresh.appId))!.token, (await fresh.store.state(fresh.appId))!.pending], [token, 'setup']);
  assert.deepEqual(await fresh.store.inboxPeople(fresh.appId), []);
  // The dashboard is ahead of the restored state: the next number is taken.
  fresh.state.held = 40;
  assert.equal(await fresh.notify.syncDashboard(fresh.app(), undefined), true);
  assert.equal((await fresh.store.state(fresh.appId))!.revision, 41);

  const old = await box(t, withSetup());
  await old.notify.beforeInstall(old.appId, withSetup(), true);
  assert.equal(await old.store.state(old.appId), null, 'data from before notifications: off');
  await old.notify.beforeInstall(old.appId, appFixture(), false);
  assert.equal(await old.store.state(old.appId), null, 'an app that does not ask: off');
});

test('the dashboard is told again only when it has something else', async (t) => {
  const { app, appId, notify, state } = await box(t, withEnv());
  assert.equal(await notify.syncDashboard(app(), undefined), false, 'never turned on');
  await notify.change(appId, { enabled: true });
  const digest = appNotifyDigest(state.told[0]);
  assert.equal(await notify.syncDashboard(app(), digest), false);
  assert.equal(await notify.syncDashboard(app(), 'other'), true);
  assert.equal(await notify.syncDashboard(app(), undefined), true, 'a dashboard that lost its rows');
});

test('a person\'s own address is theirs alone, a new one ends the old, and the app\'s own id of each person is told', async (t) => {
  const { appId, notify, state, store } = await box(t, personal(), { accounts: { [BEN]: 'user-7', 'not-a-person': 'x' } });
  await assert.rejects(notify.makePersonAddress(appId, ANA), (error: unknown) => error instanceof ManagedNotifyError && error.code === 'notify-off');
  await notify.change(appId, { enabled: true });
  assert.deepEqual(await notify.personAddress(appId, ANA), { enabled: true, setup: null, addresses: null });
  const first = await notify.makePersonAddress(appId, ANA);
  assert.match(first.token, /^yenp_/);
  const second = await notify.makePersonAddress(appId, ANA);
  assert.notEqual(second.token, first.token);
  assert.deepEqual(state.told.at(-1)!.people, [
    { id: ANA, tokenSha256: notifyTokenHash(second.token), account: null }, { id: BEN, tokenSha256: null, account: 'user-7' }]);
  // Not told: what the person has stays as it was.
  state.down = true;
  await assert.rejects(notify.makePersonAddress(appId, ANA), /Nothing was changed/);
  assert.equal((await store.person(appId, ANA))!.token, second.token);
  state.down = false;
  await notify.removePersonAddress(appId, ANA);
  assert.deepEqual(await notify.personAddress(appId, ANA), { enabled: true, setup: null, addresses: null });
  assert.deepEqual(await store.people(appId), []);
});

test('a test message is sent with the app\'s own token, for the admin who asks', async (t) => {
  const { appId, notify, state, store } = await box(t, withEnv());
  const words = (app: string) => ({ title: 'Test', message: `from ${app}` });
  await assert.rejects(notify.test(appId, 'ana', words), /are off/);
  await notify.change(appId, { enabled: true });
  await notify.test(appId, 'ana', words);
  assert.deepEqual(state.sent, [[(await store.state(appId))!.token, 'ana', 'Test', 'from Demo']]);
  await assert.rejects(notify.status('other'), (error: unknown) => error instanceof ManagedNotifyError && error.status === 404);
});

// ─── The routes ───────────────────────────────────────────

type Session = { username: string; isAdmin: boolean; identityId?: string; authMethod?: string } | null;

function routes(session: Session, options: { allowed?: boolean; fail?: Error } = {}) {
  const calls: string[] = [];
  const json = (body: unknown, status: number) => nextServer.NextResponse.json(body, { status });
  const signedIn = async () => session ? { session } : { error: json({ error: 'Authentication required' }, 401) };
  const admin = async () => !session || session.isAdmin ? signedIn() : { error: json({ error: 'Admin access required' }, 403) };
  const csrf = (request: Request) => request.headers.get('X-CSRF-Token') === 'ok';
  const http = load('src/lib/market/notify-http.ts', {
    'next/server': nextServer, './managed-notify': managed, './install-tracker': { logOperationFailure: () => undefined },
    '@/lib/http/lifecycle-busy': { lifecycleRefusalResponse: (error: Error) => error.name === 'AppLifecycleBusyError' ? json({ error: 'busy', code: 'operation_in_progress' }, 409) : null },
  });
  const say = (what: string) => async (...args: unknown[]) => { calls.push(`${what} ${JSON.stringify(args)}`); if (options.fail) throw options.fail; return { what }; };
  const mocks = {
    'next/server': nextServer, zod,
    'next-intl/server': { getTranslations: async () => (key: string) => key },
    '@/lib/auth/rbac': {
      requireAuth: signedIn, requireAdmin: admin,
      requireAdminCsrf: async (request: Request) => { const auth = await admin(); return 'error' in auth || csrf(request) ? auth : { error: json({ error: 'Invalid CSRF token' }, 403) }; },
    },
    '@/lib/admission/store': { evaluateAppAdmission: async () => ({ allowed: options.allowed ?? true }) },
    '@/lib/incus/app-network-ipam': { withAppNetworkOperationLock: async (_app: string, _what: string, work: () => unknown) => { calls.push('network lock'); return work(); } },
    '@/lib/market/update-admission': {
      withAppLifecycle: async (_app: string, work: () => unknown) => { calls.push('hold'); return work(); }, withUserOperationLockWait: async (work: () => unknown) => work(),
    },
    '@/lib/market/managed-notify': { ...managed, boxManagedNotify: async () => ({
      status: say('status'), change: say('change'), test: say('test'), personAddress: say('address'), makePersonAddress: say('make'), removePersonAddress: say('remove'),
    }) },
    '@/lib/market/notify-http': http,
    '@/lib/market/notify-keeper': { requestNotifyPass: () => calls.push('pass') },
    '@/lib/vault/http': { checkCsrf: async (request: Request) => csrf(request), sessionPerson: async (who: Session) => who?.authMethod === 'cli' ? null : who?.identityId ?? null },
  };
  const at = 'src/app/api/market/app/[appId]/notify';
  return { calls, admin: load(`${at}/route.ts`, mocks), send: load(`${at}/test/route.ts`, mocks), me: load(`${at}/me/route.ts`, mocks) };
}

const at = (appId = 'demo') => ({ params: Promise.resolve({ appId }) });
const request = (method: string, body?: unknown, token = 'ok') => new nextServer.NextRequest('http://box.test/x', {
  method, headers: { 'X-CSRF-Token': token }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const admin = { username: 'ana', isAdmin: true, identityId: ANA };
const member = { username: 'ben', isAdmin: false, identityId: BEN };

test('only admins read or change an app\'s notifications, and only with the CSRF token', async () => {
  for (const [session, status] of [[null, 401], [member, 403]] as const) {
    const { admin: route, send, calls } = routes(session);
    assert.equal((await route.GET(request('GET'), at())).status, status);
    assert.equal((await route.PUT(request('PUT', { enabled: true }), at())).status, status);
    assert.equal((await send.POST(request('POST'), at())).status, status);
    assert.deepEqual(calls, []);
  }
  const { admin: route, send, me, calls } = routes(admin);
  assert.equal((await route.PUT(request('PUT', { enabled: true }, 'bad'), at())).status, 403);
  assert.equal((await send.POST(request('POST', undefined, 'bad'), at())).status, 403);
  assert.equal((await me.POST(request('POST', undefined, 'bad'), at())).status, 403);
  assert.equal((await me.DELETE(request('DELETE', undefined, 'bad'), at())).status, 403);
  for (const body of [{}, { enabled: 'yes' }, { audience: 'nobody' }, { enabled: true, token: 'x' }]) assert.equal((await route.PUT(request('PUT', body), at())).status, 400);
  assert.equal((await route.PUT(request('PUT', { enabled: true }), at('../x'))).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await route.PUT(request('PUT', { enabled: true, audience: 'admins' }), at())).status, 200);
  assert.deepEqual(calls, ['hold', 'network lock', 'change ["demo",{"enabled":true,"audience":"admins"}]', 'pass']);
});

test('refusals keep their status and code', async () => {
  const busy = Object.assign(new Error('busy'), { name: 'AppLifecycleBusyError' });
  assert.equal((await routes(admin, { fail: busy }).admin.PUT(request('PUT', { enabled: true }), at())).status, 409);
  const refused = await routes(admin, { fail: new ManagedNotifyError(503, 'later', 'dashboard-unavailable') }).admin.GET(request('GET'), at());
  assert.deepEqual([refused.status, (await refused.json()).code], [503, 'dashboard-unavailable']);
});

test('a test message goes to the admin who asks, and says why it cannot', async () => {
  const { send, calls } = routes(admin);
  assert.deepEqual(await (await send.POST(request('POST'), at())).json(), { sent: true });
  assert.match(calls[0], /^test \["demo","ana"/);
  assert.equal((await (await routes(admin, { allowed: false }).send.POST(request('POST'), at())).json()).code, 'not-admitted');
  assert.equal((await (await routes({ ...admin, authMethod: 'cli' }).send.POST(request('POST'), at())).json()).code, 'no-person');
});

test('a person reads and changes their own address only, in an app they may open', async () => {
  const { me, calls } = routes(member);
  assert.equal((await me.GET(request('GET'), at())).status, 200);
  assert.equal((await me.POST(request('POST', { person: ANA }), at())).status, 200);
  assert.equal((await me.DELETE(request('DELETE'), at())).status, 200);
  assert.deepEqual(calls, ['address', 'make', 'address', 'remove', 'address'].map((what) => `${what} ["demo","${BEN}"]`));
  assert.equal((await routes(null).me.GET(request('GET'), at())).status, 401);
  assert.equal((await routes(member, { allowed: false }).me.GET(request('GET'), at())).status, 404);
});

