/**
 * AI agents and personal keys in YouEye ID (lib/identity/agents.ts): the real SQL on a real PostgreSQL. An agent
 * registers, the person allows it, it exchanges the code with PKCE, youeye-api's check accepts its token for this
 * box's /mcp only, a refresh rotates and a reused one burns its family, a narrowed or widened scope holds at once, and Remove
 * refuses the next call. A personal key works the same way and stops when removed or expired.
 *
 * The database test runs when YOUEYE_IDENTITY_TEST_DB_URL names a dedicated, throwaway database
 * (`youeye_identity_test_*`; a `host` query names a socket folder): it works in a schema of its own and drops it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createPlatformDatabase } from '../src/lib/postgres/platform-transport';

const databaseURL = process.env.YOUEYE_IDENTITY_TEST_DB_URL;

test('agents and personal keys: consent, tokens, the check, rotation and removal', { skip: !databaseURL }, async () => {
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
  try {
    await database.command(`CREATE SCHEMA ${schema}; SET search_path = ${schema}, pg_catalog;`);
    const { settingsService } = await import('../src/lib/settings');
    settingsService.getRaw = async () => ({ site_name: 'Home', domain: 'home.example', subdomains: { identity: 'id' }, setup_completed: true });
    const { applyIdentitySchema, identityRows } = await import('../src/lib/identity/store');
    const agents = await import('../src/lib/identity/agents');
    const { AGENT_PRUNE_CTES } = await import('../src/lib/identity/agents-schema');
    await applyIdentitySchema();

    const ann = randomUUID();
    const bob = randomUUID();
    await database.command(`
      INSERT INTO identity_users (id, username, password_hash, first_name, is_admin) VALUES
        ('${ann}', 'ann', 'x', 'Ann', false), ('${bob}', 'bob', 'x', 'Bob', false);`);
    const resource = 'https://home.example/mcp';
    assert.deepEqual(await agents.agentSite(), { resource, issuer: 'https://id.home.example', host: 'home.example', name: 'Home' });
    // The box's name goes out as one clean line; settings that can't be read leave it empty, not the address.
    const raw = settingsService.getRaw;
    settingsService.getRaw = async () => ({ ...await raw(), site_name: ' Ann\u202e\n  & Bob ' });
    assert.equal((await agents.agentSite()).name, 'Ann & Bob');
    settingsService.getRaw = raw;

    // Registration: only this computer's addresses or an app's own scheme.
    await assert.rejects(agents.registerAgentClient({ redirect_uris: ['https://evil.example/cb'] }), /this computer/);
    await assert.rejects(agents.registerAgentClient({ redirect_uris: ['microsoft-edge:https://evil.example/cb'] }), /this computer/);
    // A web address beside a loopback one (VS Code sends both): the loopback one is registered, the other dropped.
    const both = await agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1:33418', 'https://vscode.dev/redirect'] });
    assert.deepEqual(both.redirect_uris, ['http://127.0.0.1:33418']);
    await assert.rejects(agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1/cb'], token_endpoint_auth_method: 'client_secret_basic' }));
    const registered = await agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1:33418/callback'], client_name: 'Claude Code' });
    const clientId = String(registered.client_id);
    assert.match(clientId, /^youeye-agent-/);
    assert.equal(registered.token_endpoint_auth_method, 'none');
    // Registrations an hour count per address: one computer cannot keep every other from registering.
    for (let n = 0; n < agents.AGENT_REGISTRATIONS_PER_ADDRESS_PER_HOUR; n++) {
      await agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1/cb'] }, '192.0.2.7');
    }
    await assert.rejects(agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1/cb'] }, '192.0.2.7'),
      (error: unknown) => agents.isAgentRefusal(error) && error.code === 'temporarily_unavailable');
    assert.ok(await agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1/cb'] }, '192.0.2.8'), 'another address still registers');
    // One computer's many IPv6 addresses count as one, and registrations sent at once are counted one after another.
    const v6 = await Promise.allSettled(Array.from({ length: agents.AGENT_REGISTRATIONS_PER_ADDRESS_PER_HOUR + 5 }, (_, n) =>
      agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1/cb'] }, `2001:db8:5:6::${n + 1}`)));
    assert.equal(v6.filter(result => result.status === 'fulfilled').length, agents.AGENT_REGISTRATIONS_PER_ADDRESS_PER_HOUR);

    // Consent: the person allows it; box:manage is never granted to a person who is no admin.
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const redirectUri = 'http://127.0.0.1:50123/callback';
    const allow = (userId: string, scopes: string[]) => agents.allowAgent({ userId, clientId, scopes, redirectUri, resource, codeChallenge: challenge });
    await assert.rejects(agents.allowAgent({ userId: ann, clientId, scopes: [], redirectUri, resource: 'https://other.example/mcp', codeChallenge: challenge }),
      (error: unknown) => agents.isAgentRefusal(error) && error.code === 'invalid_target');
    const code = await allow(ann, ['apps:read', 'notifications:read', 'box:manage']);
    const signedInAt = async () => (await agents.listAgentGrants(ann))[0].signedInAt;
    assert.equal(await signedInAt(), null, 'allowed, but the answer has not reached the agent');

    // The code: once, with the right verifier and return address.
    const exchange = (input: Partial<{ code: string; redirectUri: string; codeVerifier: string }>) =>
      agents.exchangeAgentCode({ code, clientId, redirectUri, codeVerifier: verifier, resource, ...input });
    assert.equal(await exchange({ codeVerifier: randomBytes(32).toString('base64url') }), null, 'a wrong verifier');
    assert.equal(await signedInAt(), null, 'a refused exchange is no sign-in');
    const otherCode = await allow(ann, ['apps:read', 'notifications:read']);
    assert.equal(await exchange({ code: otherCode, redirectUri: 'http://127.0.0.1:50123/other' }), null, 'another return address');
    const thirdCode = await allow(ann, ['apps:read', 'notifications:read']);
    const tokens = await exchange({ code: thirdCode });
    assert.ok(tokens);
    assert.equal(tokens.scope, 'apps:read notifications:read');
    const firstSignIn = await signedInAt();
    assert.ok(firstSignIn, 'signed in');
    // A code presented again: refused, and the tokens its first use gave end (RFC 6749 4.1.2).
    const replayCode = await allow(ann, ['apps:read', 'notifications:read']);
    const replayFirst = await exchange({ code: replayCode });
    assert.ok(Date.parse((await signedInAt())!) > Date.parse(firstSignIn), 'allowed and signed in again: a later time');
    assert.ok(replayFirst && await agents.checkAgentCredential({ credential: replayFirst.access_token, resource }));
    // The code alone (a wrong verifier or another return address) is refused and ends nothing.
    assert.equal(await exchange({ code: replayCode, codeVerifier: randomBytes(32).toString('base64url') }), null);
    assert.equal(await exchange({ code: replayCode, redirectUri: 'http://127.0.0.1:50123/other' }), null);
    assert.ok(await agents.checkAgentCredential({ credential: replayFirst.access_token, resource }), 'the code alone ends nothing');
    assert.equal(await exchange({ code: replayCode }), null, 'a code works once');
    assert.equal(await agents.checkAgentCredential({ credential: replayFirst.access_token, resource }), null, 'its access token ends');
    assert.equal(await agents.refreshAgentToken({ refreshToken: replayFirst.refresh_token, clientId }), null, 'and its refresh token');
    assert.equal(await exchange({ code: replayCode }), null, 'a third time too');
    assert.ok(await agents.checkAgentCredential({ credential: tokens.access_token, resource }), 'the other sign-in goes on');
    assert.equal((await agents.listAgentGrants(ann)).length, 1, 'allowing again keeps one grant per agent');
    assert.deepEqual((await agents.listAgentGrants(ann))[0].scopes, ['apps:read', 'notifications:read'],
      'box:manage asked for by a person who is no admin is not in the grant');

    // youeye-api's check: this box's /mcp only.
    const caller = await agents.checkAgentCredential({ credential: tokens.access_token, resource });
    assert.ok(caller);
    assert.equal(caller.subject, ann);
    assert.equal(caller.kind, 'agent');
    assert.equal(caller.clientName, 'Claude Code');
    assert.deepEqual(caller.scopes, ['apps:read', 'notifications:read']);
    assert.equal(await agents.checkAgentCredential({ credential: tokens.access_token, resource: 'https://other.example/mcp' }), null);
    assert.equal(await agents.checkAgentCredential({ credential: tokens.access_token.slice(0, -2) + 'xx', resource }), null);
    assert.ok(await agents.recordAgentActivity({ grantId: caller.grantId, activity: { tool: 'list_my_apps', outcome: 'ok' } }));
    await assert.rejects(agents.recordAgentActivity({ grantId: caller.grantId, activity: { tool: 'x', outcome: 'maybe' } }));
    assert.deepEqual((await agents.agentActivity(ann, caller.grantId)).map(line => line.tool), ['list_my_apps']);
    assert.deepEqual(await agents.agentActivity(bob, caller.grantId), [], 'another person does not see it');
    assert.equal((await agents.allAgentActivity({})).length, 1);
    assert.ok((await agents.listAgentGrants(ann))[0].lastUsedAt, 'the check notes its last use');
    // Noted at most once a minute, but its first call after a sign-in always (Settings then knows it sees the box).
    await database.command(`UPDATE identity_agent_grants SET last_used_at = (SELECT max(used_at) FROM identity_agent_codes) - interval '5 seconds'`);
    assert.ok(await agents.checkAgentCredential({ credential: tokens.access_token, resource }));
    const [used] = await agents.listAgentGrants(ann);
    assert.ok(Date.parse(used.lastUsedAt!) > Date.parse(used.signedInAt!), 'the first call after the sign-in');
    await agents.checkAgentCredential({ credential: tokens.access_token, resource });
    assert.deepEqual((await agents.listAgentGrants(ann))[0].lastUsedAt, used.lastUsedAt, 'the next within the minute');

    // A narrowed scope holds from the next call, and from the next refresh.
    assert.equal(await agents.updateAgentGrant(bob, caller.grantId, { scopes: [] }), null, 'only its person changes it');
    await assert.rejects(agents.updateAgentGrant(ann, caller.grantId, { scopes: ['box:manage'] }));
    // A scope the grant holds that the person can no longer give (an admin's, after they stopped being one): Save
    // keeps it while it stays ticked, takes it away when it is not, and never adds it again.
    await database.command(`UPDATE identity_agent_grants SET scopes = '["apps:read","notifications:read","box:manage"]' WHERE id = '${caller.grantId}'`);
    assert.deepEqual((await agents.updateAgentGrant(ann, caller.grantId, { scopes: ['apps:read', 'box:manage'] }))?.scopes, ['apps:read', 'box:manage']);
    // Two Saves at once, one taking it away: it does not come back.
    await Promise.allSettled([
      agents.updateAgentGrant(ann, caller.grantId, { scopes: ['apps:read'] }),
      agents.updateAgentGrant(ann, caller.grantId, { scopes: ['apps:read', 'box:manage'] }),
    ]);
    const afterBoth = (await agents.listAgentGrants(ann))[0].scopes;
    assert.ok(afterBoth.includes('box:manage') ? afterBoth.length === 2 : afterBoth.length === 1, String(afterBoth));
    assert.deepEqual((await agents.updateAgentGrant(ann, caller.grantId, { scopes: ['apps:read'] }))?.scopes, ['apps:read']);
    await assert.rejects(agents.updateAgentGrant(ann, caller.grantId, { scopes: ['apps:read', 'box:manage'] }),
      (error: unknown) => agents.isAgentRefusal(error) && error.code === 'invalid_scope', 'not added again');
    await assert.rejects(agents.updateAgentGrant(ann, caller.grantId, { scopes: ['apps:read', 'made:up'] }), 'an unknown scope');
    assert.deepEqual((await agents.checkAgentCredential({ credential: tokens.access_token, resource }))?.scopes, ['apps:read']);
    const lastSignIn = await signedInAt();
    const refreshed = await agents.refreshAgentToken({ refreshToken: tokens.refresh_token, clientId, resource });
    assert.ok(refreshed);
    assert.equal(await signedInAt(), lastSignIn, 'neither an edit nor a refresh is a sign-in');
    assert.equal(refreshed.scope, 'apps:read');
    assert.notEqual(refreshed.refresh_token, tokens.refresh_token);

    // A used refresh token again: refused, and its family is burned.
    assert.equal(await agents.refreshAgentToken({ refreshToken: tokens.refresh_token, clientId }), null);
    assert.equal(await agents.refreshAgentToken({ refreshToken: refreshed.refresh_token, clientId }), null, 'the family is burned');
    assert.equal(await agents.checkAgentCredential({ credential: refreshed.access_token, resource }), null,
      'the access tokens the burned family gave end with it');
    // A token of the family written as the burn happened (a stolen copy refreshed at that moment): it cannot refresh,
    // and the family's revoked rows outlive the prune while it could, so its access tokens stay refused.
    const familyRow = await database.command(`SELECT family_id FROM identity_agent_refresh_tokens WHERE revoked_at IS NOT NULL LIMIT 1`);
    const familyId = familyRow.trim().split('\n').pop()!;
    const late = 'late-' + randomUUID();
    await database.command(`INSERT INTO identity_agent_refresh_tokens (token_hash, family_id, grant_id, client_id, resource, scope, expires_at)
      VALUES (encode(sha256(convert_to('${late}', 'UTF8')), 'hex'), '${familyId}', '${caller.grantId}', '${clientId}', '${resource}', 'apps:read', now() + interval '30 days');
      UPDATE identity_agent_refresh_tokens SET revoked_at = now() - interval '2 days' WHERE revoked_at IS NOT NULL;`);
    assert.equal(await agents.refreshAgentToken({ refreshToken: late, clientId }), null, 'a burned family gives no new token');
    await database.command(`WITH ${AGENT_PRUNE_CTES} SELECT 1`);
    assert.match(await database.command(`SELECT count(*) FROM identity_agent_refresh_tokens WHERE family_id = '${familyId}' AND revoked_at IS NOT NULL`), /^[1-9]/m,
      'the prune keeps the burned rows while a token of the family lives');
    // A used token past its end goes with the prune also while its family lives; the family's live token stays.
    const liveFamily = randomUUID();
    await database.command(`INSERT INTO identity_agent_refresh_tokens (token_hash, family_id, grant_id, client_id, resource, scope, expires_at, used_at)
      VALUES ('old-used-${liveFamily}', '${liveFamily}', '${caller.grantId}', '${clientId}', '${resource}', 'apps:read', now() - interval '2 days', now() - interval '20 days'),
        ('live-${liveFamily}', '${liveFamily}', '${caller.grantId}', '${clientId}', '${resource}', 'apps:read', now() + interval '20 days', NULL);`);
    await database.command(`WITH ${AGENT_PRUNE_CTES} SELECT 1`);
    assert.match(await database.command(`SELECT string_agg(token_hash, ',' ORDER BY token_hash) FROM identity_agent_refresh_tokens WHERE family_id = '${liveFamily}'`),
      new RegExp(`^live-${liveFamily}$`, 'm'), 'only the live token stays');
    const fresh = await agents.exchangeAgentCode({ code: await allow(ann, ['apps:read']), clientId, redirectUri, codeVerifier: verifier });
    assert.ok(fresh && await agents.checkAgentCredential({ credential: fresh.access_token, resource }), 'the grant itself stays');

    // Remove: the next call is refused, and so is a new sign-in with what it had.
    assert.equal(await agents.revokeAgentGrant(bob, caller.grantId), false);
    assert.equal(await agents.revokeAgentGrant(ann, caller.grantId), true);
    assert.equal(await agents.checkAgentCredential({ credential: fresh.access_token, resource }), null, 'a removed agent is refused at once');
    assert.equal(await agents.exchangeAgentCode({ code: otherCode, clientId, redirectUri, codeVerifier: verifier }), null);
    assert.deepEqual(await agents.listAgentGrants(ann), []);
    // Allowed again later: a new grant.
    const again = await agents.exchangeAgentCode({ code: await allow(ann, ['apps:read']), clientId, redirectUri, codeVerifier: verifier });
    assert.ok(again && await agents.checkAgentCredential({ credential: again.access_token, resource }));
    // A scope ticked on in Settings reaches the agent: its next call at once, and every token from the next refresh.
    const againGrant = (await agents.listAgentGrants(ann))[0].id;
    assert.deepEqual((await agents.updateAgentGrant(ann, againGrant, { scopes: ['apps:read', 'notifications:read'] }))?.scopes, ['apps:read', 'notifications:read']);
    assert.deepEqual((await agents.checkAgentCredential({ credential: again.access_token, resource }))?.scopes, ['apps:read', 'notifications:read'],
      'a widened scope holds from the next call');
    const widened = await agents.refreshAgentToken({ refreshToken: again.refresh_token, clientId, resource });
    assert.equal(widened?.scope, 'apps:read notifications:read', 'and the next refresh carries it');
    assert.deepEqual((await agents.updateAgentGrant(ann, againGrant, { scopes: ['notifications:read'] }))?.scopes, ['notifications:read']);
    assert.deepEqual((await agents.checkAgentCredential({ credential: widened!.access_token, resource }))?.scopes, ['notifications:read'],
      'narrowed again: the token\'s own scope does not keep apps:read');
    // An admin's scope the grant still holds after its person stopped being an admin: not in a new token's scope.
    await database.command(`UPDATE identity_agent_grants SET scopes = '["notifications:read","box:manage"]' WHERE id = '${againGrant}'`);
    const unadmin = await agents.refreshAgentToken({ refreshToken: widened!.refresh_token, clientId, resource });
    assert.equal(unadmin?.scope, 'notifications:read');
    await database.command(`UPDATE identity_agent_grants SET scopes = '["notifications:read"]' WHERE id = '${againGrant}'`);

    // An admin's agent with Manage the box: the check and agents.grantHolds (a waiting request's Allow) hold it only while
    // its person is an admin and the grant lives.
    const cy = randomUUID();
    await database.command(`INSERT INTO identity_users (id, username, password_hash, first_name, is_admin) VALUES ('${cy}', 'cy', 'x', 'Cy', true);`);
    const adminTokens = await exchange({ code: await allow(cy, ['apps:read', 'box:manage']) });
    assert.equal(adminTokens?.scope, 'apps:read box:manage');
    const checkAdmin = () => agents.checkAgentCredential({ credential: adminTokens!.access_token, resource });
    const adminCaller = await checkAdmin();
    assert.equal(adminCaller?.admin, true);
    assert.deepEqual(adminCaller?.scopes, ['apps:read', 'box:manage']);
    const holds = () => agents.agentGrantHolds({ grantId: adminCaller!.grantId, userId: cy, scope: 'box:manage' });
    assert.deepEqual(await holds(), { clientName: 'Claude Code' });
    assert.equal(await agents.agentGrantHolds({ grantId: adminCaller!.grantId, userId: ann, scope: 'box:manage' }), null, 'another person');
    assert.equal(await agents.agentGrantHolds({ grantId: 'nonsense', userId: cy, scope: 'box:manage' }), null);
    await database.command(`UPDATE identity_users SET is_admin = false WHERE id = '${cy}'`);
    assert.equal(await holds(), null, 'no longer an admin');
    assert.deepEqual((await checkAdmin())?.scopes, ['apps:read']);
    assert.equal((await checkAdmin())?.admin, false);
    await database.command(`UPDATE identity_users SET is_admin = true WHERE id = '${cy}'`);
    assert.ok(await holds(), 'an admin again');
    await database.command(`UPDATE identity_agent_grants SET expires_at = now() - interval '1 second' WHERE id = '${adminCaller!.grantId}'`);
    assert.equal(await holds(), null, 'an expired grant');
    assert.equal(await checkAdmin(), null, 'an expired grant\'s token');
    // An admin's personal key never holds Manage the box.
    await assert.rejects(agents.createPersonalKey(cy, { name: 'x', scopes: ['box:manage'], days: 30 }), { code: 'invalid_scope' });
    const cyKey = await agents.createPersonalKey(cy, { name: 'Script', scopes: ['apps:read'], days: 30 });
    await assert.rejects(agents.updateAgentGrant(cy, cyKey.grant.id, { scopes: ['apps:read', 'box:manage'] }), { code: 'invalid_scope' });
    assert.deepEqual((await agents.checkAgentCredential({ credential: cyKey.key, resource }))?.scopes, ['apps:read']);
    assert.equal(await agents.revokeAgentGrant(cy, cyKey.grant.id), true);

    // Personal keys.
    await assert.rejects(agents.createPersonalKey(ann, { name: 'x', scopes: ['box:manage'], days: 30 }));
    await assert.rejects(agents.createPersonalKey(ann, { name: 'x', scopes: [], days: 7 }));
    const made = await agents.createPersonalKey(ann, { name: 'Backup script', scopes: ['notifications:read'], days: 30 });
    assert.match(made.key, /^yek_/);
    assert.equal(made.grant.keyHint, made.key.slice(-4));
    const [{ stored }] = await identityRows<{ stored: number }>(
      `SELECT count(*)::int AS stored FROM identity_agent_grants WHERE key_hash = '${made.key}' OR key_hint = '${made.key}'`);
    assert.equal(stored, 0, 'the key itself is not kept');
    const keyCaller = await agents.checkAgentCredential({ credential: made.key, resource });
    assert.equal(keyCaller?.kind, 'key');
    assert.deepEqual(keyCaller?.scopes, ['notifications:read']);
    assert.ok(keyCaller?.expiresAt);
    assert.equal(await agents.checkAgentCredential({ credential: made.key + 'x', resource }), null);
    await database.command(`UPDATE identity_agent_grants SET expires_at = now() - interval '1 second' WHERE id = '${made.grant.id}'`);
    assert.equal(await agents.checkAgentCredential({ credential: made.key, resource }), null, 'an expired key');
    const forever = await agents.createPersonalKey(ann, { name: 'Forever', scopes: ['apps:read'], days: null });
    assert.equal(forever.grant.expiresAt, null);
    assert.ok(await agents.checkAgentCredential({ credential: forever.key, resource }));
    // A person who is turned off: nothing of theirs works.
    await database.command(`UPDATE identity_users SET is_active = false WHERE id = '${ann}'`);
    assert.equal(await agents.checkAgentCredential({ credential: forever.key, resource }), null);
    await database.command(`UPDATE identity_users SET is_active = true WHERE id = '${ann}'`);
    assert.equal(await agents.revokeAgentGrant(ann, forever.grant.id), true);
    assert.equal(await agents.checkAgentCredential({ credential: forever.key, resource }), null, 'a removed key');
  } finally {
    await database.command(`DROP SCHEMA IF EXISTS ${schema} CASCADE;`).catch(() => undefined);
    await database.close();
    delete state[key];
    for (const [name, value] of [['IDENTITY_SERVICE', env.service], ['IDENTITY_STANDALONE', env.standalone]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
