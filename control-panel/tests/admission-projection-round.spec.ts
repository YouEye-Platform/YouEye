/** One round of the app-access projection at a time: a caller joins it, or asks for one that sees what it just wrote. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAdmissionProjections } from '../src/lib/admission/projection';

const running = globalThis as unknown as Record<symbol, Promise<void> | null | undefined>;
const key = Symbol.for('youeye.admission-projection-running');
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('a caller joins the round under way; one that asks afresh gets the next, also when that round fails', async (t) => {
  const saved = running[key];
  t.after(() => { running[key] = saved; });
  let fail!: (error: Error) => void;
  const first = new Promise<void>((_, reject) => { fail = reject; });
  running[key] = first;
  const owner = first.finally(() => { running[key] = null; });
  owner.catch(() => undefined);

  let joined: unknown;
  let own: unknown;
  const joining = reconcileAdmissionProjections().catch((error) => { joined = error; });
  // There is no YouEye ID here, so a round of its own ends in its own failure.
  const fresh = reconcileAdmissionProjections({ afresh: true }).then(() => { own = 'done'; }, (error) => { own = error; });
  await settle();
  assert.deepEqual([joined, own], [undefined, undefined], 'both wait for the round under way');

  const failure = new Error('dashboard restarting');
  fail(failure);
  await Promise.all([joining, fresh]);
  assert.equal(joined, failure);
  assert.ok(own instanceof Error && own !== failure, 'the failed round is not taken for the fresh one');
  assert.equal(running[key], null);
});
