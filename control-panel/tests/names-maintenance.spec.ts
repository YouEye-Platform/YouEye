// Run: node --import tsx --test tests/names-maintenance.spec.ts
// YouEye Names maintenance against a fake broker, Caddy and clock: retries that
// keep trying (nextCheckAt), renewal after a failed heartbeat, the notices, and
// the box certificate in the last day with its return after the next renewal.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';

const testRoot = mkdtempSync(path.join(tmpdir(), 'youeye-names-maintenance-'));
process.env.YOUEYE_NAMES_DATA_DIR = path.join(testRoot, 'state');
process.env.YOUEYE_NAMES_URL = 'https://names.test';
process.env.YOUEYE_NAMES_EXPECTED_SERVICE_ID = 'youeye-names-official';
process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR = path.join(testRoot, 'app-updates');
after(() => rmSync(testRoot, { recursive: true, force: true }));

let maintenance: typeof import('../src/lib/youeye-names/maintenance');
let state: typeof import('../src/lib/youeye-names/state');
let fallback: typeof import('../src/lib/youeye-names/fallback');
let client: typeof import('../src/lib/youeye-names/client');

before(async () => {
  maintenance = await import('../src/lib/youeye-names/maintenance');
  state = await import('../src/lib/youeye-names/state');
  fallback = await import('../src/lib/youeye-names/fallback');
  client = await import('../src/lib/youeye-names/client');
});

beforeEach(() => {
  rmSync(path.join(testRoot, 'state'), { recursive: true, force: true });
});

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NAME = 'calm-river';
const FQDN = 'calm-river.ui.bingo';
const DOMAINS = [FQDN, `*.${FQDN}`];
const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const OLD_CHAIN = '-----BEGIN CERTIFICATE-----\nold\n-----END CERTIFICATE-----\n';
const NEW_CHAIN = '-----BEGIN CERTIFICATE-----\nnew\n-----END CERTIFICATE-----\n';
const OLD_KEY = 'old-key';
const NEW_KEY = 'new-key';
const service = { id: 'youeye-names-official', canonicalOrigin: 'https://names.test', apiVersion: 'v1' as const, managedZone: 'ui.bingo' };

type StoredCert = import('../src/lib/acme/storage').StoredCert;

/** A healthy name whose stored certificate has `left` milliseconds to go. */
async function healthyName(left: number) {
  const expiresAt = new Date(NOW + left).toISOString();
  await state.writeNamesLifecycleState({
    schemaVersion: 1, service, name: NAME, fqdn: FQDN, status: 'healthy', provisioning: null,
    termsVersion: '2026-08-20', certificateTransparencyAcceptedAt: '2026-09-01T00:00:00.000Z',
    certificate: { fingerprint: 'o'.repeat(64), provider: 'letsencrypt', issuedAt: '2026-09-01T00:00:00.000Z', expiresAt },
    lastBrokerContactAt: '2026-11-30T18:00:00.000Z', lastHeartbeatAt: '2026-11-30T18:00:00.000Z',
    nextCheckAt: new Date(NOW).toISOString(), lastError: null,
  });
  const stored: StoredCert = {
    mode: 'manual', certPem: OLD_CHAIN, keyPem: OLD_KEY, issuer: 'YouEye Names', domains: DOMAINS,
    expiresAt, issuedAt: '2026-09-01T00:00:00.000Z',
  };
  return stored;
}

const unreachable = () => new TypeError('fetch failed');

