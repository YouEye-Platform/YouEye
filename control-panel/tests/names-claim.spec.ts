// Run: node --import tsx --test tests/names-claim.spec.ts
// The page follows the claim of a YouEye Names address: whichever knows first decides, once.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  claimStartAnswer, followNamesClaim, settingsClaimStatus, setupClaimStatus,
  type ClaimOutcome, type ClaimStart, type ClaimStatus,
} from '../src/lib/setup/names-claim';

const MINE = { name: 'calm-river', fqdn: 'calm-river.names.test' };
const OTHER = { name: 'quiet-wood', fqdn: 'quiet-wood.names.test' };
const NOTHING: ClaimStatus = { held: null, starting: null, startError: null, startAttempt: null };
const UNDER_WAY: ClaimStatus = { ...NOTHING, starting: MINE };
const HELD: ClaimStatus = { ...NOTHING, held: MINE };

/** A page, its clock and a server whose answers each test sets. */
function scene(options: { resumed?: boolean; status?: ClaimStatus } = {}) {
  let now = 0;
  let timers: { at: number; work: () => void }[] = [];
  let asleep = false;
  const back = new Set<() => void>();
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  let attempt = '';
  let answerStart!: (answer: ClaimStart) => void;
  let loseStart!: (error: Error) => void;
  const seen = {
    asked: [] as number[], away: [] as boolean[], outcomes: [] as ClaimOutcome[],
    startAborted: false, openQuestions: 0,
  };
  const server = {
    /** null: no answer at all (the question stays open). */
    status: (options.status ?? NOTHING) as ClaimStatus | 'signIn' | 'refused' | null,
    late: [] as ((status: ClaimStatus) => void)[],
  };
  const follower = followNamesClaim({
    fqdn: MINE.fqdn,
    start: options.resumed ? undefined : (signal, mark) => new Promise((resolve, reject) => {
      attempt = mark;
      answerStart = resolve; loseStart = reject;
      signal.addEventListener('abort', () => { seen.startAborted = true; reject(new Error('aborted')); });
    }),
    status: (signal) => {
      seen.asked.push(now);
      const answer = server.status;
      if (answer === 'refused') return Promise.reject(new TypeError('Failed to fetch'));
      if (answer !== null) return Promise.resolve(answer);
      seen.openQuestions++;
      return new Promise((resolve, reject) => {
        server.late.push(resolve);
        signal.addEventListener('abort', () => { seen.openQuestions--; reject(new Error('aborted')); });
      });
    },
    onAway: (away) => { seen.away.push(away); },
    clock: {
      now: () => now,
      setTimer: (work, ms) => { const timer = { at: now + ms, work }; timers.push(timer); return timer; },
      clearTimer: (timer) => { timers = timers.filter((other) => other !== timer); },
    },
    onBack: (ask) => { back.add(ask); return () => back.delete(ask); },
  });
  void follower.done.then((outcome) => { seen.outcomes.push(outcome); });
  const page = {
    /** Time passes; while the page sleeps no timer fires. */
    async pass(ms: number) {
      await flush();
      const end = now + ms;
      while (!asleep) {
        const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        now = Math.max(now, next.at);
        timers = timers.filter((timer) => timer !== next);
        next.work();
        await flush();
      }
      now = end;
    },
    sleep() { asleep = true; },
    async wake() { asleep = false; for (const ask of [...back]) ask(); await flush(); },
    async startAnswers(answer: ClaimStart) { answerStart(answer); await flush(); },
    async startIsLost() { loseStart(new TypeError('Failed to fetch')); await flush(); },
  };
  return { server, seen, page, follower, attempt: () => attempt, listening: () => back.size, pending: () => timers.length };
}

test('the start’s answer decides when it comes first', async () => {
  const { page, seen, listening, pending } = scene();
  await page.pass(2_000);
  await page.startAnswers({ ok: true });
  assert.deepEqual(seen.outcomes, [{ kind: 'held', ...MINE }]);
  assert.deepEqual(seen.asked, [], 'a quick claim asks nothing');
  assert.equal(listening(), 0);
  assert.equal(pending(), 0);
});

test('a start whose answer never comes: the status decides, from 3 s on and every 2 s', async () => {
  const { page, seen, server } = scene();
  server.status = UNDER_WAY;
  await page.pass(7_500);
  assert.deepEqual(seen.asked, [3_000, 5_000, 7_000]);
  assert.deepEqual(seen.outcomes, []);
  await page.pass(90_000);
  assert.deepEqual(seen.outcomes, [], 'a claim may take as long as it takes');
  server.status = HELD;
  await page.pass(2_000);
  assert.deepEqual(seen.outcomes, [{ kind: 'held', ...MINE }]);
  assert.equal(seen.startAborted, true, 'the connection is given back');
});

