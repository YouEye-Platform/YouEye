/**
 * Following the claim of a YouEye Names address, right after the human check. The claim can take minutes, and the
 * start's one answer may never come: a phone locks, a page sleeps, a Wi-Fi changes. So the page sends the start and
 * also asks the server what became of it; whichever knows first decides, once. Setup and Settings share this.
 */

/**
 * What the server says about its name and the claim: `starting`, `startError`, and `startAttempt`, the start those two
 * speak of (lib/youeye-names/provision.ts).
 */
export interface ClaimStatus {
  held: { name: string; fqdn: string } | null;
  starting: { name: string; fqdn: string } | null;
  startError: string | null;
  startAttempt: string | null;
}

/** The start's own answer: `error` is what the server said in words, null when the answer was not the server's. */
export type ClaimStart = { ok: true } | { ok: false; error: string | null } | 'signIn';

export type ClaimOutcome =
  /** The name is this server's; its certificate comes in the background. */
  | { kind: 'held'; name: string; fqdn: string }
  /** This server holds another name (an earlier claim, another browser). */
  | { kind: 'other'; name: string; fqdn: string }
  | { kind: 'failed'; message: string }
  /** The check never reached the server, or the server restarted during the claim: nothing under way, nothing held. */
  | { kind: 'lost' }
  | { kind: 'signIn' };

export const FIRST_QUESTION_MS = 3_000;
export const QUESTION_EVERY_MS = 2_000;
export const QUESTION_LIMIT_MS = 8_000;
/** A start unanswered this long, with nothing under way on the server, did not arrive. */
export const START_LIMIT_MS = 20_000;

