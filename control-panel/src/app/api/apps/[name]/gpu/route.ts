/**
 * An app's "Uses the GPU" switch: GET its state, PATCH `{ on: boolean }` to change it. A change that keeps every image
 * plugs the GPU in or out of the running app and sets the app up for it; one that changes an image (Immich's machine
 * learning on an Intel GPU) sets the installed release up again through the update transaction, and answers when that
 * is done. Administrators only.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { changeAppGpu, GpuSwitchError, readAppGpuStatus } from '@/lib/market/app-gpu';
import { withAppLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { queueStoppedResponse } from '@/lib/http/lifecycle-busy';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ name: string }> };

async function admin(): Promise<NextResponse | null> {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  return null;
}

function failure(error: unknown, what: string): NextResponse {
  if (error instanceof GpuSwitchError) return NextResponse.json({ error: error.message }, { status: error.status });
  const stopped = queueStoppedResponse(error);
  if (stopped) return stopped;
  if (error instanceof Error && error.name === 'AppLifecycleBusyError') {
    return NextResponse.json({ error: 'The app is busy with another operation; try again in a moment' }, { status: 409 });
  }
  logOperationFailure(what, error);
  return NextResponse.json({ error: error instanceof Error ? error.message : what }, { status: 500 });
}

export async function GET(_request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  const { name } = await params;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  try {
    const status = await readAppGpuStatus(name);
    if (!status) return NextResponse.json({ error: 'This app does not use a GPU' }, { status: 404 });
    return NextResponse.json(status, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return failure(error, 'Reading the GPU of an app');
  }
}

export async function PATCH(request: NextRequest, { params }: Params) {
  const refused = await admin();
  if (refused) return refused;
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const { name } = await params;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const on = (body as Record<string, unknown>).on;
  try {
    const changed = await withUserOperationLockWait(() => withAppLifecycle(name, () => changeAppGpu(name, on)));
    if ('status' in changed) return NextResponse.json(changed.status);
    // An image changes: the update transaction, which holds the app itself, at its turn in the app queue.
    const { runQueuedUpdate } = await import('@/lib/market/update-http');
    const result = await runQueuedUpdate({ appId: name, gpu: on as boolean }, 'user');
    if (!result.success) {
      return NextResponse.json({ error: result.error || 'The GPU could not be changed', ...(result.errorCode ? { code: result.errorCode } : {}) },
        { status: result.errorCode === 'operation_in_progress' ? 409 : 500 });
    }
    return NextResponse.json(await readAppGpuStatus(name));
  } catch (error) {
    return failure(error, 'Changing the GPU of an app');
  }
}
