import { NextRequest, NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { setVersions } from '@/lib/drive/service';
import { driveErrorResponse } from '@/lib/drive/http';

export const dynamic = 'force-dynamic';

/** Older versions on or off: `homes` for every Home, `spaces` per space (true, false, or null for the default). */
export async function PATCH(request: NextRequest) {
  const admin = await requireAdminCsrf(request);
  if (admin.error) return admin.error;
  const body = await request.json().catch(() => null);
  try {
    await setVersions(body);
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}
