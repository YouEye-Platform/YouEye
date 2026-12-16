import { NextResponse } from 'next/server';
import { SpineAPIError } from '@/lib/spine/client';

/**
 * Spine's refusal keeps its status, words and `code`/`field` (400 `{error, field}`, 409 `{code, error}`; an older
 * Spine's 404 or 405 too, so Settings hides Change); a Spine that does not answer is a 503.
 */
export function hostNetworkRouteError(error: unknown) {
  if (error instanceof SpineAPIError) {
    const field = typeof error.response?.field === 'string' ? error.response.field : undefined;
    return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}), ...(field ? { field } : {}) },
      { status: error.statusCode });
  }
  console.error('[host-network] Spine request failed:', error instanceof Error ? error.message : 'unknown error');
  return NextResponse.json({ error: 'The box\'s network setting is unavailable right now.' }, { status: 503 });
}
