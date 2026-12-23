import { NextRequest, NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { setSharedMembers } from '@/lib/drive/service';
import { driveErrorResponse } from '@/lib/drive/http';

export const dynamic = 'force-dynamic';

/** Who may use a shared folder in Drive (`members`: "everyone" or a list of people). */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ group: string }> }) {
  const admin = await requireAdminCsrf(request);
  if (admin.error) return admin.error;
  const body = await request.json().catch(() => null) as { members?: unknown } | null;
  if (!body || !('members' in body)) return NextResponse.json({ error: 'Send members' }, { status: 400 });
  const { group } = await params;
  try {
    await setSharedMembers(group, body.members);
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}
