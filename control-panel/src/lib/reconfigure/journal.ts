import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { decryptTLSSecret, encryptTLSSecret, isEncryptedTLSSecret } from '@/lib/acme/secret-crypto';

const JOURNAL = process.env.YOUEYE_RECONFIGURE_JOURNAL || '/var/lib/youeye/config/server-url-change.json';
/**
 * The change's own request beside its journal, so a change that stopped past its first stage can be finished without
 * the person who started it (recovery.ts): the target address and TLS choice, and a Name's or a domain's bundle with
 * its keys and DNS token. Encrypted with the box's deploy secret as its TLS keys are (0600); a copy on another box (a
 * backup restored elsewhere) cannot read it and counts as none. Removed with the journal.
 */
const REQUEST = `${JOURNAL.replace(/\.json$/, '')}.request.json`;
const DEPLOY_SECRET_FILE = process.env.YOUEYE_DEPLOY_SECRET_FILE || '/var/lib/youeye/control/.deploy_secret';
async function deploySecret(): Promise<Buffer> {
  const secret = await readFile(DEPLOY_SECRET_FILE);
  if (secret.length === 0) throw new Error(`the deploy secret is empty at ${DEPLOY_SECRET_FILE}`);
  return secret;
}
export const processStartTime = Math.round(Date.now() - process.uptime() * 1000);

export interface ReconfigureJournal {
  oldDomain: string;
  oldIdentityOrigin: string;
  oldSubdomains: Record<string, string>;
  newDomain: string;
  newSubdomains: Record<string, string>;
  phase: 'applying' | 'restart-pending' | 'restart-scheduled';
  processStartedAt: number;
  scheduledAt?: number;
  /**
   * How far the change got. `identity`: only the platform settings, Caddy's routes and YouEye AI's identity may have
   * moved; a change stopped there is put back to the old name (lib/reconfigure/recovery.ts). `apps`: past that (DNS,
   * the certificate, the apps); it is finished by running the same change again. Absent in a journal written before
   * this field: judged by the settings (recovery.ts `journalRestorable`).
   */
  stage?: 'identity' | 'apps';
  /** How many times the box finished this change by itself (recovery.ts stops after a few and asks the owner). */
  resumes?: number;
  /** YouEye ID's settings (`identity`, its name) before the change, put back with the old address. */
  oldIdentity?: unknown;
}

/** What `reconfigure` was asked, kept to finish the change (see REQUEST). */
export interface SavedReconfigureRequest {
  schema: 'youeye.reconfigure-request.v1';
  request: Record<string, unknown>;
}

function validJournal(value: ReconfigureJournal): boolean {
  return Boolean(value && value.oldDomain && value.newDomain && value.oldIdentityOrigin && Number.isFinite(value.processStartedAt)
    && value.oldSubdomains && value.newSubdomains
    && ['applying', 'restart-pending', 'restart-scheduled'].includes(value.phase)
    && (value.stage === undefined || ['identity', 'apps'].includes(value.stage)));
}

/** The change finished and its Control Panel restart was made: this process runs on the new address. */
function restartMade(value: ReconfigureJournal): boolean {
  const identity = `https://${value.newSubdomains.identity}.${value.newDomain}`;
  const control = `https://${value.newSubdomains.control || 'control'}.${value.newDomain}`;
  return value.phase !== 'applying' && value.processStartedAt !== processStartTime && process.env.IDENTITY_URL === identity
    && process.env.CONTROL_EXTERNAL_URL === control;
}

/** A restart that was scheduled but did not come within 30 s: the change counts as unfinished again. */
function restartLost(value: ReconfigureJournal): boolean {
  return value.phase === 'restart-scheduled' && Date.now() - (value.scheduledAt || 0) > 30_000;
}

export async function readReconfigureJournal(): Promise<ReconfigureJournal | null> {
  let value: ReconfigureJournal;
  try { value = JSON.parse(await readFile(JOURNAL, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!validJournal(value)) throw new Error('Invalid server URL change journal');
  // The persisted restart receipt is reconciled against the actual new process,
  // rather than a timer or a successful scheduling HTTP response.
  if (restartMade(value)) {
    await rm(JOURNAL);
    await rm(REQUEST, { force: true });
    return null;
  }
  // An acknowledged restart that never recovers must be retryable after its
  // bounded recovery window; never schedule overlapping restarts immediately.
  if (restartLost(value)) {
    return { ...value, phase: 'applying' };
  }
  return value;
}

/**
 * Is a change left unfinished on disk (phase `applying`: stopped at its first stage, the box puts the old address
 * back; past it, the box runs it again to the new one)? The app queue waits meanwhile (market/app-queue.ts): a job
 * started then would read the address as the change left it. A change that finished, waiting for its Control Panel
 * restart, has moved every name and does not count; nor does a journal that cannot be read, which nothing settles.
 * Synchronous and small, as the queue's runner asks on each look; it removes nothing (readReconfigureJournal does).
 */
export function addressChangeUnfinished(): boolean {
  let value: ReconfigureJournal;
  try { value = JSON.parse(readFileSync(JOURNAL, 'utf8')); } catch { return false; }
  if (!validJournal(value) || restartMade(value)) return false;
  return value.phase === 'applying' || restartLost(value);
}

/** The change is over (put back or finished): nothing is left to retry. */
export async function clearReconfigureJournal(): Promise<void> {
  await rm(JOURNAL, { force: true });
  await rm(REQUEST, { force: true });
}

export async function saveReconfigureRequest(request: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(REQUEST), { recursive: true });
  const value: SavedReconfigureRequest = { schema: 'youeye.reconfigure-request.v1', request };
  await writeFile(`${REQUEST}.tmp`, `${encryptTLSSecret(JSON.stringify(value), await deploySecret())}\n`, { mode: 0o600 });
  await rename(`${REQUEST}.tmp`, REQUEST);
}

/**
 * The saved request, or null when there is none: a change started by an earlier Control Panel or a copy, or a file
 * this box cannot read (another box's, damaged).
 */
export async function readReconfigureRequest(): Promise<Record<string, unknown> | null> {
  let stored: string;
  try { stored = await readFile(REQUEST, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let value: SavedReconfigureRequest;
  try {
    if (!isEncryptedTLSSecret(stored)) return null;
    value = JSON.parse(decryptTLSSecret(stored, await deploySecret()));
  } catch {
    return null;
  }
  if (value?.schema !== 'youeye.reconfigure-request.v1' || !value.request || typeof value.request !== 'object') return null;
  return value.request;
}

/** A new change starts without a request of an earlier one. */
export async function clearReconfigureRequest(): Promise<void> {
  await rm(REQUEST, { force: true });
}

export async function saveReconfigureJournal(value: ReconfigureJournal): Promise<void> {
  await mkdir(dirname(JOURNAL), { recursive: true });
  await writeFile(`${JOURNAL}.tmp`, JSON.stringify(value), { mode: 0o600 });
  await rename(`${JOURNAL}.tmp`, JOURNAL);
}

/** Durable work first, one acknowledged delayed restart, then stream completion. */
export async function finishReconfigure(operations: {
  restart: boolean;
  beforeRestart?: () => Promise<void>;
  persist: () => Promise<void>;
  schedule: () => Promise<unknown>;
  scheduled: () => Promise<void>;
  failed: () => Promise<void>;
  complete: () => void;
}): Promise<void> {
  if (operations.beforeRestart) await operations.beforeRestart();
  if (operations.restart) {
    await operations.persist();
    try { await operations.schedule(); }
    catch (error) { await operations.failed(); throw error; }
    await operations.scheduled();
  }
  operations.complete();
}
