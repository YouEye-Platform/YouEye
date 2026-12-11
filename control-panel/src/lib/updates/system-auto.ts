/**
 * Spine's nightly System job, as its record shows it (spine/internal/cmd/system_auto_update.go writes
 * /var/lib/youeye/state/updates/system-auto.json; this only reads it).
 */

import { readJSON } from '@/lib/storage/json-store';
import { readCoreUpdateStatus } from '@/lib/updates/core-guard';
import { readAutoUpdateSettings } from '@/lib/updates/auto-settings';

export interface SystemAutoAttempt {
  request_id: string;
  manifest_sha256: string;
  from_version: string;
  target_version: string;
  restart_required: boolean;
  started_at: string;
  activated_at?: string;
  finished_at?: string;
  phase: string;
  step?: string;
  /** installed, rolled-back, failed, cancelled, deferred (tried again the next night), unknown */
  result?: string;
  reason?: string;
  /** Nothing changed and the job tries this release again the next night (a download, staging or space refusal). */
  retry?: boolean;
}

/** Why the latest window did nothing. */
export type SystemAutoHeldCode =
  | 'owner-request' | 'owner-request-awaiting-restart' | 'busy' | 'backup' | 'setup' | 'failed-before'
  | 'window-short' | 'check-failed' | 'start-failed' | 'admission' | 'waiting-restart';

export interface SystemAutoRecord {
  schema: 'youeye.system-auto.v1';
  updated_at?: string;
  current?: SystemAutoAttempt;
  attempts: SystemAutoAttempt[];
  failed?: { manifest_sha256: string; version: string; result: string; at: string }[];
  last_check?: { at: string; result: 'up-to-date' | 'available' | 'reinstall' | 'error'; version?: string; message?: string };
  /** night: the box-time date the window started on. */
  held?: { night: string; code: SystemAutoHeldCode; detail?: string; at: string };
  deferred_night?: string;
}

let recordPath = '/var/lib/youeye/state/updates/system-auto.json';

/** Tests point the reader at a temporary file. */
export function setSystemAutoRecordPathForTests(path: string): void { recordPath = path; }

/** The record, or null when the job has not written one (an older Spine, or no night yet). */
export async function readSystemAutoRecord(): Promise<SystemAutoRecord | null> {
  const record = await readJSON<SystemAutoRecord>(recordPath);
  if (!record || record.schema !== 'youeye.system-auto.v1') return null;
  return { ...record, attempts: Array.isArray(record.attempts) ? record.attempts : [] };
}

/** Holds that last the whole night: the System job will not install anything in this window. */
const FINAL_HOLDS: ReadonlySet<string> = new Set<SystemAutoHeldCode>([
  'failed-before', 'window-short', 'setup', 'owner-request', 'owner-request-awaiting-restart', 'check-failed', 'admission', 'waiting-restart',
]);

/**
 * The System side is quiet: no System request is unfinished and the job has no request of its own in flight.
 * Status that can't be read counts as not settled.
 */
export async function systemJobSettled(): Promise<boolean> {
  const record = await readSystemAutoRecord();
  if (record?.current) return false;
  try {
    const status = await readCoreUpdateStatus();
    return !status.transaction || status.transaction.complete;
  } catch {
    return false;
  }
}

/**
 * The System job is done with the window that started at windowStart: automatic System updates are off, or it is
 * settled and has, since then, found nothing to install, finished an attempt, or held the window for a reason that
 * lasts the night. Work it waits for (busy, backup) does not count: it goes on once that work ends.
 */
export async function systemJobDoneSince(windowStart: Date): Promise<boolean> {
  const settings = await readAutoUpdateSettings().catch(() => null);
  if (settings && !settings.system) return true;
  if (!(await systemJobSettled())) return false;
  const record = await readSystemAutoRecord();
  if (!record) return false;
  const since = (value?: string) => !!value && Date.parse(value) >= windowStart.getTime();
  if (record.last_check && since(record.last_check.at) && record.last_check.result !== 'available') return true;
  if (record.attempts.some(attempt => since(attempt.finished_at))) return true;
  return !!record.held && since(record.held.at) && FINAL_HOLDS.has(record.held.code);
}
