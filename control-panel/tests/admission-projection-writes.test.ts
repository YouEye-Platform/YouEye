/**
 * The app-access projection (lib/admission/projection.ts) runs every 20 seconds. On an idle box it renews each app's
 * lease and writes nothing else: the principal mappings are written once, the acknowledgement only when it changes,
 * the pending error once. Before, every round rewrote every mapping and every acknowledgement (about 440,000 row
 * writes a day on a box with 22 apps). A changed policy still reaches the UI and is acknowledged in the next round.
 *
 * The real SQL on a real PostgreSQL, with the UI bridge answered here. Runs when YOUEYE_IDENTITY_TEST_DB_URL names a
 * dedicated, throwaway database (`youeye_identity_test_*`): it works in a schema of its own and drops it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPlatformDatabase } from '../src/lib/postgres/platform-transport';

const databaseURL = process.env.YOUEYE_IDENTITY_TEST_DB_URL;

test('an unchanged policy set costs one lease write per app per round, nothing else', { skip: !databaseURL }, async () => {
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
  const saved = { service: process.env.IDENTITY_SERVICE, standalone: process.env.IDENTITY_STANDALONE,
    token: process.env.UI_BRIDGE_TOKEN, fetch: globalThis.fetch };
  process.env.IDENTITY_SERVICE = 'true';
  process.env.IDENTITY_STANDALONE = 'true';
  process.env.UI_BRIDGE_TOKEN = 'bridge-fixture';
  try {
    // A schema of its own on the one connection, so test files running at once do not meet.
    await database.command(`CREATE SCHEMA ${schema}; SET search_path = ${schema}, pg_catalog;`);
    const { applyIdentitySchema, identityCommand, identityRows: rows, ensureClient } = await import('../src/lib/identity/store');
    const { ensureAppAdmission, updateAdmissionPolicy, getAdmissionSnapshot } = await import('../src/lib/admission/store');
    const { reconcileAdmissionProjections } = await import('../src/lib/admission/projection');
    const { forwardAuthCaches } = await import('../src/lib/identity/forward-auth-cache');
    await applyIdentitySchema();

    const owner = randomUUID();
    const household = randomUUID();
    const ui = { [owner]: randomUUID(), [household]: randomUUID() };
    await identityCommand(`INSERT INTO identity_users(id,username,password_hash,first_name,is_admin,groups) VALUES
        ('${owner}','owner','fixture','Owner',true,'["family"]'), ('${household}','household','fixture','Household',false,'["family"]');
      UPDATE identity_appliance_claim SET owner_user_id='${owner}' WHERE singleton;`);
    for (const app of ['app-a', 'app-b', 'app-c']) {
      await ensureClient({ clientId: `client-${app}`, clientSecret: '', name: app, scopes: ['openid'], redirectUris: [] });
      await ensureAppAdmission({ appId: app, clientId: `client-${app}`, actorId: owner, mode: 'all_users', routes: [] });
    }
    // Every row write to the three tables the loop touches.
    await identityCommand(`CREATE TABLE test_writes (tbl text, op text);
      CREATE FUNCTION test_count_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO test_writes VALUES (TG_TABLE_NAME, TG_OP); RETURN NULL; END $$;
      CREATE TRIGGER test_count AFTER INSERT OR UPDATE OR DELETE ON admission_outbox FOR EACH ROW EXECUTE FUNCTION test_count_write();
      CREATE TRIGGER test_count AFTER INSERT OR UPDATE OR DELETE ON admission_ui_mappings FOR EACH ROW EXECUTE FUNCTION test_count_write();
      CREATE TRIGGER test_count AFTER INSERT OR UPDATE OR DELETE ON admission_policies FOR EACH ROW EXECUTE FUNCTION test_count_write();`);
    const writes = async () => {
      const counted = await rows<{ tbl: string; op: string; n: number }>(
        `SELECT tbl, op, count(*)::int AS n FROM test_writes GROUP BY 1, 2 ORDER BY 1, 2`);
      await identityCommand('TRUNCATE test_writes');
      return Object.fromEntries(counted.map(row => [`${row.tbl} ${row.op}`, row.n]));
    };

    // The UI bridge: one challenge, every projection acknowledged with its people's UI accounts.
    const challenge = randomUUID();
    const received: Array<{ appId: string; revision: number; sequence: number }> = [];
    let uiAnswers = true;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      assert.equal(new Headers(init?.headers).get('X-UI-Bridge-Token'), 'bridge-fixture');
      if (!init?.method || init.method === 'GET') return Response.json({ schemaVersion: 1, challenge });
      if (!uiAnswers) return new Response('unavailable', { status: 503 });
      const payload = JSON.parse(String(init.body));
      received.push({ appId: payload.policy.appId, revision: payload.policy.revision, sequence: payload.sequence });
      return Response.json({ challenge, installationId: payload.policy.installationId, revision: payload.policy.revision,
        sequence: payload.sequence,
        mappings: payload.principals.map((p: { id: string }) => ({ identityId: p.id, uiUserId: ui[p.id] })) });
    }) as typeof fetch;
    // A "not yet applied" answer the gate keeps is dropped when an app is newly acknowledged, and only then.
    const decisions = forwardAuthCaches().decisions;
    const keepPendingAnswer = () => decisions.getOrLoad(`pending-${randomUUID()}`, async () => ({ kind: 'deny', pending: true }));
    const acknowledged = async () => (await rows<{ app_id: string; ok: boolean; last_error: string | null }>(`
      SELECT p.app_id, o.acknowledged_revision = o.revision AS ok, o.last_error
      FROM admission_outbox o JOIN admission_policies p USING (installation_id) ORDER BY 1`));

    await writes();
    await keepPendingAnswer();
    await reconcileAdmissionProjections();
    assert.equal(decisions.size, 0, 'the first acknowledgement drops the kept "not yet applied" answers');
    assert.deepEqual(await writes(), {
      // Each app: its lease, then its first acknowledgement. Each person: their mapping, once.
      'admission_outbox UPDATE': 6, 'admission_ui_mappings INSERT': 2,
    });
    assert.ok((await acknowledged()).every(row => row.ok && row.last_error === null));

    await keepPendingAnswer();
    for (let round = 0; round < 3; round++) {
      await reconcileAdmissionProjections();
      assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 3 }, 'an idle round renews the three leases only');
    }
    assert.equal(decisions.size, 1, 'an idle round keeps the answers');
    assert.equal(received.length, 12, 'every app is still sent every round');
    assert.deepEqual(received.filter(r => r.appId === 'app-a').map(r => r.sequence), [1, 2, 3, 4],
      'each round is a new lease');

    // An access change reaches the UI in the next round and is acknowledged there.
    const snapshot = await getAdmissionSnapshot('app-b');
    const changed = await updateAdmissionPolicy({ actorId: owner, expectedRevision: snapshot!.policy.revision,
      policy: { ...snapshot!.policy, mode: 'users', userIds: [household] } });
    assert.deepEqual((await acknowledged()).find(row => row.app_id === 'app-b')?.ok, false);
    await writes();
    await reconcileAdmissionProjections();
    assert.equal(decisions.size, 0, 'the new revision acknowledged drops them');
    assert.equal(received.at(-2)?.revision, changed.revision);
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 4 }, 'three leases and the new acknowledgement');
    assert.ok((await acknowledged()).every(row => row.ok));

    // The UI away: the error is written once, not every round; its return clears it once.
    uiAnswers = false;
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 6 }, 'three leases and three pending errors');
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 3 }, 'still away: the leases only');
    assert.ok((await acknowledged()).every(row => row.last_error === 'UI projection pending'));
    await keepPendingAnswer();
    uiAnswers = true;
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 6 }, 'back: three leases and three errors cleared');
    assert.equal(decisions.size, 1, 'an error cleared at the acknowledged revision keeps them');

    // An outbox set back (a restore, a copy): acknowledged again, which drops them.
    await identityCommand(`UPDATE admission_outbox o SET acknowledged_revision = 0
      FROM admission_policies p WHERE p.installation_id = o.installation_id AND p.app_id = 'app-c'`);
    await writes();
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 4 });
    assert.equal(decisions.size, 0);
    assert.ok((await acknowledged()).every(row => row.ok && row.last_error === null));
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 3 });

    // A mapping that changed is still refused (a UI account is never moved to another person).
    ui[household] = randomUUID();
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 6 },
      'the apps the household is in fall back to pending; nothing is mapped again');
    assert.deepEqual((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM admission_ui_mappings`))[0].n, 2);
  } finally {
    globalThis.fetch = saved.fetch;
    await database.command(`DROP SCHEMA IF EXISTS ${schema} CASCADE;`).catch(() => undefined);
    await database.close();
    delete state[key];
    for (const [name, value] of [['IDENTITY_SERVICE', saved.service], ['IDENTITY_STANDALONE', saved.standalone],
      ['UI_BRIDGE_TOKEN', saved.token]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
