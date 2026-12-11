// Run: node --import tsx --test tests/identity-backchannel-delivery.spec.ts
// YouEye ID's back-channel logout reaches Market apps the way they accept it: 200 or 204 counts as delivered, every
// attempt carries a freshly signed token (an admission notice keeps its cut-off `iat`), a Market app's endpoint may
// carry a query string, and the POST to the app's container names the app's public host. A local HTTP server is the app.
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as jose from 'jose';
import * as reservedClaims from '../src/lib/identity/reserved-claims';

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

const SESSION = '11111111-2222-4333-8444-555555555555';
const USER = '99999999-8888-4777-8666-555555555555';
const CLIENT = 'youeye-app-immich';
const HOST = 'immich.box.example.test';

interface Received { path: string; host?: string; forwardedHost?: string; forwardedProto?: string; token: string }

/** The app: answers each POST with the next status from `answers` (the last one repeats). */
async function appServer(answers: number[]) {
  const received: Received[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({
        path: req.url || '', host: req.headers.host, forwardedHost: req.headers['x-forwarded-host'] as string,
        forwardedProto: req.headers['x-forwarded-proto'] as string,
        token: new URLSearchParams(body).get('logout_token') || '',
      });
      const status = answers.length > 1 ? answers.shift()! : answers[0];
      res.writeHead(status, status === 302 ? { Location: '/elsewhere' } : {});
      res.end(status === 200 ? '{}' : '');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { received, port: (server.address() as AddressInfo).port, close: () => new Promise((r) => server.close(r)) };
}

interface Row {
  id: string; client_id: string; uri: string; logout_token: string; attempts: number; session_id: string;
  user_id: string | null; issued_at: number | null; delivered: boolean;
}

async function harness(options: {
  port: number; uri: string; rows: Partial<Row>[];
  /** The session's participants; default: every row's client. `sessionExists`: its row is still there (default yes). */
  participants?: Array<{ client_id: string; uri: string; user_id: string }>; sessionExists?: boolean;
}) {
  const { privateKey } = await jose.generateKeyPair('RS256', { extractable: true });
  const pem = await jose.exportPKCS8(privateKey);
  const publicKey = crypto.createPublicKey(pem);
  const tokenStore = {
    getIdentitySecret: async () => pem,
    setIdentitySecretIfAbsent: async () => pem,
    getOAuthSigningKeySnapshot: async () => ({ active: pem, retired: [] }),
    getClient: async (id: string) => ({ client_id: id }),
  };
  const tokens = load('src/lib/identity/tokens.ts', {
    crypto, jose, './reserved-claims': reservedClaims, './store': tokenStore,
    './internal-api': { identityOperation: (_name: string, body: unknown) => body },
    './config': { getIdentityConfig: async () => ({ issuer: 'https://id.box.example.test' }) },
    './issuer': { getClientIssuer: async (clientId: string) => `https://id.box.example.test/application/o/${clientId}/` },
  });
  const rows: Row[] = options.rows.map((row, index) => ({
    id: `00000000-0000-4000-8000-00000000000${index}`, client_id: CLIENT, uri: options.uri, logout_token: 'stored',
    attempts: 0, session_id: SESSION, user_id: USER, issued_at: null, delivered: false, ...row,
  }));
  const finished: Array<{ id: string; delivered: boolean }> = [];
  const store = {
    enqueueLogoutDelivery: async () => undefined,
    finishLogoutDelivery: async (id: string, delivered: boolean) => {
      finished.push({ id, delivered });
      const row = rows.find((r) => r.id === id)!;
      row.attempts++;
      row.delivered ||= delivered;
    },
    getDueLogoutDeliveries: async () => rows.filter((r) => !r.delivered).map((row) => { const { delivered, ...rest } = row; void delivered; return rest; }),
    getClient: async (id: string) => ({ client_id: id, backchannel_logout_uri: rows.find((r) => r.client_id === id)?.uri }),
    listSessionLogoutClients: async () => options.participants ?? rows.map((r) => ({ client_id: r.client_id, uri: r.uri, user_id: USER })),
    identitySessionExists: async () => options.sessionExists ?? true,
    listUserLogoutSessions: async () => [],
  };
  const addresses: string[] = [];
  const delivery = load('src/lib/identity/backchannel-logout.ts', {
    'node:http': http,
    './tokens': tokens,
    './config': { getIdentityConfig: async () => ({ domain: 'box.example.test' }) },
    './store': store,
    '@/lib/incus/app-network': {
      appContainerAddress: async (container: string, appId: string) => { addresses.push(`${container}/${appId}`); return '127.0.0.1'; },
    },
    '@/lib/market/metadata': {
      readInstallMetadata: async (appId: string) => ({
        subdomain: appId, domain: 'box.example.test',
        containers: [{ containerName: `youeye-${appId}`, port: options.port, primary: true }],
      }),
    },
  });
  const claims = async (token: string) => (await jose.jwtVerify(token, publicKey, { typ: 'logout+jwt' })).payload;
  return { deliver: delivery.deliverDueLogouts as () => Promise<void>, rows, finished, addresses, claims, tokens };
}

for (const status of [200, 204]) {
  test(`${status} counts as delivered; the POST goes to the app's container with its public host and the query string`, async () => {
    const app = await appServer([status]);
    try {
      const h = await harness({ port: app.port, uri: `https://${HOST}/i/oidc/?logout=backchannel`, rows: [{}] });
      await h.deliver();
      assert.deepEqual(h.finished, [{ id: h.rows[0].id, delivered: true }]);
      assert.deepEqual(h.addresses, ['youeye-immich/immich']);
      assert.equal(app.received.length, 1);
      const [request] = app.received;
      assert.equal(request.path, '/i/oidc/?logout=backchannel');
      assert.equal(request.host, HOST);
      assert.equal(request.forwardedHost, HOST);
      assert.equal(request.forwardedProto, 'https');
      const payload = await h.claims(request.token);
      assert.equal(payload.sid, SESSION);
      assert.equal(payload.sub, USER);
      assert.equal(payload.aud, CLIENT);
    } finally { await app.close(); }
  });
}

test('302 and 400 are retried, each attempt counted and signed afresh: a new jti and a current iat', async (t) => {
  const app = await appServer([302, 400, 200]);
  try {
    const h = await harness({ port: app.port, uri: `https://${HOST}/api/oauth/backchannel-logout`, rows: [{}] });
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start });
    await h.deliver();
    t.mock.timers.setTime(start + 10 * 60 * 1000);
    await h.deliver();
    t.mock.timers.setTime(start + 20 * 60 * 1000);
    await h.deliver();
    t.mock.timers.reset();
    assert.deepEqual(h.finished.map((f) => f.delivered), [false, false, true]);
    assert.equal(h.rows[0].attempts, 3);
    assert.equal(app.received.length, 3);
    const payloads = await Promise.all(app.received.map((r) => h.claims(r.token)));
    assert.equal(new Set(payloads.map((p) => p.jti)).size, 3, 'a new jti at every attempt');
    assert.deepEqual(payloads.map((p) => p.iat! - Math.floor(start / 1000)), [0, 600, 1200], 'iat = the attempt time');
    assert.ok(!app.received.some((r) => r.token === 'stored'), 'the token stored at queue time is not sent');
  } finally { await app.close(); }
});

