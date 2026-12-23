/**
 * YouEye ID removes ended sign-ins (lib/identity/prune.ts): the real SQL on a real PostgreSQL, over a seeded database
 * with live, used, expired and revoked rows of each kind. Only the ended ones go; a used refresh token of a family that
 * is still live keeps catching reuse, and one of a pruned family is refused.
 *
 * The database test runs when YOUEYE_IDENTITY_TEST_DB_URL names a dedicated, throwaway database
 * (`youeye_identity_test_*`): it works in a schema of its own and drops it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createPlatformDatabase } from '../src/lib/postgres/platform-transport';

const databaseURL = process.env.YOUEYE_IDENTITY_TEST_DB_URL;
const hash = (token: string) => createHash('sha256').update(token).digest('hex');

test('the prune removes only ended sign-ins and keeps reuse detection', { skip: !databaseURL }, async () => {
  const target = new URL(databaseURL!);
  const databaseName = target.pathname.slice(1);
  assert.match(databaseName, /^youeye_identity_test_[a-z0-9_]+$/);
  const database = createPlatformDatabase(async () => ({ host: target.hostname, port: target.port || '5432',
    user: decodeURIComponent(target.username), password: decodeURIComponent(target.password), database: databaseName }));
  const schema = `identity_test_${randomUUID().replaceAll('-', '')}`;
  const key = Symbol.for('youeye.identity-postgres');
  const state = globalThis as typeof globalThis & { [key]?: typeof database };
  assert.equal(state[key], undefined);
  state[key] = database;
  const env = { service: process.env.IDENTITY_SERVICE, standalone: process.env.IDENTITY_STANDALONE };
  // YouEye ID in its own container: its operations run here, on its runtime connection (the one above).
  process.env.IDENTITY_SERVICE = 'true';
  process.env.IDENTITY_STANDALONE = 'true';
  try {
    // A schema of its own on the one connection, so test files running at once do not meet.
    await database.command(`CREATE SCHEMA ${schema}; SET search_path = ${schema}, pg_catalog;`);
    const { applyIdentitySchema, identityRows: rows, rotateRefreshToken, getIdentitySessionById } =
      await import('../src/lib/identity/store');
    const { pruneEndedSignIns } = await import('../src/lib/identity/prune');
    await applyIdentitySchema();

    const user = randomUUID();
    const session = {
      live: randomUUID(), revokedLongAgo: randomUUID(), revokedRecently: randomUUID(),
      idleLongAgo: randomUUID(), endedLongAgo: randomUUID(),
    };
    const family = {
      liveRotated: randomUUID(), tokensRevokedLongAgo: randomUUID(), revokedLongAgo: randomUUID(),
      revokedRecently: randomUUID(), ofEndedSession: randomUUID(), ofRecentSession: randomUUID(),
      beingIssued: randomUUID(), tokenRevokedRecently: randomUUID(), leftEmpty: randomUUID(),
      ofRemovedClient: randomUUID(),
    };
    await database.command(`
      INSERT INTO identity_users (id, username, password_hash, first_name) VALUES ('${user}', 'tester', 'x', 'Tester');
      INSERT INTO identity_clients (client_id, client_secret) VALUES ('youeye-ui', 'secret'), ('removed-app', 'secret');
      INSERT INTO identity_sessions (id, user_id, idle_expires_at, expires_at, revoked_at) VALUES
        ('${session.live}', '${user}', now() + interval '7 days', now() + interval '30 days', NULL),
        ('${session.revokedLongAgo}', '${user}', now() + interval '5 days', now() + interval '28 days', now() - interval '2 days'),
        ('${session.revokedRecently}', '${user}', now() + interval '7 days', now() + interval '30 days', now() - interval '1 hour'),
        ('${session.idleLongAgo}', '${user}', now() - interval '2 days', now() + interval '20 days', NULL),
        ('${session.endedLongAgo}', '${user}', now() - interval '2 days', now() - interval '2 days', NULL);
      INSERT INTO identity_session_clients (session_id, client_id, user_id) VALUES
        ('${session.live}', 'youeye-ui', '${user}'), ('${session.revokedLongAgo}', 'youeye-ui', '${user}');
      INSERT INTO identity_auth_codes (code, client_id, user_id, redirect_uri, scope, expires_at, used_at) VALUES
        ('live', 'youeye-ui', '${user}', 'https://x.test/cb', 'openid', now() + interval '10 minutes', NULL),
        ('used-long-ago', 'youeye-ui', '${user}', 'https://x.test/cb', 'openid', now() + interval '5 minutes', now() - interval '2 hours'),
        ('used-recently', 'youeye-ui', '${user}', 'https://x.test/cb', 'openid', now() + interval '5 minutes', now() - interval '10 minutes'),
        ('expired-long-ago', 'youeye-ui', '${user}', 'https://x.test/cb', 'openid', now() - interval '2 hours', NULL),
        ('expired-recently', 'youeye-ui', '${user}', 'https://x.test/cb', 'openid', now() - interval '5 minutes', NULL);
      INSERT INTO identity_refresh_families (id, revoked_at) VALUES
        ('${family.liveRotated}', NULL), ('${family.tokensRevokedLongAgo}', NULL),
        ('${family.revokedLongAgo}', now() - interval '2 days'), ('${family.revokedRecently}', now() - interval '1 hour'),
        ('${family.ofEndedSession}', NULL), ('${family.ofRecentSession}', NULL), ('${family.beingIssued}', NULL),
        ('${family.tokenRevokedRecently}', NULL);
      INSERT INTO identity_refresh_families (id, created_at) VALUES
        ('${family.leftEmpty}', now() - interval '2 hours'), ('${family.ofRemovedClient}', now() - interval '3 days');
      INSERT INTO identity_refresh_tokens (token_hash, family_id, session_id, client_id, user_id, scope, expires_at, used_at, revoked_at) VALUES
        ('${hash('live-used')}', '${family.liveRotated}', '${session.live}', 'youeye-ui', '${user}', 'openid', now() + interval '30 days', now() - interval '3 days', NULL),
        ('${hash('live-current')}', '${family.liveRotated}', '${session.live}', 'youeye-ui', '${user}', 'openid', now() + interval '30 days', NULL, NULL),
        ('${hash('withdrawn-used')}', '${family.tokensRevokedLongAgo}', '${session.live}', 'youeye-ui', '${user}', 'openid', now() + interval '30 days', now() - interval '3 days', NULL),
        ('${hash('withdrawn-current')}', '${family.tokensRevokedLongAgo}', '${session.live}', 'youeye-ui', '${user}', 'openid', now() + interval '30 days', NULL, now() - interval '2 days'),
        ('${hash('family-revoked-long-ago')}', '${family.revokedLongAgo}', '${session.live}', 'youeye-ui', '${user}', 'openid', now() + interval '30 days', NULL, NULL),
        ('${hash('family-revoked-recently')}', '${family.revokedRecently}', '${session.live}', 'youeye-ui', '${user}', 'openid', now() + interval '30 days', NULL, NULL),
        ('${hash('ended-session')}', '${family.ofEndedSession}', '${session.revokedLongAgo}', 'youeye-ui', '${user}', 'openid', now() + interval '28 days', NULL, NULL),
        ('${hash('recent-session')}', '${family.ofRecentSession}', '${session.revokedRecently}', 'youeye-ui', '${user}', 'openid', now() + interval '30 days', NULL, NULL),
        ('${hash('token-revoked-recently')}', '${family.tokenRevokedRecently}', '${session.live}', 'youeye-ui', '${user}', 'openid', now() + interval '30 days', NULL, now() - interval '1 hour'),
        ('${hash('removed-client')}', '${family.ofRemovedClient}', '${session.live}', 'removed-app', '${user}', 'openid', now() + interval '30 days', NULL, NULL);
      -- Removing a client takes its tokens with it (ON DELETE CASCADE) and leaves their family empty.
      DELETE FROM identity_clients WHERE client_id = 'removed-app';
      INSERT INTO identity_revoked_access_tokens (token_id, expires_at) VALUES
        ('${randomUUID()}', now() - interval '1 minute'), ('${randomUUID()}', now() + interval '50 minutes');
      INSERT INTO identity_logout_deliveries (session_id, client_id, uri, logout_token, event_key, created_at) VALUES
        ('${session.revokedLongAgo}', 'youeye-ui', 'https://x.test/logout', 't', 'old', now() - interval '3 days'),
        ('${session.revokedRecently}', 'youeye-ui', 'https://x.test/logout', 't', 'new', now() - interval '1 hour');
      INSERT INTO admission_logout_outbox (client_id, user_id, session_id, revision, queued) VALUES
        ('youeye-ui', '${user}', '${session.revokedLongAgo}', 2, true),
        ('youeye-ui', '${user}', '${session.live}', 2, true),
        ('youeye-ui', '${user}', '${randomUUID()}', 3, false);`);

    const counts = await pruneEndedSignIns();
    assert.deepEqual(counts, {
      auth_codes: 2, sessions: 3, refresh_tokens: 4, refresh_families: 5, revoked_access_tokens: 1,
      logout_deliveries: 1, logout_outbox: 1,
      agent_codes: 0, agent_refresh_tokens: 0, agent_activity: 0, agent_timeline: 0, agent_grants: 0, agent_clients: 0,
    });
    const left = async (table: string, column: string) =>
      (await rows<{ v: string }>(`SELECT ${column}::text AS v FROM ${table} ORDER BY 1`)).map(row => row.v);
    assert.deepEqual(await left('identity_auth_codes', 'code'), ['expired-recently', 'live', 'used-recently']);
    assert.deepEqual(new Set(await left('identity_sessions', 'id')), new Set([session.live, session.revokedRecently]));
    assert.deepEqual(await left('identity_session_clients', 'session_id'), [session.live],
      'the ended session took its participants with it');
    assert.deepEqual(new Set(await left('identity_refresh_families', 'id')), new Set([family.liveRotated,
      family.revokedRecently, family.ofRecentSession, family.beingIssued, family.tokenRevokedRecently]));
    assert.deepEqual(new Set(await left('identity_refresh_tokens', 'token_hash')), new Set(['live-used', 'live-current',
      'family-revoked-recently', 'recent-session', 'token-revoked-recently'].map(hash)),
      'a live family keeps its used token');
    assert.equal((await left('identity_revoked_access_tokens', 'token_id')).length, 1);
    assert.deepEqual(await left('identity_logout_deliveries', 'event_key'), ['new']);
    assert.deepEqual((await left('admission_logout_outbox', 'revision')), ['2', '3']);

    // Again at once: nothing more goes.
    assert.ok(Object.values(await pruneEndedSignIns()).every(count => count === 0));

    // A used token of a pruned family is refused, and nothing else changes.
    assert.equal(await rotateRefreshToken('withdrawn-used', 'youeye-ui'), null);
    assert.ok(await getIdentitySessionById(session.live), 'refusing an unknown token leaves the session alone');
    // A used token of a family still live is reuse: refused, and its family and session are revoked.
    assert.equal(await rotateRefreshToken('live-used', 'youeye-ui'), null);
    assert.equal(await getIdentitySessionById(session.live), null, 'reuse of a kept token still ends the session');
    assert.equal(await rotateRefreshToken('live-current', 'youeye-ui'), null);
  } finally {
    await database.command(`DROP SCHEMA IF EXISTS ${schema} CASCADE;`).catch(() => undefined);
    await database.close();
    delete state[key];
    for (const [name, value] of [['IDENTITY_SERVICE', env.service], ['IDENTITY_STANDALONE', env.standalone]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('the prune runs in YouEye ID\'s own container only: a minute after start, then daily, an hour after a failure',
  async () => {
    const { startIdentityPrune, IDENTITY_PRUNE_INTERVAL_MS, IDENTITY_PRUNE_RETRY_MS } = await import('../src/lib/identity/prune');
    const previous = { service: process.env.IDENTITY_SERVICE, standalone: process.env.IDENTITY_STANDALONE };
    const scheduled: Array<{ run: () => void; ms: number }> = [];
    const schedule = (run: () => void, ms: number) => scheduled.push({ run, ms });
    const outcomes: Array<'ok' | 'fail'> = ['fail', 'ok'];
    const zero = { auth_codes: 0, sessions: 1, refresh_tokens: 0, refresh_families: 0, revoked_access_tokens: 0,
      logout_deliveries: 0, logout_outbox: 0, agent_codes: 0, agent_refresh_tokens: 0, agent_activity: 0, agent_timeline: 0, agent_grants: 0,
      agent_clients: 0 };
    const prune = async () => {
      if (outcomes.shift() === 'fail') throw new Error('database not answering');
      return zero;
    };
    const logs: string[] = [];
    const { log, warn } = console;
    console.log = (line: string) => logs.push(line);
    console.warn = (line: string) => logs.push(line);
    try {
      process.env.IDENTITY_SERVICE = 'true';
      delete process.env.IDENTITY_STANDALONE;
      assert.equal(startIdentityPrune({ prune, schedule }), false, 'not in the Control Panel\'s identity mode');
      assert.equal(scheduled.length, 0);
      process.env.IDENTITY_STANDALONE = 'true';
      assert.equal(startIdentityPrune({ prune, schedule }), true);
      assert.equal(scheduled.length, 1);
      assert.equal(scheduled[0].ms, 60_000);
      const settle = () => new Promise(resolve => setImmediate(resolve));
      scheduled[0].run();
      await settle();
      assert.equal(scheduled[1].ms, IDENTITY_PRUNE_RETRY_MS);
      scheduled[1].run();
      await settle();
      assert.equal(scheduled[2].ms, IDENTITY_PRUNE_INTERVAL_MS);
      assert.deepEqual(logs.map(line => line.replace(/:.*/, '')), [
        '[identity] ended sign-ins not removed, trying again in an hour', '[identity] removed ended sign-ins']);
      assert.match(logs[1], /: 1 sessions$/);
    } finally {
      console.log = log;
      console.warn = warn;
      for (const [name, value] of [['IDENTITY_SERVICE', previous.service], ['IDENTITY_STANDALONE', previous.standalone]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