function fakeBox(stored: StoredCert, options: {
  heartbeat?: () => Error | null;
  broker?: () => Error | null;
  csrRequired?: boolean;
} = {}) {
  let now = NOW;
  const calls: Record<string, unknown[][]> = {};
  const record = (name: string, ...args: unknown[]) => { (calls[name] ??= []).push(args); };
  const notices: { title: string; type: string }[] = [];
  let current = stored;
  /** What Caddy serves for the name: the loaded certificate's key, or the box CA. */
  let caddyServes: string | 'box-ca' = stored.keyPem;
  const newExpiresAt = () => new Date(now + 90 * DAY).toISOString();
  const brokerDown = () => options.broker?.() ?? null;
  const io: import('../src/lib/youeye-names/maintenance').NamesMaintenanceIO = {
    now: () => now,
    storedCertificate: async () => current,
    store: async (cert) => { record('store', cert.keyPem); current = cert; },
    validate: (input) => {
      const renewed = input.privateKeyPem === NEW_KEY;
      return {
        certificateChain: input.certificateChain,
        fingerprint: renewed ? 'n'.repeat(64) : 'o'.repeat(64),
        brokerFingerprint: renewed ? 'broker-new' : 'broker-old',
        issuedAt: renewed ? new Date(now).toISOString() : stored.issuedAt,
        expiresAt: renewed ? newExpiresAt() : stored.expiresAt,
        domains: [FQDN, `*.${FQDN}`],
      };
    },
    currentIp: async () => '192.168.1.50',
    caddyHealthy: async () => true,
    version: async () => '0.6.22',
    heartbeat: async (name, input) => {
      record('heartbeat', name, input.renewalNeeded);
      const error = options.heartbeat?.() ?? brokerDown();
      if (error) throw error;
      return { csrRequired: options.csrRequired ?? false };
    },
    terms: async () => {
      const error = brokerDown();
      if (error) throw error;
      return { version: '2026-08-20' };
    },
    generateCsr: async () => ({ keyPem: NEW_KEY, csrPem: 'csr' }),
    requestCertificate: async (name) => {
      record('request', name);
      const error = brokerDown();
      if (error) throw error;
    },
    currentCertificate: async () => ({
      certificateChain: NEW_CHAIN, fingerprint: 'broker-new', provider: 'letsencrypt',
      issuedAt: new Date(now).toISOString(), expiresAt: newExpiresAt(),
    }) as never,
    delay: async () => undefined,
    caddy: {
      loadExternalCert: async (_cert, key) => { record('load', key); caddyServes = key; },
      removeExternalCert: async () => { record('remove'); caddyServes = 'box-ca'; },
      servesExternalCert: async () => caddyServes !== 'box-ca',
    },
    notify: async (payload) => { notices.push({ title: payload.title, type: payload.type }); },
    followJob: async () => { record('follow'); },
    exclusive: (work) => work(),
    afterCheck: async () => undefined,
  };
  return {
    io, calls, notices,
    count: (name: string) => calls[name]?.length ?? 0,
    serves: () => caddyServes,
    stored: () => current,
    advance: (ms: number) => { now += ms; },
    now: () => now,
  };
}

async function run(box: ReturnType<typeof fakeBox>) {
  return maintenance.runNamesMaintenance(box.io).then(() => null, (error: unknown) => error);
}

async function nextCheckIn(box: ReturnType<typeof fakeBox>) {
  const saved = await state.readNamesLifecycleState();
  return Date.parse(saved!.nextCheckAt!) - box.now();
}

test('healthy: one heartbeat, no renewal, the next check about 6 hours later', async () => {
  const box = fakeBox(await healthyName(60 * DAY));
  assert.equal(await run(box), null);
  assert.equal(box.count('heartbeat'), 1);
  assert.equal(box.count('request'), 0);
  assert.equal(await nextCheckIn(box), 6 * HOUR);
  const saved = await state.readNamesLifecycleState();
  assert.equal(saved?.status, 'healthy');
  assert.equal(saved?.lastError, null);
  assert.equal(saved?.lastHeartbeatAt, new Date(NOW).toISOString());
});

test('a heartbeat 503 with renewal due: the renewal is still tried and loaded; the failure is recorded', async () => {
  const box = fakeBox(await healthyName(20 * DAY), {
    heartbeat: () => new client.NamesBrokerError({ status: 503, code: 'service_unavailable', requestId: 'req-1' }),
  });
  const error = await run(box);
  assert.ok(error instanceof client.NamesBrokerError);
  assert.equal(box.count('request'), 1, 'renewal tried after the failed heartbeat');
  assert.deepEqual(box.calls.store, [[NEW_KEY]]);
  assert.equal(box.serves(), NEW_KEY);
  const saved = await state.readNamesLifecycleState();
  assert.equal(saved?.certificate?.fingerprint, 'n'.repeat(64));
  assert.equal(saved?.status, 'attention');
  assert.equal(saved?.lastError?.code, 'service_unavailable');
  assert.equal(saved?.lastError?.requestId, 'req-1');
  assert.equal(await nextCheckIn(box), HOUR);
});

test('broker unreachable: the next check is an hour later, not six', async () => {
  const box = fakeBox(await healthyName(60 * DAY), { broker: unreachable });
  assert.ok(await run(box));
  assert.equal(await nextCheckIn(box), HOUR);
  assert.equal((await state.readNamesLifecycleState())?.lastError?.code, 'fetch failed');
});

test('Retry-After: 7200 puts the next check 2 hours later', async () => {
  const box = fakeBox(await healthyName(20 * DAY), {
    broker: () => new client.NamesBrokerError({ status: 429, code: 'rate_limited', retryAfterSeconds: 7200 }),
  });
  assert.ok(await run(box));
  assert.equal(await nextCheckIn(box), 2 * HOUR);
  assert.equal((await state.readNamesLifecycleState())?.lastError?.retryAfterSeconds, 7200);
});

