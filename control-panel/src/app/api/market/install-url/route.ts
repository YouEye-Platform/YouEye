/**
 * Install App from URL — SSE endpoint
 *
 * POST /api/market/install-url
 * Body: { manifestUrl, subdomain?, domain?, homeNetworkAddress? }. The supported Spine CLI sends
 * `{ url }`; that alias derives the subdomain from the validated manifest. `homeNetworkAddress: true`: the owner typed
 * the address and says it is on their home network (or VPN); it may then be a private address, never one of the box's
 * own networks, and the Added app remembers it for its updates.
 *
 * Fetches a manifest from a URL, validates it, then installs the app
 * using the same engine as catalog-based installs. Tracks the source
 * as 'url' for installed app metadata.
 *
 * Audit: Logs every URL install attempt using only the manifest origin host.
 */

import { installPortRefusal, keptPortsOf } from '@/lib/market/app-ports';
import { NextRequest } from 'next/server';
import { installApp } from '@/lib/market/engine';
import { fetchUrlApp, UrlAppError, validateAppUrl } from '@/lib/market/url-app';
import {
  finishTracking, logOperationFailure, sanitiseInstallEvent, installErrorCode, sensitivitySafeInstallError, startTracking, trackEvent,
} from '@/lib/market/install-tracker';
import { holdPlatformLifecycle, withUserOperationLockWait, type PlatformLifecycleHold } from '@/lib/market/update-admission';
import { lifecycleRefusalResponse } from '@/lib/http/lifecycle-busy';
import { sendNotificationToUI } from '@/lib/health/notification-bridge';
import { settingsService } from '@/lib/settings';
import { requireAdmin } from '@/lib/auth/rbac';
import { verifyCSRFToken, type SessionPayload } from '@/lib/auth/session';
import { admissionAdministrator } from '@/lib/admission/management';
import type { AppManifest, InstallConfig, InstallEvent } from '@/lib/market/types';
import { saveDirectMarketApp } from '@/lib/market/direct-apps';
import { directAppRefusal } from '@/lib/market/source';
import { readInputValues } from '@/lib/market/app-format/inputs';
import { installInputsRefusal } from '@/lib/market/app-inputs';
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

  // Held from here until the install has ended, the manifest fetch included, as the catalog install holds it: Spine's
  // Control Panel restart waits for it instead of stopping the Control Panel under a request that is still fetching.
  let hold: PlatformLifecycleHold;
  try {
    hold = await withUserOperationLockWait(() => holdPlatformLifecycle());
  } catch (error) {
    const rid = logOperationFailure('Admitting a URL install', error);
    return lifecycleRefusalResponse(error)
      ?? Response.json({ error: 'The install could not start; the cause is in the Control Panel log.', request_id: rid }, { status: 500 });
  }
  let streaming = false;
  try {
    return await hold.run(() => admittedUrlInstall(request, auth.session, hold, () => { streaming = true; }));
  } catch (error) {
    // YouEye ID not answering (the owner and app records are its): 503, not a 500.
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    throw error;
  } finally {
    if (!streaming) hold.release();
  }
}

