import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { waitUntilAppAnswers, type AnswerWaitDeps, type ReopenedContainer } from '../src/lib/market/app-answers';
import type { HealthCheckSpec } from '../src/lib/market/types';

/** Checks a container a few times, as health.ts does: `answers` says from which try on it is healthy. */
function app(answers: Record<string, number>, options: Partial<AnswerWaitDeps> = {}) {
  const log: string[] = [];
  const tries: Record<string, number> = {};
  const timeouts: number[] = [];
  const deps: AnswerWaitDeps = {
    pollMs: 5, waiting: (name) => { log.push(`waiting ${name}`); }, closed: async () => false,
    healthCheck: async (name, check, _port, giveUp) => {
      timeouts.push(check.timeout);
      const until = Date.now() + check.timeout;
      while (Date.now() < until && !giveUp()) {
        tries[name] = (tries[name] ?? 0) + 1;
        if (tries[name] >= (answers[name] ?? Infinity)) { log.push(`${name} answers`); return true; }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return false;
    },
    ...options,
  };
  return { deps, log, tries, timeouts };
}
const container = (name: string, timeout = 60_000): ReopenedContainer =>
  ({ name, port: 8000, check: { type: 'http', path: '/', timeout } as HealthCheckSpec });

test('an app healthy on its third try: the wait ends after that try, its database first', async () => {
  const f = app({ db: 1, main: 3 });
  assert.equal(await waitUntilAppAnswers([container('db'), container('main')], f.deps), 'answers');
  assert.equal(f.tries.main, 3);
  assert.deepEqual(f.log, ['waiting db', 'db answers', 'waiting main', 'main answers']);
});

test('an app that never answers: still starting, once its check\'s time or the two minutes of all together are over', async () => {
  const own = app({});
  assert.equal(await waitUntilAppAnswers([container('main', 30)], own.deps), 'starting');
  const together = app({ db: 1 }, { totalMs: 40 });
  assert.equal(await waitUntilAppAnswers([container('db'), container('main'), container('worker')], together.deps), 'starting');
  assert.ok(together.timeouts.every((timeout) => timeout <= 40), together.timeouts.join());
  assert.deepEqual(together.log, ['waiting db', 'db answers', 'waiting main'], 'no time left for the last one');
});

test('a check that cannot be made is made again; it never throws', async () => {
  let calls = 0;
  const f = app({}, { healthCheck: async () => { if (++calls < 3) throw new Error('Incus is busy'); return true; } });
  assert.equal(await waitUntilAppAnswers([container('main')], f.deps), 'answers');
  const never = app({}, { healthCheck: async () => { throw new Error('Incus is busy'); }, closed: async () => { throw new Error('unreadable'); } });
  assert.equal(await waitUntilAppAnswers([container('main', 30)], never.deps), 'starting');
});

test('an app stopped or removed meanwhile ends the wait, and is not said to be starting', async () => {
  let closed = false;
  const f = app({}, { closed: async () => closed });
  setTimeout(() => { closed = true; }, 20);
  const began = Date.now();
  assert.equal(await waitUntilAppAnswers([container('main')], f.deps), 'closed');
  assert.ok(Date.now() - began < 5_000);
});

test('the updater waits only after the update let go of the app, and only for containers that ran before it', () => {
  const updater = readFileSync(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  assert.match(updater, /ranBefore = startOrder\.filter\(\(name\) => transaction\.record\(\)\.originalRunning\[name\]\);/);
  const entry = updater.slice(updater.indexOf('export async function updateMarketApp('));
  const at = ['withAppLifecycle(config.appId', 'if (!result.success || !reopened.length) return result;', 'config.onFinished?.(result);',
    "updateStage: 'answering'", 'await waitUntilAppAnswers(reopened,'].map((text) => entry.indexOf(text));
  assert.ok(at.every((index, i) => index >= 0 && (i === 0 || index > at[i - 1])), at.join());
  assert.match(entry, /return answer === 'starting' \? \{ \.\.\.result, stillStarting: true \} : result;/);
});
