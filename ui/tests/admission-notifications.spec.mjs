import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const nativeRequire = createRequire(import.meta.url);
const modules = new Map();
function loadTypeScript(url) {
  if (modules.has(url.href)) return modules.get(url.href);
  const exports = {};
  modules.set(url.href, exports);
  const code = ts.transpileModule(readFileSync(url, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, { exports, Buffer, Response, URL, require: name => name.startsWith('.')
    ? loadTypeScript(new URL(name + '.ts', url)) : nativeRequire(name) });
  return exports;
}

function notifications({ session = null, serviceUser = null, permission = false, bridge = false, inbox = [], surfaces = {}, off = [], drivePages = null, unread = 0 } = {}) {
  const calls = [];
  const mocks = {
    "@/lib/drive-pages": loadTypeScript(new URL("../src/lib/drive-pages.ts", import.meta.url)),
    "@/lib/db/queries/drive-pages": { getDrivePages: async () => null },
    "@/db": {}, "@/db/schema": {}, "drizzle-orm": {},
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/lib/auth': { getSession: async () => session },
    '@/lib/auth/service': { resolveServiceAuth: async () => serviceUser },
    '@/lib/admin/bridge-client': { getBridgeToken: () => bridge ? 'test-bridge' : null },
    '@/lib/auth/app-credential-readiness': loadTypeScript(new URL('../src/lib/auth/app-credential-readiness.ts', import.meta.url)),
    '@/lib/db/queries/permissions': {
      checkPermission: async (...args) => { calls.push(['permission', ...args]); return permission; },
    },
    '@/lib/db/queries/notifications': {
      getUserNotifications: async id => { calls.push(['read', id]); return inbox; },
      getUnreadCount: async id => { if (drivePages) calls.push(['unread', id]); return unread; },
      getNotificationCount: async () => 0,
      getNotificationGroupCounts: async () => ({}),
      createNotification: async data => { calls.push(['create', data]); return data; },
    },
    '@/lib/db/queries/settings': { getNotificationsOff: async () => off },
    '@/lib/notifications/surface': loadTypeScript(new URL('../src/lib/notifications/surface.ts', import.meta.url)),
    '@/lib/notifications/action-url': loadTypeScript(new URL('../src/lib/notifications/action-url.ts', import.meta.url)),
    '@/lib/db/queries/app-management': {
      getNotificationSurfaceMap: async () => surfaces,
      getAppMetaMap: async () => ({}),
    },
    '@/lib/db/queries/drive-pages': { getDrivePages: async () => drivePages },
    '@/lib/drive-pages': loadTypeScript(new URL('../src/lib/drive-pages.ts', import.meta.url)),
    '@/db': { db: { select: () => ({ from: () => ({ where: subject => ({ limit: async () => [{ id: `user-of-${subject}` }] }) }) }) } },
    '@/db/schema': { users: { id: 'id', identityId: 'identity_id' } },
    'drizzle-orm': { eq: (_column, value) => value },
    '@/lib/surfaces/app-url': loadTypeScript(new URL('../src/lib/surfaces/app-url.ts', import.meta.url)),
    '@/lib/rate-limit': {
      checkRateLimit: () => ({ allowed: true }),
      RATE_LIMITS: { notifications: {} },
    },
  };
  const code = ts.transpileModule(
    readFileSync(new URL('../src/app/api/v1/notifications/route.ts', import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const exports = {};
  vm.runInNewContext(code, {
    exports, URL, Response,
    require: name => {
      if (!(name in mocks)) throw new Error(`Unexpected dependency: ${name}`);
      return mocks[name];
    },
  });
  return { handlers: exports, calls };
}

const request = (method = 'GET', body, headers = {}, machine = true) => new Request('https://ui.example/api/v1/notifications', {
  method, headers: { ...(machine ? { 'X-YouEye-App': 'wiki', 'X-YouEye-User': 'victim' } : {}), ...headers },
  ...(body ? { body: JSON.stringify(body) } : {}),
});

test('admitted app credentials cannot read another app’s inbox messages', async () => {
  const { handlers, calls } = notifications({ serviceUser: { id: 'acting-user' }, permission: true });
  assert.equal((await handlers.GET(request('GET'))).status, 401);
  assert.deepEqual(calls, []);
  // Marking all read and deleting the read ones moved to POST clear and read (browser session only).
  assert.equal(handlers.PUT, undefined);
  assert.equal(handlers.DELETE, undefined);
});

test('inbox queries derive the authenticated browser user', async () => {
  const { handlers, calls } = notifications({ session: { userId: 'browser-user' } });
  assert.equal((await handlers.GET(request('GET', undefined, {}, false))).status, 200);
  assert.deepEqual(calls, [['read', 'browser-user']]);
});

test('service sending requires runtime permission and cannot nominate another recipient', async () => {
  const user = { id: 'acting-user' };
  const denied = notifications({ serviceUser: user });
  assert.equal((await denied.handlers.POST(request('POST', { title: 'Test' }))).status, 403);
  assert.deepEqual(denied.calls, [['permission', 'acting-user', 'wiki', 'notifications:send']]);
  const allowed = notifications({ serviceUser: user, permission: true });
  assert.equal((await allowed.handlers.POST(request('POST', { title: 'Test', user_id: 'victim' }))).status, 403);
  assert.ok(!allowed.calls.some(([action]) => action === 'create'));
  assert.equal((await allowed.handlers.POST(request('POST', { title: 'Test', app_id: 'notes' }))).status, 403);
  assert.ok(!allowed.calls.some(([action]) => action === 'create'), 'an app cannot send as another app');
  assert.equal((await allowed.handlers.POST(request('POST', { title: 'Test' }))).status, 201);
  const created = allowed.calls.find(([action]) => action === 'create')[1];
  assert.equal(created.userId, 'acting-user');
  assert.equal(created.sender, 'app', 'an app\'s own notification is recorded as the app\'s');
});

test('authenticated platform bridge still sends system notifications to its explicit recipient', async () => {
  const { handlers, calls } = notifications({ bridge: true });
  assert.equal((await handlers.POST(request('POST', { title: 'System', user_id: 'recipient' },
    { 'X-UI-Bridge-Token': 'test-bridge' }, false))).status, 201);
  assert.equal(calls[0][1].userId, 'recipient');
  assert.equal(calls[0][1].sender, 'youeye', 'the Control Panel\'s notices are YouEye\'s');
});

test('mixed bridge and app credentials cannot use an administrator browser session', async () => {
  const { handlers, calls } = notifications({ bridge: true, session: { userId: 'admin' } });
  assert.equal((await handlers.POST(request('POST', { title: 'System', user_id: 'victim' },
    { 'X-UI-Bridge-Token': 'test-bridge' }))).status, 401);
  assert.deepEqual(calls, []);
});

test('each notification surface carries its app\'s address on the box\'s domain, by its own subdomain', async () => {
  const surface = { surface_id: 'n', embed_path: '/embed/notification', name: null, description: null };
  const { handlers } = notifications({
    session: { userId: 'browser-user' },
    inbox: [{ id: '1', appId: 'ye-notes', sender: 'app' }, { id: '2', appId: 'wiki', sender: 'app' }, { id: '3', appId: null }],
    surfaces: { notes: [{ ...surface, subdomain: 'my-notes' }], wiki: [{ ...surface, subdomain: null }] },
  });
  for (const [host, notes] of [['azure-delta.ui.bingo', 'https://my-notes.azure-delta.ui.bingo'], ['home.example:443', 'https://my-notes.home.example'], ['192.168.1.40', null]]) {
    const body = await (await handlers.GET(request('GET', undefined, { host }, false))).json();
    assert.equal(body.notifications[0].surface.app_url, notes, host);
    assert.equal(body.notifications[1].surface.app_url, null, 'an app with no subdomain has no address: its standard row shows');
    assert.equal(body.notifications[2].surface, undefined);
    assert.equal(body.notification_surfaces.notes.app_url, notes);
    assert.equal('subdomain' in body.notification_surfaces.notes, false);
  }
});

test('an app the person turned off: its own POST is not stored and answers 202; YouEye\'s notice about it is', async () => {
  const user = { id: 'acting-user' };
  const app = notifications({ serviceUser: { ...user, appId: 'wiki' }, permission: true, off: ['wiki'] });
  const res = await app.handlers.POST(request('POST', { title: 'Featured article' }));
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { delivered: false });
  assert.ok(!app.calls.some(([action]) => action === 'create'));

  const bridge = notifications({ bridge: true, off: ['wiki'] });
  assert.equal((await bridge.handlers.POST(request('POST', { title: 'Wiki was updated', user_id: 'recipient', app_id: 'ye-wiki' },
    { 'X-UI-Bridge-Token': 'test-bridge' }, false))).status, 201);
  const notice = bridge.calls.find(([action]) => action === 'create')[1];
  assert.equal(notice.sender, 'youeye');
  assert.equal(notice.appId, 'ye-wiki');
});

test('an app whose id reads as YouEye\'s own group cannot send under YouEye\'s name', async () => {
  for (const appId of ['system', 'youeye', 'ye-system']) {
    const app = notifications({ serviceUser: { id: 'u', appId }, permission: true });
    const res = await app.handlers.POST(request('POST', { title: 'Your box needs you' }, { 'X-YouEye-App': appId }));
    assert.equal(res.status, 403, appId);
    assert.match((await res.json()).error, /reserved/, appId);
    assert.ok(!app.calls.some(([action]) => action === 'create'), appId);
  }
});

test('an app may name one of its surfaces, or null for the standard row; a notice about it never gets one', async () => {
  const surface = (id) => ({ surface_id: id, embed_path: `/embed/${id}`, name: null, description: null, subdomain: 'notes' });
  const send = async (body) => {
    const app = notifications({ serviceUser: { id: 'u', appId: 'notes' }, permission: true });
    await app.handlers.POST(request('POST', { title: 'T', ...body }));
    return app.calls.find(([action]) => action === 'create')[1].surfaceId;
  };
  assert.equal(await send({}), null);
  assert.equal(await send({ surface_id: 'reminder' }), 'reminder');
  assert.equal(await send({ surface_id: null }), '');
  const bridge = notifications({ bridge: true });
  await bridge.handlers.POST(request('POST', { title: 'Notes was updated', user_id: 'r', app_id: 'notes', surface_id: 'reminder' },
    { 'X-UI-Bridge-Token': 'test-bridge' }, false));
  assert.equal(bridge.calls.find(([action]) => action === 'create')[1].surfaceId, null);

  const { handlers } = notifications({
    session: { userId: 'browser-user' },
    inbox: [
      { id: 'own', appId: 'notes', sender: 'app', surfaceId: null },
      { id: 'named', appId: 'notes', sender: 'app', surfaceId: 'list' },
      { id: 'plain', appId: 'notes', sender: 'app', surfaceId: '' },
      { id: 'notice', appId: 'notes', sender: 'youeye', surfaceId: null },
      { id: 'old', appId: 'notes', sender: null, surfaceId: null },
    ],
    surfaces: { notes: [surface('reminder'), surface('list')] },
  });
  const body = await (await handlers.GET(request('GET', undefined, { host: 'home.example' }, false))).json();
  const byId = Object.fromEntries(body.notifications.map((n) => [n.id, n]));
  assert.equal(byId.own.surface.surface_id, 'reminder');
  assert.equal(byId.named.surface.surface_id, 'list');
  assert.equal(byId.plain.surface, undefined);
  assert.equal(byId.notice.surface, undefined, 'YouEye\'s notice about Notes is drawn as YouEye\'s standard row');
  assert.equal(byId.old.surface, undefined, 'rows from before senders were recorded are standard rows');
  assert.equal(byId.notice.group, 'notes');
  assert.equal(body.notification_surfaces.notes.surface_id, 'reminder');
  assert.equal(body.app_meta.youeye.name, 'YouEye');
});

test('a notification\'s action link: only a web address or a dashboard path is stored, and a stored bad one is not shown', async () => {
  for (const action of [{ url: "javascript:fetch('/api/v1/notifications/clear',{method:'POST'})" }, { url: 'data:text/html,x' },
    { url: '//evil.example' }, { url: '/\\evil.example' }]) {
    const app = notifications({ serviceUser: { id: 'u', appId: 'wiki' }, permission: true });
    const res = await app.handlers.POST(request('POST', { title: 'Backup finished', action }));
    assert.equal(res.status, 400, action.url);
    assert.ok(!app.calls.some(([kind]) => kind === 'create'), action.url);
  }
  const app = notifications({ serviceUser: { id: 'u', appId: 'wiki' }, permission: true });
  assert.equal((await app.handlers.POST(request('POST', { title: 'T', actionUrl: 'javascript:alert(1)' }))).status, 400);
  assert.equal((await app.handlers.POST(request('POST', { title: 'T', action: { url: 'https://wiki.home.example/a', label: 'Read' } }))).status, 201);
  assert.deepEqual({ ...app.calls.find(([kind]) => kind === 'create')[1].action }, { url: 'https://wiki.home.example/a', label: 'Read' });
  const bridge = notifications({ bridge: true });
  assert.equal((await bridge.handlers.POST(request('POST', { title: 'Update', user_id: 'r', action: { type: 'navigate', url: '/settings/updates' } },
    { 'X-UI-Bridge-Token': 'test-bridge' }, false))).status, 201);
  assert.deepEqual({ ...bridge.calls.find(([kind]) => kind === 'create')[1].action }, { type: 'navigate', url: '/settings/updates' });

  const { handlers } = notifications({
    session: { userId: 'browser-user' },
    inbox: [
      { id: 'old', appId: 'wiki', sender: null, action: { type: 'link', url: 'javascript:alert(1)', label: 'View' } },
      { id: 'fine', appId: 'wiki', sender: 'app', action: { type: 'link', url: '/settings' } },
    ],
  });
  const body = await (await handlers.GET(request('GET', undefined, {}, false))).json();
  assert.equal(body.notifications[0].action.url, undefined);
  assert.equal(body.notifications[1].action.url, '/settings');
});

test('GET says which apps the person turned off (the menu offers Turn on for them)', async () => {
  const { handlers } = notifications({ session: { userId: 'browser-user' }, off: ['notes'] });
  const body = await (await handlers.GET(request('GET', undefined, {}, false))).json();
  assert.deepEqual([...body.notifications_off], ['notes']);
});

test("Drive's own server reads the unread count of a person on its list with its key, and nothing else", async () => {
  const drivePages = { keySha256: createHash('sha256').update('drive-key-0123456789').digest('hex'), subjects: ['anna'], origin: 'https://drive.home.example' };
  const ask = async (key, subject) => {
    const app = notifications({ drivePages, unread: 3, permission: true });
    const res = await app.handlers.GET(request('GET', undefined, { 'X-YouEye-App': 'drive', 'X-YouEye-User': subject, Authorization: `Bearer ${key}` }));
    return { status: res.status, body: await res.json(), calls: app.calls };
  };
  const given = await ask('drive-key-0123456789', 'anna');
  assert.deepEqual([given.status, given.body, given.calls], [200, { unread_count: 3 }, [['unread', 'user-of-anna']]]);
  for (const [key, subject] of [['wrong-key-0123456789', 'anna'], ['drive-key-0123456789', 'ben']]) {
    const refused = await ask(key, subject);
    assert.deepEqual([refused.status, refused.calls], [403, []], `${key} ${subject}`);
  }
});
