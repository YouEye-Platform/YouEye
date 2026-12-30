/**
 * Shared admission for app update, recovery and ordinary lifecycle mutations.
 * Callers hold the per-app OS lock for the entire transaction, including awaits.
 * Update callers must create their journal receipt inside this callback; recovery
 * callers must additionally acquire store.recover(recoveryOperationId).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { AppUpdateExecutorLock, isAppUpdateExecutorLockBusy } from './update-executor-lock';
import {
  AppUpdateJournalStore, updateNeedsRecovery, updateResourceKey, type UpdateResource,
} from './update-journal';

export interface AppLifecycleOptions {
  store?: AppUpdateJournalStore;
  /** Additional exact resources, e.g. volumes involved in a storage move. */
  resources?: UpdateResource[];
  /** Only explicit recovery may enter an unfinished operation. */
  recoveryOperationId?: string;
  /** The reconcile queue's own hold: the app is marked held, but no operation is announced. */
  automatic?: boolean;
  /** The app's update: `isAppUpdateRunning` says so while the work runs. */
  update?: boolean;
  /**
   * Never wait, also inside a user operation (which otherwise waits for busy locks): the work runs outside the user
   * operation's wait, so the platform gate, the app's lock and every lock the work takes (an app network's) fail at
   * once when busy.
   */
  noWait?: boolean;
}

interface HeldApp {
  lock: AppUpdateExecutorLock;
  active: boolean;
}

// Next may bundle this helper more than once in a single process.
const contextKey = Symbol.for('youeye.app-lifecycle-admission');
const globalContext = globalThis as typeof globalThis & {
  [contextKey]?: AsyncLocalStorage<Map<string, HeldApp>>;
};
const context = globalContext[contextKey] ??= new AsyncLocalStorage<Map<string, HeldApp>>();

const coreContextKey = Symbol.for('youeye.core-lifecycle-admission');
const coreGlobal = globalThis as typeof globalThis & {
  [coreContextKey]?: AsyncLocalStorage<Map<string, HeldApp>>;
};
const coreContext = coreGlobal[coreContextKey] ??= new AsyncLocalStorage<Map<string, HeldApp>>();

export class AppLifecycleAdmissionError extends Error {
  readonly code = 'recovery_required';
  constructor(message = 'App resources are reserved by an unfinished update; explicit recovery is required') {
    super(message);
    this.name = 'AppLifecycleAdmissionError';
  }
}

/**
 * Background work refused because a System update owns the platform (or is about to): the work is postponed, not
 * failed (`isPlatformUpdateRefusal`). Next may bundle this module more than once, so it is recognised by its code.
 */
export class PlatformUpdateRefusalError extends AppLifecycleAdmissionError {
  readonly refusal = 'platform_update';
  constructor(message = 'A System update owns the platform lifecycle; this work waits until it has finished', readonly cause?: unknown) {
    super(message);
    this.name = 'PlatformUpdateRefusalError';
  }
}

/** Whether `error` (or one of its causes) is a refusal because a System update owns the platform. */
export function isPlatformUpdateRefusal(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if ((current as { refusal?: unknown }).refusal === 'platform_update') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Why the platform lifecycle was refused, when it was not an update's doing: null while an update owns, is taking or
 * waits for the platform, or the lifecycle is busy (wait for it); otherwise the error's message (an unreadable,
 * insecure or invalid reservation, an independent copy owning the platform, a broken lock).
 */
export function lifecycleRefusalProblem(error: unknown): string | null {
  if (isPlatformUpdateRefusal(error)) return null;
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'AppLifecycleBusyError' || name === 'AppUpdateExecutorLockBusyError' || message === 'App update executor lock is busy') return null;
  if (message.startsWith('A System update owns the platform lifecycle')) return null;
  return message;
}

/** User-initiated operations wait this long for a lifecycle lock held by someone else. */
export const USER_OPERATION_LOCK_WAIT_MS = 30_000;

