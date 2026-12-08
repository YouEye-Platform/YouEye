/**
 * One answer for a request about a person that can't be done as asked: 409 with the reason and a `code`
 * (`disposition_required`, `operation_in_progress`, `already_removed`, `not_removed`, `removal_final`,
 * `username_held`, `username_taken`, `name_held` with its `field`), 404 for a person not found; anything else is a real failure.
 */
import { isIdentityConflictError, isIdentityDispositionError } from './store';
import { isLifecycleBusy } from '@/lib/http/lifecycle-busy';

export function personRefusal(error: unknown): { status: number; body: Record<string, unknown> } | null {
  if (isIdentityConflictError(error)) {
    return {
      status: error.code === 'not_found' ? 404 : 409,
      body: { ...error.details, error: error.message, code: error.code },
    };
  }
  if (isIdentityDispositionError(error)) {
    return { status: 409, body: { error: error instanceof Error ? error.message : 'Refused', code: 'disposition_required' } };
  }
  if (isLifecycleBusy(error)) {
    return {
      status: 409,
      body: { error: 'Another operation is in progress on an app this person uses. Try again in a moment.', code: 'operation_in_progress' },
    };
  }
  return null;
}
