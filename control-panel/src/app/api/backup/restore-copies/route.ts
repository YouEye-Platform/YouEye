/**
 * The copies of apps from before a restore that a failed or cut-off restore left on Data (Settings → Backup).
 *
 * GET: the list, newest first; empty with `running` while a backup or restore runs, whose own copy is none of these. POST { action: 'remove', id }: delete one.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { listAppRestoreCopies, parseCopyName, removeAppRestoreCopy } from '@/lib/backup/leftovers';
import { isBackupOrRestoreRunning } from '@/lib/backup/platform-backup';
import { readInstalledAppManifest } from '@/lib/market/frozen-manifest';

export const dynamic = 'force-dynamic';

export async function GET() {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (isBackupOrRestoreRunning()) return NextResponse.json({ copies: [], running: true });
  try {
    const copies = await listAppRestoreCopies();
    const names = new Map<string, string>();
    for (const appId of new Set(copies.map(copy => copy.appId))) {
      // The installed copy's own name; an app that did not come back has none and keeps its id.
      const manifest = await readInstalledAppManifest(appId).catch(() => null);
      names.set(appId, manifest?.metadata.name || appId);
    }
    return NextResponse.json({ copies: copies.map(copy => ({ ...copy, appName: names.get(copy.appId) })) });
  } catch (error) {
    console.error('[backup] The copies from before a restore could not be listed:', error);
    return NextResponse.json({ error: 'The copies could not be listed' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!(await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? ''))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const body = await request.json().catch(() => null);
  if (body?.action !== 'remove' || typeof body.id !== 'string' || !parseCopyName(body.id)) {
    return NextResponse.json({ error: 'A copy to remove is required' }, { status: 400 });
  }
  // The copy may be the one a restore of this moment goes back to.
  if (isBackupOrRestoreRunning()) {
    return NextResponse.json({ error: 'A backup or restore is running. Try again when it has ended.', code: 'busy' }, { status: 409 });
  }
  try {
    // Gone already (a restore that ended well, another admin) is what was asked for.
    return NextResponse.json({ status: 'removed', found: await removeAppRestoreCopy(body.id) });
  } catch (error) {
    console.error('[backup] A copy from before a restore could not be removed:', error);
    return NextResponse.json({ error: 'The copy could not be removed' }, { status: 500 });
  }
}
