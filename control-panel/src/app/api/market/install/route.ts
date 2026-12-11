/**
 * Unified Market install API — SSE endpoint.
 * Handles both Market-installed (OCI) and native (LXD) app installation
 * through the single manifest-driven engine.
 *
 * POST /api/market/install
 * Body: { appId, subdomain?, domain?, sourceId?, customName?, customIcon? }
 *
 * Only appId is required. When the caller omits subdomain/sourceId (e.g. the
 * `youeye app install` CLI), they are resolved server-side: sourceId defaults
 * to the official Market (never "the first enabled source") and subdomain
 * defaults to the manifest's defaultSubdomain (falling back to the appId).
 * A custom source must be accepted by the owner and an Added (URL) app needs
 * its own consent flags (`marketSourceRefusal`, `directAppRefusal`); the
 * source identity in the record is always set here, never by the client.
 */

import { NextRequest } from 'next/server';
import { isMarketAppUnavailable, resolveCatalogApp } from '@/lib/market/catalog';
import { directAppRefusal, isMarketSourceConsentError, OFFICIAL_MARKET_SOURCE_ID } from '@/lib/market/source';
import { installApp } from '@/lib/market/engine';
import {
  finishTracking, logOperationFailure, sanitiseInstallEvent, installErrorCode, sensitivitySafeInstallError, startTracking, trackEvent,
} from '@/lib/market/install-tracker';
import { holdPlatformLifecycle, withUserOperationLockWait, type PlatformLifecycleHold } from '@/lib/market/update-admission';
import { lifecycleRefusalResponse } from '@/lib/http/lifecycle-busy';
import type { SessionPayload } from '@/lib/auth/session';
import { sendNotificationToUI } from '@/lib/health/notification-bridge';
import { emitEvent } from '@/lib/events/emitter';
import { settingsService } from '@/lib/settings';
import { hasOpenCriticalIssue, INSTALL_GATE_IGNORED_ISSUES } from '@/lib/health/issues';
import { requireAdmin } from '@/lib/auth/rbac';
import { verifyCSRFToken } from '@/lib/auth/session';
import { admissionAdministrator } from '@/lib/admission/management';
import { getUserByUsername } from '@/lib/identity/store';
import { resolveInstallAISettings } from '@/lib/market/install-ai-settings';
import type { InstallConfig, InstallEvent } from '@/lib/market/types';
import { getDirectMarketApp } from '@/lib/market/direct-apps';
import { updateInstalledAppSource } from '@/lib/market/installed-apps';
import { readInputValues } from '@/lib/market/app-format/inputs';
import { installInputsRefusal } from '@/lib/market/app-inputs';
import { installPortRefusal, keptPortsOf } from '@/lib/market/app-ports';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';

export const dynamic = 'force-dynamic';

function validAppSubdomain(value: string): boolean {
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}

async function canonicalPlatformDomain(): Promise<string> {
  const settings = await settingsService.getRaw();
  const domain = typeof settings.domain === 'string' ? settings.domain.trim() : '';
  if (!domain) {
    throw new Error('Platform domain is not configured');
  }
  return domain;
}

export async function POST(request: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (!await verifyCSRFToken(request.headers.get('X-CSRF-Token') || '')) {
    return Response.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }

  // The leftovers of installs a Control Panel restart cut are removed first, when that is under way or due: before the
  // hold, which their removal needs. Rare (right after a restart that cut an install) and bounded (60 s).
  await (await import('@/lib/market/reconciler')).waitForInterruptedInstallCleanup().catch(() => undefined);

  // The platform lifecycle is held from here until the install has ended, the market read included: Spine's Control
  // Panel restart waits for it, so it never stops the Control Panel under an install that is still loading the
  // catalog (a fresh box whose DNS is slow). Everything after this runs inside the hold, and the install reuses it.
  let hold: PlatformLifecycleHold;
  try {
    hold = await withUserOperationLockWait(() => holdPlatformLifecycle());
  } catch (error) {
    const rid = logOperationFailure('Admitting an install', error);
    return lifecycleRefusalResponse(error)
      ?? Response.json({ error: 'The install could not start; the cause is in the Control Panel log.', request_id: rid }, { status: 500 });
  }
  let streaming = false;
  try {
    return await hold.run(() => admittedInstall(request, auth.session, hold, () => { streaming = true; }));
  } catch (error) {
    // YouEye ID not answering (the owner and app records are its): 503, not a 500.
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    throw error;
  } finally {
    if (!streaming) hold.release();
  }
}

