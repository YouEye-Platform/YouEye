/**
 * Durable install-operation tracker.
 *
 * The browser SSE stream is disposable observation. The operation record below
 * is the authority used after refresh, disconnect, or Control Panel restart.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { InstallEvent } from './types';
import {
  errorChainText, isTransientImageFetchError, isUnavailableImageError,
} from '../infrastructure/image-fetch-retry';
import { isDeployPhase, isDeployReason } from '../infrastructure/deploy-error';
import { newRequestId } from '../log';
import { transientDownloadError } from '../releases/transient-error';
import { isManagedAIRefusal } from './managed-ai-refusal';
import { SetupStepError } from './setup-output';
import { sanitiseText } from './safe-text';
import { jobFailedMessage } from './job-message';
import { PIHOLE_NOT_ANSWERING_MESSAGE, PIHOLE_STOPPED_MESSAGE } from '../apps/pihole-ready';

interface TrackedInstall {
  schema: 'youeye.install-operation/1';
  appId: string;
  appName: string;
  events: InstallEvent[];
  done: boolean;
  startedAt: number;
  updatedAt: number;
  runtimeOwner?: string;
  error?: string;
  cancelled?: boolean;
  /**
   * The instances this install creates, recorded before the first create (added later: a record without it is read
   * as before). After a Control Panel restart they are what the cleanup waits out and removes even when the install
   * died before its install record existed.
   */
  containers?: string[];
  /**
   * Set when a Control Panel restart cut this install: its leftovers are cleaned up (`cleanupInterruptedInstalls`,
   * reconciler.ts) and a new install of the app waits for that. Cleared once the cleanup (or a forced removal) is clean.
   */
  cleanupPending?: boolean;
  /** A restore from a backup runs this install: its cleanup leaves the app's access record, for the same restore again. */
  forRestore?: boolean;
  abortController?: AbortController;
}

const OPERATIONS_DIR = process.env.YOUEYE_INSTALL_OPERATIONS_DIR
  ?? '/var/lib/youeye/networks/operations';
const activeInstalls = new Map<string, TrackedInstall>();

function processRuntimeOwner(pid: number): string | null {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const commandEnd = raw.lastIndexOf(')');
    if (commandEnd < 0) return null;
    // Field 22 is the process start time in clock ticks. The slice begins at
    // field 3 (state), so start time is index 19. PID plus start time remains
    // stable across separately bundled copies in one live Next.js process and
    // changes if the PID is later reused after a restart.
    const fields = raw.slice(commandEnd + 2).trim().split(/\s+/);
    const startTime = fields[19];
    return startTime && /^\d+$/.test(startTime) ? `${pid}:${startTime}` : null;
  } catch {
    return null;
  }
}

const CURRENT_RUNTIME_OWNER = processRuntimeOwner(process.pid);

function isRuntimeOwnerAlive(owner: string | undefined): boolean {
  if (!owner) return false;
  const match = owner.match(/^(\d+):(\d+)$/);
  if (!match) return false;
  return processRuntimeOwner(Number(match[1])) === owner;
}

const GENERIC_INSTALL_ERROR = 'Installation failed; use the supported Health and repair views for sensitivity-safe diagnostics.';

/** Fixed user-facing messages for well-known failure causes. */
export const PUBLIC_INSTALL_ERRORS = {
  imageNetwork: 'Downloading the app image failed (network/DNS timeout); try again',
  downloadNetwork: 'Downloading the app failed (network/DNS timeout); try again',
  imageUnavailable: 'The app image is not available from its registry',
  busy: 'Another operation on this app is in progress; try again in a moment',
  cancelled: 'Installation was cancelled',
  boxStarting: 'The box is still starting; try again in a minute',
  piholeStopped: PIHOLE_STOPPED_MESSAGE,
  piholeNotAnswering: PIHOLE_NOT_ANSWERING_MESSAGE,
  keptDataOwner: 'Another administrator kept the data of this app when it was removed. Only they can install it again and take the data back',
  keptDataChoice: 'You kept the data of this app when you removed it. Install it in the Market and choose there to use the kept data',
  setAsideData: 'Data somebody had in this app is set aside, usually because they were removed from YouEye, so the app cannot be installed again. Restoring them within 7 days of the removal hands it back: youeye user restore <user>',
  piholeBusy: 'The network shield (Pi-hole) is busy. Wait a few minutes and try installing the app again.',
} as const;
const KNOWN_PUBLIC_ERRORS = new Set<string>(Object.values(PUBLIC_INSTALL_ERRORS));

