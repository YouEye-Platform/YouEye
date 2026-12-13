/**
 * Install Status API — poll for install progress.
 *
 * GET /api/market/install-status?app=appId
 *   Returns the tracked install state (events, done, error) for a specific app.
 *
 * GET /api/market/install-status
 *   Returns all active/recent installs.
 *
 * An install that waits its turn in the app queue answers `queued: true` with its place (`position`, `after`); one
 * that ended at its turn before it was tracked (refused by its check then, or cancelled while it waited) answers done
 * with its reason.
 */

import { NextRequest } from 'next/server';
import { getTrackedInstall, getAllActiveInstalls } from '@/lib/market/install-tracker';
import { activeAppJob, appJobsOf, type AppJobView } from '@/lib/market/app-queue';

function place(job: AppJobView) {
  return {
    jobId: job.id, position: job.position ?? null,
    after: job.after ? { appId: job.after.appId, name: job.after.name, kind: job.after.kind } : null,
    ...(job.blockedBy ? { blockedBy: job.blockedBy } : {}),
  };
}

/** The app's install job when it says more than the tracker: waiting, or running/ended without a tracked install of its own. */
function queuedInstall(appId: string, tracked: { startedAt: number } | undefined) {
  const trackedSince = tracked?.startedAt ?? 0;
  const active = activeAppJob(appId, ['install', 'bundle']);
  if (active?.state === 'waiting') {
    return { appId, appName: active.name, events: [], done: false, queued: true, ...place(active),
      startedAt: Date.parse(active.queuedAt), updatedAt: Date.now() };
  }
  // Its turn came and it is being checked: the tracker starts when the install itself does.
  if (active?.state === 'running' && active.kind === 'install' && Date.parse(active.startedAt ?? '') > trackedSince) {
    return { appId, appName: active.name, events: [], done: false, jobId: active.id,
      startedAt: Date.parse(active.startedAt ?? active.queuedAt), updatedAt: Date.now() };
  }
  if (active) return null;
  const last = appJobsOf(appId, 'install').at(-1);
  if (!last || Date.parse(last.startedAt ?? last.endedAt ?? last.queuedAt) <= trackedSince) return null;
  if (last.state !== 'failed' && last.state !== 'cancelled') return null;
  return { appId, appName: last.name, events: [], done: true, error: last.reason ?? 'The install did not run',
    ...(last.state === 'cancelled' ? { cancelled: true } : {}), jobId: last.id,
    startedAt: Date.parse(last.queuedAt), updatedAt: Date.parse(last.endedAt ?? last.queuedAt) };
}

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const appId = request.nextUrl.searchParams.get('app');

  if (appId) {
    const install = getTrackedInstall(appId);
    const queued = /^[a-z0-9][a-z0-9-]{0,62}$/.test(appId) ? queuedInstall(appId, install) : null;
    if (queued) return Response.json(queued);
    if (!install) {
      return new Response(
        JSON.stringify({ error: 'No tracked install found for this app' }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return Response.json(install);
  }

  // Return all active installs
  const installs = getAllActiveInstalls();
  return Response.json({ installs });
}
