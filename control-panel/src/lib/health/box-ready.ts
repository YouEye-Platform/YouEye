/**
 * Whether the box has finished starting: YouEye AI, YouEye ID, Caddy (with its configuration loaded) and Pi-hole
 * answer, and the Control Panel's own start-up pass (lib/incus/startup-reconciliation.ts) has ended: that pass
 * rewrites Caddy's routes from the settings it read when it began. Right after a boot they come up one by one over a minute or two; a change that needs all of them (a server
 * address change, a Name applied from the Names page or `youeye names import`) waits here before it changes anything,
 * instead of failing half-way and leaving a half-done change behind.
 *
 * `waitForBoxReady` waits up to 3 minutes and then refuses with `BoxStartingError` (409, "try again in a minute").
 * Other work that must not start on a box still starting (an app install in the first minute) can share it.
 * A change that applies a YouEye Name also waits for the Names service to answer (`namesChangeProbes`), then refuses
 * with `NamesUnreachableError` (409).
 *
 * A part that is stopped is not "starting": Pi-hole stopped while the box runs (by a person, or by a step that did not
 * start it again) refuses the change at once with `BoxPartStoppedError` (409), naming it. The Control Panel's watchdog
 * leaves Pi-hole alone; Spine starts it after a boot and, while the box runs, finds it stopped within 5½ minutes (its
 * steady-state check, every 5 minutes, confirmed 30 s later) and starts it: longer than this wait, so the refusal says
 * so instead of waiting. Right after a boot Pi-hole is stopped until Spine starts it: that is waited for, and refused as
 * stopped only if it is still stopped, and the only part left, when the wait runs out. Putting an old name back (`restoreProbes`) waits only for the parts a restore
 * uses.
 */
import { identityAnswersWithin } from '@/lib/identity/ping';

/** `names` is waited for only by a change that applies a YouEye Name (its certificate step calls the service). */
export type BoxPart = 'pointer' | 'identity' | 'caddy' | 'pihole' | 'control' | 'names';

/** How a part is named to the owner. */
export const BOX_PART_NAMES: Record<BoxPart, string> = {
  pointer: 'YouEye AI',
  identity: 'YouEye ID',
  caddy: 'the web gateway',
  pihole: 'the network shield',
  control: "the Control Panel's start-up checks",
  names: 'the YouEye Names service',
};

export const BOX_STARTING_MESSAGE = 'The box is still starting. Try again in a minute.';
export const BOX_READY_WAIT_MS = 180_000;
const PROBE_TIMEOUT_MS = 5_000;
const POLL_MS = 3_000;

/** The box did not finish starting within the wait: nothing was changed. Answered as 409 `box_starting`. */
export class BoxStartingError extends Error {
  readonly code = 'box_starting';
  readonly status = 409;
  constructor(readonly waitingFor: BoxPart[]) {
    super(waitingFor.length
      ? `${BOX_STARTING_MESSAGE} (Still waiting for ${waitingFor.map((part) => BOX_PART_NAMES[part]).join(', ')}.)`
      : BOX_STARTING_MESSAGE);
    this.name = 'BoxStartingError';
  }
}

export const NAMES_UNREACHABLE_MESSAGE =
  "The YouEye Names service does not answer the box. Check the box's internet connection, or try again later.";

/**
 * Every part of the box answers but the YouEye Names service does not answer it usefully (no way out yet, no internet,
 * or the service down or answering with an error): the Name was not applied and nothing was changed. Answered as 409 `names_unreachable`.
 */
export class NamesUnreachableError extends Error {
  readonly code = 'names_unreachable';
  readonly status = 409;
  constructor() {
    super(NAMES_UNREACHABLE_MESSAGE);
    this.name = 'NamesUnreachableError';
  }
}

export function isBoxStarting(error: unknown): error is BoxStartingError {
  return error instanceof BoxStartingError || (error instanceof Error && error.name === 'BoxStartingError');
}

/**
 * A probe's answer: true when the part answers; `stopped` when its container was stopped (by a person, or by a step
 * that did not start it again); `not-started` when it is stopped but was running when the box went down (right after
 * a boot, before Spine starts it).
 */
export type PartAnswer = boolean | 'stopped' | 'not-started';
export type BoxProbes = Partial<Record<BoxPart, () => Promise<PartAnswer>>>;