test('an admission notice keeps its cut-off iat at every attempt', async () => {
  const app = await appServer([500, 200]);
  try {
    const cutoff = Math.floor(Date.now() / 1000) - 3600;
    const h = await harness({ port: app.port, uri: `https://${HOST}/logout`, rows: [{ issued_at: cutoff }] });
    await h.deliver();
    await h.deliver();
    const payloads = await Promise.all(app.received.map((r) => h.claims(r.token)));
    assert.deepEqual(payloads.map((p) => p.iat), [cutoff, cutoff]);
    assert.notEqual(payloads[0].jti, payloads[1].jti);
    assert.equal(payloads[0].exp, cutoff + 24 * 60 * 60);
  } finally { await app.close(); }
});

test('a row queued before this release (no user) is sent with the token it stored', async () => {
  const app = await appServer([200]);
  try {
    const h = await harness({ port: app.port, uri: `https://${HOST}/logout`, rows: [{ user_id: null, logout_token: 'stored-jwt' }] });
    await h.deliver();
    assert.deepEqual(app.received.map((r) => r.token), ['stored-jwt']);
    assert.deepEqual(h.finished.map((f) => f.delivered), [true]);
  } finally { await app.close(); }
});

test('a delivery whose session and person were deleted (Remove now) still reaches the app, once', async () => {
  const app = await appServer([200]);
  try {
    const h = await harness({ port: app.port, uri: `https://${HOST}/logout`, rows: [{}], participants: [], sessionExists: false });
    await h.deliver();
    await h.deliver();
    assert.equal(app.received.length, 1);
    assert.deepEqual(h.finished.map((f) => f.delivered), [true]);
    const payload = await h.claims(app.received[0].token);
    assert.equal(payload.sid, SESSION);
    assert.equal(payload.sub, USER);
    assert.equal(payload.aud, CLIENT);
  } finally { await app.close(); }
});

