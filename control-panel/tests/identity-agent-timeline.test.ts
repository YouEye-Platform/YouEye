/**
 * Timeline entries for AI agents in YouEye ID (lib/identity/agent-timeline.ts, agents.ts): the real SQL on a real
 * PostgreSQL, with the dashboard's side stood in for (it checks the PIN and wraps the timeline key, as
 * ui/src/app/api/agent-timeline does). The person types their PIN at consent with a mode; the agent's own credential
 * opens the wrapped key, and nothing else does: one-time, expiring and until-revoked reads, a second agent, another
 * person, Remove, an unticked timeline, a new PIN, Settings' Allow and Stop, and the entries a read names in its activity.
 *
 * Runs when YOUEYE_IDENTITY_TEST_DB_URL names a dedicated, throwaway database (`youeye_identity_test_*`), in a schema
 * of its own that it drops.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { createPlatformDatabase } from '../src/lib/postgres/platform-transport';
import { timelinePinEpoch, timelineWrapContext, unwrapWithSealKey, wrapToSealKey } from '../../shared/agent-timeline-seal';

const databaseURL = process.env.YOUEYE_IDENTITY_TEST_DB_URL;

test('agents read timeline entries only with the key the person gave them', { skip: !databaseURL }, async () => {
  const target = new URL(databaseURL!);
  const databaseName = target.pathname.slice(1);
  assert.match(databaseName, /^youeye_identity_test_[a-z0-9_]+$/);
  const database = createPlatformDatabase(async () => ({ host: target.searchParams.get('host') || target.hostname,
    port: target.port || '5432', user: decodeURIComponent(target.username), password: decodeURIComponent(target.password),
    database: databaseName }));
  const schema = `identity_test_${randomUUID().replaceAll('-', '')}`;
  const key = Symbol.for('youeye.identity-postgres');
  const state = globalThis as typeof globalThis & { [key]?: typeof database };
  assert.equal(state[key], undefined);
  state[key] = database;
  const env = { service: process.env.IDENTITY_SERVICE, standalone: process.env.IDENTITY_STANDALONE };
  process.env.IDENTITY_SERVICE = 'true';
  process.env.IDENTITY_STANDALONE = 'true';
  const dashboard = await import('../src/lib/identity/agent-timeline-dashboard');
  try {
    await database.command(`CREATE SCHEMA ${schema}; SET search_path = ${schema}, pg_catalog;`);
    const { settingsService } = await import('../src/lib/settings');
    settingsService.getRaw = async () => ({ site_name: 'Home', domain: 'home.example', subdomains: { identity: 'id' }, setup_completed: true });
    const { applyIdentitySchema, identityRows } = await import('../src/lib/identity/store');
    const agents = await import('../src/lib/identity/agents');
    const timeline = await import('../src/lib/identity/agent-timeline');
    const { getOAuthJWKS } = await import('../src/lib/identity/tokens');
    const { getClientIssuer } = await import('../src/lib/identity/issuer');
    const { AGENT_PRUNE_CTES } = await import('../src/lib/identity/agents-schema');
    await applyIdentitySchema();

    const ann = randomUUID();
    const bob = randomUUID();
    await database.command(`
      INSERT INTO identity_users (id, username, password_hash, first_name, is_admin) VALUES
        ('${ann}', 'ann', 'x', 'Ann', false), ('${bob}', 'bob', 'x', 'Bob', false);`);
    const resource = 'https://home.example/mcp';

    // The dashboard: each person's PIN, its salt and the key it makes. It checks YouEye ID's signature on every
    // request (as ui/src/lib/agents/timeline-request.ts does) and keeps nothing of the request.
    const pins = new Map<string, { pin: string; salt: string; raw: Buffer }>();
    const setPin = (person: string, pin: string) => pins.set(person, { pin, salt: randomBytes(32).toString('base64'), raw: randomBytes(32) });
    let dashboardDown = false;
    const asked: string[] = [];
    const keys = createLocalJWKSet(await getOAuthJWKS());
    const issuer = await getClientIssuer('youeye-ui');
    dashboard.setDashboardTimelineTransport(async (action, body, assertion) => {
      asked.push(action);
      if (dashboardDown) throw new Error('no route to host');
      const { payload } = await jwtVerify(assertion, keys, { issuer, audience: 'youeye-ui-agent-timeline', typ: 'youeye-agent-timeline+jwt' });
      assert.equal(payload.bh, createHash('sha256').update(body).digest('base64url'), 'the signature names this body');
      assert.equal(payload.act, action, 'the signature names this action');
      const request = JSON.parse(body) as { identity: string; pin?: string; keys?: { id: string; publicKey: string }[] };
      assert.equal(request.identity, payload.sub);
      const person = pins.get(request.identity);
      if (action === 'status') return { status: 200, json: { pinSet: Boolean(person), epoch: person ? timelinePinEpoch(person.salt) : null } };
      if (!person) return { status: 200, json: { status: 'no-pin' } };
      if (request.pin !== person.pin) return { status: 200, json: { status: 'wrong-pin' } };
      const wraps = Object.fromEntries((request.keys ?? []).map(seal =>
        [seal.id, wrapToSealKey(seal.publicKey, person.raw, timelineWrapContext(request.identity, seal.id))]));
      return { status: 200, json: { status: 'ok', wraps, epoch: timelinePinEpoch(person.salt) } };
    });
    setPin(ann, 'correct horse');

    const registered = await agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1:33418/callback'], client_name: 'Claude Code' });
    const clientId = String(registered.client_id);
    const other = await agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1:33419/callback'], client_name: 'Cursor' });
    const otherId = String(other.client_id);
    const redirectUri = 'http://127.0.0.1:50123/callback';
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const scopes = ['apps:read', 'timeline:read'];
    /** Consent, then the code exchanged: the agent's tokens. */
    const connect = async (userId: string, choice: { pin?: string; mode?: string; hours?: unknown } | null, client = clientId, asked = scopes) => {
      const code = await agents.allowAgent({ userId, clientId: client, scopes: asked, redirectUri, resource, codeChallenge: challenge, timeline: choice });
      const tokens = await agents.exchangeAgentCode({ code, clientId: client, redirectUri, codeVerifier: verifier, resource });
      assert.ok(tokens);
      return tokens;
    };
    const take = (credential: string) => timeline.takeAgentTimeline({ credential, resource });
    /** The key a take gives opens the person's own timeline key, and only with its context. */
    const opens = (given: Awaited<ReturnType<typeof take>>, person: string) => {
      assert.ok(given && given.access === 'entries', JSON.stringify(given));
      const raw = unwrapWithSealKey(given.privateKey, given.wrapped, timelineWrapContext(given.identity, given.keyId));
      assert.ok(raw && raw.equals(pins.get(person)!.raw), 'the wrapped key opens to the timeline key');
      assert.equal(unwrapWithSealKey(given.privateKey, given.wrapped, timelineWrapContext(bob, given.keyId)), null, 'bound to the person');
      return given;
    };
    const rows = async () => identityRows<{ grant_id: string; mode: string }>(`SELECT grant_id::text, mode FROM identity_agent_timeline`);

    // No entries chosen: counts only, and the PIN is never asked.
    const plain = await connect(ann, null);
    assert.deepEqual(await take(plain.access_token), { access: 'counts', reason: 'not-given' });
    assert.equal(asked.length, 0);

    // A wrong PIN, no PIN, no mode, the dashboard away: refused, and nothing changes.
    const refused = (code: string) => (error: unknown) => agents.isAgentRefusal(error) && error.code === code;
    await assert.rejects(connect(ann, { pin: 'wrong', mode: 'always' }), refused('timeline_pin'));
    await assert.rejects(connect(ann, { pin: 'correct horse', mode: 'forever' }), refused('timeline_choice'));
    await assert.rejects(connect(ann, { pin: 'correct horse', mode: 'expires', hours: 5 }), refused('timeline_choice'));
    await assert.rejects(connect(bob, { pin: 'any', mode: 'always' }), refused('timeline_no_pin'));
    dashboardDown = true;
    await assert.rejects(connect(ann, { pin: 'correct horse', mode: 'always' }), refused('timeline_unavailable'));
    dashboardDown = false;
    assert.deepEqual(await rows(), []);
    assert.deepEqual(await take(plain.access_token), { access: 'counts', reason: 'not-given' }, 'the earlier sign-in still has counts');

    // Until revoked: every read, with this sign-in's key; a refresh keeps the key; an older sign-in of the same agent
    // (another key) gets the counts with a hint to ask again.
    const always = await connect(ann, { pin: 'correct horse', mode: 'always' });
    const first = opens(await take(always.access_token), ann);
    assert.equal(first.mode, 'always');
    assert.equal(first.expiresAt, null);
    opens(await take(always.access_token), ann);
    const refreshed = await agents.refreshAgentToken({ refreshToken: always.refresh_token, clientId });
    assert.ok(refreshed);
    assert.equal(opens(await take(refreshed.access_token), ann).keyId, first.keyId, 'a refresh keeps the seal key');
    assert.deepEqual(await take(plain.access_token), { access: 'counts', reason: 'reconnect' });
    // The wrapped key alone (as YouEye ID keeps it) opens nothing without the agent's credential.
    const [stored] = await identityRows<{ wraps: Record<string, string> }>(`SELECT wraps FROM identity_agent_timeline`);
    assert.deepEqual(Object.keys(stored.wraps), [first.keyId]);
    assert.ok(!JSON.stringify(await identityRows(`SELECT * FROM identity_agent_refresh_tokens`)).includes(first.privateKey),
      'no seal key is kept in clear');
    // A spent code or refresh token keeps no sealed private half either (only the seal key's id and public half): only
    // the sign-in's newest refresh token holds it.
    assert.deepEqual(await identityRows(`SELECT 1 FROM identity_agent_codes WHERE used_at IS NOT NULL AND (seal ? 'sealed' OR NOT seal ? 'id')`), []);
    assert.deepEqual(await identityRows(`SELECT 1 FROM identity_agent_refresh_tokens WHERE used_at IS NOT NULL AND (seal ? 'sealed' OR NOT seal ? 'id')`), []);

    // Another agent of the same person, and another person: never this key.
    const cursor = await connect(ann, null, otherId);
    assert.deepEqual(await take(cursor.access_token), { access: 'counts', reason: 'not-given' });
    setPin(bob, 'bobs pin');
    const bobs = await connect(bob, null);
    assert.deepEqual(await take(bobs.access_token), { access: 'counts', reason: 'not-given' });
    assert.equal(await take('not-a-credential'), null);
    assert.equal(await timeline.takeAgentTimeline({ credential: always.access_token, resource: 'https://other.example/mcp' }), null);

    // Settings lists it with its mode; Settings' Stop ends it.
    const grantId = first.identity && (await agents.listAgentGrants(ann)).find(grant => grant.clientId === clientId)!.id;
    const listed = (await agents.listAgentGrants(ann)).find(grant => grant.id === grantId)!;
    assert.deepEqual(listed.timeline, { mode: 'always', expiresAt: null });
    assert.equal(listed.timelineReady, true);
    assert.equal(await timeline.stopAgentTimeline(bob, grantId), false, 'only its person stops it');
    assert.equal(await timeline.stopAgentTimeline(ann, grantId), true);
    assert.deepEqual(await take(refreshed.access_token), { access: 'counts', reason: 'not-given' });

    // Settings' Allow: wraps to every live sign-in of the agent at once; a wrong PIN changes nothing.
    await assert.rejects(timeline.allowAgentTimeline(ann, grantId, { pin: 'nope', mode: 'always' }), refused('timeline_pin'));
    await assert.rejects(timeline.allowAgentTimeline(bob, grantId, { pin: 'bobs pin', mode: 'always' }), refused('not_found'));
    const second = await agents.exchangeAgentCode({
      code: await agents.allowAgent({ userId: ann, clientId, scopes, redirectUri, resource, codeChallenge: challenge }),
      clientId, redirectUri, codeVerifier: verifier, resource,
    });
    assert.ok(second);
    const allowed = await timeline.allowAgentTimeline(ann, grantId, { pin: 'correct horse', mode: 'expires', hours: '24' });
    assert.equal(allowed.mode, 'expires');
    assert.ok(allowed.expiresAt && Math.abs(Date.parse(allowed.expiresAt) - Date.now() - 24 * 3600e3) < 60e3);
    opens(await take(second.access_token), ann);
    opens(await take(refreshed.access_token), ann);

    // Expired: counts, and the row goes.
    await database.command(`UPDATE identity_agent_timeline SET expires_at = now() - interval '1 second'`);
    assert.deepEqual(await take(second.access_token), { access: 'counts', reason: 'not-given' });
    assert.deepEqual(await rows(), []);
    assert.equal((await agents.listAgentGrants(ann)).find(grant => grant.id === grantId)!.timeline, null);

    // One-time: one call wins, even when several arrive together; then counts.
    await timeline.allowAgentTimeline(ann, grantId, { pin: 'correct horse', mode: 'once' });
    const together = await Promise.all(Array.from({ length: 6 }, () => take(second.access_token)));
    assert.equal(together.filter(given => given?.access === 'entries').length, 1, JSON.stringify(together));
    opens(together.find(given => given?.access === 'entries')!, ann);
    assert.deepEqual(await take(second.access_token), { access: 'counts', reason: 'not-given' });
    // A one-time read not used within a day ends unused.
    await connect(ann, { pin: 'correct horse', mode: 'once' });
    const [once] = await identityRows<{ hours: number }>(`SELECT round(extract(epoch FROM expires_at - now()) / 3600)::int AS hours FROM identity_agent_timeline`);
    assert.equal(once.hours, 24);

    // A new PIN: the old key opens nothing (the dashboard says so at the read; youeye-api forgets it), and Settings'
    // list drops it at once (the epoch changed).
    const sure = await connect(ann, { pin: 'correct horse', mode: 'always' });
    const before = opens(await take(sure.access_token), ann);
    assert.equal(await timeline.forgetAgentTimeline({ credential: sure.access_token, resource, wrapped: 'something else' }), false,
      'only the key it was given');
    setPin(ann, 'battery staple');
    assert.equal((await agents.listAgentGrants(ann)).find(grant => grant.id === grantId)!.timeline, null);
    assert.deepEqual(await rows(), []);
    assert.equal(await timeline.forgetAgentTimeline({ credential: sure.access_token, resource, wrapped: before.wrapped }), false);
    // …and the read-time path, when Settings was not opened in between.
    const again = await connect(ann, { pin: 'battery staple', mode: 'always' });
    const fresh = opens(await take(again.access_token), ann);
    assert.equal(await timeline.forgetAgentTimeline({ credential: again.access_token, resource, wrapped: fresh.wrapped }), true);
    assert.deepEqual(await take(again.access_token), { access: 'counts', reason: 'not-given' });

    // Unticking the timeline in Settings ends it; so does Remove; Allow then refuses.
    await connect(ann, { pin: 'battery staple', mode: 'always' });
    assert.equal((await rows()).length, 1);
    assert.equal((await agents.updateAgentGrant(ann, grantId, { scopes: ['apps:read'] }))!.timeline, null);
    assert.deepEqual(await rows(), []);
    await assert.rejects(timeline.allowAgentTimeline(ann, grantId, { pin: 'battery staple', mode: 'always' }), refused('timeline_scope'));
    await agents.updateAgentGrant(ann, grantId, { scopes });
    const last = await connect(ann, { pin: 'battery staple', mode: 'always' });
    opens(await take(last.access_token), ann);
    assert.equal(await agents.revokeAgentGrant(ann, grantId), true);
    assert.deepEqual(await rows(), []);
    assert.equal(await take(last.access_token), null);

    // An agent signed in before seal keys: Settings says to reconnect; its next refresh gives it one.
    const old = await connect(ann, null, otherId);
    const oldGrant = (await agents.listAgentGrants(ann)).find(grant => grant.clientId === otherId)!.id;
    await database.command(`UPDATE identity_agent_refresh_tokens SET seal = NULL WHERE grant_id = '${oldGrant}'`);
    assert.equal((await agents.listAgentGrants(ann)).find(grant => grant.id === oldGrant)!.timelineReady, false);
    await assert.rejects(timeline.allowAgentTimeline(ann, oldGrant, { pin: 'battery staple', mode: 'always' }), refused('timeline_reconnect'));
    const renewed = await agents.refreshAgentToken({ refreshToken: old.refresh_token, clientId: otherId });
    assert.ok(renewed);
    await timeline.allowAgentTimeline(ann, oldGrant, { pin: 'battery staple', mode: 'always' });
    opens(await take(renewed.access_token), ann);

    // A stolen refresh token used twice burns its sign-in, and the timeline key wrapped to it goes; the agent's other
    // sign-ins keep theirs.
    const another = await connect(ann, null, otherId);
    await timeline.allowAgentTimeline(ann, oldGrant, { pin: 'battery staple', mode: 'always' });
    const anotherKey = opens(await take(another.access_token), ann).keyId;
    const renewedKey = opens(await take(renewed.access_token), ann).keyId;
    assert.ok(await agents.refreshAgentToken({ refreshToken: another.refresh_token, clientId: otherId }));
    assert.equal(await agents.refreshAgentToken({ refreshToken: another.refresh_token, clientId: otherId }), null);
    const [afterBurn] = await identityRows<{ wraps: Record<string, string> }>(`SELECT wraps FROM identity_agent_timeline WHERE grant_id = '${oldGrant}'`);
    assert.deepEqual(Object.keys(afterBurn.wraps), [renewedKey], 'the burned sign-in loses its wrapped key');
    assert.notEqual(anotherKey, renewedKey);
    assert.deepEqual(await identityRows(`SELECT 1 FROM identity_agent_refresh_tokens WHERE revoked_at IS NOT NULL AND seal IS NOT NULL`), []);
    opens(await take(renewed.access_token), ann);
    // A replay that runs before the rotation wrote the newest token finds the seal key's id on the used one.
    const racing = await connect(ann, null, otherId);
    await timeline.allowAgentTimeline(ann, oldGrant, { pin: 'battery staple', mode: 'always' });
    const racingKey = opens(await take(racing.access_token), ann).keyId;
    assert.ok(await agents.refreshAgentToken({ refreshToken: racing.refresh_token, clientId: otherId }));
    await database.command(`DELETE FROM identity_agent_refresh_tokens WHERE grant_id = '${oldGrant}' AND used_at IS NULL
      AND seal ->> 'id' = '${racingKey}'`);
    // (Without the code's copy, as for a sign-in that got its seal key at a refresh: the used token alone names it.)
    await database.command(`UPDATE identity_agent_codes SET seal = NULL WHERE seal ->> 'id' = '${racingKey}'`);
    assert.equal(await agents.refreshAgentToken({ refreshToken: racing.refresh_token, clientId: otherId }), null);
    const [afterRace] = await identityRows<{ wraps: Record<string, string> }>(`SELECT wraps FROM identity_agent_timeline WHERE grant_id = '${oldGrant}'`);
    assert.ok(!Object.hasOwn(afterRace.wraps, racingKey), 'the raced burn takes the wrapped key too');
    opens(await take(renewed.access_token), ann);

    // An agent signed in from many places: Allow wraps to its 20 newest sign-ins.
    const many = [];
    for (let i = 0; i < 21; i++) many.push(await connect(ann, null, otherId));
    await timeline.allowAgentTimeline(ann, oldGrant, { pin: 'battery staple', mode: 'always' });
    const [wide] = await identityRows<{ wraps: Record<string, string> }>(`SELECT wraps FROM identity_agent_timeline WHERE grant_id = '${oldGrant}'`);
    assert.equal(Object.keys(wide.wraps).length, 20);
    opens(await take(many[20].access_token), ann);
    assert.deepEqual(await take(many[0].access_token), { access: 'counts', reason: 'reconnect' });
    assert.deepEqual(await take(renewed.access_token), { access: 'counts', reason: 'reconnect' }, 'the oldest sign-in is left out');

    // A personal key: its own seal key, opened with the key.
    const made = await agents.createPersonalKey(ann, { name: 'Script', scopes: ['timeline:read'], days: null });
    assert.deepEqual(await take(made.key), { access: 'counts', reason: 'not-given' });
    await timeline.allowAgentTimeline(ann, made.grant.id, { pin: 'battery staple', mode: 'always' });
    opens(await take(made.key), ann);
    const oldKey = await agents.createPersonalKey(ann, { name: 'Old', scopes: ['timeline:read'], days: null });
    await database.command(`UPDATE identity_agent_grants SET seal = NULL WHERE id = '${oldKey.grant.id}'`);
    await assert.rejects(timeline.allowAgentTimeline(ann, oldKey.grant.id, { pin: 'battery staple', mode: 'always' }), refused('timeline_reconnect'));
    // …and its reads say so (a new key), not that the person has yet to allow it.
    assert.deepEqual(await take(oldKey.key), { access: 'counts', reason: 'reconnect' });
    // A key that lost timeline:read another way (an older YouEye ID, say): its next read takes the row away.
    const dropped = await agents.createPersonalKey(ann, { name: 'Dropped', scopes: ['timeline:read'], days: null });
    await timeline.allowAgentTimeline(ann, dropped.grant.id, { pin: 'battery staple', mode: 'always' });
    await database.command(`UPDATE identity_agent_grants SET scopes = '["apps:read"]'::jsonb WHERE id = '${dropped.grant.id}'`);
    assert.deepEqual(await take(dropped.key), { access: 'counts', reason: 'scope' });
    assert.ok(!(await rows()).some(row => row.grant_id === dropped.grant.id));
    // …and the prune takes one nobody reads (checked with the prune below).
    const unread = await agents.createPersonalKey(ann, { name: 'Unread', scopes: ['timeline:read'], days: null });
    await timeline.allowAgentTimeline(ann, unread.grant.id, { pin: 'battery staple', mode: 'always' });
    await database.command(`UPDATE identity_agent_grants SET scopes = '["apps:read"]'::jsonb WHERE id = '${unread.grant.id}'`);

    // Every read in the activity: which entries (id, part, when added), never more than 50, nothing malformed.
    const entryA = randomUUID();
    const line = await agents.recordAgentActivity({ grantId: oldGrant, activity: { tool: 'list_my_timeline', outcome: 'ok', action: 'read',
      detail: 'read 2 timeline entries', entries: [
        { id: entryA, part: 'history', added: '2026-12-01T10:00:00.000Z' },
        { id: 'not-an-id', part: 'history' }, { id: randomUUID(), part: 'secret' }, { id: randomUUID(), part: 'future' },
      ] } });
    assert.ok(line);
    const [read] = await agents.agentActivity(ann, oldGrant);
    assert.equal(read.detail, 'read 2 timeline entries');
    assert.equal(read.entries?.length, 2);
    assert.deepEqual(read.entries?.[0], { id: entryA, part: 'history', added: '2026-12-01T10:00:00.000Z' });
    assert.equal(read.entries?.[1].added, null);
    await agents.recordAgentActivity({ grantId: oldGrant, activity: { tool: 'list_my_timeline', outcome: 'ok',
      entries: Array.from({ length: 80 }, () => ({ id: randomUUID(), part: 'imported' })) } });
    assert.equal((await agents.agentActivity(ann, oldGrant))[0].entries?.length, 50);
    await agents.recordAgentActivity({ grantId: oldGrant, activity: { tool: 'whoami', outcome: 'ok' } });
    assert.equal((await agents.agentActivity(ann, oldGrant))[0].entries, null);

    // A read is never out of reach: calls after it push it down, and older lines are read a page at a time.
    const busy = await agents.createPersonalKey(ann, { name: 'Busy', scopes: ['timeline:read'], days: null });
    await agents.recordAgentActivity({ grantId: busy.grant.id, activity: { tool: 'list_my_timeline', outcome: 'ok',
      entries: [{ id: entryA, part: 'history', added: '2026-12-01T10:00:00.000Z' }] } });
    // All in one statement: the same time to the microsecond, as calls made at once may have.
    await database.command(`INSERT INTO identity_agent_activity (grant_id, user_id, tool, outcome, created_at)
      SELECT '${busy.grant.id}', '${ann}', 'list_my_apps', 'ok', now() FROM generate_series(1, 129)`);
    const seen: string[] = [];
    let oldest: string | undefined;
    for (let page = 0; page < 10; page++) {
      const lines = await agents.agentActivity(ann, busy.grant.id, 20, oldest);
      assert.ok(lines.length <= 20);
      if (!lines.length) break;
      seen.push(...lines.map(shown => shown.id));
      oldest = lines.at(-1)!.id;
      if (lines.at(-1)!.entries) assert.equal(lines.at(-1)!.entries![0].id, entryA);
    }
    assert.equal(seen.length, 130, 'every line once');
    assert.equal(new Set(seen).size, 130);
    // Only the person's own, by their grant and their line: another person, another grant, no such line.
    assert.deepEqual(await agents.agentActivity(bob, busy.grant.id, 20, seen[0]), []);
    assert.deepEqual(await agents.agentActivity(ann, oldGrant, 20, seen[0]), []);
    assert.deepEqual(await agents.agentActivity(ann, busy.grant.id, 20, randomUUID()), []);
    assert.deepEqual(await agents.agentActivity(ann, busy.grant.id, 20, "' OR true --"), []);

    // The daily prune takes what ended and what an older YouEye ID left behind for a removed grant or scope.
    await database.command(`UPDATE identity_agent_grants SET revoked_at = now() WHERE id = '${made.grant.id}'`);
    await database.command(`WITH ${AGENT_PRUNE_CTES} SELECT 1`);
    assert.deepEqual((await rows()).map(row => row.grant_id), [oldGrant]);
  } finally {
    dashboard.setDashboardTimelineTransport(undefined);
    await database.command(`DROP SCHEMA IF EXISTS ${schema} CASCADE;`).catch(() => undefined);
    await database.close();
    delete state[key];
    for (const [name, value] of [['IDENTITY_SERVICE', env.service], ['IDENTITY_STANDALONE', env.standalone]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
