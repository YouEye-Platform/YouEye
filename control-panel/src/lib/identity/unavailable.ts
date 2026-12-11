import { NextResponse } from 'next/server';
import { identityUnansweredSince, isIdentityUnavailable } from './internal-api';

/**
 * What the Control Panel does while YouEye ID does not answer (docs/youeye-id.md): API callers answer 503 with this
 * message instead of failing with a 500, the sign-in page says so, and Health opens `service.identity.down` once it
 * has not answered for a minute.
 */
export const IDENTITY_UNAVAILABLE_MESSAGE = 'YouEye ID is not answering. Try again in a moment.';
export const IDENTITY_UNAVAILABLE_CODE = 'identity_unavailable';
const RETRY_AFTER_SECONDS = 30;

export function identityUnavailableBody(): { error: string; code: string } {
  return { error: IDENTITY_UNAVAILABLE_MESSAGE, code: IDENTITY_UNAVAILABLE_CODE };
}

/** 503 "YouEye ID is not answering" for an error that is (or wraps) YouEye ID not answering; null for any other. */
export function identityUnavailableResponse(error: unknown): NextResponse | null {
  return isIdentityUnavailable(error) ? identityUnavailableAnswer() : null;
}

/** The 503 itself. */
export function identityUnavailableAnswer(): NextResponse {
  return NextResponse.json(identityUnavailableBody(),
    { status: 503, headers: { 'Retry-After': String(RETRY_AFTER_SECONDS), 'Cache-Control': 'no-store' } });
}

/** Whether YouEye ID's last answer to this process was none: the sign-in page and the session refusal use it. */
export function identityLooksUnavailable(): boolean {
  return identityUnansweredSince() !== null;
}
