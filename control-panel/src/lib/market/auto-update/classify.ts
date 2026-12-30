/**
 * How an automatic update ended, from what `updateMarketApp` returned or threw and the journal operation it made.
 * The phase decides between skipped and failed: an update that failed before its apply phase changed nothing (today's
 * transaction restores nothing and starts what was running), one that failed after it was rolled back.
 */

import { HELD_CODES, type AutomaticUpdateResult } from './job';

export interface UpdateAttempt {
  result?: { success: boolean; unchanged?: boolean; previousVersion?: string; newVersion?: string; errorCode?: string;
    addedSharedFolders?: string[] } | null;
  /** The code of what the update threw (null when it threw nothing with a code). */
  thrownCode?: string | null;
  thrown?: boolean;
  /** The lifecycle or update queue was busy. */
  busy?: boolean;
  /** The journal operation this attempt made, if it made one. */
  operation?: { committed: boolean; rolledBack: boolean; pending: boolean; recoveryRequired: boolean; recovering?: boolean; errorCode?: string | null } | null;
  /** The operation reached its apply phase (an `applying` or `verifying` step). */
  reachedApply?: boolean;
}

export function classifyAutomaticUpdate(attempt: UpdateAttempt): AutomaticUpdateResult {
  const code = attempt.thrownCode ?? attempt.result?.errorCode ?? attempt.operation?.errorCode ?? null;
  // The app queue stopped (the Control Panel's start gave up): nothing was tried, and it is not the app's doing.
  if (attempt.busy || code === 'operation_in_progress' || code === 'operation_pending' || code === 'queue_stopped') return { kind: 'busy' };
  // The app already runs that version (the owner updated it meanwhile): nothing of this attempt to record.
  if (!attempt.thrown && attempt.result?.success && attempt.result.unchanged) return { kind: 'unchanged' };
  const operation = attempt.operation;
  // Shared folders the app started using: only from the update's own result (a commit it did not return says none).
  const added = !attempt.thrown && attempt.result?.success && attempt.result.addedSharedFolders?.length
    ? { addedSharedFolders: [...attempt.result.addedSharedFolders] } : {};
  if (operation?.committed) {
    return { kind: 'installed', from: attempt.result?.previousVersion ?? '', to: attempt.result?.newVersion ?? '', ...added };
  }
  if (!attempt.thrown && attempt.result?.success) {
    if (attempt.result.unchanged) return { kind: 'unchanged' };
    return { kind: 'installed', from: attempt.result.previousVersion ?? '', to: attempt.result.newVersion ?? '', ...added };
  }
  if (code && HELD_CODES.has(code)) return { kind: 'held', code };
  // Nothing was changed and the app is started again in the background: an alarm comes only if that fails (health).
  if (operation && !(operation.recovering && !attempt.reachedApply)) {
    if (operation.recoveryRequired || (operation.pending && !operation.rolledBack)) return { kind: 'recovery-required', code: code ?? 'recovery-required' };
    if (attempt.reachedApply) return { kind: 'rolled-back', code: code ?? 'rolled-back' };
  }
  return { kind: 'not-started', code: code ?? 'update-error' };
}
