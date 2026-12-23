import { NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth/session';
import { sessionUnvouchedResponse } from '@/lib/auth/rbac';
import { getUserByUsername } from '@/lib/identity/store';
import { isAgentRefusal } from '@/lib/identity/agents';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';

/**
 * The signed-in person behind a Settings → Keys and access request: their YouEye ID id. Only a person signed in with
 * YouEye ID has agents and keys (the box-password and CLI doors are the box's, not a person's). `write`: an unsafe
 * method, which needs the CSRF token too.
 */
export async function agentPerson(request: Request, write = false): Promise<{ userId: string; isAdmin: boolean } | { error: NextResponse }> {
  const session = await getSession();
  if (!session) {
    return { error: (await sessionUnvouchedResponse()) || NextResponse.json({ error: 'Authentication required' }, { status: 401 }) };
  }
  if (session.authMethod !== 'sso') {
    return { error: NextResponse.json({ error: 'Sign in with your YouEye account to manage your agents and keys' }, { status: 403 }) };
  }
  if (write && !(await verifyCSRFToken(request.headers.get('X-CSRF-Token') || ''))) {
    return { error: NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 }) };
  }
  let userId = session.identityId;
  if (!userId) {
    try {
      userId = (await getUserByUsername(session.username))?.id;
    } catch (error) {
      const unavailable = identityUnavailableResponse(error);
      if (unavailable) return { error: unavailable };
      throw error;
    }
  }
  if (!userId) return { error: NextResponse.json({ error: 'Authentication required' }, { status: 401 }) };
  return { userId, isAdmin: session.isAdmin === true };
}

/** A refusal from YouEye ID as 400 with its message; YouEye ID not answering as 503; anything else is thrown. */
export function agentErrorResponse(error: unknown): NextResponse {
  const unavailable = identityUnavailableResponse(error);
  if (unavailable) return unavailable;
  if (isAgentRefusal(error)) return NextResponse.json({ error: error.message, code: error.code }, { status: 400 });
  throw error;
}
