/**
 * How an automatic update ended, from what `updateMarketApp` returned or threw and the journal operation it made.
 * The phase decides between skipped and failed: an update that failed before its apply phase changed nothing (today's
 * transaction restores nothing and starts what was running), one that failed after it was rolled back.
 */

import { HELD_CODES, type AutomaticUpdateResult } from './job';

export interface UpdateAttempt {
  result?: { success: boolean; unchanged?: boolean; previousVersion?: string; newVersion?: string; errorCode?: string } | null;
  /** The code of what the update threw (null when it threw nothing with a code). */
  thrownCode?: string | null;
  thrown?: boolean;
  /** The lifecycle or update queue was busy. */
  busy?: boolean;
  /** The journal operation this attempt made, if it made one. */
  operation?: { committed: boolean; rolledBack: boolean; pending: boolean; recoveryRequired: boolean; errorCode?: string | null } | null;
  /** The operation reached its apply phase (an `applying` or `verifying` step). */
  reachedApply?: boolean;
}

export function classifyAutomaticUpdate(attempt: UpdateAttempt): AutomaticUpdateResult {
  const code = attempt.thrownCode ?? attempt.result?.errorCode ?? attempt.operation?.errorCode ?? null;
  if (attempt.busy || code === 'operation_in_progress' || code === 'operation_pending') return { kind: 'busy' };
  // The app already runs that version (the owner updated it meanwhile): nothing of this attempt to record.
  if (!attempt.thrown && attempt.result?.success && attempt.result.unchanged) return { kind: 'unchanged' };
  const operation = attempt.operation;
  if (operation?.committed) {
    return { kind: 'installed', from: attempt.result?.previousVersion ?? '', to: attempt.result?.newVersion ?? '' };
  }
  if (!attempt.thrown && attempt.result?.success) {
    if (attempt.result.unchanged) return { kind: 'unchanged' };
    return { kind: 'installed', from: attempt.result.previousVersion ?? '', to: attempt.result.newVersion ?? '' };
  }
  if (code && HELD_CODES.has(code)) return { kind: 'held', code };
  if (operation) {
    if (operation.recoveryRequired || (operation.pending && !operation.rolledBack)) return { kind: 'recovery-required', code: code ?? 'recovery-required' };
    if (attempt.reachedApply) return { kind: 'rolled-back', code: code ?? 'rolled-back' };
  }
  return { kind: 'not-started', code: code ?? 'update-error' };
}