/** The URL install request under its platform lifecycle hold; `streaming` hands the hold to the install's stream. */
async function admittedUrlInstall(
  request: NextRequest, session: SessionPayload, hold: PlatformLifecycleHold, streaming: () => void,
): Promise<Response> {
  const auth = { session };
  let body: { manifestUrl?: string; url?: string; subdomain?: string; domain?: string; acceptUnverifiedPublisher?: boolean; allowSetup?: boolean; adoptRetainedData?: boolean; publicAccess?: boolean; accessMode?: unknown; lanAccess?: unknown; inputs?: unknown; ports?: unknown; homeNetworkAddress?: unknown };
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }
  if (body.adoptRetainedData !== undefined && typeof body.adoptRetainedData !== 'boolean') {
    return Response.json({ error: 'Invalid adoption request' }, { status: 400 });
  }
  if (body.accessMode !== undefined && body.accessMode !== 'all_users' && body.accessMode !== 'owner') {
    return Response.json({ error: 'Invalid access choice: use all_users or owner' }, { status: 400 });
  }
  if (body.lanAccess !== undefined && typeof body.lanAccess !== 'boolean') {
    return Response.json({ error: 'Invalid home network access choice' }, { status: 400 });
  }
  if (body.homeNetworkAddress !== undefined && typeof body.homeNetworkAddress !== 'boolean') {
    return Response.json({ error: 'homeNetworkAddress must be true or false' }, { status: 400 });
  }
  const scope = { homeNetwork: body.homeNetworkAddress === true };
  // The values the owner typed (`inputs:`): at most 16 one-line strings; checked against the manifest below.
  let inputs: Record<string, string> | undefined;
  try {
    inputs = body.inputs === undefined ? undefined : readInputValues(body.inputs) as Record<string, string>;
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Invalid values', code: 'input-invalid' }, { status: 400 });
  }
  const actorId = await admissionAdministrator(auth.session);
  if (!actorId) {
    return Response.json({ error: 'Active administrator required' }, { status: 403 });
  }

  const manifestUrl = (body.manifestUrl ?? body.url)?.trim();
  const requestedSubdomain = body.subdomain?.trim().toLowerCase();

  if (!manifestUrl) {
    return new Response(
      JSON.stringify({ error: 'Missing required field: manifestUrl' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  if (body.acceptUnverifiedPublisher !== true) {
    return new Response(
      JSON.stringify({ error: 'Confirm that you trust this Added app source before installing' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  if (requestedSubdomain && !validAppSubdomain(requestedSubdomain)) {
    return new Response(
      JSON.stringify({ error: 'Subdomain must be a single DNS label using lowercase letters, numbers, and hyphens' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  let domain: string;
  try {
    domain = await canonicalPlatformDomain();
    if (body.domain && body.domain !== domain) {
      console.warn(`[Market] Ignoring client-supplied URL install domain "${body.domain}", using platform domain "${domain}"`);
    }
  } catch {
    return new Response(
      JSON.stringify({ error: 'Platform domain is not configured' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // Validate URL safety
  const urlError = validateAppUrl(manifestUrl, scope);
  if (urlError) {
    return new Response(JSON.stringify({ error: urlError }), {
      status: 400, headers: { 'Content-Type': 'application/json' },
    });
  }

  // Fetch and parse the app (manifest + setup files) with the one app-format parser
  let manifest: AppManifest;
  try {
    manifest = await fetchUrlApp(manifestUrl, undefined, scope);
  } catch (error) {
    const details = error instanceof UrlAppError ? error.details : [];
    return new Response(JSON.stringify({
      error: error instanceof UrlAppError ? error.message : 'Manifest fetch or verification failed',
      ...(details.length ? { details } : {}),
    }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }

  const refusal = directAppRefusal(manifest.setups, body);
  if (refusal) {
    return Response.json({ error: refusal.message, code: refusal.code, ...(refusal.setups ? { setups: refusal.setups } : {}) },
      { status: 400 });
  }

  // The ports the app opens on the box, as for a Market install.
  const portRefusal = await installPortRefusal(manifest, body.ports, undefined,
    { keptPorts: body.adoptRetainedData === true ? await keptPortsOf(manifest.metadata.id) : undefined });
  if (portRefusal) return Response.json(portRefusal.body, { status: portRefusal.status });

  const subdomain = requestedSubdomain
    || manifest.metadata.defaultSubdomain.trim().toLowerCase()
    || manifest.metadata.id;
  if (!validAppSubdomain(subdomain)) {
    return new Response(
      JSON.stringify({ error: 'Manifest default subdomain must be a single lowercase DNS label' }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // Every required input has a value before anything is saved (the engine checks again before it creates anything).
  const inputRefusal = await installInputsRefusal(manifest, { appId: manifest.metadata.id, inputs, adoptRetainedData: body.adoptRetainedData, subdomain, domain });
  if (inputRefusal) return inputRefusal;

  // Audit log
  const sourceHost = (() => {
    try { return new URL(manifestUrl).host; } catch { return 'invalid-source'; }
  })();
  console.log(`[Market] URL install started from ${sourceHost} — app: ${manifest.metadata.id} v${manifest.version || 'unknown'} — subdomain: ${subdomain}.${domain}`);

  const appName = manifest.metadata?.name || manifest.metadata.id;
  const directEntry = await saveDirectMarketApp({ manifestUrl, manifest, homeNetworkAddress: scope.homeNetwork });
  const config: InstallConfig = {
    appId: manifest.metadata.id,
    admissionActorId: actorId || undefined,
    adoptRetainedData: body.adoptRetainedData,
    catalogKey: `${directEntry.sourceId}:app:${manifest.metadata.id}`,
    sourceId: directEntry.sourceId,
    sourceName: 'Added',
    sourceRepoUrl: directEntry.manifestUrl,
    manifestPath: directEntry.manifestUrl,
    manifestDigest: directEntry.manifestDigest,
    subdomain,
    domain,
    // An app added by URL is not reviewed: its manifest cannot open itself to the public (the manifest default never
    // applies to it). No choice in the request keeps a policy a reinstall kept, open or not.
    publicAccess: typeof body.publicAccess === 'boolean' ? body.publicAccess : undefined,
    // Who in the household may use it, when its policy is created; the engine defaults to the manifest's
    // `default_access`, else everyone.
    accessMode: body.accessMode as InstallConfig['accessMode'],
    // Whether it may reach devices on the home network; the engine defaults to what the manifest asks.
    ...(typeof body.lanAccess === 'boolean' ? { lanAccess: body.lanAccess } : {}),
    inputs,
    ...(body.ports !== undefined ? { ports: body.ports as InstallConfig['ports'] } : {}),
  };

  // Start tracking this install for reconnection support
  let abortController: AbortController;
  try {
    abortController = startTracking(config.appId, appName);
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : 'Install operation could not start' }),
      { status: 409, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // SSE stream installation progress
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let baseInstallComplete = false;
      const onEvent = (event: InstallEvent) => {
        const safeEvent = sanitiseInstallEvent(event);
        trackEvent(config.appId, safeEvent);
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(safeEvent)}\n\n`));
        } catch { /* Stream closed */ }
      };

      try {
        await hold.run(() => withUserOperationLockWait(
          () => installApp(manifest, config, onEvent, abortController.signal),
          { signal: abortController.signal },
        ));
        baseInstallComplete = true;

        // After install, update metadata to track URL source
        const { updateInstalledAppSource } = await import('@/lib/market/installed-apps');
        await updateInstalledAppSource(manifest.metadata.id, 'url', manifestUrl);

        // Install succeeded
        finishTracking(config.appId);
        await sendNotificationToUI({
          title: `${appName} installed`,
          message: `${appName} has been installed successfully and is ready to use`,
          type: 'success',
          source: 'system',
          userId: null,
          appId: config.appId,
        }).catch(() => { /* best effort */ });
      } catch (err) {
        logOperationFailure(`URL install of ${config.appId}`, err);
        const errorMsg = sensitivitySafeInstallError(err);
        if (baseInstallComplete) {
          const { uninstallApp } = await import('@/lib/market/uninstaller');
          const rollback = await hold.run(() => withUserOperationLockWait(
            // An install that adopted kept data rolls back keeping it: the kept copy was consumed by the adoption, and a
            // delete-data rollback would delete the owner's data. A plain install deletes what it created.
            () => uninstallApp(config.appId, { keepData: config.adoptRetainedData === true }),
          )).catch(() => null);
          if (!rollback?.success) {
            onEvent({
              step: 0,
              totalSteps: 0,
              status: 'warning',
              message: 'URL install rollback retained cleanup_pending resources',
            });
          }
        }
        finishTracking(config.appId, errorMsg);

        const errorEvent: InstallEvent = {
          step: 0, totalSteps: 0, status: 'error',
          message: errorMsg, detail: errorMsg, ...(installErrorCode(err) ? { code: installErrorCode(err) } : {}),
        };
        trackEvent(config.appId, errorEvent);
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(errorEvent)}\n\n`));
        } catch { /* Stream closed */ }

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
        try { controller.close(); } catch { /* Already closed */ }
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
