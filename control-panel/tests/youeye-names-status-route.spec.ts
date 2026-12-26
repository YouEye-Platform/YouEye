import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import type { NamesLifecycleState } from '../src/lib/youeye-names/state';

const code = ts.transpileModule(
  readFileSync(new URL('../src/app/api/tls/youeye-names/status/route.ts', import.meta.url), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;

const privateKeySentinel = 'synthetic-private-key-for-status-response-regression';
const csrSentinel = 'synthetic-certificate-request-for-status-response-regression';
const futureSecretSentinel = 'synthetic-future-private-field-for-status-response-regression';
const now = '2026-06-01T12:00:00.000Z';
const certificate = {
  fingerprint: 'a'.repeat(64),
  provider: 'google-public-ca' as const,
  issuedAt: now,
  expiresAt: '2026-07-01T12:00:00.000Z',
};
const terms = { version: 'terms-2026', summary: 'Certificate disclosure', certificateTransparencyRequired: true };
const readiness = { installation: { canProceedNow: true, state: 'ready', reasonCodes: [] } };
// What the home network's DNS said about the name (the last heartbeat's check).
const dnsCheck = {
  result: 'private-answer-dropped', reason: null, domain: 'quiet-forest.example.test', expectedAddress: '192.168.1.10',
  resolvers: ['192.168.1.1'], names: [], checkedAt: now,
};

type FixtureState = NamesLifecycleState & { futurePrivateField: string };

function lifecycle(): FixtureState {
  return {
    schemaVersion: 1,
    service: { id: 'names-service', canonicalOrigin: 'https://names.example.test', apiVersion: 'v1', managedZone: 'example.test' },
    name: 'quiet-forest',
    fqdn: 'quiet-forest.example.test',
    status: 'provisioning',
    provisioning: {
      stage: 'certificate_waiting', startedAt: now, lastAttemptAt: now,
      brokerRequestId: 'certificate-request', privateKeyPem: privateKeySentinel, csrPem: csrSentinel,
    },
    termsVersion: null,
    certificateTransparencyAcceptedAt: now,
    certificate: { ...certificate, futurePrivateField: futureSecretSentinel },
    lastBrokerContactAt: now,
    lastHeartbeatAt: null,
    nextCheckAt: now,
    lastError: { code: 'certificate_pending', requestId: 'request-id', at: now, retryAfterSeconds: 30, futurePrivateField: futureSecretSentinel },
    futurePrivateField: futureSecretSentinel,
  } as FixtureState;
}

function fixture(options: {
  session?: { isAdmin: boolean } | null;
  state?: FixtureState | null;
  stateFailure?: boolean;
  readinessFailure?: boolean;
  termsFailure?: boolean;
  certificateDomains?: string[];
  fallback?: { on: boolean; reason: 'expiring' | 'owner' | null; since: string | null };
  maintenance?: 'checked' | 'postponed';
  /** The box's address (default: the name) and whether a certificate is kept for a move to the name. */
  domain?: string;
  kept?: boolean;
  /** The claim under way, or why the last one failed. */
  start?: { starting: { name: string; fqdn: string } | null; startError: string | null };
} = {}) {
  const state = options.state === undefined ? lifecycle() : options.state;
  const session = options.session === undefined ? { isAdmin: true } : options.session;
  const calls = { state: 0, certificate: 0, readiness: 0, terms: 0, dnsCheck: 0 };
  const api: { GET?: (request: unknown) => Promise<Response>; POST?: (request: unknown) => Promise<Response> } = {};
  runInNewContext(code, {
    exports: api,
    require(id: string) {
      if (id === 'next/server') return { NextResponse: { json: Response.json } };
      if (id === '@/lib/auth') return { getSession: async () => session, verifyCSRFToken: async (token: string) => token === 'csrf' };
      if (id === '@/lib/acme/storage') return { tlsStorage: { getCert: async () => {
        calls.certificate++;
        return { domains: options.certificateDomains ?? ['quiet-forest.example.test'], keyPem: privateKeySentinel };
      } } };
      if (id === '@/lib/youeye-names/client') return {
        getNamesReadiness: async () => {
          calls.readiness++;
          if (options.readinessFailure) throw new Error('provider unavailable');
          return readiness;
        },
        getCertificateTerms: async () => {
          calls.terms++;
          if (options.termsFailure) throw new Error('terms unavailable');
          return terms;
        },
      };
      if (id === '@/lib/youeye-names/provision') return { namesStartStatus: () => options.start ?? { starting: null, startError: null } };
      if (id === '@/lib/youeye-names/kept') return { keptForMove: async () => (options.kept ? { domains: ['quiet-forest.example.test'] } : null) };
      if (id === '@/lib/settings') return { settingsService: { getRaw: async () => ({ setup_completed: true, domain: options.domain ?? 'quiet-forest.example.test' }) } };
      if (id === '@/lib/youeye-names/maintenance') return { runNamesMaintenance: async () => options.maintenance ?? 'checked' };
      if (id === '@/lib/youeye-names/fallback') return { namesFallbackFor: async () => ({
        fqdn: 'quiet-forest.example.test',
        state: { schemaVersion: 1, fqdn: 'quiet-forest.example.test', warning: null, ...(options.fallback ?? { on: false, reason: null, since: null }) },
      }) };
      if (id === '@/lib/setup/dns-check') return { peekDnsCheck: () => { calls.dnsCheck++; return dnsCheck; }, refreshDnsCheck: async () => dnsCheck };
      if (id === '@/lib/youeye-names/state') return { readNamesLifecycleState: async () => {
        calls.state++;
        if (options.stateFailure) throw new Error(privateKeySentinel);
        return state;
      } };
      throw new Error(`Unexpected status dependency: ${id}`);
    },
  });
  const post = (body: unknown) => api.POST!({ headers: new Headers({ 'X-CSRF-Token': 'csrf' }), json: async () => body });
  /** What the claim's follower asks (`?claim=1`). */
  const get = (query = '') => api.GET!({ nextUrl: new URL(`https://box.test/api/tls/youeye-names/status${query}`) });
  return { get: () => get(), claim: () => get('?claim=1'), post, calls, state };
}

test('Names status excludes provisioning credentials', async () => {
    const f = fixture();
    const protectedBefore = structuredClone(f.state);
    const response = await f.get();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const text = await response.text();
    for (const sentinel of [privateKeySentinel, csrSentinel, futureSecretSentinel]) {
      assert.equal(text.includes(sentinel), false, 'status must not serialize private lifecycle material');
    }
    const body = JSON.parse(text);
    assert.deepEqual(body, {
      active: true,
      fallback: { on: false, reason: null, since: null },
      state: {
        name: 'quiet-forest', fqdn: 'quiet-forest.example.test', status: 'provisioning',
        termsVersion: null, certificateTransparencyAcceptedAt: now, certificate,
        lastBrokerContactAt: now, lastHeartbeatAt: null, nextCheckAt: now,
        lastError: { code: 'certificate_pending', requestId: 'request-id', at: now, retryAfterSeconds: 30 },
      },
      starting: null, startError: null,
      certificateMatches: true, awaitingMove: false, apart: false, moveReady: false, currentTerms: terms, serviceReachable: true, readiness, dnsCheck,
    });
    assert.deepEqual(f.state, protectedBefore, 'status must preserve server-side resumption material');
});

test('the claim of a Name is told at once, without asking the Names service', async () => {
  const starting = { name: 'quiet-forest', fqdn: 'quiet-forest.example.test' };
  const f = fixture({ state: null, start: { starting, startError: null } });
  assert.deepEqual(await (await f.claim()).json(), { active: false, state: null, starting, startError: null });
  assert.deepEqual([f.calls.readiness, f.calls.certificate, f.calls.terms, f.calls.dnsCheck], [0, 0, 0, 0]);
  const failed = fixture({ state: null, start: { starting: null, startError: 'Please wait.' } });
  assert.equal((await (await failed.get()).json()).startError, 'Please wait.');
  const held = await (await fixture().claim()).text();
  assert.equal(JSON.parse(held).state.fqdn, 'quiet-forest.example.test');
  for (const sentinel of [privateKeySentinel, csrSentinel, futureSecretSentinel]) assert.equal(held.includes(sentinel), false);
  assert.equal((await fixture({ session: null }).claim()).status, 403);
});

// The Names status is the Network page's (admins only): a standard user's session is refused like none.
test('Names status refuses a standard user and an absent session before reading protected state', async () => {
  for (const session of [null, { isAdmin: false }]) {
    const f = fixture({ session });
    const response = await f.get();
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'Admin access required' });
    assert.deepEqual(f.calls, { state: 0, certificate: 0, readiness: 0, terms: 0, dnsCheck: 0 });
  }
});

