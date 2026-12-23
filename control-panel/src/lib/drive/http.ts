import { NextResponse } from 'next/server';

/** A Drive refusal as its status with the reason; Drive not answering as 503; anything else is thrown. */
export function driveErrorResponse(error: unknown): NextResponse {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : String(error);
  if (name === 'DriveRequestError' || name === 'DriveRefusedError') {
    const status = (error as { status?: number }).status ?? 409;
    return NextResponse.json({ error: message }, { status: status >= 400 && status < 500 ? status : 502 });
  }
  if (name === 'DriveUnavailableError') return NextResponse.json({ error: message }, { status: 503 });
  throw error;
}
