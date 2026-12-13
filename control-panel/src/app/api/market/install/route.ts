/**
 * Unified Market install API — SSE endpoint.
 * Handles both Market-installed (OCI) and native (LXD) app installation
 * through the single manifest-driven engine.
 *
 * POST /api/market/install
 * Body: { appId, subdomain?, domain?, sourceId?, customName?, customIcon?, connections? }
 * (`connections`: `[{from, to}]`, the pairs ticked in the dialog's "Connect to", from `GET /api/market/app/<id>/connections`)
 *
 * Only appId is required. When the caller omits subdomain/sourceId (e.g. the
 * `youeye app install` CLI), they are resolved server-side: sourceId defaults
 * to the official Market (never "the first enabled source") and subdomain
 * defaults to the manifest's defaultSubdomain (falling back to the appId).
 * A custom source must be accepted by the owner and an Added (URL) app needs
 * its own consent flags (`marketSourceRefusal`, `directAppRefusal`); the
 * source identity in the record is always set here, never by the client.
 *
 * A checked install waits its turn in the app queue (`app-queue.ts`): the stream says `queued` with its place, then
 * the install's own events once it runs (checked again then). A client that goes away stops following; the install
 * keeps its place (DELETE /api/market/queue/<job> cancels it).
 */

import { NextRequest } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { verifyCSRFToken } from '@/lib/auth/session';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { activeAppJob } from '@/lib/market/app-queue';
import { queueStoppedResponse } from '@/lib/http/lifecycle-busy';
import {
  followInstallJob, installAIUser, prepareInstall, queueInstall, readInstallRequest,
} from '@/lib/market/install-jobs';
import type { InstallAIUser } from '@/lib/market/install-ai-settings';
import type { InstallConfig } from '@/lib/market/types';

export const dynamic = 'force-dynamic';

/** 409 `install-queued` when an install of the app (or a bundle with it) already waits or runs. */
function alreadyQueued(appId: string): Response | null {
  const queued = activeAppJob(appId, ['install', 'bundle']);
  if (!queued) return null;
  return Response.json({ error: `An install of this app is already ${queued.state === 'running' ? 'running' : 'waiting its turn'}`,
    code: 'install-queued', jobId: queued.id }, { status: 409 });
}

export async function POST(request: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (!await verifyCSRFToken(request.headers.get('X-CSRF-Token') || '')) {
    return Response.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  try {
    const read = await readInstallRequest(body, auth.session);
    if ('refusal' in read) return Response.json(read.refusal.body, { status: read.refusal.status });
    const { config } = read;
    const queued = alreadyQueued(config.appId);
    if (queued) return queued;
    // The AI Settings owner is the person asking now; kept with the job for the check at its turn.
    let aiUser: InstallAIUser | null = null;
    try { aiUser = await installAIUser(auth.session); } catch (error) {
      const unavailable = identityUnavailableResponse(error);
      if (unavailable) return unavailable;
      throw error;
    }
    // Checked against the market and the box now, on a copy: a refusal answers at once. The job checks again at its turn.
    const stored = structuredClone(config) as InstallConfig;
    const prepared = await prepareInstall(config, { aiUser });
    if ('refusal' in prepared) return Response.json(prepared.refusal.body, { status: prepared.refusal.status });
    // Again right before it is queued, with nothing awaited in between: another request for this app may have been
    // queued while this one was checked.
    const meanwhile = alreadyQueued(config.appId);
    if (meanwhile) return meanwhile;
    const { job } = queueInstall(stored, prepared.appName, aiUser);
    return followInstallJob(job.id);
  } catch (error) {
    // YouEye ID not answering (the owner and app records are its): 503, not a 500.
    const unavailable = identityUnavailableResponse(error) ?? queueStoppedResponse(error);
    if (unavailable) return unavailable;
    const rid = logOperationFailure('Queueing an install', error);
    return Response.json({ error: 'The install could not be queued; the cause is in the Control Panel log.', request_id: rid }, { status: 500 });
  }
}
