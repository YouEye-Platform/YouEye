import { CONTAINER_DOMAIN } from '@/lib/market/constants';
import { getUserById } from '@/lib/identity/store';
import { createPointerManagementAssertion } from '@/lib/identity/tokens';
import type { SessionPayload } from '@/lib/auth/session';

export const POINTER_CONTAINER = 'youeye-pointer';
export const POINTER_MANAGEMENT_BASE = `http://${POINTER_CONTAINER}.${CONTAINER_DOMAIN}:4001`;
export const POINTER_INFERENCE_PORT = 4002;

import { allowedPointerManagementPath } from './management-path';
export { allowedPointerManagementPath } from './management-path';

/**
 * The session cannot manage AI settings: it is not a YouEye account (the box CLI, a console sign-in), or its account
 * is gone or inactive. The AI route answers 403 `youeye_account_required` with its message, not "AI unavailable".
 */
export class PointerAccountRequiredError extends Error {
  readonly code = 'youeye_account_required';
  constructor(message: string) {
    super(message);
    this.name = 'PointerAccountRequiredError';
  }
}

/** By its code, so an error from another bundle of this module is recognised too. */
export function isPointerAccountRequired(error: unknown): error is PointerAccountRequiredError {
  return error instanceof Error && (error as { code?: unknown }).code === 'youeye_account_required';
}

export async function pointerAssertionForSession(session: SessionPayload) {
  if (session.authMethod === 'pam' || session.authMethod === 'cli') {
    throw new PointerAccountRequiredError('AI settings require a YouEye user account');
  }
  const user = await getUserById(session.identityId ?? "");
  if (!user?.is_active || user.id !== session.identityId) throw new PointerAccountRequiredError('Active YouEye identity account was not found');
  return createPointerManagementAssertion(user);
}

/** `prefixes`: the UI manifest's `api` list the caller checked `path` against (else the fallback list). */
export async function pointerManagementFetch(
  session: SessionPayload,
  path: string,
  prefixes: readonly string[] | undefined,
  init: RequestInit = {},
) {
  if (!allowedPointerManagementPath(path, prefixes)) throw new Error('Pointer management path is not allowed');
  const assertion = await pointerAssertionForSession(session);
  return fetch(`${POINTER_MANAGEMENT_BASE}${path}`, {
    ...init,
    headers: {
      ...Object.fromEntries(new Headers(init.headers).entries()),
      authorization: `Bearer ${assertion}`,
      'x-request-id': crypto.randomUUID(),
    },
    cache: 'no-store',
    redirect: 'error',
    signal: init.signal ?? AbortSignal.timeout(30_000),
  });
}
