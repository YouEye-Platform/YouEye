/**
 * POST /api/people/[id]/restore - Restore a removed person before their removal is final: the data the removal kept
 * comes back to them and they can sign in again. Answers `{ restoredApps, lostApps }`; 409 when the person is not
 * removed or the removal is already final (`lib/identity/removal.ts`).
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { admissionAdministrator } from '@/lib/admission/management';
import { restorePerson } from '@/lib/identity/removal';
import { personRefusal } from '@/lib/identity/refusals';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { sessionUnvouchedResponse } from '@/lib/auth/rbac';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getSession();
    const unvouched = session ? null : await sessionUnvouchedResponse();
    if (unvouched) return unvouched;
    if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    const csrf = request.headers.get('X-CSRF-Token');
    if (!csrf || !(await verifyCSRFToken(csrf))) return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
    const actorId = await admissionAdministrator(session);
    if (!actorId) return NextResponse.json({ error: 'Active administrator required' }, { status: 403 });

    const { id } = await params;
    if (!UUID.test(id)) return NextResponse.json({ error: 'Person not found', code: 'not_found' }, { status: 404 });
    const restored = await restorePerson(id, actorId);
    return NextResponse.json({ success: true, ...restored });
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    const refused = personRefusal(error);
    if (refused) return NextResponse.json(refused.body, { status: refused.status });
    console.error('Error restoring a person:', error);
    return NextResponse.json(
      { error: 'Failed to restore this person', details: error instanceof Error ? error.message : 'Unknown' },
      { status: 500 },
    );
  }
}
