// Run: node --import tsx --test tests/youeye-names-fallback-route.spec.ts
// POST /api/tls/youeye-names/fallback: admins (or the CLI token) only, CSRF for
// browsers, 409 without an active Names name, 200 on and off.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const code = ts.transpileModule(
  readFileSync(new URL('../src/app/api/tls/youeye-names/fallback/route.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

class NamesFallbackError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); }
}

function fixture(options: { session?: { isAdmin: boolean; username?: string } | null; csrf?: boolean; active?: boolean } = {}) {
  const session = options.session === undefined ? { isAdmin: true, username: 'owner' } : options.session;
  const calls: { on: boolean; reason: string }[] = [];
  let on = false;
  const api: { POST?: (request: Request) => Promise<Response> } = {};
  runInNewContext(code, {
    exports: api,
    console: { log: () => undefined, error: () => undefined },
    require(id: string) {
      if (id === 'next/server') return { NextResponse: { json: Response.json } };
      if (id === '@/lib/auth') return { getSession: async () => session, verifyCSRFToken: async (token: string) => options.csrf !== false && token === 'csrf' };
      if (id === '@/lib/acme/storage') return { tlsStorage: { getCert: async () => null } };
      if (id === '@/lib/caddy/serial') return { withCaddyMutation: (work: () => Promise<unknown>) => work() };
      if (id === '@/lib/log') return { who: () => 'user:x' };
      if (id === '@/lib/youeye-names/fallback') return {
        NamesFallbackError,
        setNamesFallback: async (next: boolean, reason: string) => {
          calls.push({ on: next, reason });
          if (options.active === false) throw new NamesFallbackError('names_not_active', 'YouEye Names is not active on this server.');
          on = next;
          return { fqdn: 'calm-river.ui.bingo', on, reason: on ? reason : null, since: on ? '2026-12-01T00:00:00.000Z' : null };
        },
      };
      throw new Error(`Unexpected fallback route dependency: ${id}`);
    },
  });
  const post = (body: unknown, csrf = 'csrf') => api.POST!(new Request('https://control.example.test/api/tls/youeye-names/fallback', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }));
  return { post, calls };
}

test('the box certificate switch refuses a standard user and no session', async () => {
  for (const session of [null, { isAdmin: false }]) {
    const f = fixture({ session });
    const response = await f.post({ on: true });
    assert.equal(response.status, 403);
    assert.deepEqual(f.calls, []);
  }
});

test('the box certificate switch refuses a browser request without CSRF', async () => {
  const f = fixture({ csrf: false });
  assert.equal((await f.post({ on: true })).status, 403);
  assert.equal((await fixture().post({ on: true }, '')).status, 403);
  assert.deepEqual(f.calls, []);
});

test('the box certificate switch needs an active Names name', async () => {
  const response = await fixture({ active: false }).post({ on: true });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, 'names_not_active');
});

test('the box certificate switch turns on and off as the owner’s choice', async () => {
  const f = fixture();
  const on = await f.post({ on: true });
  assert.equal(on.status, 200);
  assert.deepEqual(await on.json(), { ok: true, fallback: { on: true, reason: 'owner', since: '2026-12-01T00:00:00.000Z' } });
  const off = await f.post({ on: false });
  assert.equal(off.status, 200);
  assert.deepEqual(await off.json(), { ok: true, fallback: { on: false, reason: null, since: null } });
  assert.deepEqual(f.calls, [{ on: true, reason: 'owner' }, { on: false, reason: 'owner' }]);
});

test('the box certificate switch refuses a body without a boolean', async () => {
  const f = fixture();
  for (const body of [{}, { on: 'true' }, 'not json']) assert.equal((await f.post(body)).status, 400);
  assert.deepEqual(f.calls, []);
});
