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
  awaitingMove?: boolean;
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
    awaitingMove: async () => options.awaitingMove ?? false,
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

test('a name that waits for its Move: the renewal replaces the kept certificate and Caddy keeps the box’s own', async () => {
  const box = fakeBox(await healthyName(20 * DAY), { awaitingMove: true });
  assert.equal(await run(box), null);
  assert.equal(box.count('request'), 1);
  assert.deepEqual(box.calls.store, [[NEW_KEY]]);
  assert.equal(box.count('load'), 0, 'nothing loaded into Caddy');
  assert.equal(box.serves(), OLD_KEY);
  const saved = await state.readNamesLifecycleState();
  assert.equal(saved?.status, 'healthy');
  assert.equal(saved?.certificate?.fingerprint, 'n'.repeat(64));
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

/** The real platform admission (update-admission.ts) around the box: what Spine's System update gives way to. */
async function realAdmission() {
  const admission = await import('../src/lib/market/update-admission');
  const { AppUpdateJournalStore } = await import('../src/lib/market/update-journal');
  const { AppUpdateExecutorLock } = await import('../src/lib/market/update-executor-lock');
  const directory = process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR!;
  new AppUpdateJournalStore(directory);
  const reservation = path.join(directory, 'core-reservation.json');
  const { writeFileSync } = await import('node:fs');
  return {
    exclusive: admission.withIndependentCopyExclusion,
    /** Spine's update: both locks exclusively, without waiting (it would fail while Names work holds them). */
    updateCanTakeThePlatform() {
      const gate = AppUpdateExecutorLock.acquire(path.join(directory, 'core-admission.flock'), 'exclusive');
      try { AppUpdateExecutorLock.acquire(path.join(directory, 'core-lifecycle.flock'), 'exclusive').release(); }
      finally { gate.release(); }
      return true;
    },
    reserve() {
      writeFileSync(reservation, JSON.stringify({ schema: 'youeye.core-lifecycle.v1', request_id: 'update-1', manifest_sha256: 'c'.repeat(64) }), { mode: 0o600 });
    },
    release() { rmSync(reservation, { force: true }); },
  };
}

test('the certificate wait holds nothing: a System update can take the platform meanwhile, and the renewal completes', async () => {
  const platform = await realAdmission();
  const box = fakeBox(await healthyName(20 * DAY));
  box.io.exclusive = platform.exclusive;
  const issue = box.io.currentCertificate;
  let polls = 0;
  let tookDuringWait = false;
  // Each broker poll takes its own short hold, as client.ts does.
  box.io.currentCertificate = (name) => platform.exclusive(async () => (++polls === 1 ? null : issue(name)));
  box.io.delay = async () => { tookDuringWait = platform.updateCanTakeThePlatform(); };
  assert.equal(await run(box), null);
  assert.equal(tookDuringWait, true);
  assert.equal(polls, 2);
  assert.deepEqual(box.calls.store, [[NEW_KEY]]);
  const saved = await state.readNamesLifecycleState();
  assert.equal(saved?.status, 'healthy');
  assert.equal(saved?.certificate?.fingerprint, 'n'.repeat(64));
});

test('a System update refusing the work postpones it: no failure, no attention, and the next run renews', async () => {
  const platform = await realAdmission();
  try {
    // Refused at the start: nothing is sent.
    const box = fakeBox(await healthyName(20 * DAY));
    box.io.exclusive = platform.exclusive;
    platform.reserve();
    assert.equal(await maintenance.runNamesMaintenance(box.io), 'postponed');
    assert.equal(box.count('heartbeat'), 0);
    let saved = await state.readNamesLifecycleState();
    assert.equal(saved?.status, 'healthy');
    assert.equal(saved?.lastError, null);

    // Refused during the wait (the update reserved the platform after the request): nothing installed, no attention.
    platform.release();
    const issue = box.io.currentCertificate;
    box.io.currentCertificate = (name) => platform.exclusive(() => issue(name));
    box.io.delay = async () => undefined;
    const requestCertificate = box.io.requestCertificate;
    box.io.requestCertificate = async (name, csr, terms) => { await requestCertificate(name, csr, terms); platform.reserve(); };
    assert.equal(await maintenance.runNamesMaintenance(box.io), 'postponed');
    assert.equal(box.count('request'), 1);
    assert.equal(box.count('store'), 0);
    saved = await state.readNamesLifecycleState();
    assert.notEqual(saved?.status, 'attention');
    assert.equal(saved?.lastError, null);
    // Still due: the loop's next tick runs it again.
    assert.equal(await maintenance.namesMaintenanceDue(box.now()), true);

    // The next run takes up the renewal already requested: no second request, and the first request's key goes in.
    platform.release();
    box.io.requestCertificate = requestCertificate;
    const generateCsr = box.io.generateCsr;
    box.io.generateCsr = async () => ({ keyPem: 'a second key that must not be used', csrPem: 'csr-2' });
    assert.equal(await maintenance.runNamesMaintenance(box.io), 'checked');
    assert.equal(box.count('request'), 1);
    assert.deepEqual(box.calls.store, [[NEW_KEY]]);
    saved = await state.readNamesLifecycleState();
    assert.equal(saved?.status, 'healthy');

    // Taken up once only: a later renewal is a new request.
    box.io.generateCsr = generateCsr;
    const heartbeat = box.io.heartbeat;
    box.io.heartbeat = async (name, input) => ({ ...(await heartbeat(name, input)), csrRequired: true });
    await state.updateNamesLifecycleState((current) => ({ ...current, status: 'renewing', nextCheckAt: null }));
    assert.equal(await maintenance.runNamesMaintenance(box.io), 'checked');
    assert.equal(box.count('request'), 2);
  } finally { platform.release(); }
});

test('no broker call runs under a hold: a System update can take the platform during each one (a hanging broker)', async () => {
  // Spine's update waits at most 60 s for the platform; three tries of 20 s at a broker that hangs would pass it.
  const platform = await realAdmission();
  const box = fakeBox(await healthyName(20 * DAY), { csrRequired: true });
  box.io.exclusive = platform.exclusive;
  const during: string[] = [];
  const free = (what: string) => { if (platform.updateCanTakeThePlatform()) during.push(what); };
  const { heartbeat, terms, requestCertificate, currentCertificate } = box.io;
  box.io.heartbeat = async (name, input) => { free('heartbeat'); return heartbeat(name, input); };
  box.io.terms = async () => { free('terms'); return terms(); };
  box.io.requestCertificate = async (name, csr, version) => { free('request'); return requestCertificate(name, csr, version); };
  box.io.currentCertificate = async (name) => { free('poll'); return currentCertificate(name); };
  box.io.caddyHealthy = async () => { free('caddy'); return true; };
  box.io.currentIp = async () => { free('ip'); return '192.168.1.50'; };
  assert.equal(await run(box), null);
  assert.deepEqual(during, ['caddy', 'ip', 'heartbeat', 'terms', 'request', 'poll']);
  assert.deepEqual(box.calls.store, [[NEW_KEY]]);
  assert.equal((await state.readNamesLifecycleState())?.status, 'healthy');
});

test('a name released during the heartbeat is not set renewing and nothing is requested', async () => {
  const box = fakeBox(await healthyName(20 * DAY));
  const heartbeat = box.io.heartbeat;
  box.io.heartbeat = async (name, input) => {
    const result = await heartbeat(name, input);
    await state.updateNamesLifecycleState((current) => ({ ...current, status: 'released' }));
    return result;
  };
  assert.equal(await run(box), null);
  assert.equal(box.count('request'), 0);
  assert.equal((await state.readNamesLifecycleState())?.status, 'released');
});

test('a check asked for during another one joins it, also from another bundle: one request, one certificate', async () => {
  const box = fakeBox(await healthyName(20 * DAY));
  // The route's bundle has its own copy of the module; the check in flight is shared through a global.
  const other: typeof import('../src/lib/youeye-names/maintenance') = await import('../src/lib/youeye-names/maintenance.ts?route-bundle' as string);
  assert.notEqual(other, maintenance);
  let second: Promise<unknown> | undefined;
  const currentCertificate = box.io.currentCertificate;
  let polls = 0;
  box.io.currentCertificate = async (name) => {
    if (++polls === 1) { second = other.runNamesMaintenance(box.io); return null; }
    return currentCertificate(name);
  };
  assert.equal(await maintenance.runNamesMaintenance(box.io), 'checked');
  assert.equal(await second, 'checked');
  assert.equal(box.count('request'), 1);
  assert.equal(box.count('heartbeat'), 1);
  assert.deepEqual(box.calls.store, [[NEW_KEY]]);
});

test('a postponed check is due at the next tick even when it was asked for before nextCheckAt', async () => {
  const platform = await realAdmission();
  try {
    const box = fakeBox(await healthyName(60 * DAY));
    await state.updateNamesLifecycleState((current) => ({ ...current, nextCheckAt: new Date(NOW + 5 * HOUR).toISOString() }));
    assert.equal(await maintenance.namesMaintenanceDue(box.now()), false);
    box.io.exclusive = platform.exclusive;
    platform.reserve();
    assert.equal(await maintenance.runNamesMaintenance(box.io), 'postponed');
    platform.release();
    box.advance(maintenance.LOOP_TICK_MS);
    assert.equal(await maintenance.namesMaintenanceDue(box.now()), true);
    assert.equal(await maintenance.runDueNamesMaintenance(box.io), true);
    assert.equal(box.count('heartbeat'), 1);
    // Checked: due again only at nextCheckAt.
    assert.equal(await maintenance.namesMaintenanceDue(box.now()), false);
  } finally { platform.release(); }
});

test('a request cut off by a System update between its tries is sent again with the same key, not a new one', async () => {
  // Try 1 may have reached the broker (a timeout); the update reserves the platform before try 2, which is refused.
  const platform = await realAdmission();
  try {
    const box = fakeBox(await healthyName(20 * DAY));
    box.io.exclusive = platform.exclusive;
    const sent: string[] = [];
    const requestCertificate = box.io.requestCertificate;
    box.io.requestCertificate = async (name, csr, terms) => {
      sent.push(csr);
      if (sent.length === 1) {
        platform.reserve();
        await platform.exclusive(async () => undefined);
      }
      return requestCertificate(name, csr, terms);
    };
    assert.equal(await maintenance.runNamesMaintenance(box.io), 'postponed');
    assert.equal(box.count('store'), 0);
    assert.notEqual((await state.readNamesLifecycleState())?.status, 'attention');

    platform.release();
    box.io.generateCsr = async () => ({ keyPem: 'a second key that must not be used', csrPem: 'csr-2' });
    assert.equal(await maintenance.runNamesMaintenance(box.io), 'checked');
    // The same CSR again (the broker answers a repeat with the same job), and the first key goes in.
    assert.deepEqual(sent, ['csr', 'csr']);
    assert.deepEqual(box.calls.store, [[NEW_KEY]]);
    assert.equal((await state.readNamesLifecycleState())?.status, 'healthy');
  } finally { platform.release(); }
});

test('a check that fails after the name was replaced, or set up again, leaves the new setup as it is', async () => {
  for (const next of [{ name: 'new-name', fqdn: 'new-name.ui.bingo' }, {}]) {
    const box = fakeBox(await healthyName(20 * DAY), { broker: () => unreachable() });
    box.io.terms = async () => {
      // Released and a name (another, or the same again) in setup while the check ran; then the broker fails it.
      await state.updateNamesLifecycleState((current) => ({ ...current, ...next, status: 'provisioning', lastError: null, nextCheckAt: null }));
      throw unreachable();
    };
    const error = await run(box);
    assert.ok(error instanceof TypeError);
    const saved = await state.readNamesLifecycleState();
    assert.equal(saved?.name, 'name' in next ? 'new-name' : NAME);
    assert.equal(saved?.status, 'provisioning');
    assert.equal(saved?.lastError, null);
    assert.equal(saved?.nextCheckAt, null);
  }
});
