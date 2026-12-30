/**
 * The app queue: one lane on the box for app installs, updates and bundles (`docs/market.md`, "Installs and updates
 * wait in one queue").
 *
 * A request is checked by its route, written here as a job (one 0600 file each in /var/lib/youeye/state/app-queue) and
 * answered at once; one runner in the Control Panel runs the jobs one at a time, oldest first. Each job takes the
 * platform lifecycle (shared) only while it runs, never while it waits, and leaves it free for a moment after each
 * job (`gapMs`), so a System update or a Control Panel restart (which need it exclusive, the restart by trying once a
 * second) gets in between two jobs. The runner pauses while a backup or a restore runs. The box's own jobs (origin
 * `background`: the night's updates, the GPU watch) never wait: queued only when nothing is ahead, ended busy when
 * the queue pauses, so their callers ask again later.
 *
 * After a restart a job that was running is left to today's recovery (an update's journal, an install's cleanup) and
 * ends `failed` with code `interrupted`; waiting jobs of a person resume, each checked again by its executor at its
 * turn; waiting background jobs (the night's updates, the GPU watch) end `cancelled`: their callers ask again.
 *
 * A job's request can hold values the owner typed (an API key): the file is 0600 and the request is removed from it as
 * soon as the job ends. Nothing here logs a request.
 */

