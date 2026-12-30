import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { retainedDataAnswer } from '@/lib/admission/retained-answer';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';

/**
 * GET /api/market/app/[appId]/retained?source=<id>: whether data an earlier installation kept is there, who may take it
 * back, and in which version it comes back (`app`) or why it can't (`reason`), asked for from the Market source `source`
 * (the official Market without it).
 */
export async function GET(request: Request, context: { params: Promise<{ appId: string }> }) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const { appId } = await context.params;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) return NextResponse.json({ error: 'Invalid app' }, { status: 400 });
  try {
    // Who may adopt is decided as the install decides it: a CLI session acts as the appliance owner.
    const sourceId = new URL(request.url).searchParams.get('source') || undefined;
    return NextResponse.json(await retainedDataAnswer(appId, auth.session, undefined, sourceId));
  } catch (error) {
    return identityUnavailableResponse(error)
      ?? NextResponse.json({ error: 'Retained data needs ownership recovery' }, { status: 409 });
  }
}