/** The install request under its platform lifecycle hold; `streaming` hands the hold to the install's stream. */
async function admittedInstall(
  request: NextRequest, session: SessionPayload, hold: PlatformLifecycleHold, streaming: () => void,
): Promise<Response> {
  const auth = { session };
  let config: InstallConfig;
  try {
    config = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Box-level critical issues, or one of this same app, block the install; another app's never does, and YouEye AI
  // being down does not either (an app that uses it is refused by its own AI preflight).
  let blocking;
  try {
    blocking = await hasOpenCriticalIssue(typeof config?.appId === 'string' ? config.appId : undefined,
      INSTALL_GATE_IGNORED_ISSUES);
  } catch (err) {
    logOperationFailure('Reading health issues before an install', err);
    return Response.json({ error: 'Health status is unavailable; try again shortly' }, { status: 503 });
  }
  if (blocking) {
    return Response.json({ error: `App install blocked while critical health issue is open: ${blocking.title}` }, { status: 423 });
  }
  // Browser JSON cannot nominate an owner. Authenticated CLI/PAM installs
  // resolve the authoritative appliance claim, including after delete-data.
  delete config.admissionActorId;
  delete config.admissionInstallationId;
  delete config.admissionDataOwnerId;
  delete config.admissionResourceOwners;
  const actorId = await admissionAdministrator(auth.session);
  if (!actorId) return Response.json({ error: 'Active administrator required' }, { status: 403 });
  config.admissionActorId = actorId;
  if (config.adoptRetainedData !== undefined && typeof config.adoptRetainedData !== 'boolean') {
    return Response.json({ error: 'Invalid adoption request' }, { status: 400 });
  }
  if (config.publicAccess !== undefined && typeof config.publicAccess !== 'boolean') {
    return Response.json({ error: 'Invalid public access choice' }, { status: 400 });
  }
  if (config.accessMode !== undefined && config.accessMode !== 'all_users' && config.accessMode !== 'owner') {
    return Response.json({ error: 'Invalid access choice: use all_users or owner' }, { status: 400 });
  }
  // The home network and USB picks; what a restore carries over is never taken from a request.
  delete config.restoredReach;
  delete config.autoUpdate;
  delete config.restoredLanHwaddr;
  delete config.restoredUsbDevices;
  delete config.restoredGpu;
  delete config.restoredPorts;
  delete config.keptPorts;
  if (config.allowInternet !== undefined && typeof config.allowInternet !== 'boolean') {
    return Response.json({ error: 'Invalid internet choice' }, { status: 400 });
  }
  if (config.lanAccess !== undefined && typeof config.lanAccess !== 'boolean') {
    return Response.json({ error: 'Invalid home network access choice' }, { status: 400 });
  }
  if (config.joinHomeNetwork !== undefined && typeof config.joinHomeNetwork !== 'boolean') {
    return Response.json({ error: 'Invalid home network choice' }, { status: 400 });
  }
  if (config.gpu !== undefined && typeof config.gpu !== 'boolean') {
    return Response.json({ error: 'Invalid GPU choice' }, { status: 400 });
  }
  if (config.usb !== undefined && (!config.usb || typeof config.usb !== 'object' || Array.isArray(config.usb)
    || Object.keys(config.usb).length > 8
    || Object.values(config.usb).some((value) => value !== null && typeof value !== 'string'))) {
    return Response.json({ error: 'Invalid USB device choice' }, { status: 400 });
  }
  // The values the owner typed (`inputs:`): at most 16 one-line strings; checked against the manifest below.
  try {
    if (config.inputs !== undefined) config.inputs = readInputValues(config.inputs) as Record<string, string>;
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Invalid values', code: 'input-invalid' }, { status: 400 });
  }

  if (!config.appId) {
    return new Response(
      JSON.stringify({ error: 'Missing required field: appId' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }

  if (config.sourceId !== undefined && typeof config.sourceId !== 'string') {
    return Response.json({ error: 'Invalid Market source' }, { status: 400 });
  }
  // The official Market unless the caller named a source, so the install record always carries a real sourceId
  // (update detection depends on it). Catalog identity fields come from the resolved source, never the client.
  config.sourceId = config.sourceId?.trim() || OFFICIAL_MARKET_SOURCE_ID;
  delete config.catalogKey;
  delete config.sourceName;
  delete config.sourceRepoUrl;
  delete config.manifestPath;
  delete config.manifestRepo;
  delete config.manifestBranch;
  delete config.manifestDigest;

  try {
    const canonicalDomain = await canonicalPlatformDomain();
    if (config.domain && config.domain !== canonicalDomain) {
      console.warn(`[Market] Ignoring client-supplied install domain "${config.domain}", using platform domain "${canonicalDomain}"`);
    }
    config.domain = canonicalDomain;
  } catch {
    return new Response(
      JSON.stringify({ error: 'Platform domain is not configured' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }

  // Fetch the manifest: from an Added app (direct source) or the catalog
  let manifest;
  try {
    if (config.sourceId.startsWith('direct:')) {
      const direct = await getDirectMarketApp(config.sourceId, config.appId);
      if (!direct) throw new Error('Direct Market entry no longer exists');
      const refusal = directAppRefusal(direct.manifest.setups, config);
      if (refusal) throw refusal;
      manifest = direct.manifest;
      config.catalogKey = `${direct.sourceId}:app:${direct.manifest.metadata.id}`;
      config.sourceName = 'Added';
      config.sourceRepoUrl = direct.manifestUrl;
      config.manifestPath = direct.manifestUrl;
      config.manifestDigest = direct.manifestDigest;
    } else if (config.sourceId.startsWith('file:')) {
      // An app from a file: the same consent as an Added app; its image is the one loaded when the file was added.
      const { getFileMarketApp } = await import('@/lib/market/file-apps');
      const fromFile = await getFileMarketApp(config.sourceId, config.appId);
      if (!fromFile) throw new Error('This app\'s file is no longer added; add the file again (Market → Install from a file)');
      const refusal = directAppRefusal(fromFile.manifest.setups, config);
      if (refusal) throw refusal;
      manifest = fromFile.manifest;
      config.catalogKey = `${fromFile.sourceId}:app:${fromFile.appId}`;
      config.sourceName = 'From a file';
      config.manifestPath = `file:${fromFile.fileName}`;
      config.manifestDigest = fromFile.manifestDigest;
    } else {
      const resolved = await resolveCatalogApp(config.appId, config.sourceId);
      manifest = resolved.manifest;
      config.catalogKey = `${resolved.source.id}:app:${config.appId}`;
      config.sourceName = resolved.source.name;
      config.sourceRepoUrl = resolved.source.url || undefined;
      config.manifestPath = resolved.reference.path;
      config.manifestRepo = resolved.reference.repo;
      config.manifestBranch = resolved.reference.branch;
      config.manifestDigest = resolved.reference.digest;
    }
  } catch (error) {
    if (isMarketSourceConsentError(error)) {
      return Response.json({ error: error.message, code: error.code, ...(error.setups ? { setups: error.setups } : {}) },
        { status: error.code === 'source-unavailable' ? 400 : 403 });
    }
    // The app needs a newer YouEye than this box runs: refused with that reason and the version it needs.
    if (isMarketAppUnavailable(error)) {
      return Response.json({ error: error.message, code: error.code, ...(error.needsYouEye ? { needsYouEye: error.needsYouEye } : {}) }, { status: 409 });
    }
    // resolveCatalogApp's own messages name only the app, the source and the reason its market or manifest gave.
    const directError = error instanceof Error && (config.sourceId?.startsWith('direct:') || config.sourceId?.startsWith('file:')
      || /^App "[^"]*" could not be resolved from Market source/.test(error.message))
      ? error.message
      : 'Failed to fetch or verify the app manifest';
    return new Response(
      JSON.stringify({ error: directError }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }
  delete config.acceptUnverifiedPublisher;
  delete config.allowSetup;

  // The ports the app opens on the box: a number another app holds, or one kept for the box, is refused here with the
  // holder's name, before anything is created (the install decides again, under the port registry). On a reinstall
  // from kept data the kept ports stand in for the defaults; one taken meanwhile stays closed, with a warning.
  const portRefusal = await installPortRefusal(manifest, config.ports, undefined,
    { keptPorts: config.adoptRetainedData === true ? await keptPortsOf(config.appId) : undefined });
  if (portRefusal) return Response.json(portRefusal.body, { status: portRefusal.status });

  const appName = manifest.metadata?.name || config.appId;

  // Never trust client-supplied Pointer owner or credential fields. AI-capable
  // apps default to the signed-in administrator's AI Settings; a CLI session
  // has no YouEye ID user, so its installs default to AI Settings off.
  if (manifest.capabilities?.ai_api) {
    const user = auth.session.authMethod === 'cli' ? null : await getUserByUsername(auth.session.username);
    const decision = resolveInstallAISettings(config.aiSettings, user);
    if ('error' in decision) {
      return new Response(
        JSON.stringify({ error: decision.error }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    config.aiSettings = decision.aiSettings;
  } else {
    delete config.aiSettings;
  }

  // Default the subdomain from the manifest when the caller omitted it
  // (CLI installs send only appId) — same pattern as the bundle installer.
  if (!config.subdomain) {
    config.subdomain = manifest.metadata?.defaultSubdomain || config.appId;
  }
  config.subdomain = config.subdomain.trim().toLowerCase();
  if (!validAppSubdomain(config.subdomain)) {
    return new Response(
      JSON.stringify({ error: 'Subdomain must be a single DNS label using lowercase letters, numbers, and hyphens' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }

  // Every required input has a value before the install starts (the engine checks again before creating anything).
  const inputRefusal = await installInputsRefusal(manifest, config);
  if (inputRefusal) return inputRefusal;

  // The GPU: an app that needs one on a box without one is refused here, before anything starts (the engine decides
  // again before creating anything). Only for an app that uses the GPU, or a request that names it.
  if (config.gpu !== undefined || (manifest.containers ?? []).some((container) => container.gpu)) {
    try {
      const { planAppGpu } = await import('@/lib/market/app-devices');
      await planAppGpu(manifest, config, { restoring: false });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : 'The GPU choice is not possible', code: 'gpu-refused' }, { status: 409 });
    }
  }

  // Start tracking this install for reconnection support (returns AbortController)
  let abortController: AbortController;
  try {
    abortController = startTracking(config.appId, appName);
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : 'Install operation could not start' }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const onEvent = (event: InstallEvent) => {
        const safeEvent = sanitiseInstallEvent(event);
        // Track event for reconnection support
        trackEvent(config.appId, safeEvent);
        const data = `data: ${JSON.stringify(safeEvent)}\n\n`;
        try {
          controller.enqueue(encoder.encode(data));
        } catch {
          // Stream may have been closed by client
        }
      };

      try {
        // Unified install path — engine handles both native (LXD) and Market-installed (OCI)
        await hold.run(() => withUserOperationLockWait(
          () => installApp(manifest, config, onEvent, abortController.signal),
          { signal: abortController.signal },
        ));
        if (config.sourceId?.startsWith('direct:') && config.sourceRepoUrl) {
          await updateInstalledAppSource(config.appId, 'url', config.sourceRepoUrl);
        } else if (config.sourceId?.startsWith('file:')) {
          await updateInstalledAppSource(config.appId, 'file');
        }

        // Install succeeded
        finishTracking(config.appId);
        emitEvent('app.installed', { appId: config.appId, appName, subdomain: config.subdomain });
        await sendNotificationToUI({
          title: `${appName} installed`,
          message: `${appName} has been installed successfully and is ready to use`,
          type: 'success',
          source: 'system',
          userId: null,
          appId: config.appId,
        }).catch(() => { /* best effort */ });
      } catch (err) {
        logOperationFailure(`Install of ${config.appId}`, err);
        const errorMsg = sensitivitySafeInstallError(err);
        finishTracking(config.appId, errorMsg);

        const errorEvent: InstallEvent = {
          step: 0,
          totalSteps: 0,
          status: 'error',
          message: errorMsg,
          detail: errorMsg,
          ...(installErrorCode(err) ? { code: installErrorCode(err) } : {}),
        };
        trackEvent(config.appId, errorEvent);
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(errorEvent)}\n\n`));
        } catch {
          // Stream closed
        }

        await sendNotificationToUI({
          title: `${appName} installation failed`,
          message: `Failed to install ${appName}; open System Health for cleanup and repair status.`,
          type: 'error',
          source: 'system',
          userId: null,
          appId: config.appId,
        }).catch(() => { /* best effort */ });
      } finally {
        hold.release();
        try {
          controller.close();
        } catch {
          // Already closed
        }
      }
    },
  });
  streaming();

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}