test('a Retry-After longer than 6 hours is honoured by the loop, up to a day', async () => {
  const box = fakeBox(await healthyName(20 * DAY), {
    broker: () => new client.NamesBrokerError({ status: 503, code: 'service_unavailable', retryAfterSeconds: 18 * 60 * 60 }),
  });
  assert.ok(await run(box));
  assert.equal(await nextCheckIn(box), 18 * HOUR);
  box.advance(15 * 60_000);
  assert.equal(await maintenance.runDueNamesMaintenance(box.io), false, 'not every 15 minutes');
  box.advance(17 * HOUR);
  assert.equal(await maintenance.runDueNamesMaintenance(box.io), false);
  assert.equal(box.count('heartbeat'), 1);
  box.advance(45 * 60_000);
  await maintenance.runDueNamesMaintenance(box.io).catch(() => undefined);
  assert.equal(box.count('heartbeat'), 2, 'retried once the 18 hours passed');
});

test('a Retry-After of several days waits a day at most', async () => {
  const box = fakeBox(await healthyName(20 * DAY), {
    broker: () => new client.NamesBrokerError({ status: 429, code: 'rate_limited', retryAfterSeconds: 7 * 24 * 60 * 60 }),
  });
  assert.ok(await run(box));
  assert.equal(await nextCheckIn(box), DAY);
  box.advance(HOUR);
  assert.equal(await maintenance.runDueNamesMaintenance(box.io), false);
  box.advance(23 * HOUR);
  await maintenance.runDueNamesMaintenance(box.io).catch(() => undefined);
  assert.equal(box.count('heartbeat'), 2);
});

test('the loop runs a check only once nextCheckAt has passed', async () => {
  const box = fakeBox(await healthyName(60 * DAY), { broker: unreachable });
  assert.equal(await maintenance.runDueNamesMaintenance(box.io).catch(() => true), true, 'due at start');
  assert.equal(box.count('heartbeat'), 1);
  box.advance(15 * 60_000);
  assert.equal(await maintenance.runDueNamesMaintenance(box.io), false);
  box.advance(45 * 60_000);
  await maintenance.runDueNamesMaintenance(box.io).catch(() => undefined);
  assert.equal(box.count('heartbeat'), 2, 'retried an hour after the failure');
  // A nextCheckAt far away (a clock that jumped back) does not stop the checks.
  await state.updateNamesLifecycleState((current) => ({ ...current, nextCheckAt: new Date(box.now() + 30 * DAY).toISOString() }));
  assert.equal(await maintenance.namesMaintenanceDue(box.now()), true);
});

test('a provisioning name is left to the setup job', async () => {
  const stored = await healthyName(60 * DAY);
  await state.updateNamesLifecycleState((current) => ({ ...current, status: 'provisioning' }));
  const box = fakeBox(stored);
  assert.equal(await run(box), null);
  assert.equal(box.count('follow'), 1);
  assert.equal(box.count('heartbeat'), 0);
});

test('15 days left and the broker down: no switch and no notice yet', async () => {
  const box = fakeBox(await healthyName(15 * DAY), { broker: unreachable });
  assert.ok(await run(box));
  assert.equal(box.serves(), OLD_KEY);
  assert.deepEqual(box.notices, []);
  assert.equal((await fallback.namesFallbackFor())?.state.on, false);
});

test('renewal failing with 14 and 3 days left: one notice each, no switch', async () => {
  const box = fakeBox(await healthyName(14 * DAY - HOUR), { broker: unreachable });
  assert.ok(await run(box));
  assert.equal(box.notices.length, 1);
  assert.equal(box.notices[0].type, 'warning');
  box.advance(HOUR);
  assert.ok(await run(box));
  assert.equal(box.notices.length, 1, 'once per stage');
  box.advance(11 * DAY);
  assert.ok(await run(box));
  assert.equal(box.notices.length, 2, 'again at 3 days');
  box.advance(HOUR);
  assert.ok(await run(box));
  assert.equal(box.notices.length, 2);
  assert.equal(box.serves(), OLD_KEY, 'the Names certificate is still served');
});

