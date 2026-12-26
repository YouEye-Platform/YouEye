/**
 * The dashboard's install row from the Control Panel's side (src/lib/ui/install-queue.ts): the snapshot of the app
 * lane, sent on every change (queued, started, ended) through `onAppLaneChange`, and a send that fails never touches
 * the job.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as admission from '../src/lib/market/update-admission';
import { AppUpdateJournalStore } from '../src/lib/market/update-journal';
import { AppUpdateExecutorLock } from '../src/lib/market/update-executor-lock';
import * as queue from '../src/lib/market/app-queue';
import {
  INSTALL_QUEUE_ENDED_MS, installQueuePusher, installQueueSnapshot, type InstallQueueSnapshot,
} from '../src/lib/ui/install-queue';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function lane(work: () => Promise<void>): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), 'youeye-install-row-'));
  const journal = path.join(root, 'journal');
  new AppUpdateJournalStore(journal);
  for (const name of ['core-admission.flock', 'core-lifecycle.flock']) AppUpdateExecutorLock.acquire(path.join(journal, name)).release();
  queue.resetAppQueueForTests();
  queue.configureAppQueue({
    directory: path.join(root, 'app-queue'),
    hold: () => admission.holdPlatformLifecycle(journal),
    backupRunning: () => false,
    addressChanging: () => false,
    outside: admission.outsideOperation,
    retryMs: 20,
  });
  try { await work(); }
  finally {
    await queue.appQueueIdle();
    queue.resetAppQueueForTests();
    rmSync(root, { recursive: true, force: true });
  }
}

function gatedInstalls(gates: Map<string, ReturnType<typeof deferred>>, failing = new Set<string>()) {
  queue.registerAppJobExecutor('install', {
    interrupted: 'interrupted',
    async run(job) {
      const gate = deferred();
      gates.set(job.appId, gate);
      await gate.promise;
      return failing.has(job.appId)
        ? { state: 'failed', reason: `${job.name} did not answer its health check`, result: { success: false, message: 'health' } }
        : { state: 'done', result: { success: true, message: 'installed' } };
    },
  });
  queue.registerAppJobExecutor('update', {
    interrupted: 'interrupted',
    async run(job) {
      const gate = deferred();
      gates.set(job.appId, gate);
      await gate.promise;
      return { state: 'done', result: { success: true, message: 'updated' } };
    },
  });
}

const liveDeps = {
  jobs: () => queue.listAppJobs({ endedSinceMs: INSTALL_QUEUE_ENDED_MS }),
  blockedBy: queue.appQueueBlockedBy,
  icon: async (appId: string) => appId === 'immich' ? { icon: 'data:image/png;base64,AAAA', iconDark: 'tile', category: 'media' } : null,
  installed: async () => null,
  now: Date.now,
};

const states = (snapshot: InstallQueueSnapshot | undefined) => snapshot?.jobs.map((job) => `${job.appId}:${job.state}${job.position ? `#${job.position}` : ''}`).join(' ') ?? '';

test('a snapshot goes to the dashboard when an install is queued, starts and ends', () => lane(async () => {
  const gates = new Map<string, ReturnType<typeof deferred>>();
  gatedInstalls(gates, new Set(['kavita']));
  await queue.startAppQueue();
  const sent: InstallQueueSnapshot[] = [];
  const pusher = installQueuePusher({
    snapshot: () => installQueueSnapshot(liveDeps),
    send: async (snapshot) => { sent.push(JSON.parse(JSON.stringify(snapshot))); },
    log: (message) => assert.fail(message),
    delayMs: 1,
  });
  const stop = queue.onAppLaneChange(() => pusher.changed());
  try {
    const first = queue.enqueueAppJob({ kind: 'install', appId: 'immich', name: 'Immich', origin: 'user', request: { appId: 'immich' } }).job;
    await until(() => gates.has('immich'), 'Immich starts');
    await pusher.idle();
    assert.equal(states(sent.at(-1)), 'immich:running', 'the start was sent');
    assert.equal(sent.at(-1)?.jobs[0].icon, 'data:image/png;base64,AAAA');
    assert.equal(sent.at(-1)?.jobs[0].iconDark, 'tile', 'the look in dark mode goes along');
    assert.equal(sent.at(-1)?.jobs[0].category, 'media');
    assert.equal(sent.at(-1)?.jobs[0].name, 'Immich');

    queue.enqueueAppJob({ kind: 'install', appId: 'kavita', name: 'Kavita', origin: 'user', request: { appId: 'kavita' } });
    queue.enqueueAppJob({ kind: 'update', appId: 'jellyfin', name: 'Jellyfin', origin: 'user', request: { appId: 'jellyfin' } });
    await pusher.idle();
    assert.equal(states(sent.at(-1)), 'immich:running kavita:waiting#1', 'a queued install was sent; updates are not in the row');

    gates.get('immich')!.resolve();
    await queue.waitForAppJob(first.id);
    await until(() => gates.has('kavita'), 'Kavita starts');
    await pusher.idle();
    assert.equal(states(sent.at(-1)), 'kavita:running immich:done', 'the end and the next start were sent');

    gates.get('kavita')!.resolve();
    await until(() => sent.some((snapshot) => snapshot.jobs.some((job) => job.appId === 'kavita' && job.state === 'failed')), 'the failure is sent');
    const failed = sent.at(-1)!.jobs.find((job) => job.appId === 'kavita')!;
    assert.equal(failed.error, 'Kavita did not answer its health check');
    await until(() => gates.has('jellyfin'), 'the update runs');
    gates.get('jellyfin')!.resolve();
    await queue.appQueueIdle();
    await pusher.idle();
    for (let index = 1; index < sent.length; index += 1) assert.ok(sent[index].revision > sent[index - 1].revision, 'revisions grow');
  } finally {
    stop();
  }
}));

test('a send that fails is logged and the install carries on to its end', () => lane(async () => {
  const gates = new Map<string, ReturnType<typeof deferred>>();
  gatedInstalls(gates);
  await queue.startAppQueue();
  const logged: string[] = [];
  let tries = 0;
  const pusher = installQueuePusher({
    snapshot: () => installQueueSnapshot(liveDeps),
    send: async () => { tries += 1; throw new Error('connect ECONNREFUSED'); },
    log: (message) => { logged.push(message); },
    delayMs: 1,
    retryMs: 5,
  });
  const stop = queue.onAppLaneChange(() => pusher.changed());
  try {
    const job = queue.enqueueAppJob({ kind: 'install', appId: 'vaultwarden', name: 'Vaultwarden', origin: 'user', request: { appId: 'vaultwarden' } }).job;
    await until(() => gates.has('vaultwarden'), 'the install starts');
    await pusher.idle();
    assert.equal(queue.getAppJob(job.id)?.state, 'running', 'the job runs on after a failed send');
    gates.get('vaultwarden')!.resolve();
    const outcome = await queue.waitForAppJob(job.id);
    assert.equal(outcome.state, 'done');
    await pusher.idle();
    assert.ok(tries >= 2, 'the next change sends again');
    const seen = tries;
    await until(() => tries > seen, 'a failed send is tried again later on its own');
    await until(() => tries >= 11, 'up to ten times in a row');
    await new Promise((resolve) => setTimeout(resolve, 60));
    const settled = tries;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(tries, settled, 'then it stops until the next change');
    assert.ok(logged.length >= 2 && logged.every((line) => line.includes('ECONNREFUSED')), 'each failure is logged');
  } finally {
    stop();
  }
}));

test('a change right as a send ends is sent too, whichever moment it comes', async () => {
  // The change lands at each microtask depth after the send: between the loop's last look and the send's end too.
  for (let depth = 0; depth <= 12; depth += 1) {
    let sends = 0;
    let revision = 0;
    const pusher = installQueuePusher({
      snapshot: async () => ({ schema: 'youeye.install-queue/1', bootId: 'boot-1', revision: ++revision, blockedBy: null, jobs: [] }),
      send: async () => {
        sends += 1;
        if (sends === 1) {
          let tick = depth;
          const later = () => { if (tick-- > 0) queueMicrotask(later); else pusher.changed(); };
          queueMicrotask(later);
        }
      },
      log: () => {},
      delayMs: 1,
    });
    pusher.changed();
    await pusher.idle();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await pusher.idle();
    assert.equal(sends, 2, `a change ${depth} microtasks after the send is sent`);
  }
});

test('the snapshot: installs and bundles only, no cancelled or old ones, the hold only while one waits, short errors', async () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const base = { apps: [], queuedAt: at(90), origin: 'user' as const };
  const jobs = [
    { ...base, id: 'a', kind: 'bundle', appId: 'media', name: 'Media', state: 'waiting', position: 1 },
    { ...base, id: 'b', kind: 'install', appId: 'kavita', name: 'Kavita', state: 'waiting', position: 2 },
    { ...base, id: 'c', kind: 'update', appId: 'immich', name: 'Immich', state: 'waiting', position: 3 },
    { ...base, id: 'd', kind: 'install', appId: 'memos', name: 'Memos', state: 'cancelled', endedAt: at(1) },
    { ...base, id: 'e', kind: 'install', appId: 'old', name: 'Old', state: 'done', endedAt: at(61) },
    { ...base, id: 'f', kind: 'install', appId: 'wallabag', name: 'Wallabag', state: 'failed', endedAt: at(5), reason: 'x'.repeat(400) },
    { ...base, id: 'g', kind: 'install', appId: 'freshrss', name: 'FreshRSS', state: 'done', endedAt: at(59) },
  ] as unknown as queue.AppJobView[];
  const asked: string[] = [];
  const snapshot = await installQueueSnapshot({
    jobs: () => jobs,
    blockedBy: () => 'backup',
    icon: async (appId) => { asked.push(appId); if (appId === 'freshrss') throw new Error('no market'); return { icon: `data:image/svg+xml;base64,${appId}` }; },
    installed: async () => null,
    now: () => now,
  });
  assert.equal(snapshot.schema, 'youeye.install-queue/1');
  assert.deepEqual(snapshot.jobs.map((job) => job.id), ['a', 'b', 'f', 'g']);
  assert.equal(snapshot.blockedBy, 'backup', 'jobs wait and none runs: the hold is said');
  assert.equal(snapshot.jobs[0].icon, undefined, 'a bundle has no Market picture');
  assert.ok(!asked.includes('media'));
  assert.equal(snapshot.jobs[1].icon, 'data:image/svg+xml;base64,kavita');
  assert.equal(snapshot.jobs[3].icon, undefined, 'a picture that cannot be read is left out');
  assert.equal(snapshot.jobs[2].error?.length, 300);
  assert.ok(snapshot.jobs[2].error?.endsWith('…'));
  assert.equal(snapshot.jobs[1].error, undefined);

  const running = await installQueueSnapshot({
    jobs: () => [{ ...base, id: 'r', kind: 'install', appId: 'kavita', name: 'Kavita', state: 'running' }, ...jobs.slice(0, 2)] as unknown as queue.AppJobView[],
    blockedBy: () => 'backup', icon: async () => null, installed: async () => null, now: () => now,
  });
  assert.equal(running.blockedBy, null, 'a running install is what the others wait for');
  assert.ok(running.revision > snapshot.revision, 'the revision grows even when the clock does not');
  assert.match(snapshot.bootId, /^[0-9a-f-]{36}$/, 'this run of the Control Panel');
  assert.equal(running.bootId, snapshot.bootId, 'the same for the whole run');
});

test('a lane listener can stop listening, and one that throws does not stop the others or the job', () => lane(async () => {
  const gates = new Map<string, ReturnType<typeof deferred>>();
  gatedInstalls(gates);
  await queue.startAppQueue();
  let heard = 0;
  let gone = 0;
  const stopThrowing = queue.onAppLaneChange(() => { throw new Error('broken listener'); });
  const stopHeard = queue.onAppLaneChange(() => { heard += 1; });
  const stopGone = queue.onAppLaneChange(() => { gone += 1; });
  stopGone();
  const job = queue.enqueueAppJob({ kind: 'install', appId: 'memos', name: 'Memos', origin: 'user', request: { appId: 'memos' } }).job;
  await until(() => gates.has('memos'), 'it starts');
  gates.get('memos')!.resolve();
  assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
  assert.ok(heard >= 3, `queued, started and ended were heard (${heard})`);
  assert.equal(gone, 0);
  stopThrowing();
  stopHeard();
}));

test('an app removed since its install is not in the row', async () => {
  const now = Date.parse('2026-01-02T12:00:00Z');
  const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const job = (kind: string, appId: string, state: string, more = {}) => ({
    id: appId, kind, appId, apps: [appId], name: appId, origin: 'user', cancellable: false, queuedAt: at(30), state, ...more,
  });
  const jobs = [
    job('install', 'kavita', 'done', { endedAt: at(20) }),
    job('install', 'immich', 'done', { endedAt: at(10) }),
    job('install', 'wallabag', 'failed', { endedAt: at(5) }),
    job('bundle', 'media', 'done', { endedAt: at(4), apps: ['jellyfin', 'seerr'] }),
    job('bundle', 'reading', 'done', { endedAt: at(3), apps: ['kavita', 'freshrss'] }),
    job('install', 'mealie', 'running'),
  ] as unknown as queue.AppJobView[];
  const shown = async (listed: queue.AppJobView[], installed: () => Promise<ReadonlySet<string> | null>) => (await installQueueSnapshot({
    jobs: () => listed, blockedBy: () => null, icon: async () => null, now: () => now, installed,
  })).jobs.map((entry) => entry.id);
  assert.deepEqual(await shown([jobs[0], jobs[5]], async () => new Set()), ['mealie'], 'Kavita was removed: only Mealie counts');
  assert.deepEqual(await shown(jobs, async () => new Set(['immich', 'seerr'])), ['immich', 'wallabag', 'media', 'mealie'],
    'a failed install never was installed; a bundle goes once none of its apps is left');
  const all = jobs.map((entry) => entry.id);
  assert.deepEqual(await shown(jobs, async () => null), all, 'not known: nothing is left out');
  assert.deepEqual(await shown(jobs, async () => { throw new Error('cannot be read'); }), all);
  // The apps are read only when an install that ended well could be gone.
  assert.deepEqual(await shown([jobs[5]], async () => assert.fail('read for nothing')), ['mealie']);
});

test('a removal that worked sends the row again', () => lane(async () => {
  let heard = 0;
  const stop = queue.onAppLaneChange(() => { heard += 1; });
  queue.holdAppJobs('kavita').release();
  assert.equal(heard, 0, 'a removal that failed changes nothing');
  queue.holdAppJobs('kavita').cancel('removed');
  assert.ok(heard > 0, 'nothing waited for the app, and the row still hears of it');
  stop();
}));
