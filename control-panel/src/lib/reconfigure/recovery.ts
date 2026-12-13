/**
 * A server address change (a Name applied, a new domain) that stops half-way leaves a journal (`journal.ts`), and the
 * box settles it by itself instead of refusing every later change:
 *
 * - stopped at its first stage (stage `identity`: only the platform settings, Caddy's routes and YouEye AI's identity
 *   may have moved) and its own restore failed: the old name is put back (`recoverInterruptedRename` in ./index); a
 *   new change puts it back first, then goes on;
 * - stopped past it (DNS, the certificate or the apps moved already): the same change is run again from the request it
 *   kept (`resumeUnfinishedRename`), at most MAX_RESUMES times by itself (a run that finishes ends with a Control
 *   Panel restart; one that fails leaves the journal, and the next try follows the back-off); then it waits for the
 *   owner's Retry. The kept request is the last one a person ran: running the same change again (a fresh bundle for
 *   the same name) replaces it. A change kept no request when an earlier Control Panel started it: the
 *   owner runs the same change again.
 *
 * Each try waits only for the parts it uses (lib/health/box-ready.ts): a restore for YouEye AI, Caddy and the start-up
 * pass (`restoreProbes`), a run of the change for all of them. A part that is stopped (Pi-hole, which Spine starts again
 * within minutes) fails the try with that reason, Settings → Network names it, and the next try on the back-off goes on.
 *
 * When: at Control Panel start, once the box has finished starting (lib/health/box-ready.ts, up to 3 minutes); after
 * a failed attempt, again after 1, 2, 5 and then every 10 minutes; at once from Settings → Network ("Retry", POST
 * /api/setup/reconfigure/recovery). Sessions the failed change ended stay ended: nothing here brings them back.
 */
import type { ReconfigureJournal } from './journal';
import type { BoxPart, BoxReadiness } from '@/lib/health/box-ready';

export const RECOVERY_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000] as const;
/** Automatic runs of an unfinished change before it waits for the owner's Retry (each run counts; one that finishes removes the journal). */
export const MAX_RESUMES = 3;

/** none: nothing to do; restored: the old name is back; resumed: the change ran to its end; forward: only the owner can finish it. */
export type RecoveryResult = 'none' | 'restored' | 'resumed' | 'forward';

/** What a change's first stage may have moved: put back by a restore. */
export function journalRestorable(
  journal: ReconfigureJournal,
  settings: { domain?: string; subdomains?: Record<string, string> },
): boolean {
  if (journal.phase !== 'applying') return false;
  if (journal.stage) return journal.stage === 'identity';
  // A journal of an earlier Control Panel (no stage). A change that got past its first stage left the new address in
  // the settings, so settings naming the old one mean it stopped there (or its own restore got that far).
  return settings.domain === journal.oldDomain
    && JSON.stringify(settings.subdomains ?? {}) === JSON.stringify(journal.oldSubdomains);
}

/** Thrown by a change whose own restore failed: the box puts the old name back by itself. */
export class RenameRestorePendingError extends Error {
  readonly code = 'rename_restore_pending';
  constructor(readonly oldDomain: string, readonly newDomain: string, cause?: unknown) {
    super(`The change to ${newDomain} did not go through, and ${oldDomain} could not be fully put back yet. `
      + 'The box keeps trying by itself; Settings → Network shows when it is done and can retry at once.', { cause });
    this.name = 'RenameRestorePendingError';
  }
}

/**
 * A new change while an earlier one is unfinished past its first stage: the earlier one is finished first. `resuming`:
 * the box runs it now; `retry`: it stopped running it by itself (MAX_RESUMES), Retry runs it; `run-again`: it kept no
 * request, the owner applies the same name or address again.
 */
