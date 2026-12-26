/**
 * The apps AI agents use as the person (lib/identity/agent-apps.ts, `agents.apps` in lib/identity/agents.ts): the
 * real SQL on a real PostgreSQL. The Control Panel's catalog replaces the last one, the consent page and Settings offer
 * only apps with tools the person may open, a grant keeps read or change per app (change only where the app offers
 * it), and youeye-api's `agents.apps` answers only the grant's apps the person may open now, with a five-minute
 * YouEye ID token for an app signed in to that way.
 *
 * Runs when YOUEYE_IDENTITY_TEST_DB_URL names a dedicated, throwaway database (`youeye_identity_test_*`; a `host`
 * query names a socket folder), in a schema of its own that it drops.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { decodeJwt } from 'jose';
import { createPlatformDatabase } from '../src/lib/postgres/platform-transport';
import { validAgentAppEntry } from '../src/lib/identity/agent-apps';

const databaseURL = process.env.YOUEYE_IDENTITY_TEST_DB_URL;

const immich = {
  id: 'immich', name: 'Immich', url: 'http://10.76.0.2:2283',
  auth: { id: 'own', scheme: 'header:x-api-key', provision: 'setup' },
  tools: [{ name: 'search_photos', description: 'Find photos.', access: 'read', method: 'POST', path: '/api/search/smart',
    body: { withExif: false }, input: { query: { type: 'string', required: true, in: 'body', description: 'What they show' } } }],
};
const paperless = {
  id: 'paperless-ngx', name: 'Paperless-ngx', url: 'http://10.76.0.34:8000',
  auth: { id: 'own', scheme: 'token', provision: 'setup' },
  tools: [
    { name: 'search_documents', description: 'Search.', access: 'read', method: 'GET', path: '/api/documents/' },
    { name: 'tag_document', description: 'Tag one.', access: 'change', method: 'POST', path: '/api/documents/{id}/tag/',
      input: { id: { type: 'integer', required: true, in: 'path', description: 'Its id' } } },
  ],
};
const notes = {
  id: 'notes', name: 'Notes', url: 'http://10.76.0.66:3000', clientId: 'notes-client',
  auth: { id: 'sso', scheme: 'bearer', provision: 'identity' }, tools: [], mcp: { url: 'http://10.76.0.66:3000/mcp' },
};

test('an app entry the Control Panel sends is checked', () => {
  assert.ok(validAgentAppEntry(immich));
  assert.ok(validAgentAppEntry(notes));
  assert.equal(validAgentAppEntry({ ...immich, url: 'https://immich.example' }), null, 'only an address on its network');
  assert.equal(validAgentAppEntry({ ...immich, url: 'http://immich:2283' }), null, 'never a name');
  assert.equal(validAgentAppEntry({ ...immich, url: 'http://10.76.0.2:2283/api' }), null, 'the app, not a path');
  assert.equal(validAgentAppEntry({ ...notes, clientId: undefined }), null, 'a YouEye ID sign-in needs its client');
  assert.equal(validAgentAppEntry({ ...immich, tools: [] }), null, 'tools or an MCP server');
  assert.equal(validAgentAppEntry({ ...immich, auth: { ...immich.auth, scheme: 'header:x api' } }), null);
  assert.equal(validAgentAppEntry({ ...immich, tools: [immich.tools[0], immich.tools[0]] }), null, 'a name once');
  assert.equal(validAgentAppEntry({ ...immich, tools: [{ ...immich.tools[0], path: 'https://elsewhere.example/' }] }), null);
  assert.equal(validAgentAppEntry({ ...notes, mcp: { url: 'http://10.76.0.66:3000/mcp?x=1' } }), null);
  // PUT, PATCH and DELETE change things: never a read tool.
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    assert.equal(validAgentAppEntry({ ...paperless, tools: [{ ...paperless.tools[0], method }] }), null, method);
    assert.ok(validAgentAppEntry({ ...paperless, tools: [{ ...paperless.tools[0], method, access: 'change' }] }), method);
  }
  // What the manifest schema takes is taken here too.
  assert.ok(validAgentAppEntry({ ...paperless, tools: [{ ...paperless.tools[0], path: `/api/${'a'.repeat(450)}/`, query: { 'filter[tag]': '1', '9': 'x' }, body: { '1.a': 1 } }] }));
  assert.equal(validAgentAppEntry({ ...paperless, tools: [{ ...paperless.tools[0], input: { Query: { type: 'string', in: 'query', description: 'x' } } }] }), null);
});

test('agents use the apps the person ticked and may open now', { skip: !databaseURL }, async () => {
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
    const { applyIdentitySchema } = await import('../src/lib/identity/store');
    const agents = await import('../src/lib/identity/agents');
    const apps = await import('../src/lib/identity/agent-apps');
    await applyIdentitySchema();

    const ann = randomUUID();
    const bob = randomUUID();
    await database.command(`
      INSERT INTO identity_users (id, username, password_hash, first_name, is_admin, groups) VALUES
        ('${ann}', 'ann', 'x', 'Ann', true, '["admin"]'), ('${bob}', 'bob', 'x', 'Bob', false, '[]');
      INSERT INTO identity_appliance_claim (owner_user_id) VALUES ('${ann}') ON CONFLICT (singleton) DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id;
      INSERT INTO identity_clients (client_id, client_secret) VALUES ('notes-client', 'x');
      INSERT INTO admission_policies (app_id, owner_id, state) VALUES
        ('immich', '${ann}', 'ready'), ('paperless-ngx', '${ann}', 'ready'), ('notes', '${ann}', 'ready');
      UPDATE admission_policies SET mode = 'all_users', revision = revision + 1 WHERE app_id = 'paperless-ngx';`);
    // What the projection does once the apps took a change (the policy counts from then on).
    const reconciled = () => database.command(`INSERT INTO admission_outbox (installation_id, revision, acknowledged_revision)
      SELECT installation_id, revision, revision FROM admission_policies
      ON CONFLICT (installation_id) DO UPDATE SET revision = EXCLUDED.revision, acknowledged_revision = EXCLUDED.revision;`);
    await reconciled();
    const resource = 'https://home.example/mcp';

    // The catalog: what the Control Panel sends, an entry that is not one left out.
    assert.equal(await apps.syncAgentApps([immich, paperless, notes, { id: 'broken', name: 'Broken' }]), 3);
    const offered = await apps.offeredAgentApps(ann);
    assert.deepEqual(offered, [
      { id: 'immich', name: 'Immich', change: false },
      { id: 'notes', name: 'Notes', change: true },
      { id: 'paperless-ngx', name: 'Paperless-ngx', change: true },
    ]);
    // Bob may open Paperless-ngx only.
    assert.deepEqual((await apps.offeredAgentApps(bob)).map(app => app.id), ['paperless-ngx']);

    // Ann allows an agent: change where the app offers it, read where it does not, nothing she was not offered.
    const registered = await agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1:33418/callback'], client_name: 'Claude Code' });
    const clientId = String(registered.client_id);
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const code = await agents.allowAgent({
      userId: ann, clientId, scopes: ['apps:read'], redirectUri: 'http://127.0.0.1:33418/callback', resource, codeChallenge: challenge,
      apps: { immich: 'change', 'paperless-ngx': 'change', notes: 'read', jellyfin: 'read', ['__proto__']: 'read' },
    });
    const tokens = await agents.exchangeAgentCode({ code, clientId, redirectUri: 'http://127.0.0.1:33418/callback', codeVerifier: verifier });
    assert.ok(tokens);
    const caller = await agents.checkAgentCredential({ credential: tokens.access_token, resource });
    assert.deepEqual(caller?.apps, { immich: 'read', 'paperless-ngx': 'change', notes: 'read' });

    // youeye-api's question: the grant's apps, with their addresses, sign-in and tools.
    const answer = await agents.agentApps({ credential: tokens.access_token, resource });
    assert.deepEqual(answer?.apps.map(app => [app.id, app.access, app.url]), [
      ['immich', 'read', 'http://10.76.0.2:2283'], ['notes', 'read', 'http://10.76.0.66:3000'], ['paperless-ngx', 'change', 'http://10.76.0.34:8000'],
    ]);
    assert.equal(answer?.apps[0].auth.scheme, 'header:x-api-key');
    assert.equal(answer?.apps[0].tools[0].name, 'search_photos');
    assert.deepEqual(answer?.apps[1].mcp, { url: 'http://10.76.0.66:3000/mcp' });
    assert.ok(answer?.apps.every(app => app.token === undefined), 'no token unless asked');
    // One app, with a YouEye ID token as Ann for its sign-in client, for five minutes.
    const one = await agents.agentApps({ credential: tokens.access_token, resource, app: 'notes', token: true });
    assert.deepEqual(one?.apps.map(app => app.id), ['notes']);
    const claims = decodeJwt(one!.apps[0].token!);
    assert.equal(claims.sub, ann);
    assert.equal(claims.client_id, 'notes-client');
    assert.equal(claims.aud, 'youeye-userinfo');
    assert.ok(claims.exp! - claims.iat! <= 5 * 60 + 1 && claims.exp! - claims.iat! > 0);
    // A key-signed app gets no token, even when asked.
    assert.equal((await agents.agentApps({ credential: tokens.access_token, resource, app: 'immich', token: true }))?.apps[0].token, undefined);
    // Not this box's /mcp, or not a credential: nothing.
    assert.equal(await agents.agentApps({ credential: tokens.access_token, resource: 'https://other.example/mcp' }), null);
    assert.equal(await agents.agentApps({ credential: 'yek_nothing', resource }), null);

    // `others`: the apps Ann may open that the agent was not given, asked for only by a youeye-api that knows of them.
    assert.equal('others' in (await agents.agentApps({ credential: tokens.access_token, resource }))!, false, "without others: today's answer");
    assert.deepEqual((await agents.agentApps({ credential: tokens.access_token, resource, others: true }))?.others, [], 'she gave it every app');
    await agents.updateAgentGrant(ann, caller!.grantId, { apps: { 'paperless-ngx': 'change', notes: 'read' } });
    const told = await agents.agentApps({ credential: tokens.access_token, resource, others: true });
    assert.deepEqual(told?.others, [{ id: 'immich', name: 'Immich' }]);
    assert.deepEqual(told?.apps.map(app => app.id), ['notes', 'paperless-ngx']);
    assert.deepEqual((await agents.agentApps({ credential: tokens.access_token, resource, app: 'immich', others: true }))?.others, [{ id: 'immich', name: 'Immich' }]);
    assert.deepEqual((await agents.agentApps({ credential: tokens.access_token, resource, app: 'notes', others: true }))?.others, [], 'only the app asked about');
    // An app she may not open now is in neither list.
    await database.command(`UPDATE admission_policies SET owner_id = '${bob}', revision = revision + 1 WHERE app_id = 'immich';`);
    await reconciled();
    assert.deepEqual((await agents.agentApps({ credential: tokens.access_token, resource, others: true }))?.others, []);
    await database.command(`UPDATE admission_policies SET owner_id = '${ann}', revision = revision + 1 WHERE app_id = 'immich';`);
    await reconciled();
    // Without apps:read the agent does not learn of the apps she kept back.
    await agents.updateAgentGrant(ann, caller!.grantId, { scopes: [] });
    assert.equal('others' in (await agents.agentApps({ credential: tokens.access_token, resource, others: true }))!, false);
    await agents.updateAgentGrant(ann, caller!.grantId, { scopes: ['apps:read'], apps: { immich: 'read', 'paperless-ngx': 'change', notes: 'read' } });

    // Ann is taken off Immich: refused from the next call, her tick stays.
    await database.command(`UPDATE admission_policies SET owner_id = '${bob}', revision = revision + 1 WHERE app_id = 'immich';`);
    await reconciled();
    assert.deepEqual((await agents.agentApps({ credential: tokens.access_token, resource }))?.apps.map(app => app.id), ['notes', 'paperless-ngx']);
    await database.command(`UPDATE admission_policies SET owner_id = '${ann}', revision = revision + 1 WHERE app_id = 'immich';`);
    await reconciled();

    // An app no longer in the catalog (removed) is not answered; back in it, the tick works again.
    assert.equal(await apps.syncAgentApps([immich, notes]), 2);
    assert.deepEqual((await agents.agentApps({ credential: tokens.access_token, resource }))?.apps.map(app => app.id), ['immich', 'notes']);
    await apps.syncAgentApps([immich, paperless, notes]);
    assert.deepEqual((await agents.agentApps({ credential: tokens.access_token, resource }))?.apps.map(app => app.id), ['immich', 'notes', 'paperless-ngx']);

    // Settings → Details: the apps change at once.
    const grantId = caller!.grantId;
    const updated = await agents.updateAgentGrant(ann, grantId, { apps: { 'paperless-ngx': 'read' } });
    assert.deepEqual(updated?.apps, { 'paperless-ngx': 'read' });
    assert.deepEqual((await agents.agentApps({ credential: tokens.access_token, resource }))?.apps.map(app => [app.id, app.access]), [['paperless-ngx', 'read']]);
    // Saving the scopes alone keeps the apps.
    assert.deepEqual((await agents.updateAgentGrant(ann, grantId, { scopes: [] }))?.apps, { 'paperless-ngx': 'read' });
    await assert.rejects(agents.updateAgentGrant(ann, grantId, { apps: ['immich'] }), /Apps are a list/);

    // An app that is away (an update, removed for a while) is not on the page: a save there keeps its tick.
    await agents.updateAgentGrant(ann, grantId, { apps: { immich: 'read', 'paperless-ngx': 'read' } });
    await apps.syncAgentApps([paperless, notes]);
    assert.deepEqual((await agents.updateAgentGrant(ann, grantId, { apps: { notes: 'read' } }))?.apps, { immich: 'read', notes: 'read' });
    const again = await agents.allowAgent({
      userId: ann, clientId, scopes: ['apps:read'], redirectUri: 'http://127.0.0.1:33418/callback', resource, codeChallenge: challenge,
      apps: { 'paperless-ngx': 'change' },
    });
    assert.ok(again);
    assert.deepEqual((await agents.checkAgentCredential({ credential: tokens.access_token, resource }))?.apps, { immich: 'read', 'paperless-ngx': 'change' });
    await apps.syncAgentApps([immich, paperless, notes]);
    assert.deepEqual((await agents.agentApps({ credential: tokens.access_token, resource }))?.apps.map(app => [app.id, app.access]),
      [['immich', 'read'], ['paperless-ngx', 'change']]);
    // The consent page posts the apps it showed: Immich, back while the page was open, keeps its tick; a page that
    // could not read the apps changes none of them.
    const allowAgain = (apps: Record<string, string>, shownApps: string[]) => agents.allowAgent({
      userId: ann, clientId, scopes: ['apps:read'], redirectUri: 'http://127.0.0.1:33418/callback', resource, codeChallenge: challenge, apps, shownApps,
    });
    await allowAgain({ 'paperless-ngx': 'read' }, ['paperless-ngx', 'notes']);
    assert.deepEqual((await agents.checkAgentCredential({ credential: tokens.access_token, resource }))?.apps, { immich: 'read', 'paperless-ngx': 'read' });
    await allowAgain({}, []);
    assert.deepEqual((await agents.checkAgentCredential({ credential: tokens.access_token, resource }))?.apps, { immich: 'read', 'paperless-ngx': 'read' });
    // Nor can it add an app it did not show.
    await allowAgain({ notes: 'read', 'paperless-ngx': 'read' }, ['paperless-ngx']);
    assert.deepEqual((await agents.checkAgentCredential({ credential: tokens.access_token, resource }))?.apps, { immich: 'read', 'paperless-ngx': 'read' });
    // Settings → Details posts the apps it showed too: Paperless-ngx was away when the page loaded and is back at
    // Save; its tick stays while Immich is added. Nor can a save add an app the page did not show.
    assert.deepEqual((await agents.updateAgentGrant(ann, grantId, { apps: { 'paperless-ngx': 'read' } }))?.apps, { 'paperless-ngx': 'read' });
    assert.deepEqual((await agents.updateAgentGrant(ann, grantId, { apps: { immich: 'read' }, shownApps: ['immich'] }))?.apps,
      { immich: 'read', 'paperless-ngx': 'read' });
    assert.deepEqual((await agents.updateAgentGrant(ann, grantId, { apps: { notes: 'read' }, shownApps: [] }))?.apps,
      { immich: 'read', 'paperless-ngx': 'read' });

    // The consent page itself (app/oauth/agent/authorize), asked as the agents ask: what is ticked when it opens.
    const { GET, POST } = await import('../src/app/oauth/agent/authorize/route');
    const { NextRequest } = await import('next/server');
    const { createIdentityToken, SESSION_COOKIE } = await import('../src/lib/identity/tokens');
    const { getUserById } = await import('../src/lib/identity/store');
    const { setDashboardTimelineTransport } = await import('../src/lib/identity/agent-timeline-dashboard');
    setDashboardTimelineTransport(async action => ({ status: 200, json: action === 'status' ? { pinSet: true, epoch: 'e1' } : { status: 'wrong-pin' } }));
    try {
      const cookie = `${SESSION_COOKIE}=${await createIdentityToken((await getUserById(ann))!)}`;
      const connect = async (name: string) => {
        const id = String((await agents.registerAgentClient({ redirect_uris: ['http://127.0.0.1:33418/callback'], client_name: name })).client_id);
        const address = (scope?: string) => `https://id.home.example/oauth/agent/authorize?${new URLSearchParams({
          response_type: 'code', client_id: id, redirect_uri: 'http://127.0.0.1:33418/callback', state: 's', resource,
          code_challenge: challenge, code_challenge_method: 'S256', ...(scope === undefined ? {} : { scope }),
        })}`;
        return { id, address };
      };
      const ticks = async (response: Response) => {
        const html = await response.text();
        return {
          status: response.status, html,
          ticked: [...html.matchAll(/<input type="checkbox" name="(scope|app|app-change|timeline-entries)" value="([^"]+)" checked \/>/g)].map(match => `${match[1]} ${match[2]}`),
        };
      };
      const open = async (address: string) => ticks(await GET(new NextRequest(address, { headers: { cookie } })));
      const everyApp = ['app immich', 'app notes', 'app paperless-ngx'];

      const cli = await connect('Cursor');
      const everything = await open(cli.address('apps:read notifications:read timeline:read box:manage'));
      assert.equal(everything.status, 200);
      assert.deepEqual(everything.ticked, ['scope apps:read', 'scope notifications:read', ...everyApp], 'every scope asked: no timeline, no box, no changes');
      assert.match(everything.html, /value="box:manage" \/>/, 'offered to Ann, an admin, unticked');
      assert.deepEqual((await open(cli.address())).ticked, ['scope apps:read', 'scope notifications:read', ...everyApp], 'nothing asked');
      assert.deepEqual((await open(cli.address('apps:read'))).ticked, ['scope apps:read', ...everyApp], 'only what it asked for');
      assert.deepEqual((await open(cli.address('timeline:read'))).ticked, everyApp, 'the timeline alone: hers to tick');

      // After a refused PIN: her own ticks, not the opening ones.
      const form = (values: string[][]) => new NextRequest(cli.address('apps:read notifications:read timeline:read'), {
        method: 'POST', headers: { cookie, origin: 'https://id.home.example', 'content-type': 'application/x-www-form-urlencoded', host: 'id.home.example' },
        body: new URLSearchParams(values),
      });
      const refused = await ticks(await POST(form([['decision', 'approve'], ['scope', 'timeline:read'], ['shown-app', 'immich'], ['shown-app', 'notes'],
        ['shown-app', 'paperless-ngx'], ['app', 'notes'], ['app-change', 'notes'], ['timeline-entries', '1'], ['timeline-pin', '0000'], ['timeline-mode', 'once']])));
      assert.equal(refused.status, 400);
      assert.deepEqual(refused.ticked, ['scope timeline:read', 'timeline-entries 1', 'app notes', 'app-change notes']);

      // A repeat: what the grant holds, whatever the agent asks; an app that came later is not ticked by itself.
      await apps.syncAgentApps([immich, paperless]);
      await agents.allowAgent({ userId: ann, clientId: cli.id, scopes: ['timeline:read', 'box:manage'], redirectUri: 'http://127.0.0.1:33418/callback',
        resource, codeChallenge: challenge, apps: { immich: 'read', 'paperless-ngx': 'change' } });
      const grant = (await agents.listAgentGrants(ann)).find(item => item.clientId === cli.id)!;
      assert.deepEqual(grant.scopes, ['timeline:read', 'box:manage']);
      await apps.syncAgentApps([paperless, notes]);
      assert.deepEqual((await open(cli.address('apps:read notifications:read timeline:read box:manage'))).ticked,
        ['scope timeline:read', 'app paperless-ngx', 'app-change paperless-ngx'], 'Immich gone, Notes new, the box asked again');
      await agents.updateAgentGrant(ann, grant.id, { scopes: [], apps: {} });
      assert.deepEqual((await open(cli.address())).ticked, [], 'she took everything away: nothing comes back by itself');

      // The same program signing in anew registers as another agent: what she took away stays unticked, and what she
      // gave beyond reading is not ticked for a name anyone can claim.
      await apps.syncAgentApps([immich, paperless, notes]);
      await agents.updateAgentGrant(ann, grant.id, { scopes: ['apps:read', 'timeline:read', 'box:manage'], apps: { 'paperless-ngx': 'change' } });
      const again = await connect('Cursor');
      const allScopes = 'apps:read notifications:read timeline:read box:manage';
      assert.deepEqual((await open(again.address(allScopes))).ticked, ['scope apps:read', 'app paperless-ngx']);
      assert.deepEqual((await open((await connect('Codex')).address(allScopes))).ticked, ['scope apps:read', 'scope notifications:read', ...everyApp], 'another name');
      // Removed: she starts over with it.
      await agents.revokeAgentGrant(ann, grant.id);
      assert.deepEqual((await open(again.address(allScopes))).ticked, ['scope apps:read', 'scope notifications:read', ...everyApp]);
      await apps.syncAgentApps([immich, paperless, notes]);
    } finally {
      setDashboardTimelineTransport(undefined);
    }

    // Bob's personal key: only what he may open.
    const made = await agents.createPersonalKey(bob, { name: 'Script', scopes: [], days: 30, apps: { immich: 'read', 'paperless-ngx': 'change' } });
    assert.deepEqual(made.grant.apps, { 'paperless-ngx': 'change' });
    assert.deepEqual((await agents.agentApps({ credential: made.key, resource }))?.apps.map(app => app.id), ['paperless-ngx']);
    // Removed: no apps.
    await agents.revokeAgentGrant(bob, made.grant.id);
    assert.equal(await agents.agentApps({ credential: made.key, resource }), null);
  } finally {
    await database.command(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    await database.close();
    delete state[key];
    if (env.service === undefined) delete process.env.IDENTITY_SERVICE; else process.env.IDENTITY_SERVICE = env.service;
    if (env.standalone === undefined) delete process.env.IDENTITY_STANDALONE; else process.env.IDENTITY_STANDALONE = env.standalone;
  }
});
