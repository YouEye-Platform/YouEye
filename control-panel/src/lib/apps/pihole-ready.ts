/**
 * Pi-hole's web answers before an install asks it anything. Spine starts Pi-hole a little after boot (after its
 * host-address check), so in the first minute an install would find the container stopped or its web refusing
 * connections. The wait covers that window only: Pi-hole not started yet since the boot (Incus's
 * `volatile.last_state.power` still RUNNING on a stopped container, lib/incus/stopped-answer.ts), or
 * started moments ago and not answering yet. A Pi-hole stopped while the box runs, or running for minutes without
 * answering, is asked again for a few seconds (its container restarts, a busy moment), then fails the install and
 * names it: waiting longer would not help.
 */
import { PIHOLE_MANIFEST } from '@/lib/apps/manifest';
import { stoppedAnswer, type StoppedCheckInstance } from '@/lib/incus/stopped-answer';

/** How long an install waits for Pi-hole's web after a boot. */
export const PIHOLE_READY_WAIT_MS = 90_000;
/** A Pi-hole started this long ago that still does not answer is not starting any more. */
export const PIHOLE_START_GRACE_MS = 120_000;
/** A Pi-hole past its start that does not answer is asked again for this long (a busy moment) before the install fails. */
export const PIHOLE_UNANSWERED_RETRY_MS = 15_000;
/** A restart shows Pi-hole's container as stopped for about a second: still stopped after this long, it was stopped. */
export const PIHOLE_STOPPED_RETRY_MS = 5_000;
const RETRY_MS = 2_000;
const PROBE_TIMEOUT_MS = 3_000;

/** The box has not finished starting (Pi-hole's web does not answer yet): try again shortly. */
export class BoxStartingError extends Error {
  constructor(readonly cause?: unknown) {
    super('The box is still starting; try again in a minute');
    this.name = 'BoxStartingError';
  }
}

export const PIHOLE_STOPPED_MESSAGE = 'The network shield (Pi-hole) is stopped, and an install needs it. '
  + 'The box starts it again within a few minutes, or start it now in Settings → System → Services; then try again.';
export const PIHOLE_NOT_ANSWERING_MESSAGE = 'The network shield (Pi-hole) does not answer, and an install needs it. '
  + 'Restart it in Settings → System → Services, then try again.';

/** Pi-hole was stopped while the box ran (not the start after a boot, not a restart): nothing to wait for. */
export class PiholeStoppedError extends Error {
  constructor() {
    super(PIHOLE_STOPPED_MESSAGE);
    this.name = 'PiholeStoppedError';
  }
}

/**
 * Pi-hole has been running for a while and its web does not answer: nothing to wait for. Also what a question to its
 * API ends with when its connection stays lost (pihole-api.ts, which leaves the install out of the words).
 */
export class PiholeNotAnsweringError extends Error {
  constructor(readonly cause?: unknown, message = PIHOLE_NOT_ANSWERING_MESSAGE) {
    super(message);
    this.name = 'PiholeNotAnsweringError';
  }
}

/** Pi-hole's container as Incus describes it (GET /1.0/instances/youeye-pihole). */
export interface PiholeInstance extends StoppedCheckInstance {
  /** When Incus last started it. */
  last_used_at?: string;
}

export interface PiholeReadyIO {
  /** Pi-hole's container; null when Incus does not describe it. */
  instance(): Promise<PiholeInstance | null>;
  /** Pi-hole's address. */
  address(): Promise<string | null>;
  /** Resolves once the web at `address` answers anything; throws while it cannot be reached. */
  probe(address: string): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** Any HTTP answer (a 401 included) shows the web is up; a refused or timed-out connection does not. */
export async function probePiholeWeb(address: string, port = 80, timeoutMs = PROBE_TIMEOUT_MS): Promise<void> {
  const host = address.includes(':') ? `[${address}]` : address;
  const response = await fetch(`http://${host}:${port}/api/auth`, { signal: AbortSignal.timeout(timeoutMs) });
  await response.body?.cancel().catch(() => undefined);
}

const defaultIO: PiholeReadyIO = {
  instance: async () => {
    const { incusRequest } = await import('@/lib/incus/server');
    const response = await incusRequest<PiholeInstance>('GET', `/1.0/instances/${encodeURIComponent(PIHOLE_MANIFEST.containerName)}`);
    return response.type === 'error' ? null : response.metadata ?? null;
  },
  address: async () => (await import('@/lib/incus/container-ip')).getContainerIP(PIHOLE_MANIFEST.containerName),
  probe: (address) => probePiholeWeb(address),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Milliseconds since Incus last started the container; null when it does not say. */
function runningFor(instance: PiholeInstance, now: number): number | null {
  const started = Date.parse(instance.last_used_at ?? '');
  // Incus's zero time (never started) reads as long ago, which it is not: unknown.
  if (!Number.isFinite(started) || started <= 0) return null;
  return now - started;
}

/**
 * Wait until Pi-hole's web answers, while the box is starting it: up to `waitMs`, then `BoxStartingError`. A Pi-hole
 * stopped while the box ran throws `PiholeStoppedError` once it stayed so for `PIHOLE_STOPPED_RETRY_MS`; one running past `PIHOLE_START_GRACE_MS` that does
 * not answer for `PIHOLE_UNANSWERED_RETRY_MS`, `PiholeNotAnsweringError`. `onWaiting` is called once, when the wait
 * begins (the app queue says why the install waits), not for a stopped one.
 */
export async function waitForPiholeWeb(io: PiholeReadyIO = defaultIO, waitMs = PIHOLE_READY_WAIT_MS,
  onWaiting?: () => void): Promise<void> {
  const deadline = io.now() + waitMs;
  let waited = false;
  let unansweredSince: number | null = null;
  let stoppedSince: number | null = null;
  for (;;) {
    let last: unknown;
    let instance: PiholeInstance | null = null;
    try {
      instance = await io.instance();
    } catch (error) {
      last = error;
    }
    const stopped = instance ? stoppedAnswer(instance) : null;
    if (stopped === 'stopped') {
      stoppedSince ??= io.now();
      if (io.now() - stoppedSince >= PIHOLE_STOPPED_RETRY_MS) throw new PiholeStoppedError();
      await io.sleep(1_000);
      continue;
    }
    stoppedSince = null;
    if (stopped === 'not-started') {
      last = new Error('Pi-hole is not started yet');
    } else if (instance || last === undefined) {
      try {
        const address = await io.address();
        if (!address) throw new Error('Pi-hole has no address yet');
        await io.probe(address);
        if (waited) console.log('[market] Pi-hole answers now; the install goes on');
        return;
      } catch (error) {
        last = error;
      }
      const age = instance?.status === 'Running' ? runningFor(instance, io.now()) : null;
      if (age !== null && age > PIHOLE_START_GRACE_MS) {
        unansweredSince ??= io.now();
        if (io.now() - unansweredSince >= PIHOLE_UNANSWERED_RETRY_MS) throw new PiholeNotAnsweringError(last);
      }
    }
    if (io.now() + RETRY_MS > deadline) throw new BoxStartingError(last);
    if (!waited) {
      console.log('[market] Pi-hole does not answer yet; the install waits for it (up to 90 s)');
      onWaiting?.();
    }
    waited = true;
    await io.sleep(RETRY_MS);
  }
}
