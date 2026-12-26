// Run: node --import tsx --test tests/pihole-ready.spec.ts
// An install sent in the first minute after a boot waits for Pi-hole's web instead of failing at once.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  BoxStartingError, PIHOLE_NOT_ANSWERING_MESSAGE, PIHOLE_READY_WAIT_MS, PIHOLE_START_GRACE_MS, PIHOLE_STOPPED_MESSAGE, PIHOLE_STOPPED_RETRY_MS,
  PiholeNotAnsweringError, PiholeStoppedError, PIHOLE_UNANSWERED_RETRY_MS, probePiholeWeb, waitForPiholeWeb,
} from '../src/lib/apps/pihole-ready';
import { sensitivitySafeInstallError } from '../src/lib/market/install-tracker';

function refused(): Error {
  return new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 10.0.0.2:80'), { code: 'ECONNREFUSED' }) });
}

/**
 * A fake clock and Pi-hole: not started yet since the boot until `startsAt` (Stopped, Incus's last state RUNNING), then
 * Running, refusing until `answersAt`, then answering. `stoppedWhileRunning` makes it a Pi-hole stopped while the box
 * ran; `startedAgo` a Pi-hole Running since that long before the clock's start.
 */
function box(options: { startsAt?: number; answersAt?: number; stoppedWhileRunning?: boolean; startedAgo?: number }) {
  let now = 0;
  const T0 = Date.parse('2026-12-14T10:00:00Z');
  const probes: number[] = [];
  const starts = options.startsAt ?? 0;
  return {
    probes,
    elapsed: () => now,
    io: {
      instance: async () => {
        if (options.stoppedWhileRunning) return { status: 'Stopped', config: { 'volatile.last_state.power': 'STOPPED' } };
        if (now < starts) return { status: 'Stopped', config: { 'volatile.last_state.power': 'RUNNING' } };
        const startedAt = options.startedAgo !== undefined ? T0 - options.startedAgo : T0 + starts;
        return { status: 'Running', config: {}, last_used_at: new Date(startedAt).toISOString() };
      },
      address: async () => '10.0.0.2',
      probe: async () => {
        probes.push(now);
        if (options.answersAt === undefined || now < options.answersAt) throw refused();
      },
      now: () => T0 + now,
      sleep: async (ms: number) => { now += ms; },
    },
  };
}

test('Pi-hole not started yet after a boot, then refusing for 20 s, then answering: the install goes on', async () => {
  const fake = box({ startsAt: 6_000, answersAt: 20_000 });
  await waitForPiholeWeb(fake.io);
  assert.ok(fake.elapsed() >= 20_000 && fake.elapsed() < 25_000, `went on at ${fake.elapsed()} ms`);
  assert.equal(fake.probes[0], 6_000, 'no probe while the container is not started');
});

test('Pi-hole answering at once: no wait', async () => {
  const fake = box({ answersAt: 0, startedAgo: 86_400_000 });
  await waitForPiholeWeb(fake.io);
  assert.equal(fake.elapsed(), 0);
  assert.equal(fake.probes.length, 1);
});

test('Pi-hole starting and never answering: after 90 s the plain message, shown as is by the CLI and the Market', async () => {
  const fake = box({});
  const error = await waitForPiholeWeb(fake.io).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof BoxStartingError);
  assert.equal((error as Error).message, 'The box is still starting; try again in a minute');
  assert.ok(fake.elapsed() <= PIHOLE_READY_WAIT_MS && fake.elapsed() >= PIHOLE_READY_WAIT_MS - 2_000, `gave up at ${fake.elapsed()} ms`);
  // The install job's public message (install-jobs.ts), also through a wrapping error.
  assert.equal(sensitivitySafeInstallError(error), 'The box is still starting; try again in a minute');
  assert.equal(sensitivitySafeInstallError(new Error('Install preflight failed', { cause: error })), 'The box is still starting; try again in a minute');
  // A container that is never started gives the same words.
  const stopped = box({ startsAt: Number.POSITIVE_INFINITY });
  assert.ok(await waitForPiholeWeb(stopped.io).then(() => null, (e: unknown) => e) instanceof BoxStartingError);
  assert.equal(stopped.probes.length, 0);
});

test('Pi-hole stopped while the box runs: looked at again for 5 s only, then the install fails and names it', async () => {
  const fake = box({ stoppedWhileRunning: true });
  const error = await waitForPiholeWeb(fake.io).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof PiholeStoppedError);
  assert.equal(fake.elapsed(), PIHOLE_STOPPED_RETRY_MS);
  assert.equal(fake.probes.length, 0);
  assert.equal(sensitivitySafeInstallError(error), PIHOLE_STOPPED_MESSAGE);
  assert.match(PIHOLE_STOPPED_MESSAGE, /Pi-hole\) is stopped.*Settings → System → Services/);
  assert.doesNotMatch(PIHOLE_STOPPED_MESSAGE, /still starting/);
});

