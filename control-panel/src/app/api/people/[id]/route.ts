/**
 * Single User API
 *
 * PATCH  /api/people/[id] - Update user fields (isActive, isAdmin, name, email)
 * DELETE /api/people/[id] - Remove a person: disabled, signed out everywhere, restorable for 7 days
 *   (`lib/identity/removal.ts`). `?retainData=true` first keeps (quarantines) the data apps keep private to them, in
 *   every app; without it a person with such data is refused. `?now=true` makes the removal final at once (for a
 *   person already removed, only that). Refusals are 409 with the reason and a code, never 500.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { getUser, updateUser } from '@/lib/identity/provider';
import { getUserById, isPersonRemoved, removalDate } from '@/lib/identity/store';
import { admissionAdministrator } from '@/lib/admission/management';
import { finishRemoval, removePerson } from '@/lib/identity/removal';
import { personRefusal } from '@/lib/identity/refusals';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { sessionUnvouchedResponse } from '@/lib/auth/rbac';

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getSession();
    const unvouched = session ? null : await sessionUnvouchedResponse();
    if (unvouched) return unvouched;
    if (!session?.isAdmin) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    const csrf = request.headers.get('X-CSRF-Token');
    if (!csrf || !(await verifyCSRFToken(csrf))) {
      return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
    }

    const { id } = await params;
    if (!UUID.test(id)) return NextResponse.json({ error: 'Person not found', code: 'not_found' }, { status: 404 });
    const body = await request.json();
    const { isActive, isAdmin, firstName, lastName, email } = body as {
      isActive?: boolean;
      isAdmin?: boolean;
      firstName?: string;
      lastName?: string;
      email?: string;
    };

    const patch: Record<string, unknown> = {};
    if (typeof firstName === 'string') patch.firstName = firstName;
    if (typeof lastName === 'string') patch.lastName = lastName;
    if (typeof email === 'string') patch.email = email;
    if (typeof isActive === 'boolean') patch.is_active = isActive;
    if (typeof isAdmin === 'boolean') {
      const currentUser = await getUser(id);
      const currentGroups = currentUser.groups || [];
      patch.groups = isAdmin
        ? Array.from(new Set([...currentGroups, 'admin']))
        : currentGroups.filter((g: string) => g !== 'admin');
      patch.isAdmin = isAdmin;
    }

    const updated = await updateUser(id, patch as Parameters<typeof updateUser>[1]);
    return NextResponse.json({ user: updated, success: true });
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    const refused = personRefusal(error);
    if (refused) return NextResponse.json(refused.body, { status: refused.status });
    console.error('Error updating user:', error);
    return NextResponse.json(
      { error: 'Failed to update user', details: error instanceof Error ? error.message : 'Unknown' },
      { status: 500 },
    );
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getSession();
    const unvouched = session ? null : await sessionUnvouchedResponse();
    if (unvouched) return unvouched;
    if (!session?.isAdmin) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    const csrf = request.headers.get('X-CSRF-Token');
    if (!csrf || !(await verifyCSRFToken(csrf))) {
      return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
    }

    const { id } = await params;
    const actorId = await admissionAdministrator(session);
    if (!actorId) return NextResponse.json({ error: 'Active administrator required' }, { status: 403 });
    const retainData = request.nextUrl.searchParams.get('retainData') === 'true';
    const now = request.nextUrl.searchParams.get('now') === 'true';

    const current = UUID.test(id) ? await getUserById(id) : null;
    if (!current) return NextResponse.json({ error: 'Person not found', code: 'not_found' }, { status: 404 });
    if (now && isPersonRemoved(current)) {
      // Already removed: only the final step is left.
      const final = await finishRemoval(id, actorId);
      return NextResponse.json({ success: true, final: true, retainedDataApps: final.retainedDataApps, restorableUntil: null });
    }
    const removal = await removePerson(id, actorId, { retainData });
    if (!now) {
      return NextResponse.json({
        success: true, retainedDataApps: removal.retainedDataApps, restorableUntil: removal.restorableUntil,
      });
    }
    // Remove, then make it final at once: what deleting a person did before removals could be undone.
    const final = await finishRemoval(id, actorId).catch(error => {
      const refused = personRefusal(error);
      if (!refused) throw error;
      // Removed, not final: say so, and that Restore still works.
      return NextResponse.json({ ...refused.body, removed: true, restorableUntil: removal.restorableUntil,
        error: `${refused.body.error}. They are removed and can be restored until ${removalDate(removal.restorableUntil)}` },
      { status: refused.status });
    });
    if (final instanceof Response) return final;
    return NextResponse.json({
      success: true, final: true, restorableUntil: null,
      retainedDataApps: [...new Set([...removal.retainedDataApps, ...final.retainedDataApps])].sort(),
    });
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    const refused = personRefusal(error);
    if (refused) return NextResponse.json(refused.body, { status: refused.status });
    console.error('Error removing a person:', error);
    return NextResponse.json(
      { error: 'Failed to remove this person', details: error instanceof Error ? error.message : 'Unknown' },
      { status: 500 },
    );
  }
}