export class RenameUnfinishedError extends Error {
  readonly code = 'rename_unfinished';
  constructor(readonly newDomain: string, readonly next: 'resuming' | 'retry' | 'run-again') {
    super(next === 'resuming'
      ? `The earlier change to ${newDomain} did not finish, so the box is finishing it now; the Control Panel restarts `
        + 'when it is done. Make this change again after that.'
      : next === 'retry'
        ? `The earlier change to ${newDomain} did not finish, and the box stopped trying by itself. Use Retry in `
          + 'Settings → Network to finish it, then make this change.'
        : `The earlier change to ${newDomain} did not finish. Run that same change again to finish it, then make this one.`);
    this.name = 'RenameUnfinishedError';
  }
}

/** Another server address change (or the box settling one) holds the change lock: try again when it is done. */
export class RenameRunningError extends Error {
  readonly code = 'rename_running';
  constructor() {
    super('A server address change is already running. Try again when it has finished.');
    this.name = 'RenameRunningError';
  }
}

const renameLock = globalThis as typeof globalThis & { youeyeReconfigureRunning?: boolean };
/** A server address change, or the restore or run of an unfinished one, is running in this process. */
export function renameChangeRunning(): boolean {
  return Boolean(renameLock.youeyeReconfigureRunning);
}

/** May the box run this unfinished change again by itself (or on the owner's Retry)? */
export function resumeAllowed(journal: ReconfigureJournal, byOwner = false): boolean {
  return byOwner || (journal.resumes ?? 0) < MAX_RESUMES;
}

export interface RenameRecoveryStatus {
  /** A restorable journal is on disk: the box is putting the old name back. */
  pending: boolean;
  /** A journal past the first stage: the same change, run again, finishes it. */
  unfinished: boolean;
  /** The unfinished change kept its request and the box runs it again by itself. */
  resumable: boolean;
  /** It kept its request, but the box ran it MAX_RESUMES times already: only Retry runs it again. */
  exhausted: boolean;
  /** A change is running right now (not a leftover): nothing to show. */
  changeRunning: boolean;
  oldDomain?: string;
  newDomain?: string;
  running: boolean;
  attempts: number;
  lastError?: string;
  /** Epoch ms of the next automatic attempt. */
  nextAttemptAt?: number;
  /** Parts of the box that are stopped and held the last attempt (the owner starts them from Health). */
  stoppedParts?: BoxPart[];
}

export interface RenameRecoveryDeps {
  read: () => Promise<ReconfigureJournal | null>;
  settings: () => Promise<{ domain?: string; subdomains?: Record<string, string> }>;
  recover: () => Promise<RecoveryResult>;
  resume: () => Promise<RecoveryResult>;
  hasRequest: () => Promise<boolean>;
  /** The parts a restore, or a run of the change, waits for: which do not answer, which are stopped. */
  notReady: (kind: RecoveryKind) => Promise<Pick<BoxReadiness, 'waiting' | 'stopped'>>;
  waitReady: (kind: RecoveryKind) => Promise<void>;
  now: () => number;
  setTimer: (run: () => void, ms: number) => unknown;
  clearTimer: (timer: unknown) => void;
}

/** restore: put the old name back; resume: run the unfinished change again. */
export type RecoveryKind = 'restore' | 'resume';

interface RecoveryRuntime {
  running: Promise<RecoveryResult> | null;
  timer: unknown;
  attempts: number;
  lastError?: string;
  nextAttemptAt?: number;
  stoppedParts?: BoxPart[];
}

const runtimeHost = globalThis as typeof globalThis & { youeyeRenameRecovery?: RecoveryRuntime };
function runtime(): RecoveryRuntime {
  return runtimeHost.youeyeRenameRecovery ??= { running: null, timer: null, attempts: 0 };
}

/** Forget the attempts (tests). */
export function resetRenameRecovery(deps: Pick<RenameRecoveryDeps, 'clearTimer'> = defaultDeps): void {
  const state = runtime();
  if (state.timer) deps.clearTimer(state.timer);
  runtimeHost.youeyeRenameRecovery = { running: null, timer: null, attempts: 0 };
}