test('Pi-hole\'s container restarting (stopped for a moment, then starting): the install goes on', async () => {
  const fake = box({ answersAt: 4_000, startedAgo: 0 });
  const running = fake.io.instance;
  fake.io.instance = async () => fake.elapsed() < 1_500 ? { status: 'Stopped', config: { 'volatile.last_state.power': 'STOPPED' } } : running();
  await waitForPiholeWeb(fake.io);
  assert.ok(fake.elapsed() >= 4_000 && fake.elapsed() <= 6_000, `went on at ${fake.elapsed()} ms`);
});

test('the app queue hears once when the wait begins, and not at all for a Pi-hole that answers or was stopped', async () => {
  let told = 0;
  await waitForPiholeWeb(box({ startsAt: 6_000, answersAt: 20_000 }).io, PIHOLE_READY_WAIT_MS, () => { told++; });
  assert.equal(told, 1);
  await waitForPiholeWeb(box({ answersAt: 0, startedAgo: 86_400_000 }).io, PIHOLE_READY_WAIT_MS, () => { told++; });
  assert.equal(told, 1, 'no wait, nothing said');
  const stopped = box({ stoppedWhileRunning: true });
  assert.ok(await waitForPiholeWeb(stopped.io, PIHOLE_READY_WAIT_MS, () => { told++; }).then(() => null, (e: unknown) => e) instanceof PiholeStoppedError);
  assert.equal(told, 1, 'a stopped Pi-hole is not waited for');
});

test('Pi-hole running for minutes without answering: asked again for 15 s only; just started: waited for until its start is 2 minutes old', async () => {
  const long = box({ startedAgo: 600_000 });
  const error = await waitForPiholeWeb(long.io).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof PiholeNotAnsweringError);
  assert.ok(long.elapsed() >= PIHOLE_UNANSWERED_RETRY_MS && long.elapsed() <= PIHOLE_UNANSWERED_RETRY_MS + 2_000, `gave up at ${long.elapsed()} ms`);
  assert.equal(sensitivitySafeInstallError(new Error('install', { cause: error })), PIHOLE_NOT_ANSWERING_MESSAGE);

  // A busy moment: one refused probe, then an answer; the install goes on.
  const busy = box({ startedAgo: 600_000, answersAt: 4_000 });
  await waitForPiholeWeb(busy.io);
  assert.equal(busy.elapsed(), 4_000);

  const recent = box({ startedAgo: PIHOLE_START_GRACE_MS - 20_000 });
  const late = await waitForPiholeWeb(recent.io).then(() => null, (e: unknown) => e);
  assert.ok(late instanceof PiholeNotAnsweringError);
  const gaveUp = 20_000 + PIHOLE_UNANSWERED_RETRY_MS;
  assert.ok(recent.elapsed() >= gaveUp && recent.elapsed() <= gaveUp + 4_000, `gave up at ${recent.elapsed()} ms`);
});

test('the real probe: any HTTP answer (401 included) is up; a refused connection or a silent server is not', async () => {
  const listen = async (server: Server) => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  };
  const up = createServer((_request, response) => { response.writeHead(401, { 'Content-Type': 'application/json' }); response.end('{"session":{"valid":false}}'); });
  const upPort = await listen(up);
  try { await probePiholeWeb('127.0.0.1', upPort); } finally { up.close(); }
  // Closed now: refused.
  await assert.rejects(probePiholeWeb('127.0.0.1', upPort));
  // Accepts but never answers: the probe's own timeout.
  const silent = createServer(() => undefined);
  const silentPort = await listen(silent);
  try {
    const started = Date.now();
    await assert.rejects(probePiholeWeb('127.0.0.1', silentPort, 300));
    assert.ok(Date.now() - started < 2_000);
  } finally { silent.closeAllConnections(); silent.close(); }
});

test('the install waits for Pi-hole before it takes the app inventory, not inside the preflight', () => {
  const engine = readFileSync('src/lib/market/engine.ts', 'utf8');
  const install = engine.slice(engine.indexOf('export async function installApp('));
  const wait = install.indexOf("await (await import('../apps/pihole-ready')).waitForPiholeWeb();");
  const inventory = install.indexOf('await withAppInventory(');
  assert.ok(wait > 0 && wait < inventory);
  const preflight = engine.slice(engine.indexOf('async function preflightInstallResources('), engine.indexOf('export async function installApp('));
  assert.doesNotMatch(preflight, /waitForPiholeWeb\(/);
});

test('a full Pi-hole session table gives retry advice without exposing its response', () => {
  const err = Object.assign(new Error('internal diagnostic'), { name: 'PiholeBusyError' });
  assert.match(sensitivitySafeInstallError(err), /Pi-hole.*busy.*try installing/);
  assert.doesNotMatch(sensitivitySafeInstallError(err), /internal diagnostic/);
});
