import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOX_STARTING_MESSAGE,
  BoxStartingError,
  boxNotReady,
  isBoxStarting,
  NAMES_UNREACHABLE_MESSAGE,
  NamesUnreachableError,
  boxWaitingMessage,
  BoxPartStoppedError,
  boxReadiness,
  namesServiceAnswers,
  recoveryProbes,
  restoreProbes,
  stoppedAnswer,
  waitForBoxReady,
  type BoxProbes,
} from '../src/lib/health/box-ready';

/** A fake clock: sleeping moves it on, nothing really waits. */
function clock() {
  let now = 0;
  return { now: () => now, sleep: async (ms: number) => { now += ms; } };
}

function probes(answersAfterMs: Partial<Record<keyof BoxProbes, number>>, time: () => number): BoxProbes {
  const part = (name: keyof BoxProbes) => async () => {
    const after = answersAfterMs[name] ?? 0;
    return Number.isFinite(after) && time() >= after;
  };
  return {
    pointer: part('pointer'), identity: part('identity'), caddy: part('caddy'), pihole: part('pihole'), control: part('control'),
    ...('names' in answersAfterMs ? { names: part('names') } : {}),
  };
}

test('a ready box is not waited for', async () => {
  const c = clock();
  const seen: string[][] = [];
  await waitForBoxReady({ probes: probes({}, c.now), ...c, onWaiting: (parts) => seen.push(parts) });
  assert.equal(c.now(), 0);
  assert.deepEqual(seen, []);
});

test('YouEye AI answering only after 40 s: the wait goes on until it does, then returns', async () => {
  const c = clock();
  const seen: string[][] = [];
  await waitForBoxReady({
    probes: probes({ pointer: 40_000, pihole: 10_000 }, c.now), ...c, pollMs: 3_000,
    onWaiting: (parts) => seen.push(parts),
  });
  assert.ok(c.now() >= 40_000 && c.now() < 45_000, `returned at ${c.now()}`);
  // Each change of what is still starting is reported once.
  assert.deepEqual(seen, [['pointer', 'pihole'], ['pointer']]);
});

test('a part that never answers: refused after 3 minutes with the parts named', async () => {
  const c = clock();
  const error = await waitForBoxReady({ probes: probes({ pointer: Infinity }, c.now), ...c }).then(
    () => assert.fail('expected a refusal'),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof BoxStartingError);
  assert.ok(isBoxStarting(error));
  assert.equal(error.status, 409);
  assert.equal(error.code, 'box_starting');
  assert.deepEqual(error.waitingFor, ['pointer']);
  assert.ok(error.message.startsWith(BOX_STARTING_MESSAGE));
  assert.match(error.message, /YouEye AI/);
  assert.equal(c.now(), 180_000);
});

test('a probe that throws counts as not answering', async () => {
  const failing: BoxProbes = {
    pointer: async () => { throw new Error('ECONNREFUSED'); },
    identity: async () => true,
    caddy: async () => true,
    pihole: async () => false,
    control: async () => true,
  };
  assert.deepEqual(await boxNotReady(failing), ['pointer', 'pihole']);
});

test('the Control Panel\'s start-up pass still running: the change waits for it too', async () => {
  const c = clock();
  const seen: string[][] = [];
  await waitForBoxReady({ probes: probes({ control: 20_000 }, c.now), ...c, onWaiting: (parts) => seen.push(parts) });
  assert.ok(c.now() >= 20_000 && c.now() < 25_000, `returned at ${c.now()}`);
  assert.deepEqual(seen, [['control']]);
});

test('startupReconciliationSettled follows the start-up pass', async () => {
  const { runStartupReconciliation, startupReconciliationSettled } = await import('../src/lib/incus/startup-reconciliation');
  let finish!: () => void;
  const routes = new Promise<void>((resolve) => { finish = resolve; });
  const pass = runStartupReconciliation({
    ready: async () => undefined, bootstrap: async () => undefined, apps: async () => ({ unresolved: [] }),
    autostartOrder: async () => undefined, autorestart: async () => undefined, routes: () => routes, watchdog: async () => undefined,
  }, { attempts: 1 });
  assert.equal(startupReconciliationSettled(), false);
  finish();
  await pass;
  assert.equal(startupReconciliationSettled(), true);
});

test('a Name right after boot: the parts answer first, the Names service a while later; the change waits for both', async () => {
  const c = clock();
  const seen: string[][] = [];
  await waitForBoxReady({ probes: probes({ pihole: 15_000, names: 45_000 }, c.now), ...c, onWaiting: (parts) => seen.push(parts) });
  assert.ok(c.now() >= 45_000 && c.now() < 50_000, `returned at ${c.now()}`);
  assert.deepEqual(seen, [['pihole', 'names'], ['names']]);
  assert.match(boxWaitingMessage(['names']), /YouEye Names service/);
});

test('the Names service never answering on a box that is up: refused as names_unreachable, not "still starting"', async () => {
  const c = clock();
  const error = await waitForBoxReady({ probes: probes({ names: Infinity }, c.now), ...c }).then(
    () => assert.fail('expected a refusal'),
    (caught: unknown) => caught,
  );
  assert.ok(error instanceof NamesUnreachableError);
  assert.equal(error.code, 'names_unreachable');
  assert.equal(error.status, 409);
  assert.equal(error.message, NAMES_UNREACHABLE_MESSAGE);
  assert.equal(isBoxStarting(error), false);
  // With a part of the box still starting too, it is the box that is starting.
  const both = await waitForBoxReady({ probes: probes({ names: Infinity, pointer: Infinity }, c.now), ...c }).catch((caught: unknown) => caught);
  assert.ok(both instanceof BoxStartingError);
  assert.deepEqual(both.waitingFor, ['pointer', 'names']);
});

