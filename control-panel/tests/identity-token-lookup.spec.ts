import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import * as jose from 'jose';
import { loadSource } from './fixtures/update-provider-harness';

// The sign-in gate must tell "no live session" from "that could not be looked up": only the first asks to sign in.
const require = createRequire(import.meta.url);
const userId = '22222222-2222-4222-8222-222222222222';
const sessionId = '33333333-3333-4333-8333-333333333333';

function tokens(state: { down?: 'secret' | 'session' | 'user'; revoked?: boolean }) {
  const lookup = <T>(what: string, value: T) => async () => {
    if (state.down === what) throw new Error('Platform database command failed');
    return value;
  };
  const names = new Proxy({}, { get: () => async () => undefined }) as Record<string, unknown>;
  return loadSource('lib/identity/tokens.ts', (name) => {
    if (name === 'jose') return jose;
    if (name === 'crypto') return require('node:crypto');
    if (name === './store') return new Proxy(names, { get: (_target, key) => ({
      getSigningSecret: lookup('secret', 'a-signing-secret-of-the-fixture-only'),
      getIdentitySessionById: async () => { await lookup('session', null)(); return state.revoked ? null : { id: sessionId, user_id: userId }; },
      getUserById: lookup('user', { id: userId, username: 'person', groups: [], is_active: true }),
    } as Record<string, unknown>)[String(key)] ?? (async () => undefined) });
    if (name === './config') return { getIdentityConfig: async () => ({ issuer: 'https://id.box.test' }) };
    if (name === './internal-api') return { identityOperation: (_name: string, body: unknown) => body };
    if (name === './issuer') return { getClientIssuer: async () => 'https://id.box.test' };
    if (name === './reserved-claims') return { RESERVED_ROLE_CLAIMS: new Set() };
    throw new Error(`unexpected require ${name}`);
  });
}

test('a session that cannot be looked up is an error for the gate, and "no session" for everybody else', async () => {
  const state: Parameters<typeof tokens>[0] = {};
  const { createIdentityToken, lookUpIdentityToken, verifyIdentityToken } = tokens(state);
  const token = await createIdentityToken({ id: userId, username: 'person', groups: [] }, sessionId);
  assert.equal((await lookUpIdentityToken(token)).id, userId);
  assert.equal((await verifyIdentityToken(token)).id, userId);
  for (const down of ['secret', 'session', 'user'] as const) {
    state.down = down;
    await assert.rejects(lookUpIdentityToken(token), /Platform database command failed/, down);
    assert.equal(await verifyIdentityToken(token), null, down);
  }
  state.down = undefined;
  // No live session: an ended one, a forged token, no token at all.
  for (const forged of ['forged', '', 'a.b.c', `${token.slice(0, -4)}AAAA`]) {
    assert.equal(await lookUpIdentityToken(forged), null, forged);
  }
  state.revoked = true;
  assert.equal(await lookUpIdentityToken(token), null);
});