const IMAGE_FETCH_CONTEXT = /Failed getting remote image|skopeo|docker:\/\/|remote image|image download|ImageFetch/i;

function errorChain(error: unknown): Error[] {
  const chain: Error[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = (current as Error & { cause?: unknown }).cause;
  }
  return chain;
}

/** A refusal's code for the screens (`home-network-*`, home-network.ts), anywhere in the cause chain. */
export function installErrorCode(error: unknown): string | undefined {
  // The owner's values (`inputs:`): a required one missing, or one this box cannot use.
  const input = errorChain(error).find((current) => ['InputRequiredError', 'InputValueError', 'BundleInputsError'].includes(current.name));
  if (input) return input.name === 'InputValueError' ? 'input-invalid' : 'input-required';
  // The sign-in the owner chose (`credentials[].choose`): a value this app cannot take.
  if (errorChain(error).some((current) => current.name === 'SignInValueError')) return 'sign-in-invalid';
  // The kept data belongs to another version than the one asked for, or its source is gone (kept-source.ts).
  const kept = errorChain(error).find((current) => ['KeptDataVersionError', 'KeptDataSourceError'].includes(current.name));
  if (kept) return (kept as { code?: string }).code;
  // YouEye AI cannot serve the app now (`managed-ai-refusal.ts`): its own code.
  const ai = errorChain(error).find(isManagedAIRefusal);
  if (ai) return (ai as { code: string }).code;
  const refusal = errorChain(error).find((current) => current.name === 'HomeNetworkUnavailableError');
  const code = (refusal as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && /^home-network-[a-z]+$/.test(code) ? code : undefined;
}

export function sensitivitySafeInstallError(error: unknown): string {
  const chain = errorChain(error);
  for (const current of chain) {
    if (current instanceof SetupStepError && current.safeHttpMessage) {
      return sanitiseText(current.safeHttpMessage) ?? GENERIC_INSTALL_ERROR;
    }
    // The Control Panel's own fixed words (never Spine's); the screen shows its code in the owner's language.
    if (current.name === 'HomeNetworkUnavailableError' && installErrorCode(current)) return current.message;
    // Fixed words with the inputs' names and labels, never a value.
    if (['InputRequiredError', 'InputValueError', 'BundleInputsError'].includes(current.name)) return current.message;
    // Fixed words with the sign-in entry's id and field, never a value.
    if (current.name === 'SignInValueError') return current.message;
    // Fixed words: YouEye AI has no model for the app, or its picked group is gone.
    if (isManagedAIRefusal(current)) return current.message;
    // Fixed sentences with the folders' names from the market's dictionary, or the place that is no folder
    // (household-folders.ts).
    if (['HouseholdFoldersRefusedError', 'BundleFoldersRefusedError', 'HouseholdPlaceRefusedError', 'NeedsNewerYouEyeError'].includes(current.name)) return sanitiseText(current.message) ?? GENERIC_INSTALL_ERROR;
    if (['AppNetworkCapacityError', 'AppNetworkOperationConflictError', 'AppNetworkStateError', 'AppProxyAddressError'].includes(current.name)) {
      return sanitiseText(current.message) ?? 'App network preflight failed';
    }
    // What an earlier installation of the app left (admission/store.ts): fixed words, one with the app's id.
    if (current.name === 'KeptDataOwnerError') return PUBLIC_INSTALL_ERRORS.keptDataOwner;
    if (current.name === 'KeptDataChoiceError') return PUBLIC_INSTALL_ERRORS.keptDataChoice;
    // Fixed words with the two versions, or with the source the app came from (kept-source.ts).
    if (['KeptDataVersionError', 'KeptDataSourceError'].includes(current.name)) return sanitiseText(current.message) ?? GENERIC_INSTALL_ERROR;
    if (current.name === 'SetAsideAppDataError') return PUBLIC_INSTALL_ERRORS.setAsideData;
    if (current.name === 'AppLeftoversError') return sanitiseText(current.message) ?? GENERIC_INSTALL_ERROR;
    // Fixed words: Pi-hole did not answer within the wait after a boot, was stopped while the box ran, or has not
    // answered for minutes (pihole-ready.ts).
    if (current.name === 'ConfigAccessError') return current.message;
    if (current.name === 'BoxStartingError') return PUBLIC_INSTALL_ERRORS.boxStarting;
    if (current.name === 'PiholeBusyError') return PUBLIC_INSTALL_ERRORS.piholeBusy;
    if (current.name === 'PiholeStoppedError') return PUBLIC_INSTALL_ERRORS.piholeStopped;
    if (current.name === 'PiholeNotAnsweringError') return PUBLIC_INSTALL_ERRORS.piholeNotAnswering;
    // A job's own line for people, checked and cut (job-message.ts); without one, only its name.
    if (current.name === 'AppJobError') {
      const { job, personMessage } = current as Error & { job: string; personMessage?: string };
      return sanitiseText(jobFailedMessage(job, personMessage)) ?? GENERIC_INSTALL_ERROR;
    }
    // An app's image file or a native app's package whose download broke off on the way, also on the last try.
    if (['AppImageFileError', 'MarketNativeArtifactPolicyError'].includes(current.name) && transientDownloadError(current)) {
      return PUBLIC_INSTALL_ERRORS.downloadNetwork;
    }
    if (current.name === 'MarketNativeArtifactPolicyError') {
      return sanitiseText(current.message) ?? 'App package preflight failed';
    }
  }
  const text = errorChainText(error);
  if (chain.some(e => e.name === 'AppLifecycleBusyError') || /executor lock is busy/i.test(text)) {
    return PUBLIC_INSTALL_ERRORS.busy;
  }
  if (chain.some(e => ['ImageFetchCancelledError', 'AppLifecycleWaitCancelledError'].includes(e.name))
    || /Installation cancelled by user/.test(text)) {
    return PUBLIC_INSTALL_ERRORS.cancelled;
  }
  // A container's deployment: the container's name and words from fixed lists (deploy-error.ts), never Incus's text.
  const deploy = chain.find((current) => current.name === 'DeployError');
  if (deploy) return sanitiseText(deploy.message) ?? GENERIC_INSTALL_ERROR;
  if (IMAGE_FETCH_CONTEXT.test(text)) {
    if (isUnavailableImageError(error)) return PUBLIC_INSTALL_ERRORS.imageUnavailable;
    if (isTransientImageFetchError(error)) return PUBLIC_INSTALL_ERRORS.imageNetwork;
  }
  return GENERIC_INSTALL_ERROR;
}

/** Full cause chain for the server journal, with credentials and URL queries removed. */
export function describeErrorChainForLog(error: unknown): string {
  const chain = errorChain(error);
  const text = chain.length > 0
    ? chain.map(e => `${e.name && e.name !== 'Error' ? `${e.name}: ` : ''}${e.message}`).join(' <cause> ')
    : String(error);
  return sanitiseText(text, 8_192) ?? '';
}

/**
 * Log one failed user operation server-side, once, before mapping it to a public message. The line carries a request
 * id (rid=…), which is returned so the answer can name it.
 */
export function logOperationFailure(operation: string, error: unknown): string {
  const rid = newRequestId();
  console.error(`[Market] ${operation} failed: ${describeErrorChainForLog(error)} rid=${rid}`);
  return rid;
}

function assertAppId(appId: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) throw new Error(`Invalid app ID: ${appId}`);
}

