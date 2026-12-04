/**
 * Shared folders (admins and the CLI only).
 *
 * GET  /api/shared-folders: each shared folder with its size, the installed apps that mount it and the removed apps
 *      whose kept data still counts it.
 * POST /api/shared-folders  { action: 'delete', name, confirm: true }: deletes a folder nothing uses, with its files.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin, requireAdminCsrf } from '@/lib/auth/rbac';
import { deleteUnusedSharedFolder, isSharedFolderRefused, listSharedFolders } from '@/lib/market/shared-folders';
import { AppLifecycleBusyError, withUserOperationLockWait } from '@/lib/market/update-admission';
import { isAppUpdateExecutorLockBusy } from '@/lib/market/update-executor-lock';

export const dynamic = 'force-dynamic';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  try {
    return NextResponse.json({ folders: await listSharedFolders() });
  } catch (error) {
    return NextResponse.json({ error: `Shared folders are unavailable: ${error instanceof Error ? error.message : error}` }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const body = await request.json().catch(() => null) as { action?: unknown; name?: unknown; confirm?: unknown } | null;
  if (!body || body.action !== 'delete' || typeof body.name !== 'string') {
    return NextResponse.json({ error: 'Expected { action: "delete", name, confirm: true }' }, { status: 400 });
  }
  if (body.confirm !== true) {
    return NextResponse.json({ error: 'Deleting a shared folder deletes its files; confirm is required' }, { status: 400 });
  }
  const name = body.name;
  try {
    return NextResponse.json({ deleted: await withUserOperationLockWait(() => deleteUnusedSharedFolder(name)) });
  } catch (error) {
    if (isSharedFolderRefused(error)) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof AppLifecycleBusyError || isAppUpdateExecutorLockBusy(error)) {
      return NextResponse.json({ error: 'Apps are being installed, removed or restored; try again when that finishes' }, { status: 409 });
    }
    return NextResponse.json({ error: `Could not delete ${name}: ${error instanceof Error ? error.message : error}` }, { status: 500 });
  }
}
