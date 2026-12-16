// Run: node --import tsx --test tests/ai-route-account.spec.ts
// The AI settings route tells a session without a YouEye account why it is refused (403), and keeps
// 503 for Pointer being unreachable. The real route and the real Pointer client, against fakes.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const transpile = (file: string) => ts.transpileModule(readFileSync(file, 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const routeCode = transpile('src/app/api/ai/[...path]/route.ts');
const clientCode = transpile('src/lib/pointer/client.ts');

type Session = { authMethod: string; identityId?: string } | null;

function fixture(options: { session: Session; user?: { id: string; is_active: boolean } | null; pointerDown?: boolean }) {
  const fetched: string[] = [];
  const fetchFake = async (url: string) => {
    fetched.push(url);
    if (options.pointerDown) throw new TypeError('fetch failed');
    return new Response('{"providers":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client: Record<string, unknown> = {};
  runInNewContext(clientCode, {
    exports: client, fetch: fetchFake, crypto, Headers, AbortSignal, URL,
    require(id: string) {
      if (id === '@/lib/market/constants') return { CONTAINER_DOMAIN: 'incus' };
      if (id === '@/lib/identity/store') return { getUserById: async (id: string) => (options.user && options.user.id === id ? options.user : null) };
      if (id === '@/lib/identity/tokens') return { createPointerManagementAssertion: async () => 'assertion-fixture' };
      if (id === './management-path') return { allowedPointerManagementPath: () => true };
      throw new Error(`Unexpected client dependency: ${id}`);
    },
  });
  const route: Record<string, (request: unknown, context: unknown) => Promise<Response>> = {};
  runInNewContext(routeCode, {
    exports: route, URL, AbortSignal, Response,
    require(id: string) {
      if (id === 'next/server') {
        class NextResponse extends Response { static json(body: unknown, init?: ResponseInit) { return Response.json(body, init); } }
        return { NextResponse };
      }
      if (id === '@/lib/auth/session') return { getSession: async () => options.session, verifyCSRFToken: async () => true };
      if (id === '@/lib/pointer/client') return client;
      if (id === '@/lib/pointer/request-body') return { PointerRequestTooLarge: class extends Error {}, readPointerRequestBody: async () => undefined };
      if (id === '@/lib/pointer/ui-manifest-server') return { currentPointerUIManifest: async () => ({ api: ['/api/providers'] }) };
      throw new Error(`Unexpected route dependency: ${id}`);
    },
  });
  const get = () => route.GET({ method: 'GET', url: 'https://box.test/api/ai/providers', headers: new Headers(), signal: new AbortController().signal },
    { params: Promise.resolve({ path: ['providers'] }) });
  return { get, fetched };
}

test('the box CLI and a console sign-in get 403 youeye_account_required with the reason, and Pointer is never asked', async () => {
  for (const authMethod of ['cli', 'pam']) {
    const box = fixture({ session: { authMethod } });
    const answer = await box.get();
    assert.equal(answer.status, 403, authMethod);
    assert.deepEqual(await answer.json(), { error: 'AI settings require a YouEye user account', code: 'youeye_account_required' });
    assert.deepEqual(box.fetched, []);
  }
});

test('a YouEye session whose account is gone or inactive gets 403 with that reason', async () => {
  for (const user of [null, { id: 'person-1', is_active: false }]) {
    const answer = await fixture({ session: { authMethod: 'sso', identityId: 'person-1' }, user }).get();
    assert.equal(answer.status, 403);
    assert.deepEqual(await answer.json(), { error: 'Active YouEye identity account was not found', code: 'youeye_account_required' });
  }
});

test('Pointer unreachable stays 503 pointer_unavailable; a signed-in admin passes through', async () => {
  const signedIn = { session: { authMethod: 'sso', identityId: 'person-1' }, user: { id: 'person-1', is_active: true } };
  const down = await fixture({ ...signedIn, pointerDown: true }).get();
  assert.equal(down.status, 503);
  assert.deepEqual(await down.json(), { error: 'AI service is unavailable', code: 'pointer_unavailable' });
  const box = fixture(signedIn);
  const through = await box.get();
  assert.equal(through.status, 200);
  assert.deepEqual(await through.json(), { providers: [] });
  assert.deepEqual(box.fetched, ['http://youeye-pointer.incus:4001/api/providers']);
});

test('no session is still 401', async () => {
  assert.equal((await fixture({ session: null }).get()).status, 401);
});