export class AppLifecycleBusyError extends Error {
  readonly code = 'operation_in_progress';
  constructor(cause: unknown) {
    super('Another operation on this app is in progress; try again in a moment', { cause });
    this.name = 'AppLifecycleBusyError';
  }
}

export class AppLifecycleWaitCancelledError extends Error {
  constructor(cause: unknown) {
    super('Operation cancelled while waiting for another operation on this app to finish', { cause });
    this.name = 'AppLifecycleWaitCancelledError';
  }
}

interface LockWaitPolicy { timeoutMs: number; pollMs: number; signal?: AbortSignal }
const waitContextKey = Symbol.for('youeye.lifecycle-lock-wait');
const waitGlobal = globalThis as typeof globalThis & {
  [waitContextKey]?: AsyncLocalStorage<LockWaitPolicy>;
};
const waitContext = waitGlobal[waitContextKey] ??= new AsyncLocalStorage<LockWaitPolicy>();

/**
 * Mark `work` as a user-initiated operation (install, uninstall, start/stop/restart,
 * update). Lifecycle locks it enters wait for a busy holder (a reconciler pass
 * or another short operation) instead of failing at once. Background jobs never
 * enter this context: they fail at once on a busy lock, and the app reconcile
 * queue (lib/apps/app-reconciler.ts) retries within seconds.
 */
