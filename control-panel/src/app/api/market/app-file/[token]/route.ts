/**
 * Install from a file, step 2 (step 1: POST /api/market/app-file/upload).
 *
 * POST   /api/market/app-file/<token>  { allowSetup? }  — the owner agrees: the file's image is loaded into the box's
 *        image store by Spine's loader (which checks it again), the app is saved under the source `file:<app id>`, and
 *        the upload removed. The answer names the app's page, where it is installed (or updated) like any app:
 *        { sourceId, appId, version, mode, href }.
 * DELETE /api/market/app-file/<token>                   — the owner does not: the upload is removed.
 *
 * Admins only, with the CSRF token or the CLI token. A file with setup files needs `allowSetup: true` (they run
 * inside the app's containers). What is installed is checked again: the answer may have changed since the upload.
 */
import { type NextRequest, NextResponse } from 'next/server';

import { requireAdminCsrf } from '@/lib/auth/rbac';
import { AppFileError } from '@/lib/market/app-file';
import { AppImageFileError } from '@/lib/market/app-image-file';
import { AppFormatError } from '@/lib/market/app-format/parse';
import {
  addAppFileUpload, appFileUploadName, discardAppFileUpload, fileAppVersionRefusal, inspectAppFileUpload,
} from '@/lib/market/file-apps';
import { getInstalledApp } from '@/lib/market/installed-apps';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const TOKEN = /^[0-9a-f-]{36}$/;

export async function POST(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const { token } = await params;
  if (!TOKEN.test(token)) return NextResponse.json({ error: 'This upload is unknown or has expired; upload the file again' }, { status: 404 });
  let body: { allowSetup?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    // No body: nothing allowed.
  }
  try {
    const staged = await inspectAppFileUpload(token, await appFileUploadName(token));
    const appId = staged.manifest.metadata.id;
    if (staged.manifest.setups.length > 0 && body.allowSetup !== true) {
      return NextResponse.json({
        error: 'This app runs setup files inside its containers; allow them before adding it (allowSetup)',
        code: 'setup-not-allowed',
        setups: staged.manifest.setups.map((setup) => ({ name: setup.name, for: setup.for })),
      }, { status: 403 });
    }
    const installed = await getInstalledApp(appId);
    const refused = fileAppVersionRefusal({
      appId,
      version: staged.manifest.version,
      installed: installed ? { version: installed.installedVersion, sourceId: installed.sourceId ?? null } : null,
    });
    if (refused) {
      await discardAppFileUpload(token).catch(() => undefined);
      return NextResponse.json({ error: refused.message, code: refused.code }, { status: 409 });
    }
    const entry = await addAppFileUpload(token);
    console.log(`[market] App added from a file: ${entry.fileName}, app ${entry.appId} ${entry.manifest.version}`);
    return NextResponse.json({
      sourceId: entry.sourceId,
      appId: entry.appId,
      version: entry.manifest.version,
      mode: installed ? 'update' : 'install',
      href: `/market/${encodeURIComponent(entry.appId)}?source=${encodeURIComponent(entry.sourceId)}`,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return NextResponse.json({ error: 'This upload is unknown or has expired; upload the file again' }, { status: 404 });
    }
    if (error instanceof AppFileError || error instanceof AppImageFileError) {
      await discardAppFileUpload(token).catch(() => undefined);
      return NextResponse.json({ error: error.message }, { status: 422 });
    }
    if (error instanceof AppFormatError) {
      await discardAppFileUpload(token).catch(() => undefined);
      return NextResponse.json({ error: 'The app file\'s manifest is not valid', errors: error.issues }, { status: 422 });
    }
    console.error('[market] Adding an app file failed:', error);
    return NextResponse.json({ error: 'The app file could not be added' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const { token } = await params;
  if (!TOKEN.test(token)) return NextResponse.json({ error: 'This upload is unknown' }, { status: 404 });
  await discardAppFileUpload(token).catch(() => undefined);
  return NextResponse.json({ status: 'discarded' });
}
