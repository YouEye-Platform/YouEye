/**
 * The app queue's routes: GET /api/market/queue (administrators) and DELETE /api/market/queue/<job> (administrators,
 * CSRF): a waiting job cancels, a running update refuses, a running install cancels through its own cancel. The real
 * queue runs here with fake jobs.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as queue from '../src/lib/market/app-queue';
import { freeLifecycle } from './fixtures/free-lifecycle';
import { load } from './fixtures/market-world';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const next = { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } };

function routes(who: { session: unknown; csrf: boolean }) {
  const deps = {
    'next/server': next,
    '@/lib/auth/rbac': {
      requireAdmin: async () => who.session === null
        ? { error: Response.json({ error: 'Unauthorized' }, { status: 401 }) }
        : (who.session as { isAdmin: boolean }).isAdmin ? { session: who.session }
          : { error: Response.json({ error: 'Admin access required' }, { status: 403 }) },
    },
    '@/lib/auth/session': { verifyCSRFToken: async (token: string) => who.csrf && token === 'csrf' },
    '@/lib/market/app-queue': queue,
  };
  return {
    list: load('src/app/api/market/queue/route.ts', deps).GET as () => Promise<Response>,
    cancel: load('src/app/api/market/queue/[id]/route.ts', deps).DELETE as (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>,
  };
}

const del = (id: string, token = 'csrf') => [new Request(`https://cp.example.test/api/market/queue/${id}`, {
  method: 'DELETE', headers: { 'X-CSRF-Token': token },
}), { params: Promise.resolve({ id }) }] as const;

async function withQueue(work: (gates: Map<string, ReturnType<typeof deferred>>, cancelled: string[]) => Promise<void>) {
  queue.resetAppQueueForTests();
  queue.configureAppQueue({ directory: path.join(mkdtempSync(path.join(tmpdir(), 'youeye-queue-route-')), 'q'),
    hold: freeLifecycle.holdPlatformLifecycle, backupRunning: () => false, outside: (fn) => fn(), retryMs: 10 });
  const gates = new Map<string, ReturnType<typeof deferred>>();
  const cancelled: string[] = [];
  const run = async (job: queue.AppJobRecord, context: queue.AppJobContext): Promise<queue.AppJobOutcome> => {
    const gate = deferred();
    gates.set(job.appId, gate);
    if (job.kind === 'install') context.onCancel(() => { cancelled.push(job.appId); gate.resolve(); return true; });
    await gate.promise;
    return cancelled.includes(job.appId) ? { state: 'cancelled', reason: 'Installation was cancelled' } : { state: 'done' };
  };
  queue.registerAppJobExecutor('update', { interrupted: 'x', run });
  queue.registerAppJobExecutor('install', { interrupted: 'x', run });
  await queue.startAppQueue();
  try { await work(gates, cancelled); } finally {
    for (const gate of gates.values()) gate.resolve();
    await queue.appQueueIdle();
    queue.resetAppQueueForTests();
  }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check());
}

test('only administrators read the queue, and only with the CSRF token cancel', () => withQueue(async () => {
  const job = queue.enqueueAppJob({ kind: 'install', appId: 'notes', name: 'Notes', origin: 'user', request: { inputs: { key: 'typed-secret' } } }).job;
  for (const session of [null, { isAdmin: false }]) {
    const { list, cancel } = routes({ session, csrf: true });
    assert.equal((await list()).status, session ? 403 : 401);
    assert.equal((await cancel(...del(job.id))).status, session ? 403 : 401);
  }
  const csrfless = routes({ session: { isAdmin: true, username: 'owner' }, csrf: true });
  assert.equal((await csrfless.cancel(...del(job.id, 'wrong'))).status, 403);
  assert.equal(queue.getAppJob(job.id)?.state === 'cancelled', false, 'nothing cancelled without the token');
  const { list } = routes({ session: { isAdmin: true, username: 'owner' }, csrf: true });
  const response = await list();
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  assert.doesNotMatch(text, /typed-secret|"request"/, 'a job\'s request never leaves the box');
  assert.equal(JSON.parse(text).jobs.length, 1);
}));

test('a waiting job cancels; a running update refuses; a running install cancels through its own cancel', () =>
  withQueue(async (gates, cancelled) => {
    const { list, cancel } = routes({ session: { isAdmin: true, username: 'owner' }, csrf: true });
    const update = queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: {} }).job;
    const install = queue.enqueueAppJob({ kind: 'install', appId: 'notes', name: 'Notes', origin: 'user', request: {} }).job;
    const waiting = queue.enqueueAppJob({ kind: 'install', appId: 'wiki', name: 'Wiki', origin: 'user', request: {} }).job;
    await until(() => gates.has('immich'));

    const jobs = (await (await list()).json()).jobs as queue.AppJobView[];
    assert.deepEqual(jobs.map((job) => [job.appId, job.state, job.position ?? 0, job.after?.appId ?? null, job.cancellable]), [
      ['immich', 'running', 0, null, false], ['notes', 'waiting', 1, 'immich', true], ['wiki', 'waiting', 2, 'notes', true],
    ]);

    const refused = await cancel(...del(update.id));
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /running update can't be cancelled/);

    const gone = await cancel(...del(waiting.id));
    assert.equal(gone.status, 200);
    assert.equal((await gone.json()).job.state, 'cancelled');
    assert.equal((await cancel(...del(waiting.id))).status, 409, 'an ended job says so');
    assert.equal((await cancel(...del('job-none-00000000'))).status, 404);
    assert.equal((await cancel(...del('../etc'))).status, 400);

    gates.get('immich')!.resolve();
    await until(() => gates.has('notes'));
    const stopping = await cancel(...del(install.id));
    assert.equal(stopping.status, 202);
    assert.equal((await queue.waitForAppJob(install.id)).state, 'cancelled');
    assert.deepEqual(cancelled, ['notes']);
    assert.equal(gates.has('wiki'), false, 'the cancelled waiting install never ran');

    // A page opened afterwards still sees how they ended (for an hour).
    const after = (await (await list()).json()).jobs as queue.AppJobView[];
    assert.deepEqual(after.map((job) => [job.appId, job.state]).sort(),
      [['immich', 'done'], ['notes', 'cancelled'], ['wiki', 'cancelled']]);
  }));