export function withUserOperationLockWait<T>(
  work: () => T | Promise<T>,
  options: { timeoutMs?: number; pollMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const policy: LockWaitPolicy = {
    timeoutMs: options.timeoutMs ?? USER_OPERATION_LOCK_WAIT_MS,
    pollMs: options.pollMs ?? 250,
    signal: options.signal,
  };
  return waitContext.run(policy, async () => await work());
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('aborted')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new Error('aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run a lock-acquiring admission step. Outside a user operation it runs once (a
 * busy lock fails at once, as before). Inside one, a busy lock is retried until
 * the bound. `acquire` must take its locks before any effect and release what it
 * took when it throws, so repeating it is safe.
 */
async function admitWaiting<T>(acquire: () => T, appId?: string): Promise<T> {
  const policy = waitContext.getStore();
  if (!policy) return acquire();
  const deadline = Date.now() + policy.timeoutMs;
  let registered = false;
  try {
    for (;;) {
      try {
        return acquire();
      } catch (error) {
        if (!isAppUpdateExecutorLockBusy(error)) throw error;
        if (appId && !registered) {
          waitingUsers.set(appId, (waitingUsers.get(appId) ?? 0) + 1);
          registered = true;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new AppLifecycleBusyError(error);
        try { await pause(Math.min(policy.pollMs, remaining), policy.signal); }
        catch { throw new AppLifecycleWaitCancelledError(error); }
      }
    }
  } finally {
    if (registered) {
      const left = (waitingUsers.get(appId!) ?? 1) - 1;
      if (left > 0) waitingUsers.set(appId!, left); else waitingUsers.delete(appId!);
    }
  }
}

const waitingKey = Symbol.for('youeye.lifecycle-waiting-users');
const waitingGlobal = globalThis as typeof globalThis & { [waitingKey]?: Map<string, number> };
const waitingUsers = waitingGlobal[waitingKey] ??= new Map<string, number>();

/** A user operation is queued behind this app's lock: background work holding it should let go, not start more. */
export function isUserOperationWaiting(appId: string): boolean {
  return (waitingUsers.get(appId) ?? 0) > 0;
}

// Apps an operation of this process holds right now. Probes read it instead of taking the lock.
const heldKey = Symbol.for('youeye.lifecycle-held-apps');
const heldGlobal = globalThis as typeof globalThis & { [heldKey]?: Map<string, number> };
const heldApps = heldGlobal[heldKey] ??= new Map<string, number>();

/** An operation of this process holds this app's lifecycle lock: it is busy, not failing. */
export function isAppHeld(appId: string): boolean {
  return heldApps.has(appId);
}

// Apps whose update runs in this process now, from taking the app until letting go of it.
const updatingKey = Symbol.for('youeye.lifecycle-updating-apps');
const updatingGlobal = globalThis as typeof globalThis & { [updatingKey]?: Map<string, number> };
const updatingApps = updatingGlobal[updatingKey] ??= new Map<string, number>();

/**
 * An update of this app runs now and holds the app. It can hold it for many minutes (the new images are downloaded
 * while the app still runs, before anything is recorded), so a backup set waits for it instead of failing on the lock.
 */
export function isAppUpdateRunning(appId: string): boolean {
  return updatingApps.has(appId);
}

/** Marks `work` as the app's update (`isAppUpdateRunning`); `withAppLifecycle(…, { update: true })` runs it so. */
export async function runAsAppUpdate<T>(appId: string, work: () => T | Promise<T>): Promise<T> {
  updatingApps.set(appId, (updatingApps.get(appId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = (updatingApps.get(appId) ?? 1) - 1;
    if (left > 0) updatingApps.set(appId, left); else updatingApps.delete(appId);
  }
}

/** An operation of this process holds some app's lifecycle lock (an install, update, removal or restore). */
export function anyAppHeld(): boolean {
  return heldApps.size > 0;
}

/** Who took the app: a user's request (inside `withUserOperationLockWait`) or a background pass. */
export type AppOperationOrigin = 'user' | 'background';
export type AppOperationListener = (appId: string, phase: 'begin' | 'end', origin: AppOperationOrigin) => void;
const listenerKey = Symbol.for('youeye.app-operation-listener');
const listenerGlobal = globalThis as typeof globalThis & { [listenerKey]?: AppOperationListener };

/** The reconcile queue hears every operation that takes an app: it cancels at 'begin' and re-checks at 'end'. */
export function setAppOperationListener(listener: AppOperationListener | undefined): void {
  listenerGlobal[listenerKey] = listener;
}

function announce(appId: string, phase: 'begin' | 'end', origin: AppOperationOrigin): void {
  try { listenerGlobal[listenerKey]?.(appId, phase, origin); } catch (error) {
    console.error(`[app-lifecycle] operation listener failed for ${appId}:`, error);
  }
}

interface IndependentCopyRequest {request_id:string;source_hardware:string;destination_hardware:string;source_receipt_sha256:string;manifest_sha256:string}
const copyContextKey=Symbol.for('youeye.independent-copy-admission');
const copyGlobal=globalThis as typeof globalThis & {[copyContextKey]?:AsyncLocalStorage<string>};
const copyContext=copyGlobal[copyContextKey]??=new AsyncLocalStorage<string>();
function copyRequestBinding(request:IndependentCopyRequest){
 const hardware=/^smbios:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
 if(!request||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(request.request_id)||!hardware.test(request.source_hardware)||!hardware.test(request.destination_hardware)||request.source_hardware===request.destination_hardware||!/^[a-f0-9]{64}$/.test(request.source_receipt_sha256)||!/^[a-f0-9]{64}$/.test(request.manifest_sha256))throw new AppLifecycleAdmissionError('Invalid independent copy reservation');
 return [request.request_id,request.source_hardware,request.destination_hardware,request.source_receipt_sha256,request.manifest_sha256].join('|');
}
function readIndependentCopyReservation(directory:string):{role:'source'|'destination';binding:string}|null{
 let fd:number;
 try{fd=openSync(path.join(directory,'copy-reservation.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw new AppLifecycleAdmissionError('Copy lifecycle reservation is unreadable');}
 try{
  const stat=fstatSync(fd);
  if(!stat.isFile()||stat.uid!==process.geteuid?.()||(stat.mode&0o777)!==0o600||stat.size>4096)throw new AppLifecycleAdmissionError('Copy lifecycle reservation is insecure');
  let record:any;try{record=JSON.parse(readFileSync(fd,'utf8'));}catch{throw new AppLifecycleAdmissionError('Copy lifecycle reservation is invalid');}
  if(record.schema!=='youeye.copy-lifecycle.v1'||!['source','destination'].includes(record.role))throw new AppLifecycleAdmissionError('Copy lifecycle reservation is invalid');
  return {role:record.role,binding:copyRequestBinding(record.request)};
 }finally{closeSync(fd);}
}
export function assertIndependentCopyLifecycle(request:IndependentCopyRequest){
 const binding=copyRequestBinding(request),reservation=readIndependentCopyReservation(appUpdateJournalStore().directory);
 if(copyContext.getStore()!==binding||reservation?.role!=='destination'||reservation.binding!==binding)throw new AppLifecycleAdmissionError('Exact native copy lifecycle context required');
}

/**
 * Run `work` as nobody's operation. A timer or a promise created inside an operation inherits that operation's
 * context: its user wait budget and abort signal, its held locks and its core admission. Background work that an
 * operation only triggers (the reconcile queue, asked again at every operation's end) starts here instead.
 */
export function outsideOperation<T>(work: () => T): T {
  return waitContext.exit(() => coreContext.exit(() => context.exit(() => copyContext.exit(work))));
}

const exclusionContextKey = Symbol.for('youeye.background-platform-admission');
const exclusionGlobal = globalThis as typeof globalThis & { [exclusionContextKey]?: AsyncLocalStorage<string> };
const exclusionContext = exclusionGlobal[exclusionContextKey] ??= new AsyncLocalStorage<string>();

/** A lock taken at once, or a refusal because a System update holds it (or waits for it). */
function acquireOrRefuse(file: string, why: string): AppUpdateExecutorLock {
  try {
    return AppUpdateExecutorLock.acquire(file, 'shared');
  } catch (error) {
    if (isAppUpdateExecutorLockBusy(error)) throw new PlatformUpdateRefusalError(why, error);
    throw error;
  }
}

/**
 * Background integrations (YouEye Names) enter like other background work and give way to a System update: the
 * admission gate shared, failing at once while an update waits for the platform; the lifecycle lock shared; then a
 * refusal while an update's reservation exists. A refusal is a `PlatformUpdateRefusalError`: the caller postpones.
 * Nested calls (a broker request inside a hold) reuse the hold, and so does work already inside a platform
 * lifecycle admission. Only the exact destination coordinator may use them while an independent copy owns
 * admission.
 */
export async function withIndependentCopyExclusion<T>(work:()=>Promise<T>):Promise<T>{
 const directory=appUpdateJournalStore().directory;
 const key=path.resolve(directory);
 const copyCheck=()=>{
  const reservation=readIndependentCopyReservation(directory);
  if(reservation&&(reservation.role!=='destination'||reservation.binding!==copyContext.getStore()))throw new AppLifecycleAdmissionError('An independent copy owns this integration');
 };
 if(exclusionContext.getStore()===key||coreContext.getStore()?.get(key)?.active){copyCheck();return await work();}
 const gate=acquireOrRefuse(path.join(directory,'core-admission.flock'),'A System update is starting; this work waits until it has finished');
 let lock:AppUpdateExecutorLock;
 try{lock=acquireOrRefuse(path.join(directory,'core-lifecycle.flock'),'A System update owns the platform lifecycle; this work waits until it has finished');}
 finally{gate.release();}
 try{
  copyCheck();
  if(readCoreReservation(directory))throw new PlatformUpdateRefusalError();
  return await exclusionContext.run(key,work);
 }finally{lock.release();}
}

/** Native destination coordinator only. HTTP callers must first prove native
 * CLI authority and actual machine identity. Ordinary writers never enter this
 * context; their existing per-app and container locks remain in effect. */
export async function withIndependentCopyLifecycle<T>(request:IndependentCopyRequest,work:()=>Promise<T>):Promise<T>{
 const directory=appUpdateJournalStore().directory;
 const lock=AppUpdateExecutorLock.acquire(path.join(directory,'core-lifecycle.flock'),'shared');
 try{
  const reservation=readIndependentCopyReservation(directory),binding=copyRequestBinding(request);
  if(reservation?.role!=='destination'||reservation.binding!==binding)throw new AppLifecycleAdmissionError('Native destination copy reservation required');
  return await copyContext.run(binding,()=>withCoreLifecycle(directory,work));
 }finally{lock.release();}
}

/** Shared with the host coordinator. Process death never removes a reservation. */
async function withCoreLifecycle<T>(directory: string, work: () => T | Promise<T>): Promise<T> {
  const key = path.resolve(directory);
  const inherited = coreContext.getStore();
  const held = inherited?.get(key);
  if (held?.active) {
    held.lock.assertHeld();
    return await work();
  }
  // A waiting System writer holds this gate while existing operations drain.
  // Nested operations retain their original admission and may finish normally.
  const lock = await admitWaiting(() => {
    const gate = AppUpdateExecutorLock.acquire(path.join(directory, 'core-admission.flock'), 'shared');
    try { return AppUpdateExecutorLock.acquire(path.join(directory, 'core-lifecycle.flock'), 'shared'); }
    finally { gate.release(); }
  });
  const entry: HeldApp = { lock, active: true };
  const scope = new Map(inherited);
  scope.set(key, entry);
  const admittedWork = () => coreContext.run(scope, work);
  try {
    const copy=readIndependentCopyReservation(directory);
    if(copy&&(copy.role!=='destination'||copy.binding!==copyContext.getStore()))throw new AppLifecycleAdmissionError('An independent copy owns the platform lifecycle');
    if (!readCoreReservation(directory)) return await admittedWork();
    throw new AppLifecycleAdmissionError('A System update owns the platform lifecycle; complete its update or recovery first');
  } finally { entry.active = false; lock.release(); }
}

/**
 * The System update's reservation of the platform (`core-reservation.json`, Spine's), or null when there is none.
 * One that cannot be read, or is insecure or invalid, throws: recovery must remain blocked.
 */
function readCoreReservation(directory: string): { request_id: string; manifest_sha256: string } | null {
  let fd: number;
  try { fd = openSync(path.join(directory, 'core-reservation.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AppLifecycleAdmissionError('System lifecycle reservation is unreadable; recovery must remain blocked');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid?.() || (stat.mode & 0o777) !== 0o600 || stat.size > 4096) {
      throw new AppLifecycleAdmissionError('System lifecycle reservation is insecure; recovery must remain blocked');
    }
    let record: Record<string, unknown>;
    try { record = JSON.parse(readFileSync(fd, 'utf8')) as Record<string, unknown>; }
    catch { throw new AppLifecycleAdmissionError('System lifecycle reservation is invalid; recovery must remain blocked'); }
    if (record.schema !== 'youeye.core-lifecycle.v1' || typeof record.request_id !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(record.request_id)
      || typeof record.manifest_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.manifest_sha256)) {
      throw new AppLifecycleAdmissionError('System lifecycle reservation is invalid; recovery must remain blocked');
    }
    return { request_id: record.request_id, manifest_sha256: record.manifest_sha256 };
  } finally { closeSync(fd); }
}

/** Shared with native System activation; retain through the complete operation. */
export function withPlatformLifecycle<T>(work: () => T | Promise<T>, directory = appUpdateJournalStore().directory): Promise<T> {
  return withCoreLifecycle(directory, work);
}

/** A platform lifecycle admission held past one callback (see `holdPlatformLifecycle`). */
export interface PlatformLifecycleHold {
  /** Runs `work` inside the held admission: the lifecycle locks it takes reuse it instead of passing the gate again. */
  run<T>(work: () => T | Promise<T>): Promise<T>;
  /** Lets go of the admission. Safe to call more than once. */
  release(): void;
}

/**
 * Take the platform lifecycle (shared, through the admission gate, like `withPlatformLifecycle`) for a request whose
 * work outlives its handler: an install answers with a stream and installs while it streams. A route that starts
 * lifecycle work takes it first, before it reads a market, a manifest or a release over the network, and lets go
 * when the work has ended; until then Spine's Control Panel restarter (`/api/control/restart`, which waits for the
 * lifecycle lock to be free) sees the request as lifecycle work and waits, instead of restarting the Control Panel
 * under a request that is still loading the catalog. A System update's admission waits for it as for any operation.
 * Inside `withUserOperationLockWait` a busy gate is waited for (30 s) like every user operation's.
 */
export function holdPlatformLifecycle(directory = appUpdateJournalStore().directory): Promise<PlatformLifecycleHold> {
  return new Promise<PlatformLifecycleHold>((resolve, reject) => {
    let release!: () => void;
    const released = new Promise<void>((done) => { release = done; });
    let admitted = false;
    withCoreLifecycle(directory, () => {
      admitted = true;
      const scope = coreContext.getStore();
      resolve({
        run: (work) => scope ? coreContext.run(scope, async () => await work()) : Promise.resolve().then(work),
        release,
      });
      return released;
    }).catch((error) => {
      if (!admitted) reject(error);
      else console.error('[app-lifecycle] releasing a held platform lifecycle failed:', error);
    });
  });
}

export function appUpdateJournalStore(directory?: string): AppUpdateJournalStore {
  return new AppUpdateJournalStore(directory ?? process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR);
}

/**
 * Delete the lifecycle lock file of an app that was just removed with its data (`executors/app-<id>.lock`), once its
 * lifecycle is released. Safe the way `AppUpdateJournalStore.prune` is: under admission (every acquisition of this
 * lock happens under admission and never blocks), holding the lock itself, so no contender holds or is opening the
 * old inode; a later one creates a new file. A busy lock (another operation on this app already started), an
 * unfinished update of the app or the caller still holding the app keeps the file. Returns whether it was deleted.
 */
export function forgetAppLifecycleLock(appId: string, store = appUpdateJournalStore()): boolean {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) throw new Error('Invalid app lifecycle ID');
  if (isAppHeldByCaller(appId, store)) return false;
  const file = path.join(store.directory, 'executors', `app-${appId}.lock`);
  return store.withAdmission(() => {
    if (!existsSync(file)) return false;
    if (store.list(appId).some(record => record.appId === appId && updateNeedsRecovery(record))) return false;
    let lock: AppUpdateExecutorLock;
    try { lock = AppUpdateExecutorLock.acquire(file); } catch (error) {
      if (isAppUpdateExecutorLockBusy(error)) return false;
      throw error;
    }
    try {
      unlinkSync(file);
      const directory = openSync(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(directory); } finally { closeSync(directory); }
      return true;
    } finally { lock.release(); }
  });
}

/** The calling operation itself holds this app, e.g. a restore checking the health of what it restored. */
export function isAppHeldByCaller(appId: string, store = appUpdateJournalStore()): boolean {
  return context.getStore()?.get(`${path.resolve(store.directory)}:${appId}`)?.active === true;
}

export function isAppUpdateReserved(appId: string, store = appUpdateJournalStore()): boolean {
  return store.isReserved({ kind: 'app', scope: 'market', name: appId, ownerAppId: appId, mutable: false });
}

/** Marked runtime copies remain evidence, even though inventory names canonical instances only. */
export function assertRecoveryCopyAdmission(
  name: string,
  config: Record<string, string>,
  store: AppUpdateJournalStore,
): void {
  const operationId = config['user.youeye.update_operation'];
  const source = config['user.youeye.update_source'];
  if (!operationId && !source && !name.startsWith('ye-rollback-')) return;
  if (!operationId || !source) throw new AppLifecycleAdmissionError();
  try {
    const record = store.read(operationId);
    if (updateNeedsRecovery(record)
      || !record.resources.some(resource => resource.kind === 'container' && resource.name === source)) {
      throw new AppLifecycleAdmissionError();
    }
  } catch {
    throw new AppLifecycleAdmissionError();
  }
}

/**
 * Admission order: journal admission -> app OS lock -> receipt/resource checks.
 * Release admission before invoking work, retain the app lock until work settles.
 * All update/recovery entry points must use this wrapper as well as journal leases.
 * Neither process death nor lock release removes durable receipts/reservations.
 */
export async function withAppLifecycle<T>(appId: string, work: () => T | Promise<T>, options: AppLifecycleOptions = {}): Promise<T> {
  if (options.noWait && waitContext.getStore()) return waitContext.exit(() => withAppLifecycle(appId, work, options));
  const store = options.store ?? appUpdateJournalStore();
  const run = options.update ? () => runAsAppUpdate(appId, work) : work;
  return withCoreLifecycle(store.directory, () => withAppLifecycleUnderCore(appId, run, { ...options, store }));
}

async function withAppLifecycleUnderCore<T>(
  appId: string,
  work: () => T | Promise<T>,
  options: AppLifecycleOptions = {},
): Promise<T> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) throw new Error('Invalid app lifecycle ID');
  const store = options.store ?? appUpdateJournalStore();
  const key = `${path.resolve(store.directory)}:${appId}`;
  const inherited = context.getStore();
  const held = inherited?.get(key);
  if (held?.active) {
    held.lock.assertHeld();
    if (options.resources?.length) {
      store.withAdmission(() => {
        const unfinished = store.list(appId).filter(updateNeedsRecovery);
        for (const resource of options.resources!) {
          const resourceKey = updateResourceKey(resource);
          const owners = unfinished.filter(record => record.resources.some(candidate =>
            updateResourceKey(candidate) === resourceKey));
          if (owners.some(record => record.appId !== appId)
            || (store.isReserved(resource) && !owners.some(record => record.appId === appId))) {
            throw new AppLifecycleAdmissionError();
          }
        }
      });
    }
    return await work();
  }

  const app: UpdateResource = { kind: 'app', scope: 'market', name: appId, ownerAppId: appId, mutable: false };
  const resources = [app, ...(options.resources ?? [])];
  let lock: AppUpdateExecutorLock | undefined;
  let admitted = false;
  const origin: AppOperationOrigin = waitContext.getStore() ? 'user' : 'background';
  try {
    await admitWaiting(() => store.withAdmission(() => {
      // A repeated admission never keeps a descriptor from an earlier attempt.
      lock?.release();
      lock = undefined;
      lock = AppUpdateExecutorLock.acquire(path.join(store.directory, 'executors', `app-${appId}.lock`));
      if (options.recoveryOperationId) {
        const record = store.read(options.recoveryOperationId);
        if (record.appId !== appId || !updateNeedsRecovery(record)) throw new AppLifecycleAdmissionError();
        const keys = new Set([...record.resources, ...resources].map(updateResourceKey));
        if (store.list(appId).some(other => other.id !== record.id && updateNeedsRecovery(other)
          && (other.appId === appId || other.resources.some(resource => keys.has(updateResourceKey(resource)))))) {
          throw new AppLifecycleAdmissionError();
        }
      } else if (resources.some(resource => store.isReserved(resource))
        || store.list(appId).some(record => record.appId === appId && updateNeedsRecovery(record))) {
        throw new AppLifecycleAdmissionError();
      }
    }), appId);
    const entry: HeldApp = { lock: lock!, active: true };
    const scope = new Map(inherited);
    scope.set(key, entry);
    admitted = true;
    heldApps.set(appId, (heldApps.get(appId) ?? 0) + 1);
    if (!options.automatic) announce(appId, 'begin', origin);
    try {
      return await context.run(scope, async () => {
        entry.lock.assertHeld();
        return await work();
      });
    } finally {
      // Escaped asynchronous tasks cannot reuse a released admission.
      entry.active = false;
    }
  } finally {
    lock?.release();
    if (admitted) {
      const left = (heldApps.get(appId) ?? 1) - 1;
      if (left > 0) heldApps.set(appId, left); else heldApps.delete(appId);
      // After the release, so the re-check it triggers can take the lock.
      if (!options.automatic) announce(appId, 'end', origin);
    }
  }
}

/** Container actions resolve exact recorded ownership; never split a dashed ID. */
export async function withContainerLifecycle<T>(
  name: string,
  work: () => T | Promise<T>,
  options: AppLifecycleOptions = {},
): Promise<T> {
  const store = options.store ?? appUpdateJournalStore();
  return withCoreLifecycle(store.directory, () => withContainerLifecycleUnderCore(name, work, { ...options, store }));
}

async function withContainerLifecycleUnderCore<T>(
  name: string,
  work: () => T | Promise<T>,
  options: AppLifecycleOptions = {},
): Promise<T> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name)) throw new Error('Invalid container lifecycle name');
  const store = options.store ?? appUpdateJournalStore();
  const resource: UpdateResource = {
    kind: 'container', scope: 'incus', name, ownerAppId: 'container-action', mutable: true,
  };
  await admitWaiting(() => store.withAdmission(() => {
    if (store.isReserved(resource)) throw new AppLifecycleAdmissionError();
  }));
  const guardedWork = async () => {
    const { incusRequest } = await import('../incus/server');
    const observed = await incusRequest<{ config?: Record<string, string> }>(
      'GET', `/1.0/instances/${encodeURIComponent(name)}`);
    if (observed.type === 'error' && observed.error_code !== 404 && observed.status_code !== 404) {
      throw new Error('Cannot verify container recovery ownership');
    }
    assertRecoveryCopyAdmission(name, observed.metadata?.config ?? {}, store);
    return await work();
  };
  const { scanInstalledApps } = await import('./metadata');
  const { apps, damaged } = await scanInstalledApps();
  const owners = apps.filter(meta => meta.containers.some(container =>
    (container.containerName) === name));
  if (owners.length > 1) throw new Error('Container lifecycle ownership is ambiguous');
  if (owners.length === 1) {
    return withAppLifecycle(owners[0].appId, guardedWork, { ...options, store, resources: [resource] });
  }
  // Nobody readable owns it, but an app whose install record can't be read might: refuse rather than guess.
  // YouEye's own parts are no app's.
  if (damaged.length && !(await import('../containers/parts')).youeyePart(name)) throw new Error(`Container ${name} may belong to ${damaged.join(', ')}, whose install record is damaged`);
  if (name.startsWith('app-')) throw new Error('App container lifecycle ownership is unavailable');
  // System/foreign container actions have no app lock. Retain admission through
  // their whole operation so an update cannot reserve this container mid-action.
  return await admitWaiting(() => store.withAdmission(async () => {
    if (store.isReserved(resource)) throw new AppLifecycleAdmissionError();
    return await guardedWork();
  }));
}


/** Multi-app mutations retain every gate in a deterministic order. */
export async function withAppLifecycles<T>(appIds: string[], work: () => T | Promise<T>): Promise<T> {
  const ids = [...new Set(appIds)].sort();
  const next = (index: number): Promise<T> => index === ids.length
    ? Promise.resolve().then(work) : withAppLifecycle(ids[index], () => next(index + 1));
  return next(0);
}

/** Hold the app inventory stable before enumerating or changing installations.
 * The separate gate cannot collide with an app ID. Nested full/app restore reuses
 * its descriptor; other processes fail before creating or deleting metadata. */
export async function withAppInventory<T>(work: () => T | Promise<T>, options: Pick<AppLifecycleOptions, 'store'> = {}): Promise<T> {
  const store = options.store ?? appUpdateJournalStore();
  return withCoreLifecycle(store.directory, () => withAppInventoryUnderCore(work, { ...options, store }));
}

async function withAppInventoryUnderCore<T>(
  work: () => T | Promise<T>,
  options: Pick<AppLifecycleOptions, 'store'> = {},
): Promise<T> {
  const store = options.store ?? appUpdateJournalStore();
  const key = `${path.resolve(store.directory)}:#inventory`;
  const inherited = context.getStore();
  const held = inherited?.get(key);
  if (held?.active) { held.lock.assertHeld(); return await work(); }
  const lock = await admitWaiting(() => store.withAdmission(() => AppUpdateExecutorLock.acquire(
    path.join(store.directory, 'executors', 'inventory.lock'))));
  const entry: HeldApp = { lock, active: true };
  const scope = new Map(inherited); scope.set(key, entry);
  try {
    return await context.run(scope, async () => { lock.assertHeld(); return await work(); });
  } finally { entry.active = false; lock.release(); }
}
