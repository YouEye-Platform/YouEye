import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

// The Control Panel's session check asks YouEye ID (an internal API call): its answer is kept 5 s, a sign-out drops
// it, an SSO session is refused while YouEye ID does not answer, and the box-password session still stands.

const realRequire = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL('../src/lib/auth/session.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function unavailable() { return Object.assign(new Error('YouEye ID is not answering'), { name: 'IdentityUnavailableError' }); }

function fixture() {
  const calls = { active: 0, cookie: 0, user: 0 };
  let down = false;
  let active = true;
  const jar = new Map<string, string>();
  const api: Record<string, (...args: never[]) => Promise<unknown>> = {};
  runInNewContext(code, {
    exports: api, process: { env: { JWT_SECRET: 's'.repeat(64) } }, Date, Promise, Map, TextEncoder, Buffer, URL,
    require(id: string) {
      if (id === 'next/headers') return {
        headers: async () => new Headers(),
        cookies: async () => ({ get: (name: string) => jar.has(name) ? { value: jar.get(name) } : undefined, delete: (name: string) => jar.delete(name) }),
      };
      if (id === '@/lib/identity/store') return {
        isIdentitySessionActiveForUser: async () => { calls.active++; if (down) throw unavailable(); return active; },
        getUserByUsername: async () => { calls.user++; if (down) throw unavailable(); return { id: 'u1' }; },
        isUserTokenInvalidated: async () => false,
      };
      if (id === '@/lib/identity/tokens') return {
        SESSION_COOKIE: 'youeye_id_session',
        identitySessionFromCookie: async () => { calls.cookie++; if (down) throw unavailable(); return { sub: 'u1', sid: 's1' }; },
      };
      if (id === '@/lib/identity/internal-api') return { isIdentityUnavailable: (error: Error) => error?.name === 'IdentityUnavailableError' };
      if (id.endsWith('shared/app-service-credential')) return { hasAppServiceAuthHeaders: () => false };
      if (id === './mode') return { secureCookieFor: () => true };
      if (id === './cli-token') return { isValidCLIToken: () => false };
      if (id === './rate-limit') return {};
      if (id === './agent-session') return { agentActingSession: () => undefined };
      return realRequire(id);
    },
  });
  return { api, calls, jar, setDown: (value: boolean) => { down = value; }, setActive: (value: boolean) => { active = value; } };
}

test('an SSO session is checked with YouEye ID once per 5 s; a sign-out does not reuse the answer', async () => {
  const f = fixture();
  const create = api(f).createSession;
  const token = await create('owner', true, ['sudo'], 'sso', { userId: 'u1', sessionId: 's1' }) as string;
  f.jar.set('ye-session', token);
  f.jar.set('youeye_id_session', 'id-cookie');
  const getSession = api(f).getSession;
  assert.equal((await getSession() as { username: string }).username, 'owner');
  assert.equal((await getSession() as { username: string }).username, 'owner');
  assert.deepEqual({ active: f.calls.active, cookie: f.calls.cookie }, { active: 1, cookie: 1 }, 'the second page view reuses the answer');
  // Signed out elsewhere: this process sees it no later than 5 s on; a sign-out here at once.
  f.setActive(false);
  await api(f).clearSessionCookies();
  f.jar.set('ye-session', token);
  f.jar.set('youeye_id_session', 'id-cookie');
  assert.equal(await getSession(), null);
  assert.equal(f.calls.active, 2);
});

test('while YouEye ID does not answer an SSO session is refused, a failure is not kept, the box-password session stands', async () => {
  const f = fixture();
  const sso = await api(f).createSession('owner', true, ['sudo'], 'sso', { userId: 'u1', sessionId: 's1' }) as string;
  f.jar.set('ye-session', sso);
  f.jar.set('youeye_id_session', 'id-cookie');
  f.setDown(true);
  assert.equal(await api(f).getSession(), null);
  f.setDown(false);
  assert.notEqual(await api(f).getSession(), null, 'the failed check was not kept');

  const g = fixture();
  g.setDown(true);
  const pam = await api(g).createSession('owner', true, ['sudo'], 'pam') as string;
  g.jar.set('ye-session', pam);
  assert.equal((await api(g).getSession() as { authMethod: string }).authMethod, 'pam');
  assert.equal(g.calls.user, 1);
});

function api(f: ReturnType<typeof fixture>) {
  return f.api as Record<string, (...args: unknown[]) => Promise<unknown>>;
}
