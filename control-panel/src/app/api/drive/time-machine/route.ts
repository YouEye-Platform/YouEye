import { NextRequest, NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { deleteTimeMachineBackups, setTimeMachine } from '@/lib/drive/service';
import { driveErrorResponse } from '@/lib/drive/http';

export async function PATCH(request: NextRequest) {
  const admin = await requireAdminCsrf(request);
  if (admin.error) return admin.error;
  try {
    await setTimeMachine(await request.json().catch(() => null));
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}

export async function DELETE(request: NextRequest) {
  const admin = await requireAdminCsrf(request);
  if (admin.error) return admin.error;
  try {
    await deleteTimeMachineBackups(request.nextUrl.searchParams.get('person') ?? '');
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}
