/**
 * Identity User Detail API
 * GET /api/apps/identity/users/[id] — Get user
 * PATCH /api/apps/identity/users/[id] — Update user
 * Removing a person is DELETE /api/people/[id] (restorable for 7 days, refusals 409).
 *
 * The URL is kept for compatibility with the current Settings UI. During the
 * It is backed by the provider-neutral identity layer.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getUser, updateUser } from '@/lib/identity/provider';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { reconcileAdmissionProjections, admissionReconciliationState } from '@/lib/admission/projection';
import { personRefusal } from '@/lib/identity/refusals';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { sessionUnvouchedResponse } from '@/lib/auth/rbac';

interface RouteParams {
  params: Promise<{ id: string }>;
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  const session = await getSession();
  const unvouched = session ? null : await sessionUnvouchedResponse();
  if (unvouched) return unvouched;
  if (!session?.isAdmin) {
	return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  }

  try {
    const { id } = await params;
    const user = await getUser(id);
    return NextResponse.json(user);
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    const message = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest, { params }: RouteParams) {
  const session = await getSession();
  const unvouched = session ? null : await sessionUnvouchedResponse();
  if (unvouched) return unvouched;
  if (!session?.isAdmin) {
	return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  }
	const csrf = request.headers.get('X-CSRF-Token');
	if (!csrf || !(await verifyCSRFToken(csrf))) return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });

  try {
    const { id } = await params;
    const body = await request.json();
    const user = await updateUser(id, {
      firstName: typeof body.firstName === 'string' ? body.firstName.trim() : undefined,
      lastName: typeof body.lastName === 'string' ? body.lastName.trim() : undefined,
      email: typeof body.email === 'string' ? body.email.trim() : undefined,
      groups: Array.isArray(body.groups) ? body.groups : undefined,
      isAdmin: typeof body.isAdmin === 'boolean' ? body.isAdmin : typeof body.is_superuser === 'boolean' ? body.is_superuser : undefined,
      is_active: typeof body.is_active === 'boolean' ? body.is_active : undefined,
    });
    await reconcileAdmissionProjections().catch(() => undefined);
    const admissionReconciliation = await admissionReconciliationState();
    return NextResponse.json({ ...user, admissionReconciliation }, { status: admissionReconciliation === 'pending' ? 202 : 200 });
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    const refused = personRefusal(error);
    if (refused) return NextResponse.json(refused.body, { status: refused.status });
    const message = error instanceof Error ? error.message : 'Unknown error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