function operationPath(appId: string): string {
  assertAppId(appId);
  return path.join(OPERATIONS_DIR, `${appId}.json`);
}

export function sanitiseInstallEvent(event: InstallEvent): InstallEvent {
  let safeUrl = event.errorContext?.url;
  if (safeUrl) {
    try {
      const parsed = new URL(safeUrl);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      safeUrl = parsed.origin;
    } catch {
      safeUrl = undefined;
    }
  }
  return {
    ...event,
    message: sanitiseText(event.message) ?? '',
    // Arbitrary dependency errors frequently embed response payloads or
    // generated credentials. Withhold them from both SSE and disk.
    detail: event.detail ? 'More is in the Control Panel log: youeye logs control' : undefined,
    errorContext: event.errorContext ? {
      method: event.errorContext.method,
      statusCode: event.errorContext.statusCode,
      suggestion: event.errorContext.suggestion
        ? 'Use the supported Health and repair views for sensitivity-safe diagnostics.'
        : undefined,
      url: safeUrl,
      ...(isDeployPhase(event.errorContext.phase) ? { phase: event.errorContext.phase } : {}),
      ...(isDeployReason(event.errorContext.reason) ? { reason: event.errorContext.reason } : {}),
      responseBody: event.errorContext.responseBody ? '[REDACTED]' : undefined,
      resolvedVars: event.errorContext.resolvedVars
        ? Object.fromEntries(Object.keys(event.errorContext.resolvedVars).map((key) => [key, '[REDACTED]']))
        : undefined,
    } : undefined,
  };
}

