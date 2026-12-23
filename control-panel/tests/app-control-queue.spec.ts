/**
 * Start and stop of an app and the app queue (src/app/api/apps/[name]/control/route.ts): an action that worked
 * cancels the app's own waiting install or update and says so; a refused or failed one cancels nothing; a bundle
 * with the app waits on. The real queue, with the app's control replaced.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as queue from '../src/lib/market/app-queue';
import { freeLifecycle } from './fixtures/free-lifecycle';
import { load } from './fixtures/market-world';

function route(control: () => Promise<{ success: boolean }>) {
  return load('src/app/api/apps/[name]/control/route.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    '@/lib/auth': { getSession: async () => ({ isAdmin: true, username: 'owner' }), verifyCSRFToken: async () => true },
    '@/lib/apps/lifecycle': { controlInstalledApp: control },
    '@/lib/market/update-admission': { withUserOperationLockWait: (work: () => unknown) => work() },
    '@/lib/market/install-tracker': { logOperationFailure() {} },
    '@/lib/market/app-queue': queue,
    '@/lib/market/household-folders': { readHouseholdRecord: async () => { throw new Error('unreadable'); }, emptyHouseholdRecord: () => ({}),
      refusedPlaceView: (place: unknown) => ({ shown: place }) },
    '@/lib/http/lifecycle-busy': { busyText: () => 'busy', isLifecycleBusy: () => false },
  }).POST as (request: Request, context: { params: Promise<{ name: string }> }) => Promise<Response>;
}

const post = (handler: ReturnType<typeof route>, action: string) => handler(new Request('https://cp.example.test/api/apps/immich/control', {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf' }, body: JSON.stringify({ action }),
}), { params: Promise.resolve({ name: 'immich' }) });

test('a stop that worked cancels the app\'s waiting update, not a bundle with it; a failed one cancels nothing', async () => {
  queue.resetAppQueueForTests();
  // No runner here: the jobs stay waiting.
  queue.configureAppQueue({ directory: path.join(mkdtempSync(path.join(tmpdir(), 'youeye-control-queue-')), 'q'),
    hold: freeLifecycle.holdPlatformLifecycle, backupRunning: () => false, outside: (work) => work(), retryMs: 10 });
  try {
    const update = queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: {} }).job;
    const bundle = queue.enqueueAppJob({ kind: 'bundle', appId: 'photos', apps: ['immich', 'frame'], name: 'Photos', origin: 'user', request: {} }).job;

    const failed = await post(route(async () => ({ success: false })), 'stop');
    assert.equal(failed.status, 207);
    assert.equal((await failed.json()).cancelledJobs, undefined);
    assert.equal(queue.getAppJob(update.id)?.state, 'waiting', 'a failed stop cancels nothing');

    const stopped = await post(route(async () => ({ success: true })), 'stop');
    const body = await stopped.json();
    assert.deepEqual(body.cancelledJobs, [{ id: update.id, kind: 'update', name: 'Immich' }]);
    assert.match(body.notice, /the update of Immich/);
    assert.equal(queue.getAppJob(update.id)?.state, 'cancelled');
    assert.equal(queue.getAppJob(bundle.id)?.state, 'waiting', 'a bundle with the app waits on');
  } finally {
    queue.resetAppQueueForTests();
  }
});

test('while the stop runs the app\'s waiting update does not start, though the job ahead ends; a stop that threw lets it go on', async () => {
  queue.resetAppQueueForTests();
  queue.configureAppQueue({ directory: path.join(mkdtempSync(path.join(tmpdir(), 'youeye-control-queue-')), 'q'),
    hold: freeLifecycle.holdPlatformLifecycle, backupRunning: () => false, outside: (work) => work(), retryMs: 10 });
  const ran: string[] = [];
  let finishFirst!: () => void;
  const first = new Promise<void>((resolve) => { finishFirst = resolve; });
  queue.registerAppJobExecutor('install', { interrupted: 'interrupted', async run() { ran.push('install'); await first; return { state: 'done' }; } });
  queue.registerAppJobExecutor('update', { interrupted: 'interrupted', async run(job) { ran.push(`update ${job.appId}`); return { state: 'done' }; } });
  try {
    await queue.startAppQueue();
    queue.enqueueAppJob({ kind: 'install', appId: 'notes', name: 'Notes', origin: 'user', request: {} });
    const update = queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: {} }).job;
    let duringStop: { state?: string; ran: string[] } | null = null;
    const threw = await post(route(async () => {
      // The install ahead ends while Immich stops: its update stays waiting.
      finishFirst();
      await queue.appQueueIdle();
      await new Promise((resolve) => setTimeout(resolve, 30));
      duringStop = { state: queue.getAppJob(update.id)?.state, ran: [...ran] };
      throw new Error('stop failed');
    }), 'stop');
    assert.equal(threw.status, 500);
    assert.deepEqual(duringStop, { state: 'waiting', ran: ['install'] });
    assert.equal((await queue.waitForAppJob(update.id)).state, 'done', 'the update carries on after a stop that threw');
    assert.deepEqual(ran, ['install', 'update immich']);
  } finally {
    await queue.appQueueIdle();
    queue.resetAppQueueForTests();
  }
});

test('a start refused over a household folder\'s place answers 409 with the folder, for Settings to say', async () => {
  const refused = Object.assign(new Error('movies in media/movies is a link, not a folder'),
    { name: 'HouseholdPlaceRefusedError', refused: { space: 'media', place: 'media/movies', kind: 'movies' } });
  const response = await post(route(async () => { throw refused; }), 'start');
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: refused.message, code: 'folder-place', refusedPlace: { shown: refused.refused } });
});
