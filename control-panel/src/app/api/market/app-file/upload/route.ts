/**
 * Install from a file, step 1: the upload.
 *
 * POST /api/market/app-file/upload?name=<file name>   (body: the `.youeye-app` file as it is, Content-Length set)
 *
 * Admins only (a signed-in admin with the CSRF token and this origin, or the CLI token). The body is written to disk
 * as it arrives, never held in memory: this route is left out of the proxy (src/proxy.ts), which would hold a body in
 * memory and cut it short, so it checks the session, the CSRF token and the origin itself. A file over the limit is
 * refused before and while it arrives (413), and when there is not room for it on the data disk (507).
 *
 * The file is then read (app-file.ts): its manifest, setup files and pictures, and the image it carries against the
 * digest the manifest names. A file that fails is removed and refused with the reason (422). An app of this id
 * installed from a market or an address is refused (409: move its source first), and so is a file that is not newer
 * than the installed app it updates (409).
 *
 * The answer is what the owner agrees to before anything is used: { token, app, setups, mode, installedVersion }.
 * Step 2 is POST /api/market/app-file/<token> (or DELETE to discard it); an upload left alone is removed after an hour.
 */
import { mkdir, rm } from 'node:fs/promises';
import { type NextRequest, NextResponse } from 'next/server';

import { requireAdminCsrf } from '@/lib/auth/rbac';
import { stagingFreeBytes } from '@/lib/spine/free-space';
import { isSameOriginRequest } from '@/lib/identity/same-origin';
import { AppFileError, MAX_APP_FILE_BYTES } from '@/lib/market/app-file';
import { AppFormatError } from '@/lib/market/app-format/parse';
import {
  APP_FILE_UPLOAD_ROOT, fileAppVersionRefusal, inspectAppFileUpload, newAppFileUpload, noteAppFileUpload, uploadSpaceNeeded,
  writeAppFileUpload,
} from '@/lib/market/file-apps';
import { appFilePreview } from '@/lib/market/file-app-preview';
import { getInstalledApp } from '@/lib/market/installed-apps';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function refusal(error: unknown): NextResponse {
  if (error instanceof AppFileError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.code === 'too-large' ? 413 : 422 });
  }
  if (error instanceof AppFormatError) {
    return NextResponse.json({ error: 'The app file\'s manifest is not valid', code: 'invalid-manifest', errors: error.issues }, { status: 422 });
  }
  console.error('[market] An app file upload failed:', error);
  return NextResponse.json({ error: 'The app file could not be read' }, { status: 500 });
}

export async function POST(request: NextRequest) {
  // Left out of the proxy: its checks are made here (the CLI token, or a signed-in admin on this origin with the CSRF
  // token).
  if (request.headers.get('x-cli-token') === null && !isSameOriginRequest(request)) {
    return NextResponse.json({ error: 'Cross-site request refused' }, { status: 403 });
  }
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  if (auth.session.authMethod === 'setup') {
    return NextResponse.json({ error: 'The setup session is restricted to appliance onboarding.' }, { status: 403 });
  }

  const lengthHeader = request.headers.get('content-length');
  const declared = lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
  if (declared === null) return NextResponse.json({ error: 'Send the file with its length (Content-Length)' }, { status: 411 });
  if (declared > MAX_APP_FILE_BYTES) {
    return NextResponse.json({ error: 'The app file is too large: YouEye takes an app whose image is at most 1 GiB', code: 'too-large' }, { status: 413 });
  }
  if (!request.body) return NextResponse.json({ error: 'The upload is empty' }, { status: 400 });

  await mkdir(APP_FILE_UPLOAD_ROOT, { recursive: true, mode: 0o700 });
  if (await stagingFreeBytes(APP_FILE_UPLOAD_ROOT) < uploadSpaceNeeded(declared)) {
    return NextResponse.json({ error: 'There is not enough free space on the data disk for this file', code: 'no-space' }, { status: 507 });
  }

  const upload = await newAppFileUpload();
  try {
    const fileName = request.nextUrl.searchParams.get('name') ?? '';
    await noteAppFileUpload(upload.folder, fileName);
    await writeAppFileUpload(request.body, upload.path, MAX_APP_FILE_BYTES, declared);
    const staged = await inspectAppFileUpload(upload.token, fileName);
    const appId = staged.manifest.metadata.id;
    const installed = await getInstalledApp(appId);
    const refused = fileAppVersionRefusal({
      appId,
      version: staged.manifest.version,
      installed: installed ? { version: installed.installedVersion, sourceId: installed.sourceId ?? null } : null,
    });
    if (refused) {
      await rm(upload.folder, { recursive: true, force: true });
      return NextResponse.json({ error: refused.message, code: refused.code }, { status: 409 });
    }
    console.log(`[market] App file uploaded: ${staged.fileName}, app ${appId} ${staged.manifest.version}, image ${staged.contents.image.digest}`);
    return NextResponse.json({
      token: upload.token,
      fileName: staged.fileName,
      mode: installed ? 'update' : 'install',
      installedVersion: installed?.installedVersion ?? null,
      ...appFilePreview(staged.manifest),
    });
  } catch (error) {
    await rm(upload.folder, { recursive: true, force: true }).catch(() => undefined);
    return refusal(error);
  }
}
