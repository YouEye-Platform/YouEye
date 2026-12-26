/**
 * Bridges and network ACLs as Incus answered them, kept while its event stream says they have not changed.
 *
 * One bridge's or ACL's own read makes Incus work out which instances use it: on a box with sixty app containers about
 * 0.04 s of its CPU for a bridge and 0.12 s for an ACL. The network pass compares both for every running app, every 30
 * seconds, though they change only when an app is installed, updated, connected or removed.
 *
 * So an answer is reused until
 * - an Incus lifecycle event names the object (`network-*`, `network-acl-*`; `default-route-watch.ts` has the stream),
 *   whoever changed it;
 * - this process changes it (`network-changes.ts`: before the event arrives);
 * - the event stream ends, or opens again (what happened in between is not known);
 * - its time is over: KEPT_READ_MS to twice that, drawn for each read so that they never all come due in one pass.
 * Without the stream nothing is kept: every read asks Incus, as before.
 *
 * Only for looking (`used_by` may be old: an instance that starts to use a bridge changes the instance, not the
 * bridge). A repair reads what it changes from Incus.
 *
 * Kept on `globalThis` (see `network-changes.ts`): every bundle in the process shares one store.
 */
import { onIncusChange } from './network-changes';

/** The shortest time an answer is reused; the longest is twice that. The guard against an event that never came. */
export const KEPT_READ_MS = 20 * 60_000;
/** Reads asked this soon after the stream opened are not kept: Incus may add the listener after its handshake. */
const STREAM_SETTLE_MS = 5_000;

type Answer = { type?: string; status_code?: number; metadata?: unknown };

interface Store {
  /** When the event stream opened; null while there is none. */
  streamSince: number | null;
  kept: Map<string, { answer: unknown; at: number; until: number }>;
  /** Counts forgets: a read started before one of its object (or of all) is not kept. */
  tick: number;
  forgotAt: Map<string, number>;
  allForgotAt: number;
}

const STORE = Symbol.for('youeye.kept-incus-reads');
function store(): Store {
  const holder = globalThis as unknown as Record<symbol, Store | undefined>;
  return holder[STORE] ??= { streamSince: null, kept: new Map(), tick: 0, forgotAt: new Map(), allForgotAt: 0 };
}

/** The object `path` or event source names, when it is one of the kept kinds: `/1.0/networks/<n>`, `/1.0/network-acls/<n>`. */
function keptPath(path: string): string | undefined {
  return /^\/1\.0\/(?:networks|network-acls)\/[^/?]+(?=\?|$)/.exec(path)?.[0];
}

function forget(path?: string): void {
  const current = store();
  current.tick += 1;
  if (path) {
    current.kept.delete(path);
    current.forgotAt.set(path, current.tick);
  } else {
    current.kept.clear();
    current.forgotAt.clear();
    current.allForgotAt = current.tick;
  }
}

/** The event stream opened (`true`) or ended: what was kept is forgotten either way. */
export function incusEventsWatched(open: boolean, now = Date.now()): void {
  store().streamSince = open ? now : null;
  forget();
}

/** Whether Incus's events are watched now, so that a kept answer is one that has not changed. */
export function incusEventsLive(now = Date.now()): boolean {
  const since = store().streamSince;
  return since !== null && now - since >= STREAM_SETTLE_MS;
}

/** An Incus lifecycle event: a change to a bridge or ACL forgets it, one whose name is not plain forgets all. */
export function noteIncusEvent(event: { action: string; source: string }): void {
  if (!event.action.startsWith('network-')) return;
  // A rename names the new object; the old name's kept answer goes with everything else.
  forget(event.action.endsWith('-renamed') ? undefined : keptPath(event.source));
}

onIncusChange('kept-reads', (change) => {
  if (change.network !== undefined) forget(change.network === null ? undefined : `/1.0/networks/${encodeURIComponent(change.network)}`);
  if (change.acl !== undefined) forget(change.acl === null ? undefined : `/1.0/network-acls/${encodeURIComponent(change.acl)}`);
});

/** Read these from Incus next time: what was kept of them did not match what the box should have. */
export function forgetKeptReads(...paths: string[]): void {
  for (const path of paths) forget(path);
}

/** The kept answer of `path`, or undefined: not a kept kind, never read, forgotten or past its time. */
export function keptIncusAnswer<T>(path: string, now = Date.now()): T | undefined {
  const entry = store().kept.get(path);
  if (!entry || now < entry.at || now >= entry.until) return undefined;
  return structuredClone(entry.answer) as T;
}

/** Ask Incus with `read`, and keep the answer when `path` is a bridge or an ACL and nothing changed it meanwhile. */
export async function readAndKeep<T>(path: string, read: () => Promise<T>, now: () => number = Date.now): Promise<T> {
  const current = store();
  const started = current.tick;
  const at = now();
  const answer = await read();
  const { type, status_code: status = 200, metadata } = (answer ?? {}) as Answer;
  if (keptPath(path) === path && type !== 'error' && status < 400 && metadata
    && incusEventsLive(at)
    && current.allForgotAt <= started && (current.forgotAt.get(path) ?? 0) <= started) {
    current.kept.set(path, { answer: structuredClone(answer), at, until: at + KEPT_READ_MS * (1 + Math.random()) });
  }
  return answer;
}

/** The kept answer of `path`, or a read of it that is kept. */
export async function keptIncusRead<T>(path: string, read: () => Promise<T>): Promise<T> {
  return keptIncusAnswer<T>(path) ?? readAndKeep(path, read);
}
