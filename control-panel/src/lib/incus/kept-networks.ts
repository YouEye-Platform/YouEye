/**
 * The box's Incus networks, kept: what the sign-in peer roles (`lib/auth/client-address.ts`) and the IPv6 gate
 * (`nic-ipv6.ts`) need of them (managed or not, type, config), without asking Incus for the whole list each time.
 *
 * `GET /1.0/networks?recursion=1` makes Incus work out every network's users (`used_by`): it walks every instance
 * once per network, about a second of its CPU on a box with fifty apps (one bridge each). One network's own read
 * (`GET /1.0/networks/<name>`) walks the instances once, and the list of names (`GET /1.0/networks`) not at all. So
 * each read lists the names and reads only the networks it has not kept: a new app's bridge, one this process changed
 * (`network-changes.ts` forgets it), or one kept longer than KEPT_NETWORK_MS (a change made outside the Control Panel).
 *
 * Kept on `globalThis` (see `network-changes.ts`): every bundle in the process shares one store.
 */
import { keptIncusRead } from './kept-reads';
import { onIncusChange } from './network-changes';

/**
 * How long a network read is reused before it is asked for again. While Incus's events are watched that is answered from
 * `kept-reads.ts`, so a network nobody touched is read from Incus every 20 to 40 minutes; a change forgets it at once.
 */
export const KEPT_NETWORK_MS = 10 * 60_000;
const TIMEOUT_MS = 5_000;
const CONCURRENCY = 4;

export interface KeptNetwork {
  name: string;
  managed: boolean;
  type?: string;
  config: Record<string, string>;
}

export interface KeptNetworksRead {
  networks: KeptNetwork[];
  /** False when a network could not be read: `networks` lacks it (and nothing about it is kept). */
  complete: boolean;
}

export type KeptNetworksRequest = <T>(path: string) => Promise<{ type?: string; error?: string; status_code?: number; error_code?: number; metadata?: T }>;

interface Store {
  kept: Map<string, { network: KeptNetwork; at: number }>;
  /** Counts forgets: a read keeps nothing of a network forgotten since it started (or of any, after a forget of all). */
  tick: number;
  forgotAt: Map<string, number>;
  allForgotAt: number;
  /** The background read of expired networks (`expired: 'background'`), one at a time. */
  revalidating: Promise<void> | null;
  /** Each network's read under way (`tick`: when it was asked): a read that needs it joins it. */
  reading: Map<string, { tick: number; promise: Promise<NetworkRead> }>;
  /** CONCURRENCY reads at a time across the store, whichever reads asked them; the rest wait their turn. */
  slots: { free: number; waiting: Array<() => void> };
}

/** One network's read: the network, `gone` (not there), or `failed`. */
type NetworkRead = KeptNetwork | 'gone' | 'failed';

const STORE = Symbol.for('youeye.kept-networks');
function store(): Store {
  const holder = globalThis as unknown as Record<symbol, Store | undefined>;
  return holder[STORE] ??= {
    kept: new Map(), tick: 0, forgotAt: new Map(), allForgotAt: 0, revalidating: null, reading: new Map(),
    slots: { free: CONCURRENCY, waiting: [] },
  };
}

/** Forget the kept read of `name`, or of every network. */
export function forgetKeptNetworks(name?: string | null): void {
  const current = store();
  current.tick += 1;
  if (name) {
    current.kept.delete(name);
    current.forgotAt.set(name, current.tick);
  } else {
    current.kept.clear();
    current.forgotAt.clear();
    current.allForgotAt = current.tick;
  }
}

/**
 * A change to a network whose name is not known: every kept read is past its time (read again before an answer that
 * waits for it, behind one that does not), and no read started before it keeps what it read.
 */
export function expireKeptNetworks(): void {
  const current = store();
  current.tick += 1;
  current.allForgotAt = current.tick;
  for (const entry of current.kept.values()) entry.at = Number.NEGATIVE_INFINITY;
}

onIncusChange('kept-networks', (change) => {
  if (change.network === null) expireKeptNetworks();
  else if (change.network !== undefined) forgetKeptNetworks(change.network);
});

const defaultRequest: KeptNetworksRequest = async (path) => {
  const { incusRequest } = await import('./server');
  // One network's object may be kept from the network pass (kept-reads.ts, while Incus's events are watched).
  return keptIncusRead(path, () => incusRequest('GET', path, undefined, { timeout: TIMEOUT_MS })) as never;
};

function notFound(answer: { error?: string; status_code?: number; error_code?: number } | null, error?: unknown): boolean {
  if (answer && (answer.status_code === 404 || answer.error_code === 404)) return true;
  const message = error instanceof Error ? error.message : answer?.error ?? '';
  return /not found/i.test(message);
}

function forgottenSince(current: Store, name: string, started: number): boolean {
  return current.allForgotAt > started || (current.forgotAt.get(name) ?? 0) > started;
}

type NetworkObject = { managed?: boolean; type?: string; config?: Record<string, string> };

/** Run `read` in one of the store's CONCURRENCY slots. */
async function inSlot<T>(current: Store, read: () => Promise<T>): Promise<T> {
  if (current.slots.free > 0) current.slots.free -= 1;
  else await new Promise<void>((resolve) => current.slots.waiting.push(resolve));
  try {
    return await read();
  } finally {
    const next = current.slots.waiting.shift();
    if (next) next();
    else current.slots.free += 1;
  }
}