import {
  chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { addressChangeUnfinished } from '@/lib/reconfigure/journal';

export type AppJobKind = 'install' | 'update' | 'bundle';
export type AppJobOrigin = 'user' | 'background';
export type AppJobState = 'waiting' | 'running' | 'done' | 'failed' | 'cancelled';

/** What a finished job said, kept in its file after the request is gone. Only fixed words and names: no secrets. */
export interface AppJobResult {
  success: boolean;
  /** A public code (`setup-changed`, `input-required`, `interrupted`, `cancelled`, an update's error code). */
  errorCode?: string | null;
  message: string;
  /** An update's journal operation, when it made one. */
  operationId?: string | null;
  /** Whatever else the screens need to ask again (setup files' names, the inputs a version asks for). */
  extra?: Record<string, unknown>;
}

export interface AppJobRecord {
  schema: 'youeye.app-queue.job/1';
  id: string;
  /** The order of the lane: lower runs first. */
  seq: number;
  kind: AppJobKind;
  /** The app (for a bundle: the bundle's id). */
  appId: string;
  /** A bundle's member apps; an install or update: its app. */
  apps: string[];
  /** The name the screens show ("Immich"; a bundle's name). */
  name: string;
  origin: AppJobOrigin;
  state: AppJobState;
  queuedAt: string;
  startedAt?: string;
  endedAt?: string;
  /** The checked request, including any inputs and chosen sign-in, in the private 0600 file until the job ends. */
  request?: Record<string, unknown>;
  /** Why it failed or was cancelled, in plain words. */
  reason?: string;
  result?: AppJobResult;
  /**
   * How the job ends when the Control Panel stops while it runs, once its part that needed the platform is done
   * (`releaseHold` with it): an install whose app is in place while its connections are made ends `done`, not "install
   * it again". Without it the executor's `interrupted` reason.
   */
  ifInterrupted?: AppJobInterruptedEnd;
}

/** How a running job that a stopped Control Panel left ends, set by the job itself (`AppJobRecord.ifInterrupted`). */
export interface AppJobInterruptedEnd {
  state: 'done' | 'failed';
  /** Plain words for the screens, as an outcome's reason or message. */
  message: string;
  /** An update's journal operation: a client that follows the update knows the result as its own by it. */
  operationId?: string;
}

/** How a job's run ended. `value` is for a caller in this process that awaits it (never written to disk). */
export interface AppJobOutcome {
  state: 'done' | 'failed' | 'cancelled';
  reason?: string;
  result?: AppJobResult;
  value?: unknown;
}

/** What the screens show of a running job. */
export interface AppJobProgress {
  message: string;
  progress?: number;
  stage?: string;
  /** An app update's stage (`APP_UPDATE_STAGES`): the screens say it in the owner's language. */
  updateStage?: string;
  /** `message` is the updater's own fixed text (a download's percentage), shown as it is. */
  shown?: boolean;
}

export interface AppJobContext {
  /** A progress event in the job's own stream format, and what the screens show of it. */
  emit(event: unknown, progress?: AppJobProgress): void;
  /** Set what Cancel does while the job runs (an install: its own cancel). Without it a running job can't be cancelled. */
  onCancel(cancel: () => boolean): void;
  /**
   * Let go of the platform lifecycle the runner holds for the job before the job ends (an install's connections, which
   * take it again themselves and can wait for minutes). Safe to call more than once; the runner lets go at the end anyway.
   * `ifInterrupted` is written to the job's file first: a System update may now restart the Control Panel, and the job
   * then ends that way at the next start instead of with the executor's `interrupted` reason.
   */
  releaseHold?(ifInterrupted?: AppJobInterruptedEnd): void;
}

export interface AppJobExecutor {
  /**
   * Before the runner takes the platform lifecycle for the job (an install waits for an interrupted one's cleanup).
   * `waits(why)` says what it waits for while it does (the job then shows `blockedBy: 'starting'`, the log says why).
   */
  beforeHold?(job: AppJobRecord, waits: (why: string) => void): Promise<void>;
  /** Runs the job: checks its request again, then does it. Throwing ends it `failed` with a generic reason. */
  run(job: AppJobRecord, context: AppJobContext): Promise<AppJobOutcome>;
  /** The reason a job of this kind that was running when the Control Panel stopped ends with. */
  interrupted: string;
}

/** A platform lifecycle hold (`holdPlatformLifecycle`, update-admission.ts). */
export interface AppQueueHold {
  run<T>(work: () => T | Promise<T>): Promise<T>;
  release(): void;
}

export interface AppQueueDeps {
  directory: string;
  /** Takes the platform lifecycle without waiting; throws while a System update or a restart wants it. */
  hold(): Promise<AppQueueHold>;
  /** A backup set or a restore runs now: the runner waits. */
  backupRunning(): boolean;
  /**
   * The box's address changes now (lib/reconfigure), or a change is left unfinished on disk: the runner waits, since
   * a job started then would read names the change then moves (an install its domain at its start) and finish on them.
   */
  addressChanging(): boolean;
  /** Runs `work` outside any operation's context (its locks, its wait budget). */
  outside<T>(work: () => T): T;
  /** How long the runner waits before it looks again while it is paused. */
  retryMs: number;
  /**
   * How long the runner leaves the platform free after a job before it takes it for the next one. Spine's Control
   * Panel restart tries the locks once a second without waiting: a gap longer than that always lets it in.
   */
  gapMs: number;
}

export type AppJobEvent =
  | { type: 'queued'; job: AppJobView }
  | { type: 'started'; job: AppJobView }
  | { type: 'progress'; event: unknown; job: AppJobView }
  | { type: 'ended'; job: AppJobView; outcome: AppJobOutcome };

/** What holds the lane's next job (`blockedBy`). */
export type AppQueueBlock = 'backup' | 'system' | 'starting' | 'address';

export interface AppJobView {
  id: string;
  kind: AppJobKind;
  appId: string;
  apps: string[];
  name: string;
  origin: AppJobOrigin;
  state: AppJobState;
  queuedAt: string;
  startedAt?: string;
  endedAt?: string;
  /** A waiting job's place: 1 = next. */
  position?: number;
  /** The job right before a waiting one (the running one, or the waiting one ahead). */
  after?: { id: string; appId: string; name: string; kind: AppJobKind } | null;
  /**
   * A waiting job the runner can't start yet: a backup or restore runs, a System update holds the box, the box is
   * still starting (Pi-hole does not answer yet; an install waits for it), or the box's address changes.
   */
  blockedBy?: AppQueueBlock;
  progress?: AppJobProgress;
  reason?: string;
  result?: AppJobResult;
  /** Cancel does something now: a waiting job, or a running one with its own cancel (an install). */
  cancellable: boolean;
}

export type CancelAppJobResult = 'cancelled' | 'cancelling' | 'not-cancellable' | 'ended' | 'not-found';

const SCHEMA = 'youeye.app-queue.job/1';
const DEFAULT_DIRECTORY = '/var/lib/youeye/state/app-queue';
/** Ended jobs are kept a day (their results answer the screens and the CLI), and at most this many. */
const ENDED_KEEP_MS = 24 * 60 * 60_000;
const ENDED_MAX = 100;

type Listener = (event: AppJobEvent) => void;

interface QueueState {
  jobs: Map<string, AppJobRecord>;
  loaded: boolean;
  started: boolean;
  runner: Promise<void> | null;
  /** The runner was asked to look again while it ran. */
  again: boolean;
  wake: (() => void) | null;
  running: string | null;
  /** The waiting job whose `beforeHold` runs now (an install waiting for Pi-hole). */
  preparing?: string | null;
  blockedBy: AppQueueBlock | null;
  listeners: Map<string, Set<Listener>>;
  waiters: Map<string, Array<(outcome: AppJobOutcome) => void>>;
  executors: Map<AppJobKind, AppJobExecutor>;
  cancels: Map<string, () => boolean>;
  progress: Map<string, AppJobProgress>;
  outcomes: Map<string, AppJobOutcome>;
  counter: number;
  deps: AppQueueDeps | null;
  /** Tests set the deps: nothing is loaded from the box's own modules. */
  configured: boolean;
  lastBlock: string;
  /** When the last job ended (ms): the next one starts `gapMs` after it, however it came. */
  lastEndedAt: number;
  /** Apps a start, stop or removal is acting on: their waiting jobs keep their place but do not start meanwhile. */
  held: Map<number, { appId: string; bundles: boolean }>;
  heldCounter: number;
  /** Why the queue never started (the Control Panel's start gave up): new jobs are refused with it. */
  stopped: string | null;
  /** Hear any change of the lane: a job queued, started or ended, the next one held or let go (`onAppLaneChange`). */
  laneListeners: Set<() => void>;
}

// Next bundles this module more than once in a process (instrumentation, each route): one queue for all of them.
const STATE = Symbol.for('youeye.app-queue');
function state(): QueueState {
  const holder = globalThis as typeof globalThis & { [STATE]?: QueueState };
  return holder[STATE] ??= {
    jobs: new Map(), loaded: false, started: false, runner: null, again: false, wake: null, running: null, blockedBy: null,
    listeners: new Map(), waiters: new Map(), executors: new Map(), cancels: new Map(), progress: new Map(), outcomes: new Map(),
    counter: 0, deps: null, configured: false, lastBlock: '', lastEndedAt: 0, held: new Map(), heldCounter: 0, stopped: null,
    laneListeners: new Set(),
  };
}

function defaultDeps(): AppQueueDeps {
  return {
    directory: process.env.YOUEYE_APP_QUEUE_DIR ?? DEFAULT_DIRECTORY,
    hold: async () => (await import('./update-admission')).holdPlatformLifecycle(),
    backupRunning: () => backupRunningNow(),
    addressChanging: () => addressChangingNow(),
    outside: (work) => outsideNow(work),
    retryMs: 5_000,
    gapMs: 2_000,
  };
}

// Loaded once by startAppQueue (both are synchronous where the runner asks).
let backupRunningImpl: (() => boolean) | null = null;
let outsideImpl: (<T>(work: () => T) => T) | null = null;
function backupRunningNow(): boolean { return backupRunningImpl?.() ?? false; }
// The flag lib/reconfigure sets while an address change (or the restore or run of an unfinished one) runs; read here,
// not imported, as the reconfigure engine imports this queue. Also a change left unfinished on disk (a power cut, a
// crash): the box puts it back or runs it again only once it has finished starting, and the queue starts before that.
// The runner looks again every `retryMs` while it waits, so a journal the box settles lets the next job go.
function addressChangingNow(): boolean {
  return Boolean((globalThis as typeof globalThis & { youeyeReconfigureRunning?: boolean }).youeyeReconfigureRunning)
    || addressChangeUnfinished();
}
function outsideNow<T>(work: () => T): T { return outsideImpl ? outsideImpl(work) : work(); }

function deps(): AppQueueDeps {
  const current = state();
  return current.deps ??= defaultDeps();
}

/**
 * Tests (and nothing else) replace where the queue keeps its jobs and how it holds the platform. They run without
 * the gap between jobs unless they set one.
 */
export function configureAppQueue(overrides: Partial<AppQueueDeps>): void {
  const current = state();
  // The first call sets the test defaults; a later one changes only what it names.
  current.deps = { ...(current.configured && current.deps ? current.deps : { ...defaultDeps(), gapMs: 0 }), ...overrides };
  current.configured = true;
}

/** Forget everything in memory (tests: a Control Panel restart). Running work is not stopped. */
export function resetAppQueueForTests(): void {
  const holder = globalThis as typeof globalThis & { [STATE]?: QueueState };
  const executors = holder[STATE]?.executors;
  const configured = holder[STATE]?.configured ? holder[STATE]?.deps : null;
  delete holder[STATE];
  if (executors) for (const [kind, executor] of executors) state().executors.set(kind, executor);
  if (configured) { state().deps = configured; state().configured = true; }
}

export function registerAppJobExecutor(kind: AppJobKind, executor: AppJobExecutor): void {
  state().executors.set(kind, executor);
}

// ─── Files ────────────────────────────────────────────────

function directory(): string {
  return deps().directory;
}

function ensureDirectory(): void {
  const dir = directory();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error('The app queue directory is not a directory');
  if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

function fsyncDirectory(): void {
  const descriptor = openSync(directory(), 'r');
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

function jobFile(id: string): string {
  if (!/^job-[a-z0-9]{1,16}-[a-f0-9]{8}$/.test(id)) throw new Error('Invalid app queue job id');
  return path.join(directory(), `${id}.json`);
}

/** Written whole, then renamed over the old file (as the install tracker writes its records). */
function persist(job: AppJobRecord): void {
  ensureDirectory();
  const output = jobFile(job.id);
  const temp = path.join(directory(), `.${job.id}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    const descriptor = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(descriptor, `${JSON.stringify(job)}\n`, 'utf8');
      fsyncSync(descriptor);
    } finally { closeSync(descriptor); }
    renameSync(temp, output);
    chmodSync(output, 0o600);
    fsyncDirectory();
  } catch (error) {
    try { unlinkSync(temp); } catch { /* renamed or never made */ }
    throw error;
  }
}

/** A state change after the job was accepted: kept in memory when the disk refuses it (said in the log). */
function persistQuietly(job: AppJobRecord): void {
  try { persist(job); } catch (error) {
    console.error(`[app-queue] The ${job.kind} job of ${job.appId} could not be written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function removeFile(id: string): void {
  try { unlinkSync(jobFile(id)); } catch { /* already gone */ }
}

function validRecord(value: unknown): AppJobRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const job = value as Partial<AppJobRecord>;
  if (job.schema !== SCHEMA || typeof job.id !== 'string' || !/^job-[a-z0-9]{1,16}-[a-f0-9]{8}$/.test(job.id)) return null;
  if (typeof job.seq !== 'number' || !['install', 'update', 'bundle'].includes(job.kind as string)) return null;
  if (typeof job.appId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(job.appId)) return null;
  if (!Array.isArray(job.apps) || typeof job.name !== 'string' || !['user', 'background'].includes(job.origin as string)) return null;
  if (!['waiting', 'running', 'done', 'failed', 'cancelled'].includes(job.state as string) || typeof job.queuedAt !== 'string') return null;
  if (job.ifInterrupted !== undefined && !validInterruptedEnd(job.ifInterrupted)) delete job.ifInterrupted;
  return job as AppJobRecord;
}

function validInterruptedEnd(value: unknown): value is AppJobInterruptedEnd {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const end = value as Partial<AppJobInterruptedEnd>;
  return (end.state === 'done' || end.state === 'failed') && typeof end.message === 'string' && end.message.length > 0
    && (end.operationId === undefined || typeof end.operationId === 'string');
}

/** How a job that a stopped Control Panel left running ends: its own `ifInterrupted`, else its executor's reason. */
function interruptedOutcome(job: AppJobRecord, executorReason: string | undefined): AppJobOutcome {
  const end = job.ifInterrupted;
  const operation = end?.operationId ? { operationId: end.operationId } : {};
  if (end?.state === 'done') return { state: 'done', result: { success: true, message: end.message, ...operation } };
  if (end?.state === 'failed') {
    return { state: 'failed', reason: end.message, result: { success: false, errorCode: 'interrupted', message: end.message, ...operation } };
  }
  const message = executorReason ?? 'The Control Panel restarted while it ran.';
  return { state: 'failed', reason: message, result: { success: false, errorCode: 'interrupted', message } };
}

/**
 * Reads every job file once per process. An unreadable one is removed and said in the log: it may hold values the
 * owner typed (an API key), which never stay on disk longer than their job.
 */
function load(): void {
  const current = state();
  if (current.loaded) return;
  current.loaded = true;
  let entries: string[];
  try {
    ensureDirectory();
    entries = readdirSync(directory());
  } catch (error) {
    console.error(`[app-queue] The queue directory can't be used: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  for (const entry of entries) {
    if (entry.startsWith('.') && entry.endsWith('.tmp')) {
      try { unlinkSync(path.join(directory(), entry)); } catch { /* gone */ }
      continue;
    }
    if (!entry.endsWith('.json')) continue;
    const file = path.join(directory(), entry);
    let job: AppJobRecord | null = null;
    try { job = validRecord(JSON.parse(readFileSync(file, 'utf8'))); } catch { job = null; }
    if (!job || `${job.id}.json` !== entry) {
      console.error(`[app-queue] ${entry} is not a readable job; removed`);
      try { unlinkSync(file); } catch { /* gone */ }
      continue;
    }
    current.jobs.set(job.id, job);
    current.counter = Math.max(current.counter, job.seq % 1000);
  }
}

// ─── Views ────────────────────────────────────────────────

function waitingJobs(): AppJobRecord[] {
  return [...state().jobs.values()].filter((job) => job.state === 'waiting').sort((a, b) => a.seq - b.seq);
}

function view(job: AppJobRecord): AppJobView {
  const current = state();
  const base: AppJobView = {
    id: job.id, kind: job.kind, appId: job.appId, apps: [...job.apps], name: job.name, origin: job.origin, state: job.state,
    queuedAt: job.queuedAt,
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    ...(job.endedAt ? { endedAt: job.endedAt } : {}),
    ...(job.reason ? { reason: job.reason } : {}),
    ...(job.result ? { result: job.result } : {}),
    cancellable: job.state === 'waiting' || (job.state === 'running' && current.cancels.has(job.id)),
  };
  if (job.state === 'running') {
    const progress = current.progress.get(job.id);
    if (progress) base.progress = progress;
  }
  if (job.state === 'waiting') {
    const waiting = waitingJobs();
    const index = waiting.findIndex((candidate) => candidate.id === job.id);
    const runningJob = current.running ? current.jobs.get(current.running) : undefined;
    const before = index > 0 ? waiting[index - 1] : runningJob;
    base.position = index + 1;
    base.after = before ? { id: before.id, appId: before.appId, name: before.name, kind: before.kind } : null;
    if (current.blockedBy && index === 0 && !runningJob) base.blockedBy = current.blockedBy;
  }
  return base;
}

/** The jobs that wait or run, in the lane's order (the running one first). */
export function listAppJobs(options: { endedSinceMs?: number } = {}): AppJobView[] {
  load();
  const current = state();
  const runningJob = current.running ? current.jobs.get(current.running) : undefined;
  const jobs = [...(runningJob ? [runningJob] : []), ...waitingJobs()];
  if (options.endedSinceMs !== undefined) {
    const since = Date.now() - options.endedSinceMs;
    jobs.push(...[...current.jobs.values()]
      .filter((job) => ['done', 'failed', 'cancelled'].includes(job.state) && Date.parse(job.endedAt ?? '') >= since)
      .sort((a, b) => a.seq - b.seq));
  }
  return jobs.map(view);
}

export function getAppJob(id: string): AppJobView | null {
  load();
  const job = state().jobs.get(id);
  return job ? view(job) : null;
}

/** The job that runs now. */
export function runningAppJob(): AppJobView | null {
  const current = state();
  const job = current.running ? current.jobs.get(current.running) : undefined;
  return job ? view(job) : null;
}

/**
 * Whether a job is about an app: an install's or update's own app, a bundle's member apps (never the bundle's own id,
 * which may be the same as an app's).
 */
function concerns(job: Pick<AppJobRecord, 'apps'>, appId: string): boolean {
  return job.apps.includes(appId);
}

/** The app's waiting or running job of these kinds (a bundle counts for each of its member apps). */
export function activeAppJob(appId: string, kinds: AppJobKind[] = ['install', 'update', 'bundle']): AppJobView | null {
  load();
  const found = [...state().jobs.values()]
    .filter((job) => (job.state === 'waiting' || job.state === 'running') && kinds.includes(job.kind)
      && concerns(job, appId))
    .sort((a, b) => a.seq - b.seq)[0];
  return found ? view(found) : null;
}

/** The app's jobs of a kind, newest last (ended ones included, as long as they are kept). */
export function appJobsOf(appId: string, kind: AppJobKind): AppJobView[] {
  load();
  return [...state().jobs.values()].filter((job) => job.kind === kind && job.appId === appId)
    .sort((a, b) => a.seq - b.seq).map(view);
}

/** Why the runner does not start the next job now, if it does not. */
export function appQueueBlockedBy(): AppQueueBlock | null {
  return state().blockedBy;
}

/**
 * The busy answer's words: the job that holds the lane, named ("The update of Immich is running"). With an app, only
 * when that job is the app's own (a bundle: one of its members).
 */
export function laneHolderText(appId?: string): string | null {
  const job = runningAppJob();
  if (!job) return null;
  if (appId && !concerns(job, appId)) return null;
  const what = job.kind === 'update' ? 'update' : 'install';
  return `The ${what} of ${job.name} is running`;
}

// ─── Events ───────────────────────────────────────────────

function notify(id: string, event: AppJobEvent): void {
  for (const listener of [...(state().listeners.get(id) ?? [])]) {
    try { listener(event); } catch (error) {
      console.error(`[app-queue] A listener of ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Hear every change of the lane (a job queued, started or ended; the next one held or let go; an app started, stopped
 * or removed while its jobs were held), with no details: the listener reads what it needs (`listAppJobs`). The dashboard's install row follows it (`lib/ui/install-queue.ts`).
 */
export function onAppLaneChange(listener: () => void): () => void {
  const listeners = state().laneListeners;
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function laneChanged(): void {
  for (const listener of [...state().laneListeners]) {
    try { listener(); } catch (error) {
      console.error(`[app-queue] A lane listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Every waiting job's place, after the lane moved. */
function notifyPositions(): void {
  for (const job of waitingJobs()) {
    if (state().listeners.has(job.id)) notify(job.id, { type: 'queued', job: view(job) });
  }
}

/**
 * Follow a job: the listener hears where it stands now (queued, started, or how it ended), then every change. The
 * returned function stops it. Stopping never cancels the job.
 */
export function subscribeAppJob(id: string, listener: Listener): () => void {
  load();
  const current = state();
  const job = current.jobs.get(id);
  if (!job) return () => {};
  const set = current.listeners.get(id) ?? new Set<Listener>();
  current.listeners.set(id, set);
  set.add(listener);
  const now = view(job);
  if (job.state === 'waiting') listener({ type: 'queued', job: now });
  else if (job.state === 'running') listener({ type: 'started', job: now });
  else listener({ type: 'ended', job: now, outcome: current.outcomes.get(id) ?? outcomeOf(job) });
  return () => {
    set.delete(listener);
    if (set.size === 0 && current.listeners.get(id) === set) current.listeners.delete(id);
  };
}

function outcomeOf(job: AppJobRecord): AppJobOutcome {
  return {
    state: job.state === 'done' ? 'done' : job.state === 'cancelled' ? 'cancelled' : 'failed',
    ...(job.reason ? { reason: job.reason } : {}),
    ...(job.result ? { result: job.result } : {}),
  };
}

/** Resolves once the job has ended (at once for one that has), with its outcome; `value` only for this process's run. */
export function waitForAppJob(id: string): Promise<AppJobOutcome> {
  load();
  const current = state();
  const job = current.jobs.get(id);
  if (!job) return Promise.resolve({ state: 'failed', reason: 'The job is not in the queue' });
  if (!['waiting', 'running'].includes(job.state)) return Promise.resolve(current.outcomes.get(id) ?? outcomeOf(job));
  return new Promise((resolve) => {
    const list = current.waiters.get(id) ?? [];
    list.push(resolve);
    current.waiters.set(id, list);
  });
}

// ─── Queue ────────────────────────────────────────────────

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface EnqueueAppJob {
  kind: AppJobKind;
  appId: string;
  apps?: string[];
  name: string;
  origin: AppJobOrigin;
  request: Record<string, unknown>;
}

/**
 * Put a job in the lane and start the runner. The same request already waiting (a second click on Update) is joined
 * instead (`joined`). Throws when the job can't be written: nothing was queued.
 */
export function enqueueAppJob(input: EnqueueAppJob): { job: AppJobView; joined: boolean } {
  const current = state();
  // A queue the Control Panel's start gave up on never runs anything: refused now, with the reason, not left waiting.
  if (current.stopped) throw new AppQueueStoppedError(current.stopped);
  load();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.appId)) throw new Error('Invalid app id');
  // The box's own jobs (the night's updates, the GPU watch) never wait: with anything ahead of them, or the queue
  // paused, they are busy and their caller asks again later (in the night's window, at the watch's next look).
  // A box that is still starting ('starting', a bounded wait for Pi-hole) does not refuse them by itself. Nor does a
  // running job that is finished and only waits (`ifInterrupted` is 'done': an update until its app answers, at most
  // two minutes): its caller already has its result and may ask for the next app, which goes right after it.
  const paused = current.blockedBy !== null && current.blockedBy !== 'starting';
  const working = current.running !== null && current.jobs.get(current.running)?.ifInterrupted?.state !== 'done';
  if (input.origin === 'background'
    && (working || waitingJobs().length || paused || deps().backupRunning() || deps().addressChanging())) {
    throw backgroundBusy(working ? 'another install or update runs' : waitingJobs().length
      ? 'installs or updates wait their turn'
      : 'the queue waits for a backup, a restore, the System update or the box\'s address change');
  }
  const same = waitingJobs().find((job) => job.kind === input.kind && job.appId === input.appId
    && job.origin === input.origin && stableJson(job.request) === stableJson(input.request));
  if (same) return { job: view(same), joined: true };
  current.counter = (current.counter + 1) % 1000;
  const now = Date.now();
  const job: AppJobRecord = {
    schema: SCHEMA,
    id: `job-${now.toString(36)}-${randomBytes(4).toString('hex')}`,
    seq: now * 1000 + current.counter,
    kind: input.kind,
    appId: input.appId,
    apps: input.apps ?? [input.appId],
    name: input.name || input.appId,
    origin: input.origin,
    state: 'waiting',
    queuedAt: new Date(now).toISOString(),
    request: input.request,
  };
  // Never below a job already queued (a clock set back): the lane stays in the order the requests came.
  const last = [...current.jobs.values()].reduce((max, other) => Math.max(max, other.seq), 0);
  if (job.seq <= last) job.seq = last + 1;
  persist(job);
  current.jobs.set(job.id, job);
  kick();
  laneChanged();
  return { job: view(job), joined: false };
}

/**
 * Cancel a job: a waiting one ends `cancelled` and never starts; a running one is cancelled through its own cancel
 * when it has one (an install), else it runs on (`not-cancellable`, an update).
 */
export function cancelAppJob(id: string, reason = 'Cancelled before it started'): CancelAppJobResult {
  load();
  const current = state();
  const job = current.jobs.get(id);
  if (!job) return 'not-found';
  if (job.state === 'waiting') {
    finish(job, { state: 'cancelled', reason, result: { success: false, errorCode: 'cancelled', message: reason } });
    return 'cancelled';
  }
  if (job.state === 'running') {
    const cancel = current.cancels.get(id);
    if (!cancel) return 'not-cancellable';
    return cancel() ? 'cancelling' : 'not-cancellable';
  }
  return 'ended';
}

/** The words a refused install or update shows while the queue is stopped (no paths, no internals). */
export const APP_QUEUE_STOPPED_MESSAGE = 'App installs and updates are refused: the Control Panel could not check '
  + 'unfinished app updates when it started. Check Health, then restart the Control Panel in Settings → System → Services.';

/** The words when the queue's own start failed (the update check above it went through). */
export const APP_QUEUE_START_FAILED_MESSAGE = 'App installs and updates are refused: the app queue could not start. '
  + 'Check the Control Panel log, then restart the Control Panel in Settings → System → Services.';

/** Thrown for a job asked for while the queue is stopped; routes answer 503 with its message. */
export class AppQueueStoppedError extends Error {
  readonly code = 'queue_stopped';
  constructor(message = APP_QUEUE_STOPPED_MESSAGE) {
    super(message);
    this.name = 'AppQueueStoppedError';
  }
}

export function isAppQueueStopped(error: unknown): error is AppQueueStoppedError {
  return error instanceof Error && error.name === 'AppQueueStoppedError';
}

/**
 * The Control Panel's start gave up before the queue could start (update recovery failed, or the queue's own start):
 * nothing would ever run a job. Jobs already waiting end `failed` (`queue_stopped`) and new ones are refused with
 * the same words, until a restart starts the queue.
 */
export function stopAppQueue(message = APP_QUEUE_STOPPED_MESSAGE): void {
  const current = state();
  if (current.started) return;
  current.stopped = message;
  try {
    load();
  } catch (error) {
    console.error(`[app-queue] the waiting jobs could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  for (const job of [...current.jobs.values()]) {
    if (job.state === 'running') {
      // Left running by the Control Panel before this one, as at a start: it ended with that Control Panel.
      finish(job, interruptedOutcome(job, current.executors.get(job.kind)?.interrupted));
    } else if (job.state === 'waiting') {
      finish(job, { state: 'failed', reason: message, result: { success: false, errorCode: 'queue_stopped', message } });
    }
  }
}

function backgroundBusy(why: string): Error {
  return Object.assign(new Error(`The app queue is busy: ${why}; try again later`),
    { name: 'AppLifecycleBusyError', code: 'operation_in_progress' });
}

/**
 * Cancel the app's waiting jobs: what was cancelled, said by the caller. A removal cancels a waiting bundle with the
 * app too (it would install the app again); a stop or a start only the app's own install or update (`bundles: false`).
 */
export function cancelWaitingJobsOf(appId: string, reason: string, options: { bundles?: boolean } = {}): AppJobView[] {
  load();
  const cancelled: AppJobView[] = [];
  for (const job of waitingJobs()) {
    if (!concerns(job, appId) || (job.kind === 'bundle' && options.bundles === false)) continue;
    if (cancelAppJob(job.id, reason) === 'cancelled') cancelled.push(view(job));
  }
  return cancelled;
}

function isHeld(job: AppJobRecord): boolean {
  for (const entry of state().held.values()) {
    if (concerns(job, entry.appId) && (job.kind !== 'bundle' || entry.bundles)) return true;
  }
  return false;
}

/** What a start, stop or removal does with the app's waiting jobs once it has its answer. */
export interface AppJobsHold {
  /** It worked: the jobs it held end `cancelled` (what was cancelled, said by the caller). */
  cancel(reason: string): AppJobView[];
  /** It failed or was refused: they carry on in their place. */
  release(): void;
}

/**
 * Before a start, stop or removal of an app: its waiting jobs (with `bundles`, a waiting bundle with the app too) keep
 * their place but do not start while the action runs, so none starts in between and acts on what the owner just
 * changed. The caller ends it with `cancel` (the action worked) or `release` (it did not); once only.
 */
export function holdAppJobs(appId: string, options: { bundles?: boolean } = {}): AppJobsHold {
  load();
  const current = state();
  const token = ++current.heldCounter;
  current.held.set(token, { appId, bundles: options.bundles !== false });
  let ended = false;
  const end = () => {
    if (ended) return false;
    ended = true;
    current.held.delete(token);
    return true;
  };
  return {
    cancel(reason) {
      if (!end()) return [];
      const cancelled = cancelWaitingJobsOf(appId, reason, options);
      // The app may be gone now: the dashboard's install row leaves it out.
      laneChanged();
      kick();
      return cancelled;
    },
    release() { if (end()) kick(); },
  };
}

function finish(job: AppJobRecord, outcome: AppJobOutcome): void {
  const current = state();
  job.state = outcome.state;
  job.endedAt = new Date().toISOString();
  if (outcome.reason) job.reason = outcome.reason; else delete job.reason;
  if (outcome.result) job.result = outcome.result;
  // Drop the private request, including app inputs and chosen sign-in, before persisting the terminal job.
  delete job.request;
  delete job.ifInterrupted;
  persistQuietly(job);
  current.cancels.delete(job.id);
  current.progress.delete(job.id);
  current.outcomes.set(job.id, outcome);
  const ended = view(job);
  notify(job.id, { type: 'ended', job: ended, outcome });
  current.listeners.delete(job.id);
  for (const resolve of current.waiters.get(job.id) ?? []) resolve(outcome);
  current.waiters.delete(job.id);
  // The job the box's start held up (`starting`) ended (cancelled while it waited): nothing holds the lane for it now.
  if (current.preparing === job.id && current.blockedBy === 'starting') { current.blockedBy = null; current.lastBlock = ''; }
  notifyPositions();
  prune();
  laneChanged();
  // An install or update may bring a shared folder or change an app's icon: Drive follows at once, not at its next pass.
  void import('@/lib/drive/keeper').then(({ requestDriveReconcile }) => requestDriveReconcile()).catch(() => undefined);
  // Its notifications into YouEye too: the dashboard hears of a new app, and forgets one that is gone.
  void import('./notify-keeper').then(({ requestNotifyPass }) => requestNotifyPass()).catch(() => undefined);
}

/** Ended jobs older than a day go, and the oldest past the limit. */
function prune(): void {
  const current = state();
  const ended = [...current.jobs.values()].filter((job) => !['waiting', 'running'].includes(job.state))
    .sort((a, b) => b.seq - a.seq);
  const cutoff = Date.now() - ENDED_KEEP_MS;
  ended.forEach((job, index) => {
    if (index < ENDED_MAX && Date.parse(job.endedAt ?? job.queuedAt) >= cutoff) return;
    current.jobs.delete(job.id);
    current.outcomes.delete(job.id);
    removeFile(job.id);
  });
}

// ─── Runner ───────────────────────────────────────────────

function kick(): void {
  const current = state();
  if (!current.started) return;
  current.again = true;
  current.wake?.();
  if (current.runner) return;
  current.runner = deps().outside(() => drain()).finally(() => {
    current.runner = null;
    if (current.again && waitingJobs().some((job) => !isHeld(job))) kick();
  });
}

function pause(ms: number): Promise<void> {
  const current = state();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { current.wake = null; resolve(); }, ms);
    current.wake = () => { clearTimeout(timer); current.wake = null; resolve(); };
  });
}

function blocked(by: AppQueueBlock, why: string): void {
  const current = state();
  // A background job does not wait out a backup or the System update: it ends busy and is asked for again. A box
  // that is still starting is a short, bounded wait: it keeps its place.
  for (const job of by === 'starting' ? [] : waitingJobs()) {
    if (job.origin !== 'background') continue;
    const message = `Not started: ${why}; the box asks for it again later.`;
    finish(job, { state: 'cancelled', reason: message, result: { success: false, errorCode: 'busy', message } });
  }
  const changed = current.blockedBy !== by;
  current.blockedBy = by;
  if (why !== current.lastBlock) console.log(`[app-queue] The next job waits: ${why}`);
  current.lastBlock = why;
  if (changed) { notifyPositions(); laneChanged(); }
}

function unblocked(): void {
  const current = state();
  current.lastBlock = '';
  if (current.blockedBy) { current.blockedBy = null; notifyPositions(); laneChanged(); }
}

async function drain(): Promise<void> {
  const current = state();
  for (;;) {
    current.again = false;
    // The first waiting job that no start, stop or removal holds (a held one keeps its place; the next goes).
    const job = waitingJobs().find((waiting) => !isHeld(waiting));
    if (!job) { unblocked(); return; }
    // The platform stays free for a moment after a job, also when the next was asked for only after it ended (the
    // night's updates), so a Control Panel restart that only tries the locks gets in between two jobs (a plain timer:
    // a new request does not cut it short). Then the lane is read again.
    const gap = current.lastEndedAt + deps().gapMs - Date.now();
    if (gap > 0) {
      await new Promise((resolve) => setTimeout(resolve, gap));
      continue;
    }
    if (deps().backupRunning()) {
      blocked('backup', 'a backup or a restore runs');
      await pause(deps().retryMs);
      continue;
    }
    if (deps().addressChanging()) {
      blocked('address', 'the box\'s address changes');
      await pause(deps().retryMs);
      continue;
    }
    const executor = current.executors.get(job.kind);
    if (!executor) {
      finish(job, { state: 'failed', reason: 'This Control Panel can\'t run this job.', result: { success: false, errorCode: 'no-runner', message: 'This Control Panel can\'t run this job.' } });
      continue;
    }
    current.preparing = job.id;
    try {
      await executor.beforeHold?.(job, (why) => { if (job.state === 'waiting') blocked('starting', why); });
    } catch { /* the job's own checks decide */ } finally { current.preparing = null; }
    // Cancelled while it waited (for Pi-hole): the next job goes.
    if (job.state !== 'waiting') continue;
    let hold: AppQueueHold;
    try {
      hold = await deps().hold();
    } catch (error) {
      // A System update or a Control Panel restart wants the platform (or owns it): it goes first.
      const name = error instanceof Error ? error.name : '';
      const message = error instanceof Error ? error.message : String(error);
      blocked('system', name === 'AppLifecycleAdmissionError' ? `a System update owns the box (${message})`
        : /busy/i.test(message) ? 'a System update or a Control Panel restart is waiting to start'
          : `the platform lifecycle can't be taken (${message})`);
      await pause(deps().retryMs);
      continue;
    }
    // Cancelled while the hold was taken, or a backup or an address change started meanwhile: let go and look again.
    // From here to `running` nothing awaits, so an address change that starts later sees this job running and refuses.
    if (job.state !== 'waiting' || isHeld(job) || deps().backupRunning() || deps().addressChanging()) {
      hold.release();
      continue;
    }
    unblocked();
    job.state = 'running';
    job.startedAt = new Date().toISOString();
    current.running = job.id;
    persistQuietly(job);
    notify(job.id, { type: 'started', job: view(job) });
    notifyPositions();
    laneChanged();
    let outcome: AppJobOutcome;
    try {
      outcome = await hold.run(() => executor.run(job, {
        emit: (event, progress) => {
          if (progress) current.progress.set(job.id, progress);
          notify(job.id, { type: 'progress', event, job: view(job) });
        },
        onCancel: (cancel) => { current.cancels.set(job.id, cancel); },
        releaseHold: (ifInterrupted) => {
          if (ifInterrupted && job.state === 'running') {
            job.ifInterrupted = ifInterrupted;
            persistQuietly(job);
          }
          hold.release();
        },
      }));
    } catch (error) {
      console.error(`[app-queue] The ${job.kind} job of ${job.appId} failed: ${error instanceof Error ? error.message : String(error)}`);
      const message = 'It failed; the cause is in the Control Panel log.';
      outcome = { state: 'failed', reason: message, result: { success: false, errorCode: null, message } };
    } finally {
      hold.release();
    }
    current.running = null;
    current.lastEndedAt = Date.now();
    finish(job, outcome);
  }
}

/**
 * Start the runner (`instrumentation.ts`, after the update journals are reconciled and interrupted installs marked):
 * a job a stopped Control Panel left running ends `failed` (`interrupted`; its recovery is today's), a person's waiting
 * jobs resume, background ones end `cancelled`.
 */
export function appQueueStarted(): boolean { return state().started; }

export async function startAppQueue(): Promise<void> {
  const current = state();
  if (current.started) return;
  if (!current.configured && !backupRunningImpl) {
    backupRunningImpl = await import('@/lib/backup/platform-backup').then((module) => module.isBackupOrRestoreRunning, () => () => false);
  }
  if (!current.configured && !outsideImpl) {
    outsideImpl = await import('./update-admission').then((module) => module.outsideOperation, () => null);
  }
  load();
  for (const job of [...current.jobs.values()]) {
    if (job.state === 'running') {
      finish(job, interruptedOutcome(job, current.executors.get(job.kind)?.interrupted));
    } else if (job.state === 'waiting' && job.origin === 'background') {
      const message = 'The Control Panel restarted before it started; the box asks for it again.';
      finish(job, { state: 'cancelled', reason: message, result: { success: false, errorCode: 'cancelled', message } });
    }
  }
  prune();
  current.stopped = null;
  current.started = true;
  const waiting = waitingJobs();
  if (waiting.length) console.log(`[app-queue] ${waiting.length} waiting job(s) resume: ${waiting.map((job) => `${job.kind} ${job.appId}`).join(', ')}`);
  kick();
}

/** Tests: the runner's current pass (resolves when it is idle). */
export function appQueueIdle(): Promise<void> {
  return state().runner ?? Promise.resolve();
}