test('a client that no longer takes part in a session that is still there gets nothing', async () => {
  const app = await appServer([200]);
  try {
    const h = await harness({ port: app.port, uri: `https://${HOST}/logout`, rows: [{}], participants: [], sessionExists: true });
    await h.deliver();
    assert.equal(app.received.length, 0);
    assert.deepEqual(h.finished.map((f) => f.delivered), [true], 'finished, never retried');
  } finally { await app.close(); }
});

test('a row queued before this release (no user) whose session is gone is dropped, as before', async () => {
  const app = await appServer([200]);
  try {
    const h = await harness({
      port: app.port, uri: `https://${HOST}/logout`, rows: [{ user_id: null, logout_token: 'stored-jwt' }],
      participants: [], sessionExists: false,
    });
    await h.deliver();
    assert.equal(app.received.length, 0);
    assert.deepEqual(h.finished.map((f) => f.delivered), [true]);
  } finally { await app.close(); }
});

for (const [name, uri, client] of [
  ['a fragment', `https://${HOST}/logout#x`, CLIENT],
  ['credentials', `https://user:secret@${HOST}/logout`, CLIENT],
  ['a host outside the box', 'https://immich.example.org/logout', CLIENT],
  ['a query string on a client that is not a Market app', `https://${HOST}/logout?x=1`, 'youeye-ui'],
] as const) {
  test(`a URI with ${name} is dropped without a request`, async () => {
    const app = await appServer([200]);
    try {
      const h = await harness({ port: app.port, uri, rows: [{ client_id: client }] });
      await h.deliver();
      assert.equal(app.received.length, 0);
      assert.deepEqual(h.finished.map((f) => f.delivered), [true], 'finished, never retried');
      assert.deepEqual(h.addresses, []);
    } finally { await app.close(); }
  });
}

test('the queue stores who and when, so the sender can sign each attempt', async () => {
  const source = readFileSync(join(root, 'src/lib/identity/store.ts'), 'utf8');
  assert.match(source, /ALTER TABLE identity_logout_deliveries ADD COLUMN IF NOT EXISTS user_id uuid/);
  assert.match(source, /ALTER TABLE identity_logout_deliveries ADD COLUMN IF NOT EXISTS issued_at bigint/);
  const queued: unknown[] = [];
  const delivery = load('src/lib/identity/backchannel-logout.ts', {
    'node:http': http,
    './tokens': { createLogoutToken: async () => 'signed-now' },
    './config': {}, '@/lib/incus/app-network': {}, '@/lib/market/metadata': {},
    './store': {
      listSessionLogoutClients: async () => [{ client_id: CLIENT, uri: `https://${HOST}/logout`, user_id: USER }],
      enqueueLogoutDelivery: async (input: unknown) => { queued.push(input); },
    },
  });
  assert.equal(await delivery.queueSessionLogout(SESSION), 1);
  assert.deepEqual(queued, [{ sessionId: SESSION, clientId: CLIENT, uri: `https://${HOST}/logout`, token: 'signed-now', userId: USER }]);
});