test('a start answered after the status decided moves on once', async () => {
  const { page, seen, server } = scene();
  server.status = HELD;
  await page.pass(3_000);
  await page.startAnswers({ ok: true });
  await page.pass(60_000);
  assert.deepEqual(seen.outcomes, [{ kind: 'held', ...MINE }]);
  assert.deepEqual(seen.asked, [3_000]);
});

test('a page asleep for 5 minutes asks at once when it is back', async () => {
  const { page, seen, server } = scene();
  server.status = UNDER_WAY;
  await page.pass(3_500);
  page.sleep();
  await page.pass(300_000);
  server.status = HELD;
  await page.wake();
  assert.deepEqual(seen.outcomes, [{ kind: 'held', ...MINE }]);
  assert.equal(seen.asked.at(-1), 303_500);
  assert.deepEqual(seen.away, []);
});

test('a question left open by the sleep is given up, not taken for a server that is away', async () => {
  const { page, seen, server } = scene();
  server.status = null;
  await page.pass(3_500);
  assert.equal(seen.openQuestions, 1);
  page.sleep();
  await page.pass(300_000);
  server.status = UNDER_WAY;
  await page.wake();
  await page.pass(1_000);
  assert.equal(seen.openQuestions, 0);
  assert.deepEqual(seen.away, []);
  assert.deepEqual(seen.outcomes, []);
  // What the old question answers now is no longer listened to.
  server.late[0](NOTHING);
  await page.pass(1_000);
  assert.deepEqual(seen.outcomes, []);
});

test('another name is held: the address step offers it', async () => {
  const { page, seen, server } = scene();
  server.status = { ...NOTHING, held: OTHER, startError: 'This server already holds another name.' };
  await page.startAnswers({ ok: false, error: 'This server already holds another name.' });
  assert.deepEqual(seen.outcomes, [{ kind: 'other', ...OTHER }]);
});

test('a failed claim gives the plain words, from the start or from the status', async () => {
  const answered = scene();
  await answered.page.startAnswers({ ok: false, error: 'Please wait.' });
  assert.deepEqual(answered.seen.outcomes, [{ kind: 'failed', message: 'Please wait.' }]);

  const lost = scene();
  assert.match(lost.attempt(), /^[0-9a-f]{32}$/);
  lost.server.status = { ...UNDER_WAY, startAttempt: lost.attempt() };
  await lost.page.pass(5_000);
  lost.server.status = { ...NOTHING, startError: 'Please wait.', startAttempt: lost.attempt() };
  await lost.page.pass(2_000);
  assert.deepEqual(lost.seen.outcomes, [{ kind: 'failed', message: 'Please wait.' }]);

  // A start that failed for the browser only: the name is this server's all the same.
  const claimed = scene();
  claimed.server.status = HELD;
  await claimed.page.startIsLost();
  assert.deepEqual(claimed.seen.outcomes, [{ kind: 'held', ...MINE }]);

  // The server's words stand even when it answers nothing after them.
  const gone = scene();
  gone.server.status = 'refused';
  await gone.page.startAnswers({ ok: false, error: 'Please wait.' });
  assert.deepEqual(gone.seen.outcomes, [{ kind: 'failed', message: 'Please wait.' }]);
});

test('an earlier try’s failure is not taken for this claim’s', async () => {
  const { page, seen, server } = scene();
  server.status = { ...NOTHING, startError: 'The earlier try failed.' };
  await page.pass(6_000);
  assert.deepEqual(seen.outcomes, []);
  server.status = UNDER_WAY;
  await page.pass(2_000);
  server.status = HELD;
  await page.pass(2_000);
  assert.deepEqual(seen.outcomes, [{ kind: 'held', ...MINE }]);

  // Nor when this start never arrived: neither at once after it failed for the browser, nor after 20 s.
  const EARLIER = { ...NOTHING, startError: 'The earlier try failed.', startAttempt: '0'.repeat(32) };
  const failed = scene({ status: EARLIER });
  await failed.page.pass(1_000);
  await failed.page.startIsLost();
  assert.deepEqual(failed.seen.outcomes, [{ kind: 'lost' }]);
  const unanswered = scene({ status: EARLIER });
  await unanswered.page.pass(21_500);
  assert.deepEqual(unanswered.seen.outcomes, [{ kind: 'lost' }]);

  // Another browser's claim that ends without a name says nothing about this start, still on its way.
  const beside = scene({ status: { ...UNDER_WAY, startAttempt: '0'.repeat(32) } });
  await beside.page.pass(4_000);
  beside.server.status = EARLIER;
  await beside.page.pass(4_000);
  assert.deepEqual(beside.seen.outcomes, []);
  await beside.page.startAnswers({ ok: true });
  assert.deepEqual(beside.seen.outcomes, [{ kind: 'held', ...MINE }]);
});

