import { NextResponse } from 'next/server';

/** A Drive refusal as its status with the reason and its code (`refusals.ts`), when it has one; Drive not answering as 503; anything else is thrown. */
export function driveErrorResponse(error: unknown): NextResponse {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'DriveRequestError' || name === 'DriveRefusedError') {
    const { status = 409, code } = error as { status?: number; code?: string };
    return NextResponse.json({ error: message, ...(code ? { code } : {}) }, { status: status >= 400 && status < 500 ? status : 502 });
  }
  if (name === 'DriveUnavailableError') return NextResponse.json({ error: message, code: 'not_running' }, { status: 503 });
  throw error;
}