const defaultDeps: RenameRecoveryDeps = {
  read: async () => (await import('./journal')).readReconfigureJournal(),
  settings: async () => (await import('@/lib/settings')).settingsService.getRaw(),
  recover: async () => (await import('./index')).recoverInterruptedRename(),
  resume: async () => (await import('./index')).resumeUnfinishedRename(),
  hasRequest: async () => Boolean(await (await import('./journal')).readReconfigureRequest()),
  notReady: async (kind) => {
    const ready = await import('@/lib/health/box-ready');
    return ready.boxReadiness(ready.recoveryProbes(kind));
  },
  waitReady: async (kind) => {
    const ready = await import('@/lib/health/box-ready');
    await ready.waitForBoxReady({ probes: ready.recoveryProbes(kind) });
  },
  now: Date.now,
  setTimer: (run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return timer;
  },
  clearTimer: (timer) => clearTimeout(timer as NodeJS.Timeout),
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The parts a BoxPartStoppedError names (thrown here, or by the run of the change). */
function stoppedPartsOf(error: unknown): BoxPart[] | undefined {
  if (!(error instanceof Error) || (error as { code?: unknown }).code !== 'box_part_stopped') return undefined;
  const parts = (error as { parts?: unknown }).parts;
  return Array.isArray(parts) && parts.length ? parts as BoxPart[] : undefined;
}

/**
 * One attempt now (or the one already running). A failure schedules the next after the back-off; a journal that is
 * gone, or past the first stage, ends the attempts.
 */
export function attemptRenameRecovery(
  deps: RenameRecoveryDeps = defaultDeps,
  options: { byOwner?: boolean } = {},
): Promise<RecoveryResult> {
  const state = runtime();
  if (state.running) return state.running;
  // A change running now owns the journal: it ends it, or schedules this itself when it leaves one behind.
  if (renameChangeRunning()) return Promise.resolve('none');
  if (state.timer) { deps.clearTimer(state.timer); state.timer = null; }
  state.nextAttemptAt = undefined;
  const run = (async (): Promise<RecoveryResult> => {
    try {
      const journal = await deps.read();
      const restorable = journal ? journalRestorable(journal, await deps.settings()) : false;
      // Past the first stage: only a kept request can finish it, and only a few times without the owner.
      const resumable = journal && !restorable && journal.phase !== 'restart-scheduled'
        && resumeAllowed(journal, options.byOwner) && await deps.hasRequest();
      if (!journal || (!restorable && !resumable)) {
        state.attempts = 0;
        state.lastError = undefined;
        state.stoppedParts = undefined;
        return journal ? 'forward' : 'none';
      }
      const { waiting, stopped } = await deps.notReady(restorable ? 'restore' : 'resume');
      if (stopped.length) {
        const { BoxPartStoppedError } = await import('@/lib/health/box-ready');
        throw new BoxPartStoppedError(stopped);
      }
      if (waiting.length) {
        const { BOX_PART_NAMES } = await import('@/lib/health/box-ready');
        throw new Error(`waiting for ${waiting.map((part) => BOX_PART_NAMES[part]).join(', ')} to answer`);
      }
      const result = restorable ? await deps.recover() : await deps.resume();
      if (result === 'restored') {
        console.log(`[Reconfigure] the unfinished change to ${journal.newDomain} was undone; the box is on ${journal.oldDomain} again`);
      } else if (result === 'resumed') {
        console.log(`[Reconfigure] the unfinished change to ${journal.newDomain} was finished; the Control Panel restarts on it`);
      }
      state.attempts = 0;
      state.lastError = undefined;
      state.stoppedParts = undefined;
      return result;
    } catch (error) {
      state.attempts += 1;
      state.lastError = errorText(error);
      state.stoppedParts = stoppedPartsOf(error);
      const delay = RECOVERY_BACKOFF_MS[Math.min(state.attempts - 1, RECOVERY_BACKOFF_MS.length - 1)];
      state.nextAttemptAt = deps.now() + delay;
      if (state.timer) deps.clearTimer(state.timer);
      state.timer = deps.setTimer(() => {
        state.timer = null;
        void attemptRenameRecovery(deps);
      }, delay);
      console.error(`[Reconfigure] settling the unfinished change failed (attempt ${state.attempts}; next in ${delay / 60_000} min): ${state.lastError}`);
      return 'none';
    } finally {
      state.running = null;
    }
  })();
  state.running = run;
  return run;
}

/** The next attempt in `delayMs` (a change that just failed to put its old name back: the first back-off step). */
export function scheduleRenameRecovery(delayMs: number = RECOVERY_BACKOFF_MS[0], deps: RenameRecoveryDeps = defaultDeps): void {
  const state = runtime();
  if (state.timer) deps.clearTimer(state.timer);
  state.nextAttemptAt = deps.now() + delayMs;
  state.timer = deps.setTimer(() => {
    state.timer = null;
    void attemptRenameRecovery(deps);
  }, delayMs);
}

/** The journal is gone (put back, or a change finished): no further attempt. */
export function renameRecoverySettled(deps: Pick<RenameRecoveryDeps, 'clearTimer'> = defaultDeps): void {
  const state = runtime();
  if (state.timer) deps.clearTimer(state.timer);
  state.timer = null;
  state.attempts = 0;
  state.lastError = undefined;
  state.nextAttemptAt = undefined;
  state.stoppedParts = undefined;
}

/** At Control Panel start: a journal left behind is settled once the box has finished starting. */
export async function startRenameRecovery(deps: RenameRecoveryDeps = defaultDeps): Promise<RecoveryResult> {
  const journal = await deps.read().catch(() => null);
  if (!journal) return 'none';
  if (journal.phase === 'restart-scheduled') {
    // The restart that ends a change is under way, or did not take: the journal reads as unfinished 30 s after it
    // was scheduled (journal.ts), and is looked at again then.
    scheduleRenameRecovery(Math.max(0, (journal.scheduledAt ?? deps.now()) + 31_000 - deps.now()), deps);
    return 'forward';
  }
  console.log(`[Reconfigure] the change to ${journal.newDomain} did not finish; settling it once the box has started`);
  const restorable = journalRestorable(journal, await deps.settings().catch(() => ({})));
  await deps.waitReady(restorable ? 'restore' : 'resume').catch(() => undefined);
  return attemptRenameRecovery(deps);
}

/** For Settings → Network: is a change left unfinished, and what the box is doing about it. */
export async function renameRecoveryStatus(deps: RenameRecoveryDeps = defaultDeps): Promise<RenameRecoveryStatus> {
  const state = runtime();
  const base = {
    running: Boolean(state.running), attempts: state.attempts, lastError: state.lastError, nextAttemptAt: state.nextAttemptAt,
    ...(state.stoppedParts ? { stoppedParts: state.stoppedParts } : {}),
  };
  const none = {
    pending: false, unfinished: false, resumable: false, exhausted: false, changeRunning: false,
    ...base, attempts: 0, lastError: undefined, nextAttemptAt: undefined, stoppedParts: undefined,
  };
  // A change someone started is running (the box's own attempt shows as `running`): its journal is no leftover.
  if (renameChangeRunning() && !state.running) return { ...none, changeRunning: true };
  const journal = await deps.read();
  if (!journal) return none;
  const pending = journalRestorable(journal, await deps.settings());
  const unfinished = !pending && journal.phase !== 'restart-scheduled';
  const kept = unfinished && await deps.hasRequest();
  return {
    pending,
    unfinished,
    resumable: kept && resumeAllowed(journal),
    exhausted: kept && !resumeAllowed(journal),
    changeRunning: false,
    oldDomain: journal.oldDomain,
    newDomain: journal.newDomain,
    ...base,
  };
}
