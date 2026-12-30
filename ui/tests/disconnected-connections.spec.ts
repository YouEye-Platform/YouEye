/**
 * An admin's Disconnect ends a connection for everybody. The Control Panel then lists the target as `active: false` in
 * the app's `available`; the dashboard's proxy, its list of the app's connections and the permissions asked at the
 * app's first opening leave it out, whatever the person allowed before. A target nobody ever connected carries no
 * `active` and goes by the person's permission alone, as before.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const root = process.env.UI_ROOT || join(import.meta.dirname, '..');

function load(file: string, mocks: Record<string, unknown>, globals: Record<string, unknown> = {}, extra = '') {
  const exports: Record<string, any> = {};
  const code = ts.transpileModule(readFileSync(join(root, file), 'utf8') + extra, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  vm.runInNewContext(code, { exports, console, Headers, Response, URL, ...globals, require: (id: string) => mocks[id] ?? {} });
  return exports;
}

/** Search asks for SearXNG by name and by type, so it is listed twice. */
const searxng = (active?: boolean) => ({ appId: 'searxng', name: 'SearXNG', installed: true, host: '10.0.0.9', port: 8080,
  accessMode: 'proxy', ...(active === undefined ? {} : { active }) });
const never = { available: [searxng(), searxng()], bridges: [] };
const disconnected = { available: [searxng(false), searxng(false)], bridges: [] };
const connected = { available: [searxng(), searxng()], bridges: [{ appId: 'searxng', host: '10.0.0.9', port: 8080, active: true }] };

function mocks(connections: unknown, granted = true) {
  return {
    'next/server': { NextResponse: { json: (body: unknown, init?: { status?: number }) => ({ body, status: init?.status ?? 200 }) } },
    '@/db': { ensureSchema: async () => {}, db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: 'search', connections }] }) }) }) } },
    '@/db/schema': { apps: {} },
    'drizzle-orm': { eq: () => true },
    '@/lib/auth/app-token': { validateAppToken: async () => ({ appId: 'search' }) },
    '@/lib/auth/service': { resolveServiceAuth: async () => ({ id: 'person' }) },
    '@/lib/db/queries/permissions': { checkPermission: async () => granted },
    '@/lib/admission/store': { evaluateUiUserAdmission: async () => ({ allowed: true }) },
    '@/lib/internet/decoded-body': { upstreamAcceptEncoding: () => 'identity' },
  };
}
const request = { method: 'GET', headers: new Headers({ 'x-youeye-app': 'search' }), nextUrl: { search: '?q=x' } };

async function proxyStatus(connections: unknown, granted = true) {
  let asked = 0;
  const route = load('src/app/api/apps/v1/proxy/[targetAppId]/[...path]/route.ts', mocks(connections, granted),
    { fetch: async () => { asked += 1; return new Response('{}', { status: 200 }); } });
  const answer = await route.GET(request, { params: Promise.resolve({ targetAppId: 'searxng', path: ['search'] }) });
  assert.equal(asked, answer.status === 200 ? 1 : 0, 'only an answered request reached the other app');
  return answer.status;
}

test('the proxy: 200 while connected, 403 once disconnected, 200 connected again; never connected goes by the permission', async () => {
  assert.equal(await proxyStatus(connected), 200);
  assert.equal(await proxyStatus(disconnected), 403);
  assert.equal(await proxyStatus({ ...disconnected, bridges: connected.bridges }), 200);
  assert.equal(await proxyStatus(never), 200);
  assert.equal(await proxyStatus(never, false), 403);
});

test('my-connections lists no app an admin disconnected, neither as connected nor as available', async () => {
  const listed = async (connections: unknown) => {
    const { body } = await load('src/app/api/v1/my-connections/route.ts', mocks(connections)).GET(request);
    return [body.bridges, body.available].map((list: Array<{ appId: string }>) => [...list].map((entry) => entry.appId));
  };
  assert.deepEqual(await listed(connected), [['searxng'], ['searxng', 'searxng']]);
  assert.deepEqual(await listed(disconnected), [[], []]);
  assert.deepEqual(await listed(never), [['searxng'], ['searxng', 'searxng']]);
});

test('the permissions asked at an app\'s first opening leave out what an admin disconnected', () => {
  for (const [file, collect] of [
    ['src/app/api/v1/apps/[appId]/launch-requirements/route.ts', 'collectLaunchConnections'],
    ['src/app/api/ui-bridge/app-launch-permissions/route.ts', 'collectConnectionPermissions'],
  ]) {
    const { asked } = load(file, {}, {}, `\nexport const asked = ${collect};`);
    assert.deepEqual([...asked(never)], ['connection:searxng'], file);
    assert.deepEqual([...asked(connected)], ['connection:searxng'], file);
    assert.deepEqual([...asked(disconnected)], [], file);
  }
});