export interface ClaimClock {
  now(): number;
  setTimer(work: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
}

const pageClock: ClaimClock = {
  now: () => performance.now(),
  setTimer: (work, ms) => setTimeout(work, ms),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** A mark of one start's own. Setup's first pages come over plain HTTP, where `crypto.randomUUID` is missing. */
function newAttempt(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The page is back: shown again, taken from the back/forward cache, or online again. */
export function onPageBack(ask: () => void): () => void {
  const shown = () => { if (document.visibilityState === 'visible') ask(); };
  document.addEventListener('visibilitychange', shown);
  window.addEventListener('pageshow', ask);
  window.addEventListener('online', ask);
  return () => {
    document.removeEventListener('visibilitychange', shown);
    window.removeEventListener('pageshow', ask);
    window.removeEventListener('online', ask);
  };
}

export interface ClaimFollowOptions {
  fqdn: string;
  /** Sends the claim, with `attempt` in it. Left out when it was sent before this page loaded. */
  start?: (signal: AbortSignal, attempt: string) => Promise<ClaimStart>;
  /** Asks the server; it rejects when the server does not answer. */
  status: (signal: AbortSignal) => Promise<ClaimStatus | 'signIn'>;
  /** The server stopped answering (true), or answers again (false). The question goes on by itself. */
  onAway?: (away: boolean) => void;
  clock?: ClaimClock;
  onBack?: (ask: () => void) => () => void;
}

/** Follows one claim to its end: `done` settles once, and never after `stop`. */
export function followNamesClaim(options: ClaimFollowOptions): { done: Promise<ClaimOutcome>; stop: () => void } {
  const clock = options.clock ?? pageClock;
  const startedAt = clock.now();
  const starting = new AbortController();
  const attempt = options.start ? newAttempt() : null;
  /** What is known of the start: on its way, answered with words, or without an answer of the server's. */
  let start: 'open' | 'gone' | { error: string } = options.start ? 'open' : 'gone';
  /** This claim was under way on the server: once it no longer is, it has ended. */
  let seenUnderWay = false;
  let away = false;
  let ended = false;
  let nextQuestion: unknown = null;
  let question: { abort: AbortController; limit: unknown } | null = null;
  let settle!: (outcome: ClaimOutcome) => void;
  const done = new Promise<ClaimOutcome>((resolve) => { settle = resolve; });

  const forget = () => {
    if (nextQuestion !== null) clock.clearTimer(nextQuestion);
    nextQuestion = null;
    if (question) { clock.clearTimer(question.limit); question.abort.abort(); }
    question = null;
  };
  const stop = () => {
    if (ended) return;
    ended = true;
    forget();
    starting.abort();
    unsubscribe();
  };
  const end = (outcome: ClaimOutcome) => { if (!ended) { stop(); settle(outcome); } };
  const setAway = (next: boolean) => { if (away !== next) { away = next; options.onAway?.(next); } };

  /** Whether the start's fate is no longer open: answered, or unanswered for so long that it did not arrive. */
  const startIsOver = () => start !== 'open' || clock.now() - startedAt >= START_LIMIT_MS;

  const decide = (status: ClaimStatus): ClaimOutcome | null => {
    if (status.held) return { kind: status.held.fqdn === options.fqdn ? 'held' : 'other', ...status.held };
    // What the server says of a start is this claim's only with its mark: it may be an earlier try's, or another
    // browser's. A page that sent none takes any.
    const mine = attempt === null || status.startAttempt === attempt;
    if (status.starting) { seenUnderWay ||= mine; return null; }
    if (status.startError && mine) return { kind: 'failed', message: status.startError };
    if (!seenUnderWay && !startIsOver()) return null;
    if (typeof start === 'object') return { kind: 'failed', message: start.error };
    return { kind: 'lost' };
  };

  const askIn = (ms: number) => {
    if (nextQuestion !== null) clock.clearTimer(nextQuestion);
    nextQuestion = clock.setTimer(() => { nextQuestion = null; ask(); }, ms);
  };
  /** Ask now; a question still open is given up (after a sleep its connection may be dead). */
  const ask = () => {
    if (ended) return;
    forget();
    const abort = new AbortController();
    const current = { abort, limit: null as unknown };
    const askedAt = clock.now();
    question = current;
    const answered = (apply: () => void) => {
      if (ended || question !== current) return;
      clock.clearTimer(current.limit);
      question = null;
      apply();
      if (!ended && !question && nextQuestion === null) askIn(QUESTION_EVERY_MS);
    };
    const noAnswer = () => {
      // The start's own words need no second opinion from a server that stopped answering.
      if (typeof start === 'object') end({ kind: 'failed', message: start.error });
      else setAway(true);
    };
    current.limit = clock.setTimer(() => {
      // Far past the limit: the page slept, so nothing is known about the server. Ask anew.
      if (clock.now() - askedAt >= 2 * QUESTION_LIMIT_MS) { if (question === current) ask(); return; }
      answered(noAnswer);
      abort.abort();
    }, QUESTION_LIMIT_MS);
    options.status(abort.signal).then((status) => answered(() => {
      setAway(false);
      const outcome = status === 'signIn' ? { kind: 'signIn' as const } : decide(status);
      if (outcome) end(outcome);
    }), () => answered(noAnswer));
  };

  const unsubscribe = (options.onBack ?? onPageBack)(ask);
  if (options.start) {
    options.start(starting.signal, attempt!).then((answer) => {
      if (ended) return;
      if (answer === 'signIn') return end({ kind: 'signIn' });
      if (answer.ok) return end({ kind: 'held', name: options.fqdn.split('.')[0], fqdn: options.fqdn });
      start = answer.error ? { error: answer.error } : 'gone';
      ask();
    }, () => { if (!ended) { start = 'gone'; ask(); } });
    askIn(FIRST_QUESTION_MS);
  } else {
    ask();
  }
  return { done, stop };
}

type JsonObject = Record<string, unknown>;
const named = (value: unknown): { name: string; fqdn: string } | null => {
  const entry = value as { name?: unknown; fqdn?: unknown } | null | undefined;
  return typeof entry?.name === 'string' && typeof entry.fqdn === 'string' ? { name: entry.name, fqdn: entry.fqdn } : null;
};

async function claimAnswer(response: Response, held: (body: JsonObject) => unknown): Promise<ClaimStatus | 'signIn'> {
  if (response.status === 401 || response.status === 403) return 'signIn';
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json() as JsonObject;
  return {
    held: named(held(body)),
    starting: named(body.starting),
    startError: typeof body.startError === 'string' ? body.startError : null,
    startAttempt: typeof body.startAttempt === 'string' ? body.startAttempt : null,
  };
}

/** GET /api/setup/names/status */
export const setupClaimStatus = (response: Response) =>
  claimAnswer(response, (body) => body.stage && body.stage !== 'none' ? body : null);

/** GET /api/tls/youeye-names/status?claim=1 (Settings) */
export const settingsClaimStatus = (response: Response) =>
  claimAnswer(response, (body) => body.active ? body.state : null);

/** The answer of either start route. */
export async function claimStartAnswer(response: Response): Promise<ClaimStart> {
  if (response.status === 401) return 'signIn';
  if (response.ok) return { ok: true };
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return { ok: false, error: typeof body?.error === 'string' && body.error ? body.error : null };
}
