/**
 * The person behind a Keys and access request: a YouEye ID session (not the local admin's PAM or CLI door, which has no
 * person, nor the first-run setup session), and the answers the App keys routes give.
 */
import { NextResponse } from 'next/server';
import { getSession, verifyCSRFToken, type SessionPayload } from '@/lib/auth/session';
import { getUserByUsername } from '@/lib/identity/store';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { isLifecycleBusy } from '@/lib/http/lifecycle-busy';
import { PersonKeyError } from './keys';

export async function keysPerson(): Promise<string | null> {
  return sessionPerson(await getSession());
}

/** The YouEye ID person of a session (`keysPerson`), or null: also the person a connection made in it is for. */
export async function sessionPerson(session: SessionPayload | null | undefined): Promise<string | null> {
  if (!session || session.authMethod === 'pam' || session.authMethod === 'cli' || session.authMethod === 'setup') return null;
  return session.identityId || (await getUserByUsername(session.username))?.id || null;
}

export async function checkCsrf(request: Request): Promise<boolean> {
  return verifyCSRFToken(request.headers.get('X-CSRF-Token') || '');
}

const STATUS: Record<PersonKeyError['code'], number> = {
  not_installed: 404, no_person_keys: 404, add_key: 409, refused: 422, no_person: 403, failed: 500,
};

/** The route's work, with every refusal as JSON (`error`, `message`, `hint`) and never a 500 for a known one. */
export async function keysAnswer(work: () => Promise<NextResponse>): Promise<NextResponse> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof PersonKeyError) {
      return NextResponse.json({ error: error.code, message: error.message, ...(error.hint ? { hint: error.hint } : {}) },
        { status: STATUS[error.code] });
    }
    if (isLifecycleBusy(error)) return NextResponse.json({ error: 'busy', message: 'The app is busy (an update or a restart). Try again in a minute' }, { status: 409 });
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    throw error;
  }
}