test('nothing under way and nothing held: the check did not arrive, at once after a failed start, else after 20 s', async () => {
  const failed = scene();
  await failed.page.pass(1_000);
  await failed.page.startIsLost();
  assert.deepEqual(failed.seen.outcomes, [{ kind: 'lost' }]);

  const unanswered = scene();
  await unanswered.page.pass(19_000);
  assert.deepEqual(unanswered.seen.outcomes, []);
  await unanswered.page.pass(2_500);
  assert.deepEqual(unanswered.seen.outcomes, [{ kind: 'lost' }]);
  assert.equal(unanswered.seen.startAborted, true);

  // The Control Panel restarted during the claim: it was under way, and now nothing is.
  const restarted = scene();
  restarted.server.status = { ...UNDER_WAY, startAttempt: restarted.attempt() };
  await restarted.page.pass(4_000);
  restarted.server.status = NOTHING;
  await restarted.page.pass(2_000);
  assert.deepEqual(restarted.seen.outcomes, [{ kind: 'lost' }]);
});

test('a server that does not answer: the page says so, keeps asking and goes on by itself', async () => {
  const { page, seen, server } = scene();
  server.status = null;
  await page.pass(10_500);
  assert.deepEqual(seen.away, [], 'the question has 8 s');
  await page.pass(1_000);
  assert.deepEqual(seen.away, [true]);
  server.status = 'refused';
  await page.pass(120_000);
  assert.deepEqual(seen.outcomes, [], 'silence is never "did not arrive"');
  assert.deepEqual(seen.away, [true]);
  server.status = UNDER_WAY;
  await page.pass(2_000);
  assert.deepEqual(seen.away, [true, false]);
  server.status = HELD;
  await page.pass(2_000);
  assert.deepEqual(seen.outcomes, [{ kind: 'held', ...MINE }]);
  assert.equal(seen.openQuestions, 0);
});

test('a claim sent before this page loaded is followed from the first answer on', async () => {
  const resumed = scene({ resumed: true, status: UNDER_WAY });
  await resumed.page.pass(0);
  assert.deepEqual(resumed.seen.asked, [0]);
  const over = scene({ resumed: true, status: { ...NOTHING, startError: 'Please wait.' } });
  await over.page.pass(0);
  assert.deepEqual(over.seen.outcomes, [{ kind: 'failed', message: 'Please wait.' }]);
  const nothing = scene({ resumed: true });
  await nothing.page.pass(0);
  assert.deepEqual(nothing.seen.outcomes, [{ kind: 'lost' }]);
});

test('a sign-in that ended is said by either answer; a stopped follower says and asks nothing more', async () => {
  const byStart = scene();
  await byStart.page.startAnswers('signIn');
  assert.deepEqual(byStart.seen.outcomes, [{ kind: 'signIn' }]);
  const byStatus = scene();
  byStatus.server.status = 'signIn';
  await byStatus.page.pass(3_000);
  assert.deepEqual(byStatus.seen.outcomes, [{ kind: 'signIn' }]);
  const stopped = scene();
  stopped.follower.stop();
  await stopped.page.pass(60_000);
  assert.deepEqual([stopped.seen.outcomes, stopped.seen.asked, stopped.listening(), stopped.pending()], [[], [], 0, 0]);
});

test('the answers of both routes read the same', async () => {
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const setup = { name: MINE.name, fqdn: MINE.fqdn, stage: 'certificate_waiting', running: true, error: null, starting: null, startError: null };
  assert.deepEqual(await setupClaimStatus(json(setup)), HELD);
  assert.deepEqual(await setupClaimStatus(json({ ...setup, name: null, fqdn: null, stage: 'none', starting: MINE })), UNDER_WAY);
  assert.deepEqual(await settingsClaimStatus(json({ active: true, state: MINE, starting: null, startError: null })), HELD);
  // A released name is no longer held; an older server says nothing of the claim.
  assert.deepEqual(await settingsClaimStatus(json({ active: false, state: MINE })), NOTHING);
  assert.equal(await setupClaimStatus(json({}, 401)), 'signIn');
  await assert.rejects(setupClaimStatus(json({}, 502)));
  assert.deepEqual(await claimStartAnswer(json(setup)), { ok: true });
  assert.deepEqual(await claimStartAnswer(json({ error: 'Please wait.' }, 409)), { ok: false, error: 'Please wait.' });
  assert.deepEqual(await claimStartAnswer(new Response('<html>', { status: 502 })), { ok: false, error: null });
  assert.equal(await claimStartAnswer(json({}, 401)), 'signIn');
});
