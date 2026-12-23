import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForSpineReady } from '../src/lib/spine/readiness';
import { startMarket, flushQueueHealth, reportQueueHealth } from '../src/lib/market/queue-startup';
import { PlatformDatabaseUnavailableError } from '../src/lib/postgres/platform-transport';

test('Spine answers immediately or after three socket failures', async () => {
  for (const failures of [0, 3]) {
    let attempts = 0;
    assert.equal(await waitForSpineReady({ retryMs: 1 }, async () => {
      if (++attempts <= failures) throw new Error('ENOENT /private');
    }), null);
    assert.equal(attempts, failures + 1);
  }
});
test('Spine deadlines retain a safe reason and bound even hung probes', async () => {
  const options = { timeoutMs: 25, retryMs: 1, probeTimeoutMs: 4 };
  assert.equal(await waitForSpineReady(options, async () => { throw new Error('ENOENT /private'); }), 'ENOENT');
  assert.equal(await waitForSpineReady(options, () => new Promise(() => {})), 'ETIMEDOUT');
});
test('journal damage stops immediately, unavailable services stop at ten minutes', async () => {
  for (const [error, expected, why] of [
    [new Error('record names no app'), 0, /damaged/],
    [new PlatformDatabaseUnavailableError('offline'), 600000, /database/],
    [Object.assign(new Error(), { name: 'SpineTransportError' }), 600000, /Spine/],
    [new Error('Incus authenticated API readiness exhausted'), 600000, /Incus/],
  ] as const) {
    let elapsed = 0;
    let stopped = '';
    const passed = await startMarket(async () => { throw error; }, async () => assert.fail(), {
      ready: async () => null, now: () => elapsed, sleep: async ms => { elapsed += ms; },
      stop: message => { stopped = message!; }, report: async body => { assert.equal(body, stopped); },
    });
    assert.equal(passed, false);
    assert.equal(elapsed, expected);
    assert.match(stopped, why);
    assert.match(stopped, /Settings → System → Services/);
  }
});
test('Health catches up after an unavailable registry and resolves on start', async () => {
  const events: string[] = [];
  let down = true;
  const registry = {
    observeIssue: async (issue: { id: string; body: string }) => {
      if (down) throw new Error('offline');
      events.push(issue.id + issue.body);
      return null;
    },
    resolveIssue: async (id: string) => { events.push(id); },
  };
  await reportQueueHealth('Spine did not answer.', registry);
  down = false;
  await flushQueueHealth(registry);
  await reportQueueHealth(null, registry);
  assert.deepEqual(events, ['market.app-queue.stoppedSpine did not answer.', 'market.app-queue.stopped']);
});
