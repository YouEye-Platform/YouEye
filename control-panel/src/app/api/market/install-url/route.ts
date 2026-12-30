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
import { homeNetworkInstallRefusal } from '@/lib/market/remote-access';
import { NextRequest } from 'next/server';
import { fetchUrlApp, UrlAppError, validateAppUrl } from '@/lib/market/url-app';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { requireAdmin } from '@/lib/auth/rbac';
import { verifyCSRFToken, type SessionPayload } from '@/lib/auth/session';
import { admissionAdministrator } from '@/lib/admission/management';
import type { AppManifest, InstallConfig } from '@/lib/market/types';
import { directSourceIdFor, saveDirectMarketApp } from '@/lib/market/direct-apps';
import { directAppRefusal } from '@/lib/market/source';
import { assertKeptDataCanComeBack, keptInstallVersion, readKeptRecord, type InstallVersion } from '@/lib/market/install-source';
import { readInputValues } from '@/lib/market/app-format/inputs';
import { installInputsRefusal } from '@/lib/market/app-inputs';
import { installSignInRefusal } from '@/lib/market/app-sign-in';
import { readSignInRequest } from '@/lib/market/app-format/sign-in';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { activeAppJob } from '@/lib/market/app-queue';
import { queueStoppedResponse } from '@/lib/http/lifecycle-busy';
import { canonicalPlatformDomain, followInstallJob, queueInstall, validAppSubdomain, keptDataRefusal } from '@/lib/market/install-jobs';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (!await verifyCSRFToken(request.headers.get('X-CSRF-Token') || '')) {
    return Response.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  try {
    return await checkedUrlInstall(request, auth.session);
  } catch (error) {
    // YouEye ID not answering (the owner and app records are its): 503, not a 500.
    const unavailable = identityUnavailableResponse(error) ?? queueStoppedResponse(error);
    if (unavailable) return unavailable;
    const rid = logOperationFailure('Queueing a URL install', error);
    return Response.json({ error: 'The install could not be queued; the cause is in the Control Panel log.', request_id: rid }, { status: 500 });
  }
}

/**
 * The URL install's checks (the address, the app it serves, consent, ports, inputs), then its turn in the app queue:
 * the stream says `queued` with its place, then the install's events. At its turn the saved Added app is checked again.
 */
async function checkedUrlInstall(request: NextRequest, session: SessionPayload): Promise<Response> {
  const auth = { session };
  let body: { manifestUrl?: string; url?: string; subdomain?: string; domain?: string; acceptUnverifiedPublisher?: boolean; allowSetup?: boolean; adoptRetainedData?: boolean; publicAccess?: boolean; accessMode?: unknown; lanAccess?: unknown; inputs?: unknown; signIn?: unknown; ports?: unknown; homeNetworkAddress?: unknown };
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
  // The sign-in the owner chose (`credentials[].choose`): user names and passwords by entry id; checked below.
  let signIn: InstallConfig['signIn'];
  try {
    signIn = body.signIn === undefined ? undefined : readSignInRequest(body.signIn);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Invalid sign-in', code: 'sign-in-invalid' }, { status: 400 });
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

  // Over kept data: the version it was kept with, under the source the app had (install-source.ts); an address serves the
  // app again when that is where it came from, or when it still has this very version.
  const address = new URL(manifestUrl).toString();
  const requested: InstallVersion = { manifest, source: { sourceId: directSourceIdFor(address),
    catalogKey: `${directSourceIdFor(address)}:app:${manifest.metadata.id}`, sourceName: 'Added', sourceRepoUrl: address,
    manifestPath: address, manifestDigest: manifest.frozen?.digest } };
  const fetched = manifest;
  let source = requested.source;
  const record = await readKeptRecord(manifest.metadata.id);
  if (record) {
    try {
      if (body.adoptRetainedData === true) ({ manifest, source } = await keptInstallVersion(record, requested));
      else await assertKeptDataCanComeBack(record, requested);
    } catch (error) {
      const kept = keptDataRefusal(error);
      if (!kept) throw error;
      return Response.json(kept.body, { status: kept.status });
    }
  }
  const refusal = directAppRefusal(manifest.setups, body);
  if (refusal) {
    return Response.json({ error: refusal.message, code: refusal.code, ...(refusal.setups ? { setups: refusal.setups } : {}) },
      { status: 400 });
  }

  // An app that renders the box's home network needs to know it, as for a Market install.
  const homeRefusal = await homeNetworkInstallRefusal(manifest);
  if (homeRefusal) return Response.json(homeRefusal.body, { status: homeRefusal.status });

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
  const signInRefusal = installSignInRefusal(manifest, { signIn, adoptRetainedData: body.adoptRetainedData });
  if (signInRefusal) return signInRefusal;

  // Audit log
  const sourceHost = (() => {
    try { return new URL(manifestUrl).host; } catch { return 'invalid-source'; }
  })();
  console.log(`[Market] URL install started from ${sourceHost} — app: ${manifest.metadata.id} v${manifest.version || 'unknown'} — subdomain: ${subdomain}.${domain}`);

  const appName = manifest.metadata?.name || manifest.metadata.id;
  // The address is an Added app only when the install record will name it.
  if (source.sourceId === requested.source.sourceId) {
    await saveDirectMarketApp({ manifestUrl, manifest: fetched, homeNetworkAddress: scope.homeNetwork });
  }
  const config: InstallConfig = {
    appId: manifest.metadata.id,
    admissionActorId: actorId || undefined,
    adoptRetainedData: body.adoptRetainedData,
    ...source,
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
    ...(signIn && Object.keys(signIn).length ? { signIn } : {}),
    ...(body.ports !== undefined ? { ports: body.ports as InstallConfig['ports'] } : {}),
  };

  const queued = activeAppJob(config.appId, ['install', 'bundle']);
  if (queued) {
    return Response.json({ error: `An install of this app is already ${queued.state === 'running' ? 'running' : 'waiting its turn'}`,
      code: 'install-queued', jobId: queued.id }, { status: 409 });
  }
  // The consent the owner gave stays with the job: its turn checks the saved Added app again with it.
  const { job } = queueInstall({ ...config, acceptUnverifiedPublisher: true, allowSetup: body.allowSetup === true },
    appName, null, manifestUrl);
  return followInstallJob(job.id);
}