test('Names status retains inactive state and certificate mismatch behavior', async () => {
  const f = fixture({ state: null });
  const response = await f.get();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    active: false, fallback: null, state: null, certificateMatches: false, awaitingMove: false, apart: false, moveReady: false,
    currentTerms: null, serviceReachable: true, readiness, dnsCheck: null, starting: null, startError: null,
  });
  assert.equal(f.calls.terms, 0);
  assert.equal(f.calls.dnsCheck, 0, 'no name, no DNS check');
  const mismatch = await fixture({ certificateDomains: ['other.example.test'] }).get();
  assert.equal((await mismatch.json()).certificateMatches, false);
});

test('Names status preserves every lifecycle status and accepted terms without fetching new terms', async () => {
  for (const status of ['provisioning', 'healthy', 'renewing', 'attention', 'released'] as const) {
    const state = lifecycle();
    state.status = status;
    state.termsVersion = 'accepted-terms';
    const f = fixture({ state });
    const body = await (await f.get()).json();
    assert.equal(body.active, status !== 'released');
    assert.equal(body.state.status, status);
    assert.equal(body.state.termsVersion, 'accepted-terms');
    assert.equal(body.currentTerms, null);
    assert.equal(f.calls.terms, 0);
    assert.deepEqual(body.dnsCheck, status === 'released' ? null : dnsCheck);
  }
});

