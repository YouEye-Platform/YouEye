import { NextRequest, NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { deleteKeptHome, setLimit } from '@/lib/drive/service';
import { driveErrorResponse } from '@/lib/drive/http';

export const dynamic = 'force-dynamic';

/** A person's Home limit (`limitBytes`, bytes or null for none). */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ person: string }> }) {
  const admin = await requireAdminCsrf(request);
  if (admin.error) return admin.error;
  const body = await request.json().catch(() => null) as { limitBytes?: unknown } | null;
  if (!body || !('limitBytes' in body)) return NextResponse.json({ error: 'Send limitBytes' }, { status: 400 });
  const { person } = await params;
  try {
    await setLimit(person, body.limitBytes);
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}

/** Deletes the Home of someone who can't use Drive any more (removed, disabled or gone), with all its files. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ person: string }> }) {
  const admin = await requireAdminCsrf(request);
  if (admin.error) return admin.error;
  const { person } = await params;
  try {
    await deleteKeptHome(person);
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}
