/** Settings: a removal whose answer got lost is looked after until the app is gone (removal-outcome.ts). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { REMOVAL_LOOKS, answerLost, removalOutcome } from '../src/components/market/removal-outcome';

const list = (...ids: string[]) => Response.json({ apps: ids.map((id) => ({ id })) });

function looks(answers: Array<() => Response>, stopped?: () => boolean, refused?: boolean) {
  const seen = { waited: 0, asked: 0 };
  return { seen, run: () => removalOutcome('demo', { stopped, refused,
    wait: async (ms) => { seen.waited += ms; },
    fetch: (async () => answers[Math.min(seen.asked++, answers.length - 1)]()) as typeof fetch }) };
}

test('the app goes a little later: removed', async () => {
  const world = looks([() => list('demo', 'notes'), () => { throw new TypeError('fetch failed'); }, () => new Response('', { status: 502 }), () => list('notes')]);
  assert.equal(await world.run(), 'removed');
  assert.equal(world.seen.waited, 5 * REMOVAL_LOOKS.every);
});

test('one list without the app is not enough', async () => {
  const world = looks([() => list('notes'), () => list('demo', 'notes')]);
  assert.equal(await world.run(), 'unknown');
  assert.equal(world.seen.waited, 5 * 60_000, 'five minutes at most');
});

test('a page that was left asks no more', async () => {
  const world = looks([() => list('demo')], () => world.seen.waited > 10_000);
  assert.equal(await world.run(), 'unknown');
  assert.equal(world.seen.asked, 2);
});

test('the browser asked twice: refused as busy or as not installed, but the removal runs or is done', async () => {
  const running = () => Response.json({ apps: [{ id: 'demo', removalUnfinished: true }] });
  assert.equal(await looks([running, running, () => list('notes')], undefined, true).run(), 'removed');
  assert.equal(await looks([() => list('notes')], undefined, true).run(), 'removed');
  // Busy with something else: said at once.
  const busy = looks([() => list('demo')], undefined, true);
  assert.equal(await busy.run(), 'unknown');
  assert.equal(busy.seen.waited, 0);
});

test('only an answer that is not the Control Panel\'s own is lost', () => {
  assert.equal(answerLost(new Response('Bad gateway', { status: 502 })), true);
  assert.equal(answerLost(new Response('', { status: 504 })), true);
  assert.equal(answerLost(Response.json({ errors: ['busy'] }, { status: 503 })), false);
  assert.equal(answerLost(Response.json({ errors: ['busy'] }, { status: 409 })), false);
});
