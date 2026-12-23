import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin, requireAdminCsrf } from '@/lib/auth/rbac';
import { driveOverview, setDefaultLimit } from '@/lib/drive/service';
import { driveErrorResponse } from '@/lib/drive/http';

export const dynamic = 'force-dynamic';

/** Drive for an admin: each Home's limit and use (never its files), who may use each shared folder. */
export async function GET() {
  const admin = await requireAdmin();
  if (admin.error) return admin.error;
  try {
    return NextResponse.json(await driveOverview(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return driveErrorResponse(error);
  }
}

/** The limit a new Home gets (`defaultHomeLimitBytes`, bytes or null). */
export async function PATCH(request: NextRequest) {
  const admin = await requireAdminCsrf(request);
  if (admin.error) return admin.error;
  const body = await request.json().catch(() => null) as { defaultHomeLimitBytes?: unknown } | null;
  if (!body || !('defaultHomeLimitBytes' in body)) return NextResponse.json({ error: 'Send defaultHomeLimitBytes' }, { status: 400 });
  try {
    await setDefaultLimit(body.defaultHomeLimitBytes);
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}
