import { NextRequest, NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { setLibraryFolder } from '@/lib/drive/service';
import { driveErrorResponse } from '@/lib/drive/http';

export const dynamic = 'force-dynamic';

/** Who sees a Library folder (`members`: "everyone", "admins" or a list of people), and `level` ("view" or "edit"). */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdminCsrf(request);
  if (admin.error) return admin.error;
  const body = await request.json().catch(() => null) as { members?: unknown; level?: unknown } | null;
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send members or level' }, { status: 400 });
  const { id } = await params;
  try {
    await setLibraryFolder(id, { members: body.members, level: body.level });
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}
