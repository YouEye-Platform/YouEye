/**
 * Shared folders (admins and the CLI only).
 *
 * GET  /api/shared-folders: each shared folder with its size, the installed apps that mount it, the removed apps
 *      whose kept data still counts it and its household access (`householdAccess`: ready, running with the files
 *      looked at so far, pending (no pass asked for yet), waiting for an app to run, failed with why, removing,
 *      remove-pending, off, unavailable). One on storage that isn't connected has `available: false` and no access.
 * POST /api/shared-folders  { action: 'delete', name, confirm: true }: deletes a folder nothing uses, with its files. A
 *      refusal says why in `error`, and most in `code` too (lib/drive/refusals.ts), which Settings → Drive words.
 * POST /api/shared-folders  { action: 'access', name, remove?: boolean }: gives the household group access to every
 *      file in the folder again now (each folder gets it once on its own; this is for files an app set its own
 *      permissions on since), or with remove takes it off and keeps it off.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin, requireAdminCsrf } from '@/lib/auth/rbac';
import { deleteUnusedSharedFolder, isSharedFolderRefused, listSharedFolders } from '@/lib/market/shared-folders';
import { householdAccessStatus, setSharedFolderHouseholdAccess } from '@/lib/market/shared-folder-access';
import { listSharedFolderVolumes } from '@/lib/market/storage';
import { AppLifecycleBusyError, withUserOperationLockWait } from '@/lib/market/update-admission';
import { isAppUpdateExecutorLockBusy } from '@/lib/market/update-executor-lock';

export const dynamic = 'force-dynamic';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  try {
    const folders = await listSharedFolders();
    return NextResponse.json({ folders: await Promise.all(folders.map(async folder => ({
      // Nothing is known of the access in a folder whose storage isn't connected.
      ...folder, ...(folder.available === false ? {} : { householdAccess: await householdAccessStatus(folder.pool, folder.volume) }) }))) });
  } catch (error) {
    return NextResponse.json({ error: `Shared folders are unavailable: ${error instanceof Error ? error.message : error}` }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const body = await request.json().catch(() => null) as { action?: unknown; name?: unknown; confirm?: unknown; remove?: unknown } | null;
  if (body?.action === 'access') return householdAccess(body.name, body.remove);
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
    if (isSharedFolderRefused(error)) {
      return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
    }
    if (error instanceof AppLifecycleBusyError || isAppUpdateExecutorLockBusy(error)) {
      return NextResponse.json({ error: 'Apps are being installed, removed or restored; try again when that finishes', code: 'apps_busy' }, { status: 409 });
    }
    return NextResponse.json({ error: `Could not delete ${name}: ${error instanceof Error ? error.message : error}` }, { status: 500 });
  }
}

async function householdAccess(name: unknown, remove: unknown): Promise<NextResponse> {
  if (typeof name !== 'string' || (remove !== undefined && typeof remove !== 'boolean')) {
    return NextResponse.json({ error: 'Expected { action: "access", name, remove?: boolean }' }, { status: 400 });
  }
  try {
    const volumes = (await listSharedFolderVolumes({ sizes: false })).filter(volume => volume.group === name);
    if (!volumes.length) return NextResponse.json({ error: `There is no shared folder ${name}` }, { status: 404 });
    if (volumes.some(volume => volume.available === false)) {
      return NextResponse.json({ error: `${name} is on storage that isn't connected; connect it first` }, { status: 409 });
    }
    const access = [];
    for (const volume of volumes) {
      access.push({ name, pool: volume.pool, householdAccess: await setSharedFolderHouseholdAccess(volume.pool, volume.name, remove === true) });
    }
    return NextResponse.json({ access });
  } catch (error) {
    return NextResponse.json({ error: `Household access of ${name} could not be changed: ${error instanceof Error ? error.message : error}` }, { status: 500 });
  }
}
