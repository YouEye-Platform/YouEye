/**
 * The app-access projection (lib/admission/projection.ts) runs every 20 seconds. On an idle box a round reads every
 * app's snapshot in one statement and renews the leases due in one statement and one request to the UI; an app goes in
 * full (policy and people, then its acknowledgement) only when it changed, is new to the UI, or the UI could not renew
 * it. The principal mappings are written once, the acknowledgement only when it changes, the pending error once.
 * Before, every round sent every app in full, each with its own calls (three to YouEye ID and one to the UI per app).
 *
 * The real SQL on a real PostgreSQL, with the UI bridge answered here. Runs when YOUEYE_IDENTITY_TEST_DB_URL names a
 * dedicated, throwaway database (`youeye_identity_test_*`): it works in a schema of its own and drops it.
 */
import { mock, test } from 'node:test';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPlatformDatabase } from '../src/lib/postgres/platform-transport';
import { AdmissionLeaseStore, type AdmissionProjection } from '../../shared/admission';
import { admissionProjectionDigest } from '../../shared/admission-digest';

const databaseURL = process.env.YOUEYE_IDENTITY_TEST_DB_URL;

test('an unchanged policy set costs one renewal request and one lease statement per round, nothing else', { skip: !databaseURL }, async () => {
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

    // The UI bridge as the dashboard answers it (ui/src/app/api/ui-bridge/admission and its renew route): a lease
    // store of its own, its accounts mapped in, the applied projection's digest kept for renewals.
    // Monotonic time moves on in this test (both sides); wall time stays real, as PostgreSQL issues the leases by it.
    let elapsed = 0;
    const realNow = performance.now.bind(performance);
    mock.method(performance, 'now', () => realNow() + elapsed);
    let uiStore = new AdmissionLeaseStore(randomUUID(), () => elapsed, () => Date.now());
    const received: Array<{ appId: string; revision: number; sequence: number }> = [];
    const renewals: string[][] = [];
    let uiAnswers = true;
    let renewRoute = true;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      assert.equal(new Headers(init?.headers).get('X-UI-Bridge-Token'), 'bridge-fixture');
      if (!init?.method || init.method === 'GET') return Response.json({ schemaVersion: 1, challenge: uiStore.challenge });
      if (!uiAnswers) return new Response('unavailable', { status: 503 });
      const body = JSON.parse(String(init.body));
      if (String(url).endsWith('/renew')) {
        if (!renewRoute) return new Response('not found', { status: 404 });
        // As the route: a held person whose account changed since is not renewed.
        const renewed = body.leases.filter((lease: { appId: string }) => {
          const held = uiStore.snapshot(lease.appId);
          return !!held && held.principals.every(p => (ui[p.id] ?? null) === p.uiUserId) && uiStore.renew(body.challenge, lease);
        }).map((lease: { appId: string }) => lease.appId);
        renewals.push(body.leases.map((lease: { appId: string }) => lease.appId));
        return Response.json({ schemaVersion: 1, challenge: uiStore.challenge, renewed });
      }
      const payload = body as AdmissionProjection;
      if (payload.principals.some(p => p.uiUserId && p.uiUserId !== ui[p.id])) return new Response('conflict', { status: 409 });
      payload.principals = payload.principals.map(p => ({ ...p, uiUserId: ui[p.id] ?? null }));
      if (!uiStore.apply(payload, admissionProjectionDigest(payload.policy, payload.principals))) {
        return new Response('stale', { status: 409 });
      }
      received.push({ appId: payload.policy.appId, revision: payload.policy.revision, sequence: payload.sequence });
      return Response.json({ challenge: uiStore.challenge, installationId: payload.policy.installationId,
        revision: payload.policy.revision, sequence: payload.sequence,
        mappings: payload.principals.filter(p => p.uiUserId).map(p => ({ identityId: p.id, uiUserId: p.uiUserId })) });
    }) as typeof fetch;
    const admitted = (appId: string) => uiStore.evaluate(appId, owner).allowed;
    // A "not yet applied" answer the gate keeps is dropped when an app is newly acknowledged, and only then.
    const decisions = forwardAuthCaches().decisions;
    const keepPendingAnswer = () => decisions.getOrLoad(`pending-${randomUUID()}`, async () => ({ kind: 'deny', pending: true }));
    const acknowledged = async () => (await rows<{ app_id: string; ok: boolean; last_error: string | null }>(`
      SELECT p.app_id, o.acknowledged_revision = o.revision AS ok, o.last_error
      FROM admission_outbox o JOIN admission_policies p USING (installation_id) ORDER BY 1`));
    const sentSince = (from: number) => received.slice(from).map(r => r.appId).sort();

    await writes();
    await keepPendingAnswer();
    await reconcileAdmissionProjections();
    assert.equal(decisions.size, 0, 'the first acknowledgement drops the kept "not yet applied" answers');
    assert.deepEqual(await writes(), {
      // Each app: its lease, then its first acknowledgement. Each person: their mapping, once.
      'admission_outbox UPDATE': 6, 'admission_ui_mappings INSERT': 2,
    });
    assert.ok((await acknowledged()).every(row => row.ok && row.last_error === null));
    assert.deepEqual(sentSince(0), ['app-a', 'app-b', 'app-c']);
    assert.ok(['app-a', 'app-b', 'app-c'].every(admitted));

    // A round soon after (an install asked for one): every lease is fresh, nothing is read back or written.
    await keepPendingAnswer();
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), {}, 'nothing written');
    assert.equal(received.length, 3, 'nothing sent in full');
    assert.equal(renewals.length, 0, 'nothing renewed');

    // Idle rounds, 20 s apart: one request renews every lease, in one write statement; nothing is sent in full.
    for (let round = 0; round < 3; round++) {
      elapsed += 20_000;
      await reconcileAdmissionProjections();
      assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 3 }, 'an idle round renews the three leases only');
    }
    assert.equal(decisions.size, 1, 'an idle round keeps the answers');
    assert.equal(received.length, 3, 'no app sent in full again');
    assert.deepEqual(renewals, [['app-a', 'app-b', 'app-c'], ['app-a', 'app-b', 'app-c'], ['app-a', 'app-b', 'app-c']]);
    assert.ok(['app-a', 'app-b', 'app-c'].every(admitted), 'the renewed leases admit, a minute after the full one');
    elapsed += 61_000;
    assert.ok(!admitted('app-a'), 'a lease not renewed still expires');
    elapsed -= 61_000;

    // An access change reaches the UI in the next round, in full, and is acknowledged there; the others wait.
    const snapshot = await getAdmissionSnapshot('app-b');
    const changed = await updateAdmissionPolicy({ actorId: owner, expectedRevision: snapshot!.policy.revision,
      policy: { ...snapshot!.policy, mode: 'users', userIds: [household] } });
    assert.deepEqual((await acknowledged()).find(row => row.app_id === 'app-b')?.ok, false);
    await writes();
    let from = received.length;
    await reconcileAdmissionProjections();
    assert.equal(decisions.size, 0, 'the new revision acknowledged drops them');
    assert.deepEqual(received.slice(from), [{ appId: 'app-b', revision: changed.revision, sequence: received.at(-1)!.sequence }]);
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 2 }, 'its lease and the new acknowledgement');
    assert.ok((await acknowledged()).every(row => row.ok));
    assert.equal(uiStore.snapshot('app-b')?.policy.revision, changed.revision, 'the UI holds the new revision');

    // A person added (no new revision): every app's people changed, so every app goes in full once.
    const guest = randomUUID();
    await identityCommand(`INSERT INTO identity_users(id,username,password_hash,first_name,is_admin,groups) VALUES
      ('${guest}','guest','fixture','Guest',false,'[]')`);
    from = received.length;
    await reconcileAdmissionProjections();
    assert.deepEqual(sentSince(from), ['app-a', 'app-b', 'app-c'], 'new people go in full at once');
    await writes();

    // Their first sign-in gives them a dashboard account: the next renewal is refused, so the apps go in full and the
    // mapping is recorded in that round, not at some later change.
    ui[guest] = randomUUID();
    elapsed += 20_000;
    from = received.length;
    await reconcileAdmissionProjections();
    assert.deepEqual(sentSince(from), ['app-a', 'app-b', 'app-c'], 'a new account goes in full in the next renewal round');
    assert.deepEqual((await writes())['admission_ui_mappings INSERT'], 1, 'the new account mapped once');
    elapsed += 20_000;
    from = received.length;
    await reconcileAdmissionProjections();
    assert.deepEqual(sentSince(from), [], 'then renewed again');
    await writes();

    // The UI away: the error is written once, not every round; its return clears it once.
    uiAnswers = false;
    elapsed += 20_000;
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 9 },
      'three leases for the renewal, three for the full projections, three pending errors');
    elapsed += 20_000;
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 3 }, 'still away: the leases only');
    assert.ok((await acknowledged()).every(row => row.last_error === 'UI projection pending'));
    await keepPendingAnswer();
    uiAnswers = true;
    from = received.length;
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 6 }, 'back: three leases and three errors cleared');
    assert.deepEqual(sentSince(from), ['app-a', 'app-b', 'app-c'], 'all in full again');
    assert.equal(decisions.size, 1, 'an error cleared at the acknowledged revision keeps them');

    // An outbox set back (a restore, a copy): sent in full and acknowledged again, which drops them.
    await identityCommand(`UPDATE admission_outbox o SET acknowledged_revision = 0
      FROM admission_policies p WHERE p.installation_id = o.installation_id AND p.app_id = 'app-c'`);
    await writes();
    from = received.length;
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 2 });
    assert.deepEqual(sentSince(from), ['app-c']);
    assert.equal(decisions.size, 0);
    assert.ok((await acknowledged()).every(row => row.ok && row.last_error === null));
    await reconcileAdmissionProjections();
    assert.deepEqual(await writes(), {});

    // The dashboard restarted (a new challenge, no leases): every app in full at once.
    uiStore = new AdmissionLeaseStore(randomUUID(), () => elapsed, () => Date.now());
    from = received.length;
    await reconcileAdmissionProjections();
    assert.deepEqual(sentSince(from), ['app-a', 'app-b', 'app-c']);
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 3 }, 'the leases; the acknowledgements stand');
    assert.ok(admitted('app-a'));

    // A lease the UI no longer holds (it expired: a long pause) is not renewed but sent in full, in the same round.
    elapsed += 70_000;
    const renewedBefore = renewals.length;
    from = received.length;
    await reconcileAdmissionProjections();
    assert.equal(renewals.length, renewedBefore + 1, 'the renewal was asked');
    assert.deepEqual(sentSince(from), ['app-a', 'app-b', 'app-c'], 'refused renewals go in full');
    assert.ok(admitted('app-a'));
    await writes();

    // An older dashboard (no renew route) during an update: every lease due goes in full, and the route is not
    // asked again for that dashboard.
    renewRoute = false;
    uiStore = new AdmissionLeaseStore(randomUUID(), () => elapsed, () => Date.now());
    await reconcileAdmissionProjections();
    for (let round = 0; round < 2; round++) {
      elapsed += 20_000;
      from = received.length;
      await reconcileAdmissionProjections();
      assert.deepEqual(sentSince(from), ['app-a', 'app-b', 'app-c']);
    }
    assert.equal(renewals.length, renewedBefore + 1, 'no renewal reached the older dashboard');
    // A current dashboard again (restarted with its update): in full once, then renewed.
    renewRoute = true;
    uiStore = new AdmissionLeaseStore(randomUUID(), () => elapsed, () => Date.now());
    await reconcileAdmissionProjections();
    elapsed += 20_000;
    const renewedAgain = renewals.length;
    from = received.length;
    await reconcileAdmissionProjections();
    assert.equal(renewals.length, renewedAgain + 1);
    assert.deepEqual(sentSince(from), [], 'renewed, nothing in full');
    await writes();

    // A mapping that changed (the household's dashboard account made again) is not renewed, and in full it is refused
    // (a UI account is never moved to another person): the apps fall back to pending and their leases lapse.
    ui[household] = randomUUID();
    elapsed += 20_000;
    await reconcileAdmissionProjections();
    assert.equal(renewals.length, renewedAgain + 2, 'the renewal was asked and refused');
    assert.deepEqual(await writes(), { 'admission_outbox UPDATE': 9 },
      'three leases for the renewal, three for the full projections, three pending errors; nothing is mapped again');
    assert.deepEqual((await rows<{ n: number }>(`SELECT count(*)::int AS n FROM admission_ui_mappings`))[0].n, 3);
    assert.ok((await acknowledged()).every(row => row.last_error === 'UI projection pending'));
    elapsed += 61_000;
    assert.ok(!admitted('app-a'), 'the lease lapsed');
  } finally {
    mock.restoreAll();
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
