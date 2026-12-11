import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

// An authorization code is exchanged once. A second exchange of the same code (a repeated callback, a
// double press that reached the app twice) gets invalid_grant, and the first exchange's tokens stay valid: nothing
// is revoked, so the person who signed in stays signed in once. The route's real body runs here; the store keeps a
// code's used_at the way consumeAuthCode's single UPDATE … WHERE used_at IS NULL does.
const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

function load(path: string, dependencies: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(join(root, path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: path,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

function fixture() {
  const codes = new Map([['code-1', {
    code: 'code-1', client_id: 'youeye-app-nextcloud', user_id: 'user-1', redirect_uri: 'https://nextcloud.box.example/apps/user_oidc/code',
    scope: 'openid profile email groups', nonce: 'n', code_challenge: null, session_id: 'session-1', used_at: null as string | null,
  }]]);
  const refreshTokens: string[] = [];
  const revoked: string[] = [];
  const store = {
    isIdentityGrantInvalidated: (error: unknown) => error instanceof Error && error.name === 'IdentityGrantInvalidated',
    getClient: async (id: string) => id === 'youeye-app-nextcloud' ? { client_id: id, client_secret: 'secret' } : null,
    consumeAuthCode: async (code: string, clientId: string, redirectUri: string) => {
      await new Promise((resolve) => setImmediate(resolve));
      const row = codes.get(code);
      if (!row || row.used_at || row.client_id !== clientId || row.redirect_uri !== redirectUri) return null;
      row.used_at = new Date().toISOString();
      return row;
    },
    getIdentitySessionById: async (id: string) => (id === 'session-1' && !revoked.length ? { id } : null),
    getUserById: async (id: string) => ({ id, username: 'tester2', is_active: true }),
    issueRefreshToken: async () => { const token = `refresh-${refreshTokens.length + 1}`; refreshTokens.push(token); return token; },
    rotateRefreshToken: async () => null,
  };
  const route = load('src/app/application/o/token/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    crypto,
    '@/lib/identity/store': store,
    '@/lib/identity/tokens': {
      createAccessToken: async (user: { id: string }) => `access-for-${user.id}`,
      createIdToken: async (user: { id: string }) => `id-for-${user.id}`,
    },
    '@/lib/admission/store': { evaluateClientAdmission: async () => ({ allowed: true }) },
  });
  const exchange = (code = 'code-1') => {
    const body = new URLSearchParams({ grant_type: 'authorization_code', code,
      redirect_uri: 'https://nextcloud.box.example/apps/user_oidc/code', client_id: 'youeye-app-nextcloud', client_secret: 'secret' });
    return route.POST(new Request('https://id.box.example/application/o/token', { method: 'POST', body }));
  };
  return { exchange, codes, refreshTokens, revoked };
}

test('the same code exchanged twice: tokens once, invalid_grant the second time, nothing revoked', async () => {
  const f = fixture();
  const first = await f.exchange();
  assert.equal(first.status, 200);
  const tokens = await first.json();
  assert.equal(tokens.id_token, 'id-for-user-1');
  assert.equal(tokens.refresh_token, 'refresh-1');
  const second = await f.exchange();
  assert.equal(second.status, 400);
  assert.deepEqual(await second.json(), { error: 'invalid_grant' });
  assert.deepEqual(f.refreshTokens, ['refresh-1']);
  assert.deepEqual(f.revoked, []);
});

test('two exchanges of the same code at once: exactly one gets tokens', async () => {
  const f = fixture();
  const answers = await Promise.all([f.exchange(), f.exchange()]);
  assert.deepEqual(answers.map((r) => r.status).sort(), [200, 400]);
  assert.deepEqual(f.refreshTokens, ['refresh-1']);
});

test('consumeAuthCode marks the code used in the one statement that reads it', () => {
  const store = readFileSync(join(root, 'src/lib/identity/store.ts'), 'utf8');
  const consume = store.slice(store.indexOf('async function consumeAuthCodeHere'), store.indexOf('const SESSION_IDLE_DAYS'));
  assert.match(consume, /UPDATE identity_auth_codes\s+SET used_at = now\(\)/);
  assert.match(consume, /AND used_at IS NULL\s+AND expires_at > now\(\)\s+RETURNING/);
});
