/**
 * Bundle install-and-wire API.
 *
 * POST /api/market/bundles/[id]/install — install the bundle's members (skipping
 * already-installed ones) and auto-approve its declared connections. Streams progress as
 * Server-Sent Events (InstallEvent), with a final `done` event carrying the structured
 * BundleInstallResult in `detail`. Admin-gated by middleware (not in the public path list).
 *
 * `?source=<id>` names the bundle's Market source; without it the official Market's bundle is used. A custom source
 * must be accepted by the owner (403 otherwise); every member installs from that source.
 *
 * The body is optional: `{ "adoptRetainedData": ["<member>", …] }` names the members the owner chose to reinstall with
 * the data they kept, the single install's adoption question. Every member installs as the signed-in
 * administrator, so a member removed before reopens for its owner as a single install does.
 *
 * The bundle is one job of the app queue (`app-queue.ts`): it waits its turn (`queued` with its place), then its
 * members install one after another inside it. A client that goes away stops following; the bundle keeps its place.
 */

import { NextRequest } from 'next/server';
import { fetchBundle } from '@/lib/market/catalog';
import { requireAdmin } from '@/lib/auth/rbac';
import { isMarketSourceConsentError, usableMarketSource } from '@/lib/market/source';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { admissionAdministrator } from '@/lib/admission/management';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { activeAppJob } from '@/lib/market/app-queue';
import { queueStoppedResponse } from '@/lib/http/lifecycle-busy';
import { connectionsPersonOf, followInstallJob, queueBundle } from '@/lib/market/install-jobs';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  const { id } = await params;
  const sourceId = request.nextUrl?.searchParams.get('source') || undefined;
  try {
    await usableMarketSource(sourceId);
  } catch (err) {
    if (isMarketSourceConsentError(err)) {
      return Response.json({ error: err.message, code: err.code }, { status: err.code === 'source-unavailable' ? 400 : 403 });
    }
    throw err;
  }

  let adoptRetainedData: string[] = [];
  const text = await request.text().catch(() => '');
  if (text.trim()) {
    let body: { adoptRetainedData?: unknown };
    try {
      body = JSON.parse(text);
    } catch {
      return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const adopt = body?.adoptRetainedData;
    if (adopt !== undefined && (!Array.isArray(adopt) || adopt.length > 32
      || adopt.some((member) => typeof member !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(member)))) {
      return Response.json({ error: 'Invalid adoption request' }, { status: 400 });
    }
    adoptRetainedData = (adopt as string[] | undefined) ?? [];
  }
  // As the single install route: the members install as the signed-in administrator.
  let admissionActorId: string | null;
  try {
    admissionActorId = await admissionAdministrator(auth.session);
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    throw error;
  }
  if (!admissionActorId) return Response.json({ error: 'Active administrator required' }, { status: 403 });
  // Whose the bundle's connections are (`Bridge.person`): one that carries a person's key uses theirs.
  const person = connectionsPersonOf(auth.session);

  let bundle;
  try {
    bundle = await fetchBundle(id, sourceId);
  } catch (err) {
    logOperationFailure(`Loading bundle ${id}`, err);
    return Response.json({ error: 'The bundle could not be loaded' }, { status: 500 });
  }
  if (!bundle) return Response.json({ error: `Bundle "${id}" not found` }, { status: 404 });
  const members = bundle.members;
  const busy = members.map((member) => activeAppJob(member, ['install', 'bundle'])).find(Boolean);
  if (busy) {
    return Response.json({ error: `${busy.name} is already ${busy.state === 'running' ? 'being installed' : 'waiting its turn'}`,
      code: 'install-queued', jobId: busy.id }, { status: 409 });
  }
  try {
    const { job } = queueBundle({ id: bundle.id, name: bundle.name, apps: members }, sourceId, { admissionActorId, adoptRetainedData, ...(person ? { person } : {}) });
    return followInstallJob(job.id);
  } catch (error) {
    const stopped = queueStoppedResponse(error);
    if (stopped) return stopped;
    const rid = logOperationFailure(`Queueing bundle ${id}`, error);
    return Response.json({ error: 'The bundle install could not be queued; the cause is in the Control Panel log.', request_id: rid }, { status: 500 });
  }
}
