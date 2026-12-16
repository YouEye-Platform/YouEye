// Run: node --import tsx --test tests/identity-unavailable.spec.ts
// While YouEye ID does not answer, the Control Panel says so instead of failing (docs/youeye-id.md): API callers
// answer 503 "YouEye ID is not answering" (the session check, People, Access and installs, the account routes),
// signing out still ends the Control Panel session, the sign-in pages say so instead of sending people to an error
// page, and Health opens `service.id.down` after two passes (a minute), cleared when it answers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as nextServer from 'next/server';
import { NextRequest } from 'next/server';
import * as internalApi from '../src/lib/identity/internal-api';
import * as unavailable from '../src/lib/identity/unavailable';
import { applyObservation, applyResolution, type IssueInput, type IssueStore } from '../src/lib/health/issues';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const { IdentityUnavailableError, identityOperation, setIdentityTransport } = internalApi;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
function load(path: string, dependencies: Record<string, unknown>, fallback = false): Record<string, any> {
  const output = ts.transpileModule(readFileSync(join(root, path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: path,
  }).outputText;
  const exports = {};
  const noop = new Proxy({}, { get: (_target, key) => key === '__esModule' ? false : () => undefined });
  new Function('require', 'exports', output)((name: string) => {
    if (name in dependencies) return dependencies[name];
    if (fallback) return noop;
    throw new Error(`Unexpected test dependency: ${name}`);
  }, exports);
  return exports;
}

/** Runs `body` in the Control Panel with YouEye ID answering `answer` (a thrown error: it does not answer). */
async function withIdentity<T>(answer: () => Response, body: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  delete process.env.IDENTITY_SERVICE;
  delete process.env.IDENTITY_STANDALONE;
  setIdentityTransport({ token: 'c'.repeat(64), origin: async () => 'http://youeye-id.test:3001',
    fetch: (async () => answer()) as typeof fetch });
  try {
    return await body();
  } finally {
    process.env = saved;
    setIdentityTransport({ token: null });
  }
}
const silent = () => { throw new TypeError('fetch failed'); };
const ping = identityOperation('test.unavailablePing', async () => true);

async function body(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

test('a call YouEye ID does not answer marks it unanswered; any answer, a refusal included, clears it', async () => {
  await withIdentity(silent, async () => {
    const error = await ping().then(() => null, (failure: unknown) => failure);
    assert.ok(internalApi.isIdentityUnavailable(error));
    assert.ok(unavailable.identityLooksUnavailable());
    const since = internalApi.identityUnansweredSince();
    await ping().catch(() => undefined);
    assert.equal(internalApi.identityUnansweredSince(), since, 'since the first unanswered call');
  });
  await withIdentity(() => Response.json({ error: { name: 'IdentityConflictError', message: 'Taken' } }, { status: 422 }),
    async () => {
      await assert.rejects(ping(), (error: Error) => error.name === 'IdentityConflictError');
      assert.equal(unavailable.identityLooksUnavailable(), false);
    });
  await withIdentity(silent, () => ping().catch(() => undefined));
  await withIdentity(() => Response.json({ result: true }), async () => {
    assert.equal(await ping(), true);
    assert.equal(unavailable.identityLooksUnavailable(), false);
  });
});

test('the answer is 503 "YouEye ID is not answering", also for an error that wraps it; any other error is not', async () => {
  const direct = unavailable.identityUnavailableResponse(new IdentityUnavailableError('connect ECONNREFUSED'));
  assert.equal(direct?.status, 503);
  assert.equal(direct?.headers.get('retry-after'), '30');
  assert.deepEqual(await body(direct!), { error: 'YouEye ID is not answering. Try again in a moment.', code: 'identity_unavailable' });
  const wrapped = new Error('Installing failed', { cause: new IdentityUnavailableError() });
  assert.equal(unavailable.identityUnavailableResponse(wrapped)?.status, 503);
  assert.equal(unavailable.identityUnavailableResponse(new Error('YouEye ID is not answering')), null, 'by name, not by message');
  assert.equal(unavailable.identityUnavailableResponse(Object.assign(new Error('Taken'), { name: 'IdentityConflictError' })), null);
});

function rbac(cookie: boolean) {
  return load('src/lib/auth/rbac.ts', {
    'next/server': nextServer,
    './session': { getSession: async () => null, hasSessionCookie: async () => cookie, verifyCSRFToken: async () => true },
    '@/lib/identity/unavailable': unavailable,
  });
}

test('the session check: a session YouEye ID could not vouch for is 503, not "sign in again"; no session stays 401', async () => {
  await withIdentity(silent, async () => {
    await ping().catch(() => undefined);
    assert.equal((await rbac(true).requireAuth()).error.status, 503);
    assert.equal((await rbac(true).requireAdmin()).error.status, 503);
    assert.equal((await rbac(false).requireAuth()).error.status, 401, 'no cookie: nobody signed in');
  });
  await withIdentity(() => Response.json({ result: true }), async () => {
    await ping();
    assert.equal((await rbac(true).requireAuth()).error.status, 401, 'YouEye ID answers: an expired session is 401');
  });
});

test('People: a list or a change YouEye ID does not answer is 503', async () => {
  const notAnswering = async () => { throw new IdentityUnavailableError(); };
  let session: unknown = { isAdmin: true, username: 'owner', authMethod: 'pam' };
  const route = load('src/app/api/people/route.ts', {
    'next/server': nextServer,
    '@/lib/auth': { getSession: async () => session, verifyCSRFToken: async () => true },
    '@/lib/identity/provider': { listUsers: notAnswering, createUser: notAnswering },
    '@/lib/identity/password-policy': { validateIdentityPassword: () => null },
    '@/lib/identity/username-policy': { validateIdentityUsername: () => null },
    '@/lib/identity/refusals': { personRefusal: () => null },
    '@/lib/identity/unavailable': unavailable,
    '@/lib/auth/rbac': { sessionUnvouchedResponse: async () => unavailable.identityUnavailableAnswer() },
  });
  const request = (method: string, json?: unknown) => new NextRequest('https://control.example.test/api/people',
    { method, headers: { 'X-CSRF-Token': 't', 'content-type': 'application/json' }, body: json ? JSON.stringify(json) : undefined });
  const listed = await route.GET(request('GET'));
  assert.equal(listed.status, 503);
  assert.equal((await body(listed)).code, 'identity_unavailable');
  const added = await route.POST(request('POST', { username: 'sam', firstName: 'Sam', email: 'sam@example.test',
    password: 'a long password 1', repeatPassword: 'a long password 1' }));
  assert.equal(added.status, 503);
  session = null;
  assert.equal((await route.GET(request('GET'))).status, 503, 'an admin whose session it could not vouch for');
});

test('Access and installs: the shared refusal answers 503 for YouEye ID, 409 for a busy app, nothing for the rest', async () => {
  class AppLifecycleBusyError extends Error {}
  class AppNetworkLockBusyError extends Error {}
  const busy = load('src/lib/http/lifecycle-busy.ts', {
    'next/server': nextServer,
    '@/lib/market/update-admission': { AppLifecycleBusyError },
    '@/lib/incus/app-network-ipam': { AppNetworkLockBusyError },
    '@/lib/identity/unavailable': unavailable,
    '@/lib/market/app-queue': { laneHolderText: () => null },
    '@/lib/bridges/target-stopped': { isConnectionTargetStopped: () => false },
  });
  const down = new IdentityUnavailableError();
  assert.equal(busy.lifecycleBusyResponse(down).status, 503);
  assert.equal(busy.lifecycleRefusalResponse(down).status, 503);
  assert.equal(busy.lifecycleBusyResponse(new AppLifecycleBusyError()).status, 409);
  assert.equal(busy.lifecycleBusyResponse(new Error('other')), null);
  assert.equal(busy.lifecycleRefusalResponse(new Error('other')), null);
  // The install routes map what their admitted part throws (the owner and app records are YouEye ID's).
  for (const path of ['src/app/api/market/install/route.ts', 'src/app/api/market/install-url/route.ts',
    'src/app/api/market/bundles/[id]/install/route.ts', 'src/app/api/market/apps/[appId]/access/route.ts']) {
    const source = readFileSync(join(root, path), 'utf8');
    assert.match(source, /identityUnavailableResponse\(error\)|lifecycleBusyResponse\(error\)/, path);
  }
});

test('signing out while YouEye ID does not answer still ends the Control Panel session', async () => {
  let cleared = 0;
  const route = load('src/app/api/auth/logout/route.ts', {
    'next/server': nextServer,
    '@/lib/auth': { getSession: async () => null, clearSessionCookies: async () => { cleared++; } },
    '@/lib/identity/http': { getIdentitySessionId: async () => { throw new IdentityUnavailableError(); } },
    '@/lib/identity/store': { revokeIdentitySession: async () => assert.fail('nothing to revoke') },
    '@/lib/identity/config': { getIdentityConfig: async () => ({ cookieDomain: '.example.test' }) },
    '@/lib/identity/tokens': { SESSION_COOKIE: 'youeye_id_session' },
    '@/lib/identity/backchannel-logout': { queueSessionLogout: async () => assert.fail('nothing to queue') },
    '@/lib/auth/mode': { secureCookieFor: () => true },
    '@/lib/identity/same-origin': { isSameOriginRequest: () => true },
    '@/lib/log': { who: (name: string) => name },
    '@/lib/identity/internal-api': internalApi,
  });
  const response = await route.POST(new NextRequest('https://control.example.test/api/auth/logout', { method: 'POST' }));
  assert.equal(response.status, 200);
  assert.equal(cleared, 1);
});

test('the account routes that check a password with YouEye ID answer 503 while it does not answer', async () => {
  for (const path of ['src/app/api/identity/sign-out-everywhere/route.ts', 'src/app/api/identity/signing-key/rotate/route.ts',
    'src/app/api/identity/public-clients/route.ts', 'src/app/api/user/password/route.ts',
    'src/app/api/identity/consents/app/[appId]/route.ts']) {
    const source = readFileSync(join(root, path), 'utf8');
    assert.match(source, /const unavailable = identityUnavailableResponse\(error\);\s+if \(unavailable\) return unavailable;/, path);
  }
  const notAnswering = async () => { throw new IdentityUnavailableError(); };
  let cleared = 0;
  const route = load('src/app/api/identity/sign-out-everywhere/route.ts', {
    'next/server': nextServer,
    '@/lib/auth/session': { getSession: async () => ({ username: 'sam', authMethod: 'sso', identityId: 'u1' }),
      verifyCSRFToken: async () => true, checkRateLimit: () => ({ allowed: true }), resetRateLimit: () => undefined,
      clearSessionCookies: async () => { cleared++; } },
    '@/lib/identity/store': { verifyUser: notAnswering, revokeAllIdentitySessions: notAnswering },
    '@/lib/identity/config': { getIdentityConfig: async () => ({ cookieDomain: '.example.test' }) },
    '@/lib/identity/tokens': { SESSION_COOKIE: 'youeye_id_session' },
    '@/lib/identity/backchannel-logout': { queueUserLogout: notAnswering },
    '@/lib/auth/mode': { secureCookieFor: () => true },
    '@/lib/identity/unavailable': unavailable,
    '@/lib/auth/rbac': { sessionUnvouchedResponse: async () => null },
  });
  const response = await route.POST(new NextRequest('https://control.example.test/api/identity/sign-out-everywhere',
    { method: 'POST', headers: { 'X-CSRF-Token': 't' }, body: JSON.stringify({ password: 'x' }) }));
  assert.equal(response.status, 503);
  assert.equal(cleared, 0, 'nothing was signed out, so the session stays');
});

test('both sign-in pages ask YouEye ID first and say it is not answering instead of sending people to it', () => {
  for (const [path, retry] of [['src/app/login/page.tsx', '/login?redirect='], ['src/app/settings/login/page.tsx', '/settings/login?redirect=']]) {
    const page = readFileSync(join(root, path), 'utf8');
    const asked = page.indexOf('if (!await identityAnswersWithin(IDENTITY_ANSWER_MS))');
    assert.ok(asked > 0 && asked < page.indexOf('redirect(`'), `${path}: asked before the redirect`);
    assert.ok(page.includes(`<IdentityNotAnswering retryHref={\`${retry}`), path);
  }
  for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
    const catalogue = JSON.parse(readFileSync(join(root, 'messages', `${locale}.json`), 'utf8'));
    for (const key of ['identityNotAnsweringTitle', 'identityNotAnswering', 'identityNotAnsweringRecovery', 'identityNotAnsweringRetry']) {
      assert.ok(catalogue.login[key], `${locale} login.${key}`);
    }
    assert.match(catalogue.login.identityNotAnsweringTitle, /YouEye ID/, locale);
    assert.match(catalogue.login.identityNotAnsweringRecovery, /http:\/\/localhost:3000/, locale);
    assert.equal(catalogue.settingsSystem.services.id.name, 'YouEye ID', locale);
  }
});

test('Health: YouEye ID not answering for two passes (a minute) opens service.id.down; answering resolves it', async () => {
  let status = 'error';
  const observed: IssueInput[] = [];
  const resolved: string[] = [];
  const notified: string[] = [];
  const monitor = load('src/lib/health/monitor.ts', {
    './service': { getAllServicesHealth: async () => [{ name: 'YouEye ID', slug: 'id', status, restartable: false }] },
    './issues': {
      observeIssue: async (input: IssueInput) => { observed.push(input); },
      resolveIssue: async (id: string) => { resolved.push(id); },
      recordTimelineEvent: async () => undefined,
    },
    './notification-bridge': { sendNotificationToUI: async (n: { title: string }) => { notified.push(n.title); } },
    '@/lib/maintenance/container-maintenance': { isContainerHeldByOperation: () => false, isContainerMaintenanceActive: () => false },
  }, true);
  const store: IssueStore = { issues: {}, debounce: {} };
  await monitor.checkServiceHealth();
  assert.equal(observed.length, 1);
  const issue = observed[0];
  assert.equal(issue.id, 'service.id.down');
  assert.equal(issue.title, 'YouEye ID is not answering');
  assert.equal(issue.fixable, false, 'not restarted from here');
  assert.equal(issue.debounce, 2);
  assert.equal(applyObservation(store, issue, '2026-12-10T10:00:00.000Z'), null, 'one pass: not yet');
  await monitor.checkServiceHealth();
  assert.equal(applyObservation(store, observed[1], '2026-12-10T10:01:00.000Z')?.state, 'open', 'a minute later: open');
  assert.notEqual(store.issues['service.id.down']?.severity, 'critical', 'it must not refuse installs or the update that fixes it');
  assert.deepEqual(notified, ['YouEye ID is not answering']);
  status = 'running';
  await monitor.checkServiceHealth();
  assert.deepEqual(resolved, ['service.id.down']);
  applyResolution(store, 'service.id.down', '2026-12-10T10:02:00.000Z');
  assert.equal(store.issues['service.id.down']?.state, 'resolved');
});
