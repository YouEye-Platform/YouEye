/**
 * PATCH /api/market/app/<appId>/source — point an installed app at another source of the same app.
 * Body: { sourceId, acceptUnverifiedPublisher?, allowSetup? }
 *
 * Its next update comes from that source, so the switch needs the same consent as an install from it: a custom
 * Market source must be accepted (`marketSourceRefusal`), an Added (URL) app needs its own flags (`directAppRefusal`).
 * Only the source identity changes (its id, name and market address); the installed copy, its digest and where it
 * was read from stay as they are until the next update. This is the one place that re-records an app's market
 * address: an update refuses a source whose address differs (`source-changed`). It is also how an app whose source
 * went away (`source-unavailable`) gets an update source again.
 *
 * `sourceId: "file"` (or `file:<appId>`) moves the app to files (file-apps.ts): its updates then come only from a
 * newer file of it that the owner adds (Market → Install from a file, `youeye app install-file`), with that file's
 * own consent. Nothing of a file is needed for the move, and none is offered until one is added.
 *
 * What the old source offered, or why it offered nothing, goes with the switch, and the app is checked against its new
 * source before the answer. That waits a few seconds at most: `checking: true` then says the check still goes on.
 *
 * The whole switch holds the platform lifecycle (so a Control Panel restart waits for it). The target is resolved
 * first (network); the install record is then read, changed and saved inside the app's lifecycle lock, so an update
 * that commits meanwhile is never overwritten with stale metadata.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { isMarketAppUnavailable, resolveCatalogApp } from '@/lib/market/catalog';
import { getDirectMarketApp } from '@/lib/market/direct-apps';
import { readInstallMetadata, saveInstallMetadata } from '@/lib/market/metadata';
import { checkAppForUpdate, updateInstalledAppSource, upsertInstalledApp } from '@/lib/market/installed-apps';
import { directAppRefusal, isMarketSourceConsentError } from '@/lib/market/source';
import { withAppLifecycle, withPlatformLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';
import { lifecycleBusyResponse } from '@/lib/http/lifecycle-busy';
import { logOperationFailure } from '@/lib/market/install-tracker';

export const dynamic = 'force-dynamic';

/** How long the answer waits for the check of the new source; the switch is made by then. */
const CHECK_WAIT_MS = 5000;

/** Whether the check has ended. */
async function checkNewSource(appId: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = checkAppForUpdate(appId).catch((error) => logOperationFailure(`Checking the new source of ${appId}`, error)).then(() => true);
  const ended = await Promise.race([check, new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), CHECK_WAIT_MS); })]);
  clearTimeout(timer);
  return ended;
}