function serialisable(install: TrackedInstall): Omit<TrackedInstall, 'abortController'> {
  const { abortController: _, ...record } = install;
  void _;
  return record;
}

function ensureDirectory(): void {
  if (!existsSync(OPERATIONS_DIR)) {
    mkdirSync(OPERATIONS_DIR, { recursive: true, mode: 0o700 });
  }
  const directory = lstatSync(OPERATIONS_DIR);
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) {
    throw new Error('Durable install operation directory must be a real directory with mode 0700');
  }
  chmodSync(OPERATIONS_DIR, 0o700);
}

function fsyncDirectory(): void {
  const descriptor = openSync(OPERATIONS_DIR, 'r');
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function persist(install: TrackedInstall): void {
  ensureDirectory();
  const output = operationPath(install.appId);
  const temp = path.join(OPERATIONS_DIR, `.${install.appId}.${process.pid}.${randomUUID()}.tmp`);
  try {
    const descriptor = openSync(temp, 'wx', 0o600);
    try {
      writeFileSync(descriptor, `${JSON.stringify(serialisable(install), null, 2)}\n`, 'utf8');
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    chmodSync(temp, 0o600);
    renameSync(temp, output);
    chmodSync(output, 0o600);
    fsyncDirectory();
  } catch (error) {
    try { unlinkSync(temp); } catch { /* already renamed or absent */ }
    throw error;
  }
}

function validateRecord(value: unknown): TrackedInstall {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Install operation must be an object');
  const record = value as Partial<TrackedInstall>;
  if (record.schema !== 'youeye.install-operation/1') throw new Error(`Unsupported install operation schema: ${String(record.schema)}`);
  if (typeof record.appId !== 'string') throw new Error('Install operation appId is missing');
  assertAppId(record.appId);
  if (typeof record.appName !== 'string' || !Array.isArray(record.events)
    || typeof record.done !== 'boolean' || typeof record.startedAt !== 'number'
    || typeof record.updatedAt !== 'number'
    || (record.runtimeOwner !== undefined && !/^\d+:\d+$/.test(record.runtimeOwner))
    || (record.containers !== undefined && (!Array.isArray(record.containers)
      || !record.containers.every((name) => typeof name === 'string' && /^[a-z0-9-]+$/.test(name))))
    || (record.cleanupPending !== undefined && typeof record.cleanupPending !== 'boolean')
    || (record.forRestore !== undefined && typeof record.forRestore !== 'boolean')) {
    throw new Error(`Install operation for ${record.appId} is invalid`);
  }
  return record as TrackedInstall;
}

function readPersisted(appId: string): TrackedInstall | undefined {
  const input = operationPath(appId);
  if (!existsSync(input)) return undefined;
  try {
    const inputStat = statSync(input);
    if (!inputStat.isFile() || (inputStat.mode & 0o077) !== 0) {
      throw new Error('operation file must be a regular file with mode 0600');
    }
    return validateRecord(JSON.parse(readFileSync(input, 'utf8')));
  } catch {
    throw new Error(`Durable install operation for ${appId} is corrupt or insecure`);
  }
}

function load(appId: string): TrackedInstall | undefined {
  return activeInstalls.get(appId) ?? readPersisted(appId);
}

export function startTracking(appId: string, appName: string, options: { forRestore?: boolean } = {}): AbortController {
  assertAppId(appId);
  const prior = load(appId);
  if (prior && !prior.done) {
    throw new Error(`An install operation for ${appId} is already active; wait for reconciliation or use the supported repair path`);
  }
  if (prior?.cleanupPending) {
    throw new Error(`An earlier install of ${appId} was cut by a Control Panel restart and its leftovers are being removed; `
      + `try again in a minute, or remove them now with: youeye app remove ${appId} --force`);
  }
  const abortController = new AbortController();
  const now = Date.now();
  const install: TrackedInstall = {
    schema: 'youeye.install-operation/1',
    appId,
    appName,
    events: [],
    done: false,
    startedAt: now,
    updatedAt: now,
    runtimeOwner: CURRENT_RUNTIME_OWNER ?? undefined,
    ...(options.forRestore ? { forRestore: true } : {}),
    abortController,
  };
  persist(install);
  activeInstalls.set(appId, install);
  return abortController;
}

/**
 * The instances the running install of `appId` creates, before its first create. Nothing happens without a running
 * install of it (an install made by a restore, which tracks nothing).
 */
export function recordInstallContainers(appId: string, containers: string[]): void {
  const install = activeInstalls.get(appId);
  if (!install || install.done) return;
  install.containers = [...new Set(containers)];
  install.updatedAt = Date.now();
  persist(install);
}

export function trackEvent(appId: string, event: InstallEvent): void {
  const install = load(appId);
  if (!install) throw new Error(`No durable install operation exists for ${appId}`);
  const safeEvent = sanitiseInstallEvent(event);
  const existingIdx = install.events.findIndex((candidate) => candidate.step === event.step && candidate.status === 'running');
  if (existingIdx >= 0 && event.status !== 'running') {
    install.events[existingIdx] = safeEvent;
  } else {
    install.events.push(safeEvent);
  }
  install.updatedAt = Date.now();
  activeInstalls.set(appId, install);
  persist(install);
}

export function finishTracking(appId: string, error?: unknown): void {
  const install = load(appId);
  if (!install) throw new Error(`No durable install operation exists for ${appId}`);
  install.done = true;
  install.error = typeof error === 'string'
    ? (KNOWN_PUBLIC_ERRORS.has(error) ? error : GENERIC_INSTALL_ERROR)
    : error === undefined ? undefined : sensitivitySafeInstallError(error);
  install.updatedAt = Date.now();
  delete install.abortController;
  activeInstalls.set(appId, install);
  persist(install);
}

export function cancelInstall(appId: string): boolean {
  const install = load(appId);
  if (!install || install.done) return false;
  install.cancelled = true;
  install.updatedAt = Date.now();
  persist(install);
  install.abortController?.abort();
  return true;
}

export function getTrackedInstall(appId: string): Omit<TrackedInstall, 'abortController'> | undefined {
  const install = load(appId);
  return install ? serialisable(install) : undefined;
}

export function getAllActiveInstalls(): Omit<TrackedInstall, 'abortController'>[] {
  ensureDirectory();
  const records = new Map<string, TrackedInstall>();
  for (const [appId, install] of activeInstalls) records.set(appId, install);
  for (const entry of readdirSync(OPERATIONS_DIR)) {
    if (!entry.endsWith('.json')) continue;
    const appId = entry.slice(0, -5);
    if (!records.has(appId)) records.set(appId, readPersisted(appId)!);
  }
  return [...records.values()].filter((install) => !install.done).map(serialisable);
}

export function isInstalling(appId: string): boolean {
  const install = load(appId);
  return install !== undefined && !install.done;
}

export function recoverInterruptedInstalls(): string[] {
  ensureDirectory();
  const recovered: string[] = [];
  for (const entry of readdirSync(OPERATIONS_DIR)) {
    if (!entry.endsWith('.json')) continue;
    const appId = entry.slice(0, -5);
    const install = readPersisted(appId)!;
    if (install.done || activeInstalls.has(appId) || isRuntimeOwnerAlive(install.runtimeOwner)) continue;
    install.done = true;
    install.error = 'Control Panel restarted before the operation reached a terminal state; network reconciliation owns recovery.';
    install.cleanupPending = true;
    install.updatedAt = Date.now();
    persist(install);
    recovered.push(appId);
  }
  return recovered;
}

/** The interrupted installs whose leftovers are still to be cleaned up, with the instances each recorded. */
export function interruptedInstallCleanups(): Array<{ appId: string; containers: string[]; forRestore?: true }> {
  ensureDirectory();
  const pending: Array<{ appId: string; containers: string[]; forRestore?: true }> = [];
  for (const entry of readdirSync(OPERATIONS_DIR)) {
    if (!entry.endsWith('.json')) continue;
    const appId = entry.slice(0, -5);
    const install = load(appId)!;
    if (install.done && install.cleanupPending) {
      pending.push({ appId, containers: install.containers ?? [], ...(install.forRestore ? { forRestore: true as const } : {}) });
    }
  }
  return pending;
}

export function isInterruptedInstallCleanupPending(appId: string): boolean {
  const install = load(appId);
  return Boolean(install?.done && install.cleanupPending);
}

/** That interrupted install was a restore's. Never fails: a record that cannot be read never stops a forced removal. */
export function isRestoreInstallCleanupPending(appId: string): boolean {
  try {
    const install = load(appId);
    return Boolean(install?.done && install.cleanupPending && install.forRestore);
  } catch {
    return false;
  }
}

/** The interrupted install's leftovers are gone (its cleanup, or a forced removal, was clean). */
export function finishInterruptedInstallCleanup(appId: string): boolean {
  assertAppId(appId);
  const install = load(appId);
  if (!install?.done || !install.cleanupPending) return false;
  install.cleanupPending = false;
  install.updatedAt = Date.now();
  activeInstalls.set(appId, install);
  persist(install);
  return true;
}

export function reconcileCompletedInstallOperation(appId: string): boolean {
  const install = load(appId);
  if (!install || (!install.error && install.done)) return false;
  install.done = true;
  install.error = undefined;
  install.cancelled = false;
  // The install got as far as an installed app: nothing of it is left to clean up.
  install.cleanupPending = false;
  install.updatedAt = Date.now();
  delete install.abortController;
  activeInstalls.set(appId, install);
  persist(install);
  return true;
}

/**
 * Forget the finished install operation of an app that was just removed with its data (nothing of the app is left
 * to diagnose). A running install's record (one that started tracking while the removal waited for the app's lock)
 * is never touched. Synchronous from read to unlink, so no tracking call of this process can come in between.
 */
export function forgetInstallOperation(appId: string): boolean {
  assertAppId(appId);
  const active = activeInstalls.get(appId);
  if (active && !active.done) return false;
  const file = operationPath(appId);
  if (!existsSync(file)) {
    activeInstalls.delete(appId);
    return false;
  }
  const persisted = readPersisted(appId);
  if (persisted && !persisted.done) return false;
  unlinkSync(file);
  fsyncDirectory();
  activeInstalls.delete(appId);
  return true;
}

/** A failed install's record is the evidence a diagnostics report names its cause by: kept 14 days, at most 50. */
export const FAILED_INSTALL_OPERATION_KEEP_MS = 14 * 24 * 60 * 60_000;
export const FAILED_INSTALL_OPERATIONS_MAX = 50;

/**
 * Remove finished install operations: a successful (or cancelled) one after maxAgeMs (24 h), a failed one after
 * failedMaxAgeMs (14 days), and the oldest failed ones past maxFailed (50).
 */
export function pruneCompletedInstallOperations(
  maxAgeMs = 24 * 60 * 60_000,
  failedMaxAgeMs = FAILED_INSTALL_OPERATION_KEEP_MS,
  maxFailed = FAILED_INSTALL_OPERATIONS_MAX,
): number {
  ensureDirectory();
  let removed = 0;
  const now = Date.now();
  const remove = (appId: string) => {
    const file = operationPath(appId);
    if (statSync(file).isFile()) unlinkSync(file);
    fsyncDirectory();
    activeInstalls.delete(appId);
    removed++;
  };
  const failedKept: Array<{ appId: string; updatedAt: number }> = [];
  for (const entry of readdirSync(OPERATIONS_DIR)) {
    if (!entry.endsWith('.json')) continue;
    const appId = entry.slice(0, -5);
    const install = readPersisted(appId)!;
    if (!install.done) continue;
    const failed = Boolean(install.error) && !install.cancelled;
    if (now - install.updatedAt < (failed ? failedMaxAgeMs : maxAgeMs)) {
      if (failed) failedKept.push({ appId, updatedAt: install.updatedAt });
      continue;
    }
    remove(appId);
  }
  failedKept.sort((a, b) => b.updatedAt - a.updatedAt);
  for (const { appId } of failedKept.slice(Math.max(0, maxFailed))) remove(appId);
  return removed;
}
