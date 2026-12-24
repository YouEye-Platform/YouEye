'use client';

/**
 * The app queue on the screens: installs, updates and bundles take turns, one at a time. Every screen that shows an
 * app's install or update reads the same queue (`GET /api/market/queue`) through one shared poller, so a page opened
 * later shows what waits and what runs, and the Cancel of a waiting job is the same everywhere
 * (`DELETE /api/market/queue/<job>`).
 */

import { useCallback, useState, useSyncExternalStore } from 'react';
import { Clock, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { authenticatedFetch } from '@/lib/api-client';
import type { AppJobKind, AppJobView } from '@/lib/market/app-queue';

export type { AppJobView } from '@/lib/market/app-queue';

interface QueueSnapshot {
  jobs: AppJobView[];
  blockedBy: 'backup' | 'system' | 'starting' | 'address' | null;
  /** The first answer came (an empty queue is then really empty). */
  loaded: boolean;
}

const EMPTY: QueueSnapshot = { jobs: [], blockedBy: null, loaded: false };
const FAST_MS = 2000;
const SLOW_MS = 15000;

let snapshot: QueueSnapshot = EMPTY;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> | null = null;
/** Until then the poller looks every 2 s even with nothing queued: an action here just asked for a turn. */
let eagerUntil = 0;
/**
 * Not an administrator (or signed out): the queue is not this person's to see; stop asking until a page that shows it
 * opens again or an action here asks for it (a sign-in since then may have changed the answer).
 */
let refused = false;

function publish(next: QueueSnapshot) {
  snapshot = next;
  for (const listener of listeners) listener();
}

function busy(jobs: AppJobView[]) {
  return jobs.some((job) => job.state === 'waiting' || job.state === 'running');
}

async function load(): Promise<void> {
  if (refused) return;
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetch('/api/market/queue', { cache: 'no-store' });
      // Refused: nothing of a session before is shown any more.
      if (res.status === 401 || res.status === 403) { refused = true; publish({ ...EMPTY, loaded: true }); return; }
      if (!res.ok) return;
      const data = await res.json() as { jobs?: AppJobView[]; blockedBy?: 'backup' | 'system' | 'starting' | 'address' | null };
      publish({ jobs: Array.isArray(data.jobs) ? data.jobs : [], blockedBy: data.blockedBy ?? null, loaded: true });
    } catch { /* the next look */ } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!listeners.size || refused) return;
  const fast = busy(snapshot.jobs) || Date.now() < eagerUntil;
  timer = setTimeout(async () => {
    timer = null;
    await load();
    schedule();
  }, fast ? FAST_MS : SLOW_MS);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) void (inFlight ?? Promise.resolve()).then(() => { refused = false; return load(); }).then(schedule);
  return () => {
    listeners.delete(listener);
    if (!listeners.size && timer) { clearTimeout(timer); timer = null; }
  };
}

/** Look again now and keep looking often for a while: something here was just asked for or changed. */
export function refreshAppQueue(): Promise<void> {
  eagerUntil = Date.now() + 20000;
  // A look sent before (perhaps before a sign-in) is not this one's answer: ask again once it is back.
  return (inFlight ?? Promise.resolve()).then(() => { refused = false; return load(); }).then(schedule);
}

/** The queue as the box has it: every job waiting or running, and those that ended in the last hour. */
export function useAppQueue(): QueueSnapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
}

/** The app's job that waits or runs now (a bundle counts for each of its apps), else null. */
export function activeJobOf(jobs: AppJobView[], appId: string, kinds?: AppJobKind[]): AppJobView | null {
  return jobs.find((job) => (job.state === 'waiting' || job.state === 'running')
    && (!kinds || kinds.includes(job.kind))
    && job.apps.includes(appId)) ?? null;
}

/** The app's job that waits or runs now, from the shared queue. */
export function useAppJob(appId: string | null | undefined, kinds?: AppJobKind[]): AppJobView | null {
  const { jobs } = useAppQueue();
  return appId ? activeJobOf(jobs, appId, kinds) : null;
}

/** A waiting job's place in words: "Waiting, after Immich", or what holds the line (a backup, the System update). */
export function useWaitingText() {
  const t = useTranslations('appQueue');
  return useCallback((job: Pick<AppJobView, 'after' | 'blockedBy'>) => {
    if (job.after) return t('waitingAfter', { app: job.after.name });
    if (job.blockedBy === 'backup') return t('waitingBackup');
    if (job.blockedBy === 'system') return t('waitingSystem');
    if (job.blockedBy === 'starting') return t('waitingStarting');
    if (job.blockedBy === 'address') return t('waitingAddress');
    return t('waitingNext');
  }, [t]);
}

const STAGE_KEYS = {
  download: 'stageDownload', stopping: 'stageStopping', 'restore-point': 'stageRestorePoint', 'new-image': 'stageNewImage',
  starting: 'stageStarting', 'health-check': 'stageHealthCheck', done: 'stageDone',
  answering: 'stageAnswering',
} as const;