/** Parts whose container is stopped: nothing was changed. Answered as 409 `box_part_stopped`. */
export class BoxPartStoppedError extends Error {
  readonly code = 'box_part_stopped';
  readonly status = 409;
  constructor(readonly parts: BoxPart[]) {
    const names = parts.map((part) => BOX_PART_NAMES[part]).join(', ');
    const one = parts.length === 1;
    const it = one ? 'it' : 'them';
    super(`${names.charAt(0).toUpperCase()}${names.slice(1)} ${one ? 'is' : 'are'} stopped, and this change needs ${it}. `
      + `The box starts ${it} again by itself within a few minutes, or you can start ${it} now from Health; then try again.`);
    this.name = 'BoxPartStoppedError';
  }
}

export interface BoxReadiness {
  /** Every part that does not answer yet, the stopped ones included; empty when the box is ready. */
  waiting: BoxPart[];
  /** Stopped while the box ran (Spine starts them again within minutes, not within this wait). */
  stopped: BoxPart[];
  /** Stopped right now, `stopped` or `not-started`. */
  down: BoxPart[];
}

/** Any HTTP answer counts: the part is up and serving, whatever it thinks of an unauthenticated request. */
async function answers(url: string, ok: (status: number) => boolean = (status) => status < 500): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), cache: 'no-store' });
    await response.body?.cancel().catch(() => undefined);
    return ok(response.status);
  } catch {
    return false;
  }
}

export const defaultBoxProbes: BoxProbes = {
  // The same probe as lifecycle.ts waitForPointer and Health's check: its management port's /readyz.
  pointer: async () => {
    const { POINTER_MANAGEMENT_BASE } = await import('@/lib/pointer/client');
    return answers(`${POINTER_MANAGEMENT_BASE}/readyz`, (status) => status >= 200 && status < 300);
  },
  // One round trip to YouEye ID and its database (Health's check).
  identity: () => identityAnswersWithin(PROBE_TIMEOUT_MS),
  // Caddy answers its admin API with the box's routes (it starts with its saved configuration: --resume).
  caddy: async () => {
    try {
      const { getConfig } = await import('@/lib/caddy/client');
      const servers = (await getConfig()).apps?.http?.servers ?? {};
      return Object.values(servers).some((server) => (server.routes?.length ?? 0) > 0);
    } catch {
      return false;
    }
  },
  // Pi-hole's web API answers (401 to a request without a session is an answer). A stopped container is told apart:
  // the watchdog never starts Pi-hole (lib/health/monitor.ts); Spine starts it after a boot (its boot.autostart is
  // false) and, while the box runs, up to 5½ minutes after it stopped (spine/internal/cmd/hostipcheck.go).
  pihole: async () => {
    try {
      const { PIHOLE_MANIFEST } = await import('@/lib/apps/manifest');
      const stopped = await containerStopped(PIHOLE_MANIFEST.containerName);
      if (stopped) return stopped;
      const { getContainerIP } = await import('@/lib/incus/container-ip');
      const ip = await getContainerIP(PIHOLE_MANIFEST.containerName);
      return ip ? answers(`http://${ip}:80/api/auth`) : false;
    } catch {
      return false;
    }
  },
  control: async () => (await import('@/lib/incus/startup-reconciliation')).startupReconciliationSettled(),
};

/** An instance as Incus describes it (GET /1.0/instances/<name>). */
export interface StoppedCheckInstance {
  status?: string;
  config?: Record<string, string> | null;
}

/**
 * `stopped` or `not-started` for a stopped container, null for any other. Incus keeps `volatile.last_state.power` at
 * RUNNING for a container that ran when the box went down (a shutdown or a power cut), until it is started again, and
 * sets STOPPED when it is stopped while the box runs. So RUNNING on a stopped container is one not started yet since
 * the boot (Spine starts Pi-hole then: its `boot.autostart` is false), anything else one that was stopped.
 */
export function stoppedAnswer(instance: StoppedCheckInstance): 'stopped' | 'not-started' | null {
  if (instance.status !== 'Stopped') return null;
  return instance.config?.['volatile.last_state.power'] === 'RUNNING' ? 'not-started' : 'stopped';
}

/** `stoppedAnswer` for a container on this box; null when Incus does not say. */
async function containerStopped(name: string): Promise<'stopped' | 'not-started' | null> {
  const { incusRequest } = await import('@/lib/incus/server');
  const instance = await incusRequest<StoppedCheckInstance>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
  if (instance.type === 'error' || !instance.metadata) return null;
  return stoppedAnswer(instance.metadata);
}

/**
 * The parts putting an old name back uses (lib/reconfigure/index.ts restoreInterruptedRename): YouEye AI (its
 * identity), Caddy (the routes) and the Control Panel's start-up pass (it rewrites Caddy's routes). Not YouEye ID or
 * Pi-hole: a restore touches neither.
 */