function refused(error: { message: string; code: string; setups?: unknown }) {
  return NextResponse.json({ error: error.message, code: error.code, ...(error.setups ? { setups: error.setups } : {}) },
    { status: error.code === 'source-unavailable' ? 400 : 403 });
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ appId: string }> },
) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;

  const { appId } = await params;
  const body = await request.json().catch(() => ({}));
  const sourceId = typeof body?.sourceId === 'string' ? body.sourceId.trim() : '';

  if (!appId || !sourceId) {
    return NextResponse.json({ error: 'appId and sourceId are required' }, { status: 400 });
  }

  if (!(await readInstallMetadata(appId))) {
    return NextResponse.json({ error: `App "${appId}" is not installed` }, { status: 404 });
  }

  // The platform lifecycle is held from the market read to the save, so Spine's Control Panel restart waits for the
  // whole switch (it waits for that lock) instead of stopping the Control Panel while the target is being read.
  try {
    const answer = await withUserOperationLockWait(() => withPlatformLifecycle(async () => {
      let target: { sourceId: string; sourceName: string; sourceRepoUrl: string; url?: string; file?: true };
      if (sourceId === 'file' || sourceId.startsWith('file:')) {
        // An app's file source is its own: `file:<appId>`.
        if (sourceId !== 'file' && sourceId !== `file:${appId}`) {
          return NextResponse.json({ error: `A file source is the app's own (file or file:${appId})` }, { status: 400 });
        }
        const { fileAppSourceName, getFileMarketApp } = await import('@/lib/market/file-apps');
        const entry = await getFileMarketApp(`file:${appId}`, appId);
        target = { sourceId: `file:${appId}`, sourceName: fileAppSourceName(entry ?? {}), sourceRepoUrl: '', file: true };
      } else if (sourceId.startsWith('direct:')) {
        const direct = await getDirectMarketApp(sourceId, appId);
        if (!direct) {
          return NextResponse.json({ error: `App "${appId}" was not found in Market source "${sourceId}"` }, { status: 404 });
        }
        const refusal = directAppRefusal(direct.manifest.setups, body ?? {});
        if (refusal) return refused(refusal);
        target = { sourceId, sourceName: 'Added', sourceRepoUrl: direct.manifestUrl, url: direct.manifestUrl };
      } else {
        try {
          const resolved = await resolveCatalogApp(appId, sourceId);
          target = { sourceId: resolved.source.id, sourceName: resolved.source.name, sourceRepoUrl: resolved.source.url };
        } catch (error) {
          if (isMarketSourceConsentError(error)) return refused(error);
          // The source has the app only in a version this box cannot run: refused with that reason.
          if (isMarketAppUnavailable(error)) {
            return NextResponse.json({ error: error.message, code: error.code, ...(error.needsYouEye ? { needsYouEye: error.needsYouEye } : {}) }, { status: 409 });
          }
          return NextResponse.json({ error: `App "${appId}" was not found in Market source "${sourceId}"` }, { status: 404 });
        }
      }

      return await withAppLifecycle(appId, async () => {
        const metadata = await readInstallMetadata(appId);
        if (!metadata) {
          return NextResponse.json({ error: `App "${appId}" is not installed` }, { status: 404 });
        }
        metadata.catalogKey = `${target.sourceId}:app:${appId}`;
        metadata.itemKind = 'app';
        metadata.sourceId = target.sourceId;
        metadata.sourceName = target.sourceName;
        metadata.sourceRepoUrl = target.sourceRepoUrl;
        metadata.manifestSource = target.sourceRepoUrl || metadata.manifestSource;

        await saveInstallMetadata(metadata);
        await upsertInstalledApp({
          appId,
          type: metadata.integration,
          installedVersion: metadata.installedVersion ?? '',
          subdomain: metadata.subdomain,
          ssoSlug: metadata.ssoSlug,
          forwardAuthEnabled: metadata.forwardAuthEnabled,
          catalogKey: metadata.catalogKey,
          sourceId: metadata.sourceId,
          sourceName: metadata.sourceName,
          sourceRepoUrl: metadata.sourceRepoUrl,
        });
        await updateInstalledAppSource(appId, target.file ? 'file' : target.url ? 'url' : 'catalog', target.url);

        return NextResponse.json({
          status: 'ok',
          appId,
          catalogKey: metadata.catalogKey,
          sourceId: metadata.sourceId,
          sourceName: metadata.sourceName,
          sourceRepoUrl: metadata.sourceRepoUrl,
        });
      });
    }));
    // (After the locks: a slow source keeps nothing else waiting.)
    if (!answer.ok || await checkNewSource(appId)) return answer;
    return NextResponse.json({ ...await answer.json(), checking: true });
  } catch (error) {
    logOperationFailure(`Switching the source of ${appId}`, error);
    const busy = lifecycleBusyResponse(error);
    if (busy) return busy;
    if (error instanceof Error && error.name === 'AppLifecycleAdmissionError') {
      return NextResponse.json({ error: error.message, code: 'recovery_required' }, { status: 409 });
    }
    return NextResponse.json({ error: 'The app\'s source could not be switched; the cause is in the Control Panel log.' }, { status: 500 });
  }
}