/**
 * What a running update is doing, in the screen's language: a stage the updater names (`updateStage`) in this
 * catalogue's words; the updater's own fixed words (`shown`, such as a download's percent) as they came; else `fallback`.
 */
export function useUpdateStageText() {
  const t = useTranslations('appQueue');
  return useCallback((progress: { updateStage?: string; shown?: boolean; message?: string } | null | undefined, fallback = '') => {
    if (!progress) return fallback;
    const key = progress.shown ? undefined : STAGE_KEYS[progress.updateStage as keyof typeof STAGE_KEYS];
    if (key) return t(key);
    return progress.message || fallback;
  }, [t]);
}

/** Cancel a waiting job (or a running install). Null when it went; else the words to show. */
export function useCancelAppJob() {
  const t = useTranslations('appQueue');
  return useCallback(async (job: Pick<AppJobView, 'id'>): Promise<string | null> => {
    try {
      const res = await authenticatedFetch(`/api/market/queue/${encodeURIComponent(job.id)}`, { method: 'DELETE' });
      await refreshAppQueue();
      if (res.ok) return null;
      // It started (or ended) between the look and the click.
      if (res.status === 409) return t('cancelTooLate');
      return t('cancelFailed');
    } catch {
      return t('cancelFailed');
    }
  }, [t]);
}

/**
 * "Waiting, after Immich" with Cancel, for an app whose install or update waits its turn. Renders nothing for a job
 * that is not waiting: its progress shows where the screen shows progress.
 */
export function QueuedNote({ job, className = '' }: { job: AppJobView | null; className?: string }) {
  const t = useTranslations('appQueue');
  const waitingText = useWaitingText();
  const cancel = useCancelAppJob();
  // What Cancel is doing, for the job it was pressed for (another job in this place starts clean).
  const [cancelState, setCancelState] = useState<{ jobId: string; pending: boolean; problem: string | null } | null>(null);
  if (!job) return null;
  const pending = cancelState?.jobId === job.id && cancelState.pending;
  const problem = cancelState?.jobId === job.id ? cancelState.problem : null;
  // Too late: it started between the look and the click. The note goes with the wait, the answer stays.
  if (job.state !== 'waiting') return problem ? <p className={`text-xs text-destructive ${className}`} role="status">{problem}</p> : null;
  return (
    <div className={`flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 ${className}`} role="status" aria-live="polite">
      <p className="flex min-w-0 flex-1 items-center gap-2 text-[13px] text-foreground">
        <Clock className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {waitingText(job)}
          {job.origin === 'background' ? <span className="text-muted-foreground"> {t('automatic')}</span> : null}
        </span>
      </p>
      {job.cancellable && (
        <Button type="button" variant="outline" size="sm" className="shrink-0" disabled={pending}
          aria-label={t(job.kind === 'update' ? 'cancelUpdate' : job.kind === 'bundle' ? 'cancelBundle' : 'cancelInstall', { app: job.name })}
          onClick={async () => {
            setCancelState({ jobId: job.id, pending: true, problem: null });
            setCancelState({ jobId: job.id, pending: false, problem: await cancel(job) });
          }}>
          {pending && <Loader2 className="h-4 w-4 animate-spin" />}
          {pending ? t('cancelling') : t('cancel')}
        </Button>
      )}
      {problem && <p className="w-full text-xs text-destructive">{problem}</p>}
    </div>
  );
}

/** A running job this screen did not start (opened later, or the night's): "Updating Immich… 40%". */
export function RunningJobNote({ job, className = '' }: { job: AppJobView | null; className?: string }) {
  const t = useTranslations('appQueue');
  const stageText = useUpdateStageText();
  if (!job || job.state !== 'running') return null;
  const percent = Math.max(0, Math.min(100, Math.round(job.progress?.progress ?? 0)));
  // An update says its stage ("Stopping the app"); the updater's other words are not for this note.
  const stage = job.kind === 'update' && job.progress?.updateStage ? stageText({ updateStage: job.progress.updateStage }) : '';
  return (
    <div className={`min-w-0 space-y-1 ${className}`} role="status" aria-live="polite">
      <div className="flex items-center justify-between gap-2 text-[13px] text-foreground">
        <span className="flex min-w-0 items-center gap-2">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {stage ? t('runningUpdateStage', { app: job.name, stage })
              : t(job.kind === 'update' ? 'runningUpdate' : 'runningInstall', { app: job.name })}
          </span>
        </span>
        {job.progress?.progress !== undefined && <span className="shrink-0 tabular-nums text-muted-foreground">{percent}%</span>}
      </div>
      {job.progress?.progress !== undefined && (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${Math.max(4, percent)}%` }} />
        </div>
      )}
    </div>
  );
}