export const RESTORE_PARTS: readonly BoxPart[] = ['pointer', 'caddy', 'control'];

/**
 * What a try at settling an unfinished change waits for (lib/reconfigure/recovery.ts): a restore only the
 * RESTORE_PARTS, a run of the change every part of the box.
 */
export function recoveryProbes(kind: 'restore' | 'resume', all: BoxProbes = defaultBoxProbes): BoxProbes {
  if (kind === 'resume') return all;
  return Object.fromEntries(RESTORE_PARTS.filter((part) => all[part]).map((part) => [part, all[part]])) as BoxProbes;
}

export const restoreProbes: BoxProbes = recoveryProbes('restore');

/**
 * The YouEye Names service answers its service document. Right after a boot the box's own way out (its DNS, its
 * uplink) can lag the parts above by a while, and a Name's certificate step calls the service past the change's first
 * stage. No answer, or an error answer (a 5xx, a 429, a redirect: `youeye_names_service_unavailable`), waits, as the
 * certificate step would fail on it too; a service that answers with a document it cannot accept (another service, a
 * contract it does not meet) goes ahead and fails the change at its own step, as before.
 */
export async function namesServiceAnswers(): Promise<boolean> {
  try {
    await (await import('@/lib/youeye-names/service')).discoverNamesService(true);
    return true;
  } catch (error) {
    return !(error instanceof Error && error.message === 'youeye_names_service_unavailable');
  }
}

/** The probes for a change that applies a YouEye Name: the box's parts and the Names service. */
export const namesChangeProbes: BoxProbes = { ...defaultBoxProbes, names: namesServiceAnswers };

/** Which parts do not answer yet, and which of them are stopped (all probed at once). */
export async function boxReadiness(probes: BoxProbes = defaultBoxProbes): Promise<BoxReadiness> {
  const parts = Object.keys(probes) as BoxPart[];
  const results = await Promise.all(parts.map((part) => probes[part]!().catch((): PartAnswer => false)));
  return {
    waiting: parts.filter((_, index) => results[index] !== true),
    stopped: parts.filter((_, index) => results[index] === 'stopped'),
    down: parts.filter((_, index) => results[index] === 'stopped' || results[index] === 'not-started'),
  };
}

/** The parts that do not answer yet; empty when the box is ready. */
export async function boxNotReady(probes: BoxProbes = defaultBoxProbes): Promise<BoxPart[]> {
  return (await boxReadiness(probes)).waiting;
}

export interface WaitForBoxReadyOptions {
  timeoutMs?: number;
  pollMs?: number;
  probes?: BoxProbes;
  /** Called whenever the set of parts still starting changes (the first time included), for a progress line. */
  onWaiting?: (waitingFor: BoxPart[]) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Wait until every part answers, at most `timeoutMs` (3 minutes). Returns at once on a ready box. Throws
 * `BoxPartStoppedError` at once for a part that was stopped, and when the wait runs out with only stopped parts left;
 * else `BoxStartingError` naming every part still not answering, or `NamesUnreachableError` when only the YouEye
 * Names service is left.
 */
export async function waitForBoxReady(options: WaitForBoxReadyOptions = {}): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + (options.timeoutMs ?? BOX_READY_WAIT_MS);
  let reported = '';
  for (;;) {
    const { waiting: waitingFor, stopped, down } = await boxReadiness(options.probes);
    if (waitingFor.length === 0) return;
    if (stopped.length) throw new BoxPartStoppedError(stopped);
    const key = waitingFor.join(',');
    if (key !== reported) {
      reported = key;
      options.onWaiting?.(waitingFor);
    }
    if (now() >= deadline) {
      if (down.length && down.length === waitingFor.length) throw new BoxPartStoppedError(down);
      throw waitingFor.length === 1 && waitingFor[0] === 'names' ? new NamesUnreachableError() : new BoxStartingError(waitingFor);
    }
    await sleep(Math.max(0, Math.min(options.pollMs ?? POLL_MS, deadline - now())));
  }
}

/** A progress line for the parts still starting. */
export function boxWaitingMessage(waitingFor: BoxPart[]): string {
  if (waitingFor.length === 1 && waitingFor[0] === 'names') return 'Waiting for the box to reach the YouEye Names service (up to 3 minutes)...';
  return `The box is still starting; waiting for ${waitingFor.map((part) => BOX_PART_NAMES[part]).join(', ')} (up to 3 minutes)...`;
}
