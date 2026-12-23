// Run: node --import tsx --test tests/identity-public-issuer.spec.ts
// A Market app's client keeps the internal issuer (http://id.youeye:3002/application/o/<id>/) unless its manifest asks
// for the public https one (`sso.public_issuer`): then its discovery, every token's `iss` and every check follow the
// public identity host, however the document is fetched. A token carrying the other kind's issuer is refused. A
// browser-side client reads the document with CORS for its own redirect origins only.
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as jose from 'jose';
import { NextRequest, NextResponse } from 'next/server';
import * as reservedClaims from '../src/lib/identity/reserved-claims';
import * as clientCors from '../src/lib/identity/client-cors';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
function load(path: string, dependencies: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(join(root, path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

const EXTERNAL = 'https://id.box.example.test';
const config = {
  externalUrl: EXTERNAL, issuer: EXTERNAL, internalUrl: 'http://youeye-id.youeye:3002', domain: 'box.example.test',
};

interface Client { client_id: string; client_secret: string; redirect_uris: string[]; scopes: string[]; public_issuer: boolean; role_claim: null; backchannel_logout_uri: string | null }
function clients(): Map<string, Client> {
  const make = (id: string, publicIssuer: boolean, redirect: string): Client => ({
    client_id: id, client_secret: 's', redirect_uris: [redirect, 'app.example://callback'], scopes: ['openid'],
    public_issuer: publicIssuer, role_claim: null, backchannel_logout_uri: null,
  });
  return new Map([
    ['youeye-ui', make('youeye-ui', false, 'https://box.example.test/api/auth/callback')],
    ['youeye-app-notes', make('youeye-app-notes', false, 'https://notes.box.example.test/oidc/callback')],
    ['youeye-app-siyuan', make('youeye-app-siyuan', true, 'https://siyuan.box.example.test/api/system/oidc/callback')],
  ]);
}

function modules(store: Map<string, Client>) {
  const storeModule = { getClient: async (id: string) => store.get(id) ?? null };
  const issuer = load('src/lib/identity/issuer.ts', {
    './config': { getIdentityConfig: async () => config },
    './store': storeModule,
  });
  return { issuer, storeModule };
}

async function tokens(store: Map<string, Client>) {
  const { privateKey } = await jose.generateKeyPair('RS256', { extractable: true });
  const pem = await jose.exportPKCS8(privateKey);
  const { issuer, storeModule } = modules(store);
  return load('src/lib/identity/tokens.ts', {
    crypto, jose, './reserved-claims': reservedClaims,
    './store': {
      ...storeModule,
      getIdentitySecret: async () => pem,
      setIdentitySecretIfAbsent: async () => pem,
      getOAuthSigningKeySnapshot: async () => ({ active: pem, retired: [] }),
    },
    './internal-api': { identityOperation: (_name: string, body: unknown) => body },
    './config': { getIdentityConfig: async () => config },
    './issuer': issuer,
  });
}

const user = { id: 'u1', username: 'sam', name: 'Sam', email: 'sam@example.test', groups: [], is_admin: false };

test('the issuer of each kind of client', async () => {
  const store = clients();
  const { issuer } = modules(store);
  assert.equal(await issuer.getClientIssuer('youeye-ui'), `${EXTERNAL}/application/o/youeye-ui/`);
  assert.equal(await issuer.getClientIssuer('youeye-app-notes'), 'http://id.youeye:3002/application/o/youeye-app-notes/');
  assert.equal(await issuer.getClientIssuer('youeye-app-siyuan'), `${EXTERNAL}/application/o/youeye-app-siyuan/`);
  // A client already read is not read again; one that is gone counts as internal, as before.
  assert.equal(await issuer.getClientIssuer('youeye-app-notes', { public_issuer: true }), `${EXTERNAL}/application/o/youeye-app-notes/`);
  assert.equal(await issuer.getClientIssuer('youeye-app-gone'), 'http://id.youeye:3002/application/o/youeye-app-gone/');
  // ${identity.internal_url}'s logical host stays the same for both kinds.
  assert.equal(issuer.getAppInternalIdentityBase('youeye-app-siyuan'), 'http://id.youeye:3002');
});

test('access, ID and logout tokens carry the client\'s issuer, and a token of the other kind is refused', async () => {
  const store = clients();
  const t = await tokens(store);
  for (const [clientId, iss] of [
    ['youeye-app-notes', 'http://id.youeye:3002/application/o/youeye-app-notes/'],
    ['youeye-app-siyuan', `${EXTERNAL}/application/o/youeye-app-siyuan/`],
  ]) {
    const access = await t.createAccessToken(user, clientId, 'openid', 'sid-1');
    const id = await t.createIdToken(user, clientId, 'openid', null, 'sid-1');
    const logout = await t.createLogoutToken(clientId, 'u1', 'sid-1');
    for (const token of [access, id, logout]) assert.equal(jose.decodeJwt(token).iss, iss, clientId);
    assert.ok(await t.inspectAccessToken(access, clientId));
    assert.deepEqual(await t.verifyClientIdToken(id, clientId), { sub: 'u1', sid: 'sid-1' });
  }
  // The release flips the issuer kind (an update setting or clearing public_issuer): what was signed before no longer
  // checks, in both directions.
  const notes = store.get('youeye-app-notes')!;
  const siyuan = store.get('youeye-app-siyuan')!;
  const notesAccess = await t.createAccessToken(user, 'youeye-app-notes', 'openid');
  const notesId = await t.createIdToken(user, 'youeye-app-notes', 'openid', null, 'sid-1');
  const siyuanId = await t.createIdToken(user, 'youeye-app-siyuan', 'openid', null, 'sid-1');
  notes.public_issuer = true;
  siyuan.public_issuer = false;
  assert.equal(await t.inspectAccessToken(notesAccess, 'youeye-app-notes'), null);
  assert.equal(await t.verifyClientIdToken(notesId, 'youeye-app-notes'), null);
  assert.equal(await t.verifyClientIdToken(siyuanId, 'youeye-app-siyuan'), null);
});

function discovery(store: Map<string, Client>) {
  const { issuer } = modules(store);
  return load('src/app/application/o/[clientId]/.well-known/openid-configuration/route.ts', {
    'next/server': { NextResponse },
    '@/lib/identity/config': { getIdentityConfig: async () => config },
    '@/lib/identity/store': { getClient: async (id: string) => store.get(id) ?? null },
    '@/lib/identity/issuer': issuer,
    '@/lib/identity/client-cors': clientCors,
  });
}

async function fetchDiscovery(route: Record<string, any>, clientId: string, host: string, origin?: string, method = 'GET') { // eslint-disable-line @typescript-eslint/no-explicit-any
  const request = new NextRequest(`http://${host}/application/o/${clientId}/.well-known/openid-configuration`, {
    method, headers: { host, ...(origin ? { origin } : {}) },
  });
  return (method === 'GET' ? route.GET : route.OPTIONS)(request, { params: Promise.resolve({ clientId }) }) as Promise<Response>;
}

test('discovery through the internal and the public host, for both kinds of client', async () => {
  const route = discovery(clients());
  const internal = await (await fetchDiscovery(route, 'youeye-app-notes', 'id.youeye:3002')).json();
  assert.equal(internal.issuer, 'http://id.youeye:3002/application/o/youeye-app-notes/');
  assert.equal(internal.token_endpoint, 'http://id.youeye:3002/application/o/token');
  assert.equal(internal.jwks_uri, 'http://id.youeye:3002/oauth/jwks');
  assert.equal(internal.authorization_endpoint, `${EXTERNAL}/application/o/authorize/`);
  const notesPublic = await (await fetchDiscovery(route, 'youeye-app-notes', 'id.box.example.test')).json();
  assert.equal(notesPublic.issuer, 'http://id.youeye:3002/application/o/youeye-app-notes/', 'the issuer is the client\'s either way');
  assert.equal(notesPublic.token_endpoint, `${EXTERNAL}/application/o/token`);
  for (const host of ['id.youeye:3002', 'id.box.example.test']) {
    const document = await (await fetchDiscovery(route, 'youeye-app-siyuan', host)).json();
    assert.equal(document.issuer, `${EXTERNAL}/application/o/youeye-app-siyuan/`, host);
    assert.equal(document.token_endpoint, `${EXTERNAL}/application/o/token`, host);
    assert.equal(document.userinfo_endpoint, `${EXTERNAL}/application/o/userinfo`, host);
    assert.equal(document.jwks_uri, `${EXTERNAL}/oauth/jwks`, host);
    assert.equal(document.revocation_endpoint, `${EXTERNAL}/application/o/revoke`, host);
  }
  assert.equal((await fetchDiscovery(route, 'youeye-app-nobody', 'id.box.example.test')).status, 404);
});

test('discovery answers a browser on the client\'s own address with CORS, and nobody else', async () => {
  const route = discovery(clients());
  const own = await fetchDiscovery(route, 'youeye-app-siyuan', 'id.box.example.test', 'https://siyuan.box.example.test');
  assert.equal(own.headers.get('access-control-allow-origin'), 'https://siyuan.box.example.test');
  assert.equal(own.headers.get('access-control-allow-credentials'), null);
  assert.match(own.headers.get('vary') || '', /Origin/);
  for (const origin of ['https://notes.box.example.test', 'https://evil.example', 'null', 'app.example://callback']) {
    const other = await fetchDiscovery(route, 'youeye-app-siyuan', 'id.box.example.test', origin);
    assert.equal(other.status, 200);
    assert.equal(other.headers.get('access-control-allow-origin'), null, origin);
    assert.match(other.headers.get('vary') || '', /Origin/);
  }
  assert.equal((await fetchDiscovery(route, 'youeye-app-siyuan', 'id.box.example.test')).headers.get('access-control-allow-origin'), null);
  const preflight = await fetchDiscovery(route, 'youeye-app-siyuan', 'id.box.example.test', 'https://siyuan.box.example.test', 'OPTIONS');
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://siyuan.box.example.test');
  assert.match(preflight.headers.get('access-control-allow-methods') || '', /GET/);
  const refused = await fetchDiscovery(route, 'youeye-app-siyuan', 'id.box.example.test', 'https://evil.example', 'OPTIONS');
  assert.equal(refused.headers.get('access-control-allow-origin'), null);
  assert.equal(refused.headers.get('access-control-allow-methods'), null);
  assert.equal((await fetchDiscovery(route, 'youeye-app-nobody', 'id.box.example.test', 'https://evil.example', 'OPTIONS'))
    .headers.get('access-control-allow-origin'), null);
});