/** The request, or a fault once it has taken twice its timeout: a read that never ends must not hold its slot. */
function bounded<T>(answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    answer,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Incus network read timed out')), 2 * TIMEOUT_MS);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Read one network and keep it, unless a forget came after it was asked. A read of it already under way, asked since
 * its last forget, is joined instead: a load that stopped waiting leaves its reads going, and the next one must not
 * pile a second read of each on a busy Incus.
 */
function readOne(name: string, request: KeptNetworksRequest, now: () => number, current: Store): Promise<NetworkRead> {
  const underway = current.reading.get(name);
  if (underway && !forgottenSince(current, name, underway.tick)) return underway.promise;
  const tick = current.tick;
  let at = now();
  const read = (async (): Promise<NetworkRead> => {
    let answer: Awaited<ReturnType<KeptNetworksRequest>>;
    try {
      answer = await inSlot(current, () => {
        at = now();
        return bounded(request<NetworkObject>(`/1.0/networks/${encodeURIComponent(name)}`));
      });
    } catch (error) {
      // An interface that went away between the list and this read is simply not there.
      return notFound(null, error) ? 'gone' : 'failed';
    }
    if (answer.type === 'error' || !answer.metadata || typeof answer.metadata !== 'object') {
      return notFound(answer) ? 'gone' : 'failed';
    }
    const metadata = answer.metadata as NetworkObject;
    const network: KeptNetwork = {
      name,
      managed: metadata.managed === true,
      ...(typeof metadata.type === 'string' ? { type: metadata.type } : {}),
      config: { ...(metadata.config ?? {}) },
    };
    if (!forgottenSince(current, name, tick)) current.kept.set(name, { network, at });
    return network;
  })();
  const entry = { tick, promise: read };
  current.reading.set(name, entry);
  void read.finally(() => { if (current.reading.get(name) === entry) current.reading.delete(name); }).catch(() => undefined);
  return read;
}

/** Read each of `names` on its own (CONCURRENCY at a time) and keep what it read, unless a forget came meanwhile. */
async function readEach(
  names: readonly string[],
  request: KeptNetworksRequest,
  now: () => number,
  current: Store,
): Promise<{ found: Map<string, KeptNetwork>; complete: boolean }> {
  const found = new Map<string, KeptNetwork>();
  let complete = true;
  // Every name is under way at once (so a later read joins it); the store's slots let CONCURRENCY run.
  const reads = await Promise.all(names.map((name) => readOne(name, request, now, current)));
  reads.forEach((read, index) => {
    if (read === 'failed') complete = false;
    else if (read !== 'gone') found.set(names[index], read);
  });
  return { found, complete };
}

export interface ReadKeptNetworksOptions {
  /**
   * `wait` (default): a network kept longer than KEPT_NETWORK_MS is read again before the answer. `background`: it
   * answers as kept, and is read again behind the answer (one such read at a time), so the caller waits only for the
   * list and for networks it never read (the sign-in peer roles).
   */
  expired?: 'wait' | 'background';
  now?: () => number;
}

/**
 * The networks Incus lists now, each from the kept read or read on its own. Throws when the list of names cannot be
 * read; a network that cannot be read is left out and the answer is not `complete`.
 */
export async function readKeptNetworks(
  request: KeptNetworksRequest = defaultRequest,
  options: ReadKeptNetworksOptions = {},
): Promise<KeptNetworksRead> {
  const now = options.now ?? Date.now;
  const current = store();
  const started = current.tick;
  const list = await request<string[]>('/1.0/networks');
  if (list.type === 'error' || !Array.isArray(list.metadata)) throw new Error(list.error || 'Incus networks unreadable');
  const names = [...new Set(list.metadata
    .map((url) => String(url))
    .filter((url) => /^\/1\.0\/networks\/[^/?]+$/.test(url))
    .map((url) => { try { return decodeURIComponent(url.slice('/1.0/networks/'.length)); } catch { return ''; } })
    .filter(Boolean))];
  const listed = new Set(names);
  if (current.allForgotAt <= started) {
    for (const name of [...current.kept.keys()]) if (!listed.has(name)) current.kept.delete(name);
    // Only forgets older than this read's list: a newer one still guards a read that listed the network.
    for (const [name, at] of [...current.forgotAt]) if (!listed.has(name) && at <= started) current.forgotAt.delete(name);
  }

  const kept = new Map<string, KeptNetwork>();
  const unread: string[] = [];
  const expired: string[] = [];
  for (const name of names) {
    const entry = current.kept.get(name);
    if (!entry) { unread.push(name); continue; }
    const age = now() - entry.at;
    if (age >= 0 && age < KEPT_NETWORK_MS) kept.set(name, entry.network);
    else if (options.expired === 'background') { kept.set(name, entry.network); expired.push(name); }
    else unread.push(name);
  }
  if (expired.length > 0 && !current.revalidating) {
    current.revalidating = readEach(expired, request, now, current)
      .catch(() => undefined)
      .then(() => undefined)
      .finally(() => { current.revalidating = null; });
  }
  const { found, complete } = await readEach(unread, request, now, current);
  return { networks: names.flatMap((name) => kept.get(name) ?? found.get(name) ?? []), complete };
}
