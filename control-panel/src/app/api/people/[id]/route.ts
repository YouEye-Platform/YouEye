/**
 * Single User API
 *
 * PATCH  /api/people/[id] - Update user fields (isActive, isAdmin, name, email)
 * DELETE /api/people/[id] - Remove a person: disabled, signed out everywhere, restorable for 7 days
 *   (`lib/identity/removal.ts`). `?retainData=true` first keeps (quarantines) the data apps keep private to them, in
 *   every app; without it a person with such data is refused. `?now=true` makes the removal final at once (for a
 *   person already removed, only that). `?deleteHome=true`: their Home in Drive is deleted when the removal is final
 *   (without it, it is kept until an admin deletes it). Refusals are 409 with the reason and a code, never 500.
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
    // Asked in the removal dialog; set at every removal, so an earlier answer never decides this one. Noted first: when
    // it can't be, nothing is removed (an older "delete it" must not stand for a removal that said keep it).
    const deleteHome = request.nextUrl.searchParams.get('deleteHome') === 'true';
    const { setBackupsGoWithPerson, setHomeGoesWithPerson } = await import('@/lib/drive/service');
    let markBefore: boolean | null = null;
    let backupsBefore: boolean | null = null;
    // A removal that doesn't happen puts the marks back (best effort): a "delete it" left on the Home or the Time Machine
    // backups of someone still here would delete them once a keeper pass no longer saw them (after a restore from before
    // they existed).
    let removedNow = false;
    const putMarksBack = async () => {
      // A removal that failed only after it had happened (signing them out, telling the apps) keeps its marks.
      if (removedNow) return;
      if (typeof markBefore === 'boolean' && markBefore !== deleteHome) {
        await setHomeGoesWithPerson(id, markBefore).catch(markError => console.warn(
          `[people] the Home's mark could not be put back after a refused removal: ${markError instanceof Error ? markError.message : String(markError)}`));
      }
      // Someone removed by an earlier request keeps that removal's answer for the Home (above); their backups go anyway.
      if (backupsBefore === false && !await getUserById(id).then(user => !!user && isPersonRemoved(user), () => false)) {
        await setBackupsGoWithPerson(id, false).catch(markError => console.warn(
          `[people] the Time Machine backups' mark could not be put back after a refused removal: ${markError instanceof Error ? markError.message : String(markError)}`));
      }
    };
    try {
      markBefore = await setHomeGoesWithPerson(id, deleteHome);
      // Their Time Machine backups always go with them (the dialog says so).
      backupsBefore = await setBackupsGoWithPerson(id, true);
    } catch (error) {
      await putMarksBack();
      console.warn(`[people] what happens to their Drive folders could not be noted: ${error instanceof Error ? error.message : String(error)}`);
      return NextResponse.json({ error: 'Drive could not note what happens to their Drive folders. Try again in a minute.',
        code: 'drive_home_unavailable' }, { status: 503 });
    }
    const removal = await removePerson(id, actorId, { retainData, onRemoved: () => { removedNow = true; } }).catch(async error => {
      await putMarksBack();
      throw error;
    });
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