test('Names status retains required terms refresh and nullable certificate/error fields', async () => {
  const state = lifecycle();
  state.termsVersion = 'accepted-terms';
  state.lastError!.code = 'certificate_terms_version_required';
  const f = fixture({ state });
  assert.deepEqual((await (await f.get()).json()).currentTerms, terms);
  assert.equal(f.calls.terms, 1);

  const absent = { ...lifecycle(), certificate: null, lastError: null };
  const body = await (await fixture({ state: absent }).get()).json();
  assert.equal(body.state.certificate, null);
  assert.equal(body.state.lastError, null);
});

test('Names status keeps provider failures separate from damaged local state', async () => {
  const degraded = fixture({ readinessFailure: true, termsFailure: true });
  const response = await degraded.get();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.serviceReachable, false);
  assert.equal(body.readiness, null);
  assert.equal(body.currentTerms, null);

  const damaged = fixture({ stateFailure: true });
  const failure = await damaged.get();
  assert.equal(failure.status, 500);
  assert.deepEqual(await failure.json(), { error: 'YouEye Names lifecycle state is damaged or has unsafe permissions.' });
});

// `youeye tls status` and Settings → Network say whether the box's own certificate serves the name.
test('Names status says whether the box certificate is in use', async () => {
  const since = '2026-06-01T13:00:00.000Z';
  const body = await (await fixture({ fallback: { on: true, reason: 'expiring', since } }).get()).json();
  assert.deepEqual(body.fallback, { on: true, reason: 'expiring', since });
  const released = lifecycle();
  released.status = 'released';
  assert.equal((await (await fixture({ state: released, fallback: { on: true, reason: 'owner', since } }).get()).json()).fallback, null);
});

test('Check now during a System update answers that it waits, not that the name failed', async () => {
  const postponed = await fixture({ maintenance: 'postponed' }).post({ action: 'check-now' });
  assert.equal(postponed.status, 409);
  const answer = await postponed.json();
  assert.match(answer.error, /System update is running; check again when it has finished/);
  assert.equal(answer.code, 'system_update_running');
  // Settings → Network shows that sentence in the owner's language as a neutral word, not "YouEye Names check failed".
  const page = readFileSync(new URL('../src/components/settings-shell/network-client.tsx', import.meta.url), 'utf8');
  const shown = page.match(/data\.code === "system_update_running"\) \{ setNotice\(translateInterface\("(m[0-9a-f]{12})"\)\); return; \}/);
  assert.ok(shown, 'the postponed answer is shown, not replaced by the failure message');
  assert.match(page, /\{notice && <p role="status" className="mt-3 text-sm text-muted-foreground">\{notice\}<\/p>\}/);
  const en = JSON.parse(readFileSync(new URL('../messages/en.json', import.meta.url), 'utf8'));
  assert.equal(en.interface[shown![1]], 'A System update is running; check again when it has finished.');
  const checked = await fixture().post({ action: 'check-now' });
  assert.equal(checked.status, 200);
  assert.deepEqual(await checked.json(), { ok: true });
});

// Settings → Network offers "Move to <name>" only for a name got there: on its way, or with its certificate kept.
test('Names status says when a name waits for the Move, and not for a name the box moved away from', async () => {
  const healthy = { ...lifecycle(), status: 'healthy' as const, provisioning: null };
  const waiting = await (await fixture({ domain: 'box.example.org' }).get()).json();
  assert.equal(waiting.awaitingMove, true, 'a name on its way');
  assert.equal(waiting.moveReady, false);
  const ready = await (await fixture({ state: healthy, domain: 'box.example.org', kept: true, certificateDomains: ['box.example.org'] }).get()).json();
  assert.equal(ready.awaitingMove, true);
  assert.equal(ready.moveReady, true);
  assert.equal(ready.certificateMatches, true, 'the kept certificate is the name’s');
  const movedAway = await (await fixture({ state: healthy, domain: 'box.example.org', certificateDomains: ['box.example.org'] }).get()).json();
  assert.equal(movedAway.awaitingMove, false, 'a name the box was set up on and later left');
  assert.equal(movedAway.apart, true, 'no box certificate switch for it');
  const renewing = await (await fixture({ state: { ...healthy, status: 'renewing' as const }, domain: 'box.example.org', kept: true, certificateDomains: ['box.example.org'] }).get()).json();
  assert.equal(renewing.awaitingMove, true);
  assert.equal(renewing.moveReady, false, 'the move waits for the renewal');
  assert.equal(movedAway.moveReady, false);
  const inUse = await (await fixture({ state: healthy }).get()).json();
  assert.equal(inUse.awaitingMove, false);
  assert.equal(inUse.apart, false);
});
