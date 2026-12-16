import { englishInterfaceSource } from "./helpers/localized-source.mjs";
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as nextServer from 'next/server';
import * as consoleAccess from '../src/lib/console-access';
import * as consoleRouteErrors from '../src/lib/console-access/route-error';
import * as screenOff from '../src/lib/console-access/screen-off';
import * as hostNetworkRouteErrors from '../src/lib/host-network/route-error';
import * as ipv4Setting from '../src/lib/host-network/ipv4-setting';
import { SpineAPIError, type SpineConsoleStatus, type SpineNetworkChange } from '../src/lib/spine/client';

function source(path: string) {
  return englishInterfaceSource(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'));
}

test('the box\'s network address: status and changes are administrator-only, changes CSRF-protected', () => {
  const route = source('src/app/api/appliance/network/route.ts');
  assert.match(route, /export async function GET\(\)[\s\S]*session\?\.isAdmin[\s\S]*export async function PUT/);
  assert.match(route, /export async function PUT[\s\S]*session\?\.isAdmin[\s\S]*verifyCSRFToken/);
  assert.doesNotMatch(route, /export async function (POST|PATCH|DELETE)/);
  assert.match(source('src/app/settings/api/appliance/network/route.ts'), /export \{ GET, PUT \}/);
  for (const action of ['keep', 'undo']) {
    const handler = source(`src/app/api/appliance/network/${action}/route.ts`);
    assert.match(handler, /export async function POST[\s\S]*session\?\.isAdmin[\s\S]*verifyCSRFToken/);
    assert.doesNotMatch(handler, /export async function (GET|PUT|PATCH|DELETE)/);
    assert.match(source(`src/app/settings/api/appliance/network/${action}/route.ts`), /export \{ POST \}/);
  }
});

test('console access settings are administrator-only and CSRF-protected', () => {
  const route = source('src/app/api/appliance/console-access/route.ts');
  const password = source('src/app/api/appliance/console-access/password/route.ts');
  for (const handler of [route, password]) {
    assert.match(handler, /session\?\.isAdmin/);
    assert.match(handler, /status: 403/);
    assert.doesNotMatch(handler, /export async function (POST|PATCH|DELETE)/);
  }
  assert.match(route, /export async function GET\(\)[\s\S]*session\?\.isAdmin[\s\S]*export async function PUT/);
  assert.match(route, /export async function PUT[\s\S]*verifyCSRFToken/);
  assert.match(password, /export async function PUT[\s\S]*verifyCSRFToken/);
  // An admin sets only their own console password.
  assert.match(password, /setConsolePassword\(session\.identityId/);
  assert.match(source('src/app/settings/api/appliance/console-access/route.ts'), /export \{ GET, PUT \}/);
  assert.match(source('src/app/settings/api/appliance/console-access/password/route.ts'), /export \{ PUT \}/);
  // The screen-off setting goes through the same admin and CSRF checks as the other fields.
  assert.match(route, /verifyCSRFToken[\s\S]*'screenOffAfterMinutes' in body[\s\S]*settings\.screen_off_after_minutes = /);
});

test('the console access card explains box sign-in and keeps root and password SSH advanced', () => {
  const card = source('src/components/settings-shell/console-access-card.tsx');
  // Console access lives on System → This machine, which the overview lists on appliances only.
  const system = source('src/components/settings-shell/system-client.tsx');
  assert.match(system, /isAppliance \? \[\{ href: "\/settings\/system\/machine"/);
  assert.match(source('src/app/settings/(shell)/system/machine/page.tsx'), /<ConsoleAccessCard \/>/);
  assert.match(card, /Admins can sign in on the box's screen \(Ctrl\+Alt\+F2\) with their YouEye ID password, even when the Control Panel is down\./);
  assert.match(card, /\/settings\/api\/appliance\/console-access/);
  assert.match(card, /X-CSRF-Token/);
  assert.match(card, /\{advanced && view && \([\s\S]*rootPassword[\s\S]*passwordSSH/);
  assert.doesNotMatch(card, /password_hash|PasswordHash/);
});

test('development access is gone from the Control Panel', () => {
  const client = source('src/lib/spine/client.ts');
  assert.doesNotMatch(client, /development-access|DevelopmentAccess|local_root_console|root_password_ssh/);
  for (const method of ['consoleStatus', 'syncConsoleAdmins', 'setConsolePassword', 'updateConsoleSettings', 'useOwnerResetCode']) {
    assert.match(client, new RegExp(`async ${method}\\(`));
  }
  assert.match(client, /'\/api\/console\/accounts\/sync', 'POST'/);
  assert.match(client, /'\/api\/console\/owner-reset', 'POST'/);
});

// The routes themselves, with a fake session, CSRF check and Spine.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
function loadRoute(path: string, dependencies: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(new URL(`../${path}`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name in dependencies) return dependencies[name];
    throw new Error(`Unexpected test dependency: ${name}`);
  }, exports);
  return exports;
}

interface Fixture { session: { isAdmin: boolean; identityId?: string } | null; csrf: boolean; calls: unknown[] }
function fixture(): Fixture {
  return { session: { isAdmin: true, identityId: 'owner' }, csrf: true, calls: [] };
}
const auth = (f: Fixture) => ({ getSession: async () => f.session, verifyCSRFToken: async () => f.csrf });
const request = (url: string, method: string, body?: unknown) => new nextServer.NextRequest(`https://box.example.test${url}`, {
  method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 't' }, body: body === undefined ? undefined : JSON.stringify(body),
});

function consoleRoute(f: Fixture, status: Partial<SpineConsoleStatus> = {}) {
  const answer = (): SpineConsoleStatus => ({ accounts: [], root_password_set: false, password_ssh: false, owner_reset_pending: false, ...status });
  return loadRoute('src/app/api/appliance/console-access/route.ts', {
    'next/server': nextServer,
    '@/lib/auth': auth(f),
    '@/lib/console-access': consoleAccess,
    '@/lib/console-access/route-error': consoleRouteErrors,
    '@/lib/console-access/screen-off': screenOff,
    '@/lib/identity/store': { listIdentityUsers: async () => [] },
    '@/lib/spine/client': {
      spineClient: {
        consoleStatus: async () => answer(),
        updateConsoleSettings: async (settings: Record<string, unknown>) => {
          f.calls.push(settings);
          return { ...answer(), ...('screen_off_after_minutes' in settings ? { screen_off_after_minutes: settings.screen_off_after_minutes as number } : {}) };
        },
      },
    },
  });
}

test('console access: GET maps the screen-off minutes; an older Spine has none', async () => {
  const f = fixture();
  assert.equal((await (await consoleRoute(f, { screen_off_after_minutes: 10 }).GET()).json()).screenOffAfterMinutes, 10);
  assert.equal((await (await consoleRoute(f, { screen_off_after_minutes: 0 }).GET()).json()).screenOffAfterMinutes, 0);
  assert.equal((await (await consoleRoute(f).GET()).json()).screenOffAfterMinutes, null);
});

test('console access: PUT passes 0 and 30 to Spine and refuses any other value', async () => {
  const f = fixture();
  const route = consoleRoute(f);
  for (const minutes of [0, 30]) {
    const response = await route.PUT(request('/api/appliance/console-access', 'PUT', { screenOffAfterMinutes: minutes }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).screenOffAfterMinutes, minutes);
  }
  assert.deepEqual(f.calls, [{ screen_off_after_minutes: 0 }, { screen_off_after_minutes: 30 }]);
  for (const bad of [7, '10', -1, 1.5, null, true]) {
    const response = await route.PUT(request('/api/appliance/console-access', 'PUT', { screenOffAfterMinutes: bad }));
    assert.equal(response.status, 400, JSON.stringify(bad));
    assert.match((await response.json()).error, /1, 5, 10, 30 or 60 minutes, or never/);
  }
  assert.equal(f.calls.length, 2, 'nothing refused reached Spine');
});

test('console access: the screen-off setting is for admins with a CSRF token only', async () => {
  const f = fixture();
  const route = consoleRoute(f);
  f.session = { isAdmin: false };
  assert.equal((await route.GET()).status, 403);
  assert.equal((await route.PUT(request('/api/appliance/console-access', 'PUT', { screenOffAfterMinutes: 5 }))).status, 403);
  f.session = null;
  assert.equal((await route.PUT(request('/api/appliance/console-access', 'PUT', { screenOffAfterMinutes: 5 }))).status, 403);
  f.session = { isAdmin: true };
  f.csrf = false;
  assert.equal((await route.PUT(request('/api/appliance/console-access', 'PUT', { screenOffAfterMinutes: 5 }))).status, 403);
  assert.deepEqual(f.calls, []);
});

const CHANGE: SpineNetworkChange = {
  schema: 'youeye.network-change.v1', id: 'c1', phase: 'applying', requested: { mode: 'dhcp' }, previous: { mode: 'dhcp' },
  started_at: '2026-12-13T12:00:00Z', updated_at: '2026-12-13T12:00:00Z',
};

function networkRoutes(f: Fixture, fail?: () => never) {
  const spineClient = {
    getHostNetworkStatus: async () => ({ schema: 'youeye.host-network-status.v1', phase: 'ready', ipv4_mode: 'dhcp' }),
    changeHostNetwork: async (ipv4: unknown) => { f.calls.push(['change', ipv4]); if (fail) fail(); return { change: CHANGE }; },
    keepHostNetworkChange: async () => { f.calls.push(['keep']); if (fail) fail(); return { change: { ...CHANGE, phase: 'kept' } }; },
    undoHostNetworkChange: async () => { f.calls.push(['undo']); if (fail) fail(); return { change: { ...CHANGE, phase: 'undoing' } }; },
  };
  const dependencies = {
    'next/server': nextServer,
    '@/lib/auth': auth(f),
    '@/lib/host-network/route-error': hostNetworkRouteErrors,
    '@/lib/host-network/ipv4-setting': ipv4Setting,
    '@/lib/spine/client': { spineClient, SpineAPIError },
  };
  return {
    network: loadRoute('src/app/api/appliance/network/route.ts', dependencies),
    keep: loadRoute('src/app/api/appliance/network/keep/route.ts', dependencies),
    undo: loadRoute('src/app/api/appliance/network/undo/route.ts', dependencies),
  };
}
const change = (body: unknown) => request('/api/appliance/network', 'PUT', body);

test('network: GET adds the box\'s clock; PUT sends Spine a.b.c.d/nn from a prefix or a mask', async () => {
  const f = fixture();
  const routes = networkRoutes(f);
  const status = await (await routes.network.GET()).json();
  assert.equal(status.phase, 'ready');
  assert.ok(!Number.isNaN(Date.parse(status.now)));
  for (const subnet of ['24', '255.255.255.0']) {
    const response = await routes.network.PUT(change({ ipv4: { mode: 'static', address: '192.168.1.50', subnet, gateway: '192.168.1.1', dns: '192.168.1.1' } }));
    assert.equal(response.status, 202);
    assert.equal((await response.json()).change.id, 'c1');
  }
  assert.equal((await routes.network.PUT(change({ ipv4: { mode: 'dhcp' } }))).status, 202);
  assert.deepEqual(f.calls, [
    ['change', { mode: 'static', address: '192.168.1.50/24', gateway: '192.168.1.1', dns: '192.168.1.1' }],
    ['change', { mode: 'static', address: '192.168.1.50/24', gateway: '192.168.1.1', dns: '192.168.1.1' }],
    ['change', { mode: 'dhcp' }],
  ]);
  // A body Spine could not read is refused here, on its field.
  for (const [body, field] of [
    [{}, 'mode'], [{ ipv4: { mode: 'manual' } }, 'mode'], [{ ipv4: 'dhcp' }, 'mode'],
    [{ ipv4: { mode: 'static', address: '192.168.1', subnet: '24', gateway: '192.168.1.1', dns: '192.168.1.1' } }, 'address'],
    [{ ipv4: { mode: 'static', address: '192.168.1.50', subnet: '255.0.255.0', gateway: '192.168.1.1', dns: '192.168.1.1' } }, 'subnet'],
    [{ ipv4: { mode: 'static', address: '192.168.1.50', subnet: '24', gateway: '', dns: '192.168.1.1' } }, 'gateway'],
    [{ ipv4: { mode: 'static', address: '192.168.1.50', subnet: '24', gateway: '192.168.1.1', dns: '1.1.1.1 8.8.8.8' } }, 'dns'],
  ] as const) {
    const response = await routes.network.PUT(change(body));
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((await response.json()).field, field);
  }
  assert.equal(f.calls.length, 3);
});

test('network: Spine\'s 400 and 409 reach the browser with their field and code; an older Spine\'s 404 too', async () => {
  const fixed = { ipv4: { mode: 'static', address: '192.168.1.50', subnet: '24', gateway: '192.168.1.1', dns: '192.168.1.1' } };
  const cases: Array<[SpineAPIError, number, Record<string, string>]> = [
    [new SpineAPIError('gateway is outside the subnet', 400, undefined, { error: 'gateway is outside the subnet', field: 'gateway' }), 400,
      { error: 'gateway is outside the subnet', field: 'gateway' }],
    [new SpineAPIError('a change waits for Keep', 409, 'pending', { code: 'pending', error: 'a change waits for Keep' }), 409,
      { error: 'a change waits for Keep', code: 'pending' }],
    [new SpineAPIError('Request failed with status 404: 404 page not found', 404), 404, {}],
    [new SpineAPIError('Request failed with status 405: Method Not Allowed', 405), 405, {}],
  ];
  for (const [error, status, body] of cases) {
    const routes = networkRoutes(fixture(), () => { throw error; });
    const response = await routes.network.PUT(change(fixed));
    assert.equal(response.status, status);
    const answer = await response.json();
    for (const [key, value] of Object.entries(body)) assert.equal(answer[key], value, `${status} ${key}`);
  }
  const down = networkRoutes(fixture(), () => { throw new Error('connect ENOENT'); });
  assert.equal((await down.network.PUT(change(fixed))).status, 503);
});

test('network: Keep and Undo pass Spine\'s answer and its 409 nothing_pending through', async () => {
  const f = fixture();
  const routes = networkRoutes(f);
  const kept = await routes.keep.POST(request('/api/appliance/network/keep', 'POST', {}));
  assert.equal(kept.status, 200);
  assert.equal((await kept.json()).change.phase, 'kept');
  const undone = await routes.undo.POST(request('/api/appliance/network/undo', 'POST', {}));
  assert.equal(undone.status, 202);
  assert.equal((await undone.json()).change.phase, 'undoing');
  assert.deepEqual(f.calls, [['keep'], ['undo']]);
  const nothing = new SpineAPIError('nothing waits for Keep', 409, 'nothing_pending', { code: 'nothing_pending', error: 'nothing waits for Keep' });
  for (const action of ['keep', 'undo'] as const) {
    const response = await networkRoutes(fixture(), () => { throw nothing; })[action].POST(request(`/api/appliance/network/${action}`, 'POST', {}));
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'nothing_pending');
  }
});

test('network: changes, Keep and Undo are for admins with a CSRF token only', async () => {
  const f = fixture();
  const routes = networkRoutes(f);
  const fixed = { ipv4: { mode: 'dhcp' } };
  for (const session of [null, { isAdmin: false }]) {
    f.session = session;
    f.csrf = true;
    assert.equal((await routes.network.GET()).status, 403);
    assert.equal((await routes.network.PUT(change(fixed))).status, 403);
    assert.equal((await routes.keep.POST(request('/api/appliance/network/keep', 'POST', {}))).status, 403);
    assert.equal((await routes.undo.POST(request('/api/appliance/network/undo', 'POST', {}))).status, 403);
  }
  f.session = { isAdmin: true };
  f.csrf = false;
  assert.equal((await routes.network.PUT(change(fixed))).status, 403);
  assert.equal((await routes.keep.POST(request('/api/appliance/network/keep', 'POST', {}))).status, 403);
  assert.equal((await routes.undo.POST(request('/api/appliance/network/undo', 'POST', {}))).status, 403);
  assert.deepEqual(f.calls, []);
});

test('System update: a stage refused for a waiting network change passes its code through, nothing to reconcile', async () => {
  const f = fixture();
  const refuse = (code: string, status: number) => async () => { throw new SpineAPIError('A network change is waiting to be kept or undone', status, code); };
  const actionRoute = (submitCoreUpdate: () => Promise<unknown>) => loadRoute('src/app/api/appliance/core-update/[action]/route.ts', {
    'next/server': nextServer,
    '@/lib/auth': auth(f),
    '@/lib/spine/client': { spineClient: { submitCoreUpdate }, SpineAPIError },
    '../../../../../../../shared/core-component-http': { readCoreComponentJSON: async (body: ReadableStream) => JSON.parse(await new Response(body).text()) },
    '@/lib/releases/channel-index': { describeReleaseError: String, isReleaseRateLimited: () => false },
  });
  const stage = () => request('/api/appliance/core-update/stage', 'POST', { request_id: 'update-1', command_id: 'c1', manifest_sha256: 'a'.repeat(64) });
  const params = { params: Promise.resolve({ action: 'stage' }) };
  const refused = await actionRoute(refuse('network_change_pending', 409)).POST(stage(), params);
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), { error: 'A network change is waiting to be kept or undone', code: 'network_change_pending' });
  // Any other Spine refusal keeps the reconciliation answer.
  const other = await actionRoute(refuse('other', 409)).POST(stage(), params);
  assert.equal(other.status, 409);
  assert.match((await other.json()).error, /needs reconciliation/);
});