test('20 hours left and renewal failing: the box certificate goes on, with one notice', async () => {
  const stored = await healthyName(20 * HOUR);
  const box = fakeBox(stored, { broker: unreachable });
  assert.ok(await run(box));
  assert.equal(box.serves(), 'box-ca');
  assert.equal(box.count('remove'), 1);
  assert.equal(box.notices.length, 1);
  assert.equal(box.notices[0].type, 'error');
  const current = await fallback.namesFallbackFor();
  assert.equal(current?.state.on, true);
  assert.equal(current?.state.reason, 'expiring');
  assert.equal(current?.state.since, new Date(NOW).toISOString());
  // The stored Names certificate stays.
  assert.equal(box.stored().keyPem, OLD_KEY);
  box.advance(HOUR);
  assert.ok(await run(box));
  assert.equal(box.notices.length, 1, 'no second notice');
  assert.equal(box.count('remove'), 1);
});

test('an expired certificate that can’t be renewed: the box certificate goes on', async () => {
  const box = fakeBox(await healthyName(-2 * DAY), { broker: unreachable });
  assert.ok(await run(box));
  assert.equal(box.serves(), 'box-ca');
  assert.equal((await fallback.namesFallbackFor())?.state.reason, 'expiring');
});

test('the next successful renewal ends the automatic switch and serves the new certificate', async () => {
  let down = true;
  const box = fakeBox(await healthyName(20 * HOUR), { broker: () => down ? unreachable() : null });
  assert.ok(await run(box));
  assert.equal(box.serves(), 'box-ca');
  down = false;
  box.advance(HOUR);
  assert.equal(await run(box), null);
  assert.equal(box.serves(), NEW_KEY);
  assert.equal(box.stored().keyPem, NEW_KEY);
  const current = await fallback.namesFallbackFor();
  assert.equal(current?.state.on, false);
  assert.equal(current?.state.warning, null);
  assert.equal(box.notices.length, 2);
  assert.equal(box.notices[1].type, 'success');
  const saved = await state.readNamesLifecycleState();
  assert.equal(saved?.status, 'healthy');
  assert.equal(saved?.lastError, null);
  assert.equal(await nextCheckIn(box), 6 * HOUR);
});

test('owner on, then a renewal: the box certificate stays, the new certificate is stored', async () => {
  const box = fakeBox(await healthyName(20 * DAY));
  await fallback.setNamesFallback(true, 'owner', async () => null, box.io.caddy);
  assert.equal(box.serves(), 'box-ca');
  assert.equal(await run(box), null);
  assert.equal(box.count('request'), 1);
  assert.equal(box.stored().keyPem, NEW_KEY, 'stored');
  assert.equal(box.serves(), 'box-ca', 'not loaded');
  assert.equal(box.count('load'), 0);
  const current = await fallback.namesFallbackFor();
  assert.equal(current?.state.on, true);
  assert.equal(current?.state.reason, 'owner');
  assert.deepEqual(box.notices, []);
  // Off serves the renewed certificate.
  await fallback.setNamesFallback(false, 'owner', async () => box.stored(), box.io.caddy);
  assert.equal(box.serves(), NEW_KEY);
});

test('a failed store after a renewal puts the previous certificate back', async () => {
  const box = fakeBox(await healthyName(20 * DAY));
  box.io.store = async () => { throw new Error('disk full'); };
  assert.ok(await run(box));
  assert.equal(box.serves(), OLD_KEY);
  assert.equal((await state.readNamesLifecycleState())?.certificate?.fingerprint, 'o'.repeat(64));
});

test('a renewal that succeeds beside a failed heartbeat ends the automatic switch for good', async () => {
  let heartbeatDown = true;
  let brokerDown = true;
  const box = fakeBox(await healthyName(20 * HOUR), {
    heartbeat: () => heartbeatDown ? new client.NamesBrokerError({ status: 503, code: 'service_unavailable' }) : null,
    broker: () => brokerDown ? unreachable() : null,
  });
  assert.ok(await run(box));
  assert.equal(box.serves(), 'box-ca');
  brokerDown = false;
  box.advance(HOUR);
  assert.ok(await run(box), 'the heartbeat failure is still reported');
  assert.equal(box.serves(), NEW_KEY);
  assert.equal((await fallback.namesFallbackFor())?.state.on, false, 'not switched on again by the old expiry');
  assert.equal(await nextCheckIn(box), HOUR);
  heartbeatDown = false;
});

test('a check puts the box certificate back when something loaded the Names certificate meanwhile', async () => {
  const box = fakeBox(await healthyName(60 * DAY));
  await fallback.setNamesFallback(true, 'owner', async () => null, box.io.caddy);
  // An older release's renewal, after a rollback and a return, loaded it again.
  await box.io.caddy.loadExternalCert(OLD_CHAIN, OLD_KEY, DOMAINS);
  assert.equal(await run(box), null);
  assert.equal(box.serves(), 'box-ca');
});
