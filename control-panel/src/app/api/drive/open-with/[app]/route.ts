import { NextRequest, NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { setOpenWith } from '@/lib/drive/service';
import { driveErrorResponse } from '@/lib/drive/http';

export const dynamic = 'force-dynamic';

/** Whether Drive offers an installed app that opens files under Open with (`on`). */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ app: string }> }) {
  const admin = await requireAdminCsrf(request);
  if (admin.error) return admin.error;
  const body = await request.json().catch(() => null) as { on?: unknown } | null;
  if (!body || !('on' in body)) return NextResponse.json({ error: 'Send on' }, { status: 400 });
  const { app } = await params;
  try {
    await setOpenWith(app, body.on);
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}