test('the Names probe waits on no answer and on an error answer, and goes ahead on any document it cannot accept', async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  const answer = (reply: () => Promise<Response>) => {
    globalThis.fetch = (async (url: string | URL | Request) => { asked.push(String(url)); return reply(); }) as typeof fetch;
  };
  try {
    answer(async () => { throw new TypeError('fetch failed'); });
    assert.equal(await namesServiceAnswers(), false, 'no way out yet');
    answer(async () => new Response('busy', { status: 503 }));
    assert.equal(await namesServiceAnswers(), false, 'a 503');
    answer(async () => new Response('slow down', { status: 429 }));
    assert.equal(await namesServiceAnswers(), false, 'a 429');
    answer(async () => new Response('not json', { status: 200 }));
    assert.equal(await namesServiceAnswers(), true, 'an answer it cannot accept fails the change at its own step');
    answer(async () => new Response(JSON.stringify({ service: {} }), { status: 200 }));
    assert.equal(await namesServiceAnswers(), true);
    // Asked afresh each time (force), never from the cache.
    assert.equal(asked.length, 5);
    assert.ok(asked.every((url) => url.endsWith('/v1/service-info')), asked.join(' '));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('Pi-hole stopped by a person: refused at once as stopped, naming it, not as "still starting"', async () => {
  const c = clock();
  const seen: string[][] = [];
  const error = await waitForBoxReady({
    probes: { ...probes({}, c.now), pihole: async () => 'stopped' }, ...c, onWaiting: (parts) => seen.push(parts),
  }).then(() => assert.fail('expected a refusal'), (caught: unknown) => caught);
  assert.ok(error instanceof BoxPartStoppedError);
  assert.equal(error.code, 'box_part_stopped');
  assert.equal(error.status, 409);
  assert.deepEqual(error.parts, ['pihole']);
  assert.equal(error.message, 'The network shield is stopped, and this change needs it. The box starts it again by itself within a few minutes, or you can start it now from Health; then try again.');
  assert.equal(isBoxStarting(error), false);
  assert.equal(c.now(), 0, 'no wait for a part nothing will start');
  assert.deepEqual(seen, []);
});

test('Pi-hole not started yet by Incus after a boot: waited for; refused as stopped if it never starts', async () => {
  const c = clock();
  let pihole: boolean | 'not-started' = 'not-started';
  const starting = { ...probes({}, c.now), pihole: async () => (c.now() >= 30_000 ? (pihole = true) : pihole) };
  await waitForBoxReady({ probes: starting, ...c });
  assert.ok(c.now() >= 30_000 && c.now() < 35_000, `returned at ${c.now()}`);

  const never = clock();
  const error = await waitForBoxReady({ probes: { ...probes({}, never.now), pihole: async () => 'not-started' }, ...never })
    .catch((caught: unknown) => caught);
  assert.ok(error instanceof BoxPartStoppedError);
  assert.deepEqual(error.parts, ['pihole']);
  assert.equal(never.now(), 180_000);
});

test('boxReadiness tells the stopped parts from those still starting', async () => {
  const readiness = await boxReadiness({
    pointer: async () => false, identity: async () => true, caddy: async () => 'not-started', pihole: async () => 'stopped',
  });
  assert.deepEqual(readiness, { waiting: ['pointer', 'caddy', 'pihole'], stopped: ['pihole'], down: ['caddy', 'pihole'] });
});

test('a stopped Pi-hole: stopped by a person, or not started yet since the boot (Spine starts it; boot.autostart is false)', () => {
  const stopped = (config: Record<string, string>) => stoppedAnswer({ status: 'Stopped', config });
  assert.equal(stoppedAnswer({ status: 'Running', config: { 'volatile.last_state.power': 'RUNNING' } }), null);
  // As on a box: Spine keeps boot.autostart false; Incus keeps the power state the box went down with.
  assert.equal(stopped({ 'boot.autostart': 'false', 'volatile.last_state.power': 'RUNNING' }), 'not-started');
  assert.equal(stopped({ 'boot.autostart': 'false', 'volatile.last_state.power': 'STOPPED' }), 'stopped');
  assert.equal(stopped({ 'boot.autostart': 'false' }), 'stopped');
});

test('the wait runs out with Pi-hole not started and another part not answering: "still starting", naming both', async () => {
  const c = clock();
  const error = await waitForBoxReady({
    probes: { ...probes({ identity: Infinity }, c.now), pihole: async () => 'not-started' }, ...c,
  }).catch((caught: unknown) => caught);
  assert.ok(error instanceof BoxStartingError);
  assert.deepEqual(error.waitingFor, ['identity', 'pihole']);
});

test('putting an old name back waits only for YouEye AI, Caddy and the start-up pass', () => {
  assert.deepEqual(Object.keys(restoreProbes).sort(), ['caddy', 'control', 'pointer']);
  assert.deepEqual(Object.keys(recoveryProbes('resume')).sort(), ['caddy', 'control', 'identity', 'pihole', 'pointer']);
});
