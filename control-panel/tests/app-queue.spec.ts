/**
 * The app queue (src/lib/market/app-queue.ts): one lane, one job at a time in order, the platform lifecycle held only
 * while a job runs (real flocks in a temp journal, probed the way Spine's System writer takes them), cancel, and a
 * Control Panel restart.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as admission from '../src/lib/market/update-admission';
import { AppUpdateJournalStore } from '../src/lib/market/update-journal';
import { AppUpdateExecutorLock } from '../src/lib/market/update-executor-lock';
import * as queue from '../src/lib/market/app-queue';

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

interface World {
  root: string;
  journal: string;
  jobs: string;
  backup: { running: boolean };
  ran: string[];
}

async function world(work: (world: World) => Promise<void>): Promise<void> {
  const root = mkdtempSync(path.join(tmpdir(), 'youeye-queue-'));
  const journal = path.join(root, 'journal');
  new AppUpdateJournalStore(journal);
  for (const name of ['core-admission.flock', 'core-lifecycle.flock']) AppUpdateExecutorLock.acquire(path.join(journal, name)).release();
  const backup = { running: false };
  const current: World = { root, journal, jobs: path.join(root, 'app-queue'), backup, ran: [] };
  queue.resetAppQueueForTests();
  queue.configureAppQueue({
    directory: current.jobs,
    hold: () => admission.holdPlatformLifecycle(journal),
    backupRunning: () => backup.running,
    outside: admission.outsideOperation,
    retryMs: 20,
  });
  try { await work(current); }
  finally {
    await queue.appQueueIdle();
    queue.resetAppQueueForTests();
    rmSync(root, { recursive: true, force: true });
  }
}

/** What Spine's System writer does: the gate exclusive, then the lifecycle lock exclusive, both without waiting. */
function systemTakesGate(journal: string): AppUpdateExecutorLock {
  return AppUpdateExecutorLock.acquire(path.join(journal, 'core-admission.flock'), 'exclusive');
}
function systemTriesLifecycle(journal: string): AppUpdateExecutorLock | null {
  try { return AppUpdateExecutorLock.acquire(path.join(journal, 'core-lifecycle.flock'), 'exclusive'); }
  catch { return null; }
}

function record(dir: string, id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(dir, `${id}.json`), 'utf8')) as Record<string, unknown>;
}

test('four jobs run one at a time in the order they came, each holding the lifecycle only while it runs', () =>
  world(async ({ journal, jobs, ran }) => {
    const gates = new Map<string, ReturnType<typeof deferred>>();
    let running = 0;
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted',
      async run(job, context) {
        running += 1;
        assert.equal(running, 1, 'never two jobs at once');
        ran.push(job.appId);
        context.emit({ step: 1 }, { message: 'Stopping', progress: 10, stage: 'stopping' });
        const gate = deferred();
        gates.set(job.appId, gate);
        await gate.promise;
        running -= 1;
        return { state: 'done', result: { success: true, message: `${job.appId} updated` } };
      },
    });
    queue.registerAppJobExecutor('install', {
      interrupted: 'interrupted',
      async run(job) {
        running += 1;
        assert.equal(running, 1, 'never two jobs at once');
        ran.push(job.appId);
        const gate = deferred();
        gates.set(job.appId, gate);
        await gate.promise;
        running -= 1;
        return { state: 'done', result: { success: true, message: 'installed' } };
      },
    });
    await queue.startAppQueue();
    const views = ['immich', 'jellyfin', 'nextcloud', 'paperless'].map((appId, index) => queue.enqueueAppJob({
      kind: index === 2 ? 'install' : 'update', appId, name: appId, origin: 'user', request: { appId, secret: 'typed-key' },
    }).job);
    for (const job of views) {
      const mode = statSync(path.join(jobs, `${job.id}.json`)).mode & 0o777;
      assert.equal(mode, 0o600, 'a job file is private');
    }
    assert.equal(statSync(jobs).mode & 0o777, 0o700);

    await until(() => gates.has('immich'), 'the first job starts');
    const list = queue.listAppJobs();
    assert.deepEqual(list.map((job) => [job.appId, job.state, job.position ?? 0]),
      [['immich', 'running', 0], ['jellyfin', 'waiting', 1], ['nextcloud', 'waiting', 2], ['paperless', 'waiting', 3]]);
    assert.equal(list[1].after?.appId, 'immich');
    assert.equal(list[2].after?.appId, 'jellyfin');
    assert.equal(list[0].progress?.stage, 'stopping');
    assert.equal(list[0].cancellable, false, 'a running update has no cancel');
    assert.equal(queue.laneHolderText(), 'The update of immich is running');
    // A System writer can't take the lifecycle while a job runs.
    const gate = systemTakesGate(journal);
    assert.equal(systemTriesLifecycle(journal), null, 'the running job holds the lifecycle');
    gate.release();

    for (const appId of ['immich', 'jellyfin', 'nextcloud', 'paperless']) {
      await until(() => gates.has(appId), `${appId} starts`);
      gates.get(appId)!.resolve();
    }
    const outcomes = await Promise.all(views.map((job) => queue.waitForAppJob(job.id)));
    assert.deepEqual(outcomes.map((outcome) => outcome.state), ['done', 'done', 'done', 'done']);
    assert.deepEqual(ran, ['immich', 'jellyfin', 'nextcloud', 'paperless']);
    await queue.appQueueIdle();
    for (const job of views) {
      const saved = record(jobs, job.id);
      assert.equal(saved.state, 'done');
      assert.equal(saved.request, undefined, 'the request (and what the owner typed) goes when the job ends');
      assert.doesNotMatch(readFileSync(path.join(jobs, `${job.id}.json`), 'utf8'), /typed-key/);
    }
    const lifecycle = systemTriesLifecycle(journal);
    assert.ok(lifecycle, 'nothing holds the lifecycle once the lane is empty');
    lifecycle.release();
  }));

test('a waiting job cancels and never starts; a running install cancels through its own cancel', () =>
  world(async ({ jobs, ran }) => {
    const first = deferred();
    const cancelled = deferred<boolean>();
    queue.registerAppJobExecutor('install', {
      interrupted: 'interrupted',
      async run(job, context) {
        ran.push(job.appId);
        if (job.appId === 'immich') {
          context.onCancel(() => { cancelled.resolve(true); return true; });
          await Promise.race([first.promise, cancelled.promise]);
          return { state: 'cancelled', reason: 'Cancelled' };
        }
        return { state: 'done' };
      },
    });
    await queue.startAppQueue();
    const a = queue.enqueueAppJob({ kind: 'install', appId: 'immich', name: 'Immich', origin: 'user', request: { appId: 'immich' } }).job;
    const b = queue.enqueueAppJob({ kind: 'install', appId: 'jellyfin', name: 'Jellyfin', origin: 'user', request: { appId: 'jellyfin' } }).job;
    const c = queue.enqueueAppJob({ kind: 'install', appId: 'vikunja', name: 'Vikunja', origin: 'user', request: { appId: 'vikunja' } }).job;
    await until(() => ran.includes('immich'), 'the first install starts');
    assert.equal(queue.cancelAppJob(b.id), 'cancelled');
    assert.equal(queue.cancelAppJob(b.id), 'ended');
    assert.equal(queue.getAppJob(c.id)?.position, 1, 'the next one moves up');
    assert.equal(queue.getAppJob(c.id)?.after?.appId, 'immich');
    assert.equal(record(jobs, b.id).state, 'cancelled');
    assert.equal(record(jobs, b.id).request, undefined);
    assert.equal(queue.getAppJob(a.id)?.cancellable, true);
    assert.equal(queue.cancelAppJob(a.id), 'cancelling');
    assert.equal((await queue.waitForAppJob(a.id)).state, 'cancelled');
    assert.equal((await queue.waitForAppJob(c.id)).state, 'done');
    assert.deepEqual(ran, ['immich', 'vikunja'], 'the cancelled job never ran');
    assert.equal(queue.cancelAppJob('job-nope-00000000'), 'not-found');
  }));

test('the same request twice joins the waiting job; cancelWaitingJobsOf cancels an app\'s waiting jobs, bundles too', () =>
  world(async () => {
    const one = queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: { appId: 'immich', allowSetup: false } });
    const two = queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: { allowSetup: false, appId: 'immich' } });
    assert.equal(two.joined, true);
    assert.equal(two.job.id, one.job.id);
    const bundle = queue.enqueueAppJob({ kind: 'bundle', appId: 'media', apps: ['jellyfin', 'immich'], name: 'Media', origin: 'user', request: {} });
    const other = queue.enqueueAppJob({ kind: 'install', appId: 'vikunja', name: 'Vikunja', origin: 'user', request: {} });
    assert.equal(queue.activeAppJob('jellyfin')?.id, bundle.job.id, 'a bundle counts for its members');
    assert.equal(queue.activeAppJob('media'), null, 'not under its own id, which an app may have too');
    // A start or a stop cancels only the app's own install or update, not a bundle with it.
    assert.deepEqual(queue.cancelWaitingJobsOf('jellyfin', 'Jellyfin was stopped', { bundles: false }), []);
    assert.equal(queue.getAppJob(bundle.job.id)?.state, 'waiting');
    const cancelled = queue.cancelWaitingJobsOf('immich', 'Immich was removed');
    assert.deepEqual(cancelled.map((job) => job.id).sort(), [one.job.id, bundle.job.id].sort());
    assert.equal(queue.getAppJob(one.job.id)?.reason, 'Immich was removed');
    assert.equal(queue.getAppJob(other.job.id)?.state, 'waiting');
  }));

test('after a restart a running job ends interrupted, a person\'s waiting jobs resume and are checked again, background ones end', () =>
  world(async ({ jobs, ran }) => {
    // The Control Panel before the restart: jobs written, the runner never got to them.
    const before = ['immich', 'jellyfin', 'nextcloud', 'paperless'].map((appId, index) => queue.enqueueAppJob({
      kind: 'update', appId, name: appId, origin: 'user', request: { appId, stillInstalled: appId !== 'paperless' },
    }).job);
    // The third, the night's (queued while nothing was ahead of it; a later person's job ran before it).
    writeFileSync(path.join(jobs, `${before[2].id}.json`), `${JSON.stringify({ ...record(jobs, before[2].id), origin: 'background' })}\n`, { mode: 0o600 });
    // The first was running when it stopped.
    const running = record(jobs, before[0].id);
    writeFileSync(path.join(jobs, `${before[0].id}.json`), `${JSON.stringify({ ...running, state: 'running', startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    writeFileSync(path.join(jobs, 'job-broken-0000000a.json'), '{not json', { mode: 0o600 });

    queue.resetAppQueueForTests();
    queue.registerAppJobExecutor('update', {
      interrupted: 'The Control Panel restarted during the update; the update\'s own recovery finishes it.',
      async run(job) {
        ran.push(job.appId);
        // The executor checks the request again at its turn.
        if (job.request?.stillInstalled !== true) {
          return { state: 'failed', reason: `${job.appId} is not installed any more`, result: { success: false, errorCode: 'not-installed', message: 'gone' } };
        }
        return { state: 'done' };
      },
    });
    await queue.startAppQueue();
    const outcomes = await Promise.all(before.map((job) => queue.waitForAppJob(job.id)));
    assert.deepEqual(outcomes.map((outcome) => outcome.state), ['failed', 'done', 'cancelled', 'failed']);
    assert.equal(outcomes[0].result?.errorCode, 'interrupted');
    assert.match(outcomes[0].reason ?? '', /own recovery/);
    assert.match(outcomes[3].reason ?? '', /not installed any more/);
    assert.deepEqual(ran, ['jellyfin', 'paperless'], 'only the person\'s waiting jobs ran, in order');
    assert.ok(!readdirSync(jobs).includes('job-broken-0000000a.json'), 'an unreadable file (it may hold typed values) is removed');
  }));

test('a job that let go of the platform with its own end (an installed app still connecting) ends that way after a restart', () =>
  world(async ({ journal, jobs }) => {
    const released = deferred();
    const gate = deferred();
    const end = { state: 'done' as const, message: 'Memos installed. The Control Panel restarted while it connected it.' };
    queue.registerAppJobExecutor('install', {
      interrupted: 'The Control Panel restarted during the install; install it again.',
      async run(_job, context) {
        context.releaseHold?.(end);
        released.resolve();
        await gate.promise;
        return { state: 'done' };
      },
    });
    const first = queue.enqueueAppJob({ kind: 'install', appId: 'memos', name: 'Memos', origin: 'user', request: { appId: 'memos' } }).job;
    await queue.startAppQueue();
    await released.promise;
    // Written before the platform is free: a System update that restarts the Control Panel now finds it on disk.
    const running = record(jobs, first.id);
    const system = systemTriesLifecycle(journal);
    system?.release();
    gate.resolve();
    assert.equal(running.state, 'running');
    assert.deepEqual(running.ifInterrupted, end);
    assert.ok(system, 'the platform is free while the job goes on');
    assert.equal((await queue.waitForAppJob(first.id)).state, 'done');
    assert.equal(record(jobs, first.id).ifInterrupted, undefined, 'an ended job keeps no restart end');

    // The restart: the Control Panel stopped while that job was still connecting, and while another job held the
    // platform (no end of its own), and one more whose end is not one the queue knows.
    const writeRunning = (id: string, seq: number, extra: Record<string, unknown>) => writeFileSync(path.join(jobs, `${id}.json`),
      `${JSON.stringify({ ...running, id, seq: (running.seq as number) + seq, state: 'running', ...extra })}\n`, { mode: 0o600 });
    writeRunning(first.id, 0, {});
    writeRunning('job-memos-0000000b', 1, { ifInterrupted: undefined });
    writeRunning('job-memos-0000000c', 2, { ifInterrupted: { state: 'cancelled', message: 'x' } });
    writeRunning('job-memos-0000000d', 3, { ifInterrupted: { ...end, operationId: 'op-1' } });
    queue.resetAppQueueForTests();
    queue.configureAppQueue({
      directory: jobs, hold: () => admission.holdPlatformLifecycle(journal), backupRunning: () => false,
      outside: admission.outsideOperation, retryMs: 20,
    });
    queue.registerAppJobExecutor('install', {
      interrupted: 'The Control Panel restarted during the install; install it again.',
      async run() { throw new Error('a running job never runs again'); },
    });
    await queue.startAppQueue();
    const [connecting, plain, unknown, updated] = await Promise.all([first.id, 'job-memos-0000000b', 'job-memos-0000000c', 'job-memos-0000000d'].map((id) => queue.waitForAppJob(id)));
    assert.equal(connecting.state, 'done');
    assert.deepEqual(connecting.result, { success: true, message: end.message });
    assert.deepEqual(updated.result, { success: true, message: end.message, operationId: 'op-1' }, 'an update\'s follower knows it as its own');
    assert.equal(plain.state, 'failed');
    assert.equal(plain.result?.errorCode, 'interrupted');
    assert.match(plain.reason ?? '', /install it again/);
    assert.equal(unknown.state, 'failed', 'an end the queue does not know is the executor\'s');
    assert.match(unknown.reason ?? '', /install it again/);
  }));

test('a System update that waits between two jobs gets the lifecycle before the second starts', () =>
  world(async ({ journal, ran }) => {
    const first = deferred();
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted',
      async run(job) {
        ran.push(job.appId);
        if (job.appId === 'immich') await first.promise;
        return { state: 'done' };
      },
    });
    await queue.startAppQueue();
    queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: {} });
    const second = queue.enqueueAppJob({ kind: 'update', appId: 'jellyfin', name: 'Jellyfin', origin: 'user', request: {} }).job;
    await until(() => ran.includes('immich'), 'the first job runs');
    // The System writer closes the gate and waits for the lifecycle the running job holds.
    const gate = systemTakesGate(journal);
    assert.equal(systemTriesLifecycle(journal), null);
    first.resolve();
    let lifecycle: AppUpdateExecutorLock | null = null;
    await until(() => (lifecycle = systemTriesLifecycle(journal)) !== null, 'the System writer gets the lifecycle');
    assert.deepEqual(ran, ['immich'], 'the second job did not start before the System writer');
    await until(() => queue.getAppJob(second.id)?.blockedBy === 'system', 'the waiting job says why');
    assert.equal(queue.getAppJob(second.id)?.state, 'waiting');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(ran, ['immich'], 'nothing starts while the System update holds the platform');
    lifecycle!.release();
    gate.release();
    assert.equal((await queue.waitForAppJob(second.id)).state, 'done');
    assert.deepEqual(ran, ['immich', 'jellyfin']);
  }));

test('the runner waits while a backup or a restore runs', () =>
  world(async ({ backup, ran }) => {
    queue.registerAppJobExecutor('install', {
      interrupted: 'interrupted',
      async run(job) { ran.push(job.appId); return { state: 'done' }; },
    });
    backup.running = true;
    await queue.startAppQueue();
    const job = queue.enqueueAppJob({ kind: 'install', appId: 'immich', name: 'Immich', origin: 'user', request: {} }).job;
    await until(() => queue.getAppJob(job.id)?.blockedBy === 'backup', 'the job waits for the backup');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(ran, []);
    backup.running = false;
    assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
    assert.deepEqual(ran, ['immich']);
  }));

test('no job starts while the box\'s address changes (it would read the old names); the box\'s own jobs are busy', () =>
  world(async ({ journal, ran }) => {
    const address = { changing: true };
    queue.configureAppQueue({ addressChanging: () => address.changing });
    queue.registerAppJobExecutor('install', {
      interrupted: 'interrupted',
      async run(job) { ran.push(job.appId); return { state: 'done' }; },
    });
    await queue.startAppQueue();
    const job = queue.enqueueAppJob({ kind: 'install', appId: 'immich', name: 'Immich', origin: 'user', request: {} }).job;
    await until(() => queue.getAppJob(job.id)?.blockedBy === 'address', 'the job waits for the address change');
    assert.equal(queue.appQueueBlockedBy(), 'address');
    assert.throws(() => queue.enqueueAppJob({ kind: 'install', appId: 'wiki', name: 'Wiki', origin: 'background', request: {} }), /busy/);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(ran, []);
    address.changing = false;
    assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
    // A change that starts while the runner takes the platform for the next job: the job lets go and waits it out.
    let takes = 0;
    queue.configureAppQueue({
      hold: async () => {
        const hold = await admission.holdPlatformLifecycle(journal);
        if (++takes === 1) address.changing = true;
        return hold;
      },
    });
    const next = queue.enqueueAppJob({ kind: 'install', appId: 'notes', name: 'Notes', origin: 'user', request: {} }).job;
    await until(() => queue.getAppJob(next.id)?.blockedBy === 'address', 'the next job waits for the change');
    assert.equal(queue.getAppJob(next.id)?.state, 'waiting');
    address.changing = false;
    assert.equal((await queue.waitForAppJob(next.id)).state, 'done');
    assert.deepEqual(ran, ['immich', 'notes']);
  }));

test('a listener hears queued, started, progress and the end; stopping it does not cancel the job', () =>
  world(async () => {
    const release = deferred();
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted',
      async run(_job, context) {
        context.emit({ stage: 'rebuilding' }, { message: 'Stopping', stage: 'stopping', progress: 20 });
        await release.promise;
        return { state: 'done', result: { success: true, message: 'ok' } };
      },
    });
    const job = queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: {} }).job;
    const heard: string[] = [];
    const stop = queue.subscribeAppJob(job.id, (event) => heard.push(event.type));
    await queue.startAppQueue();
    await until(() => heard.includes('progress'), 'progress arrives');
    stop();
    release.resolve();
    assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
    assert.deepEqual(heard, ['queued', 'started', 'progress']);
    const late: string[] = [];
    queue.subscribeAppJob(job.id, (event) => late.push(event.type));
    assert.deepEqual(late, ['ended'], 'a late listener hears how it ended');
  }));

test('a Control Panel restart that only tries the locks (once a second on a box) gets in between two jobs', () =>
  world(async ({ journal, ran }) => {
    // Spine's restarter: the gate and the lifecycle exclusive, both without waiting, every `poll` ms; the runner
    // leaves the platform free for `gapMs` after each job, longer than one poll.
    queue.configureAppQueue({ gapMs: 150 });
    let restartedAfter: string[] | null = null;
    queue.registerAppJobExecutor('install', {
      interrupted: 'interrupted',
      async run(job) {
        ran.push(job.appId);
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { state: 'done' };
      },
    });
    await queue.startAppQueue();
    for (const appId of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) {
      queue.enqueueAppJob({ kind: 'install', appId, name: appId, origin: 'user', request: {} });
    }
    await until(() => ran.length === 1, 'the first job runs');
    for (let tries = 0; tries < 200 && !restartedAfter; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      let gate: AppUpdateExecutorLock | null = null;
      try { gate = systemTakesGate(journal); } catch { continue; }
      const lifecycle = systemTriesLifecycle(journal);
      if (lifecycle) {
        restartedAfter = [...ran];
        lifecycle.release();
      }
      gate.release();
    }
    assert.ok(restartedAfter, 'the restart got the platform');
    assert.ok(restartedAfter!.length < 6, `it got in before the last job (after ${restartedAfter!.join(', ')})`);
    await until(() => ran.length === 6, 'the rest run after it');
  }));

test('the box\'s own jobs never wait: refused busy with anything ahead, ended busy when the queue pauses', () =>
  world(async ({ backup, ran }) => {
    const gate = deferred();
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted',
      async run(job) {
        ran.push(job.appId);
        if (job.appId === 'immich') await gate.promise;
        return { state: 'done' };
      },
    });
    await queue.startAppQueue();
    queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: {} });
    await until(() => ran.includes('immich'), 'the owner\'s update runs');
    assert.throws(() => queue.enqueueAppJob({ kind: 'update', appId: 'notes', name: 'Notes', origin: 'background', request: {} }),
      (error: Error & { code?: string }) => error.name === 'AppLifecycleBusyError' && error.code === 'operation_in_progress');
    gate.resolve();
    await queue.appQueueIdle();
    // Nothing ahead: queued and run at once.
    const night = queue.enqueueAppJob({ kind: 'update', appId: 'notes', name: 'Notes', origin: 'background', request: {} }).job;
    assert.equal((await queue.waitForAppJob(night.id)).state, 'done');
    // A backup starts after it was queued: it does not wait the backup out.
    backup.running = true;
    queue.registerAppJobExecutor('update', { interrupted: 'interrupted', async run(job) { ran.push(job.appId); return { state: 'done' }; } });
    assert.throws(() => queue.enqueueAppJob({ kind: 'update', appId: 'wiki', name: 'Wiki', origin: 'background', request: {} }), /busy/);
    const owner = queue.enqueueAppJob({ kind: 'update', appId: 'wiki', name: 'Wiki', origin: 'user', request: {} }).job;
    await until(() => queue.appQueueBlockedBy() === 'backup', 'the queue waits for the backup');
    backup.running = false;
    assert.equal((await queue.waitForAppJob(owner.id)).state, 'done', 'the owner\'s job waits the backup out');
    await queue.appQueueIdle();
    assert.equal(queue.appQueueBlockedBy(), null, 'an empty lane is not marked as paused');
    assert.deepEqual(ran, ['immich', 'notes', 'wiki']);
  }));

test('two background updates in a row: the next one waits behind one that is finished and only waits for its app', () =>
  world(async ({ ran }) => {
    const answers = deferred();
    const finished = deferred();
    const release = deferred();
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted',
      async run(job, context) {
        ran.push(job.appId);
        if (job.appId === 'immich') {
          await release.promise;
          context.releaseHold?.({ state: 'done', message: 'Update complete' });
          finished.resolve();
          await answers.promise;
        }
        return { state: 'done' };
      },
    });
    await queue.startAppQueue();
    const update = (appId: string) => queue.enqueueAppJob({ kind: 'update', appId, name: appId, origin: 'background', request: {} }).job;
    try {
      const first = update('immich');
      await until(() => ran.includes('immich'), 'the first update runs');
      assert.throws(() => update('notes'), /busy/, 'an update that still works is ahead');
      release.resolve();
      await finished.promise;
      const second = update('notes');
      assert.equal(second.state, 'waiting');
      assert.deepEqual(ran, ['immich'], 'one job at a time still');
      assert.throws(() => update('wiki'), /busy/, 'a waiting job is ahead');
      answers.resolve();
      assert.equal((await queue.waitForAppJob(first.id)).state, 'done');
      assert.equal((await queue.waitForAppJob(second.id)).state, 'done');
      assert.deepEqual(ran, ['immich', 'notes']);
    } finally {
      release.resolve();
      answers.resolve();
    }
  }));

test('the gap also follows a job asked for only after the last one ended (the night\'s updates, one by one)', () =>
  world(async ({ ran }) => {
    queue.configureAppQueue({ gapMs: 150 });
    const started: number[] = [];
    const ended: number[] = [];
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted',
      async run(job) {
        started.push(Date.now());
        ran.push(job.appId);
        await new Promise((resolve) => setTimeout(resolve, 20));
        ended.push(Date.now());
        return { state: 'done' };
      },
    });
    await queue.startAppQueue();
    // As the night's updater does: the next app only once the last one's job has ended.
    for (const appId of ['notes', 'wiki', 'search']) {
      const { job } = queue.enqueueAppJob({ kind: 'update', appId, name: appId, origin: 'background', request: {} });
      assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
    }
    assert.deepEqual(ran, ['notes', 'wiki', 'search']);
    for (let index = 1; index < started.length; index++) {
      assert.ok(started[index] - ended[index - 1] >= 140, `job ${index + 1} started ${started[index] - ended[index - 1]} ms after the last ended`);
    }
  }));

test('a start, stop or removal holds the app\'s waiting jobs while it runs: cancelled when it worked, on in their place when not', () =>
  world(async ({ ran }) => {
    const first = deferred();
    queue.registerAppJobExecutor('install', {
      interrupted: 'interrupted',
      async run(job) { ran.push(job.appId); if (job.appId === 'first') await first.promise; return { state: 'done' }; },
    });
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted', async run(job) { ran.push(`update ${job.appId}`); return { state: 'done' }; },
    });
    queue.registerAppJobExecutor('bundle', {
      interrupted: 'interrupted', async run(job) { ran.push(`bundle ${job.appId}`); return { state: 'done' }; },
    });
    await queue.startAppQueue();
    queue.enqueueAppJob({ kind: 'install', appId: 'first', name: 'First', origin: 'user', request: {} });
    await until(() => ran.includes('first'), 'the first job runs');
    const update = queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: {} }).job;
    const bundle = queue.enqueueAppJob({ kind: 'bundle', appId: 'media', apps: ['immich', 'jellyfin'], name: 'Media', origin: 'user', request: {} }).job;
    const other = queue.enqueueAppJob({ kind: 'install', appId: 'notes', name: 'Notes', origin: 'user', request: {} }).job;

    // A stop of Immich (its own jobs only): the first job ends meanwhile; Immich's update does not start, the rest go.
    const stop = queue.holdAppJobs('immich', { bundles: false });
    first.resolve();
    assert.equal((await queue.waitForAppJob(bundle.id)).state, 'done');
    assert.equal((await queue.waitForAppJob(other.id)).state, 'done');
    assert.equal(queue.getAppJob(update.id)?.state, 'waiting', 'held while the stop runs');
    assert.deepEqual(ran, ['first', 'bundle media', 'notes']);
    // The stop failed: the update carries on.
    stop.release();
    assert.equal((await queue.waitForAppJob(update.id)).state, 'done');

    // A removal (bundles too) that worked: what waited for the app is cancelled, never started.
    const blocker = deferred();
    queue.registerAppJobExecutor('install', {
      interrupted: 'interrupted',
      async run(job) { ran.push(job.appId); if (job.appId === 'wiki') await blocker.promise; return { state: 'done' }; },
    });
    queue.enqueueAppJob({ kind: 'install', appId: 'wiki', name: 'Wiki', origin: 'user', request: {} });
    await until(() => ran.includes('wiki'), 'a job runs');
    const again = queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: {} }).job;
    const bundleAgain = queue.enqueueAppJob({ kind: 'bundle', appId: 'media', apps: ['immich', 'jellyfin'], name: 'Media', origin: 'user', request: {} }).job;
    const removal = queue.holdAppJobs('immich');
    blocker.resolve();
    await queue.appQueueIdle();
    assert.equal(queue.getAppJob(again.id)?.state, 'waiting');
    assert.equal(queue.getAppJob(bundleAgain.id)?.state, 'waiting');
    assert.deepEqual(removal.cancel('Cancelled: the app was removed before its turn').map((job) => job.id).sort(), [again.id, bundleAgain.id].sort());
    removal.release();
    assert.deepEqual(removal.cancel('again'), [], 'once only');
    await queue.appQueueIdle();
    assert.equal(queue.getAppJob(again.id)?.state, 'cancelled');
    assert.equal(ran.filter((entry) => entry === 'update immich').length, 1, 'the cancelled update never ran');
  }));

test('a queue the Control Panel\'s start gave up on refuses new jobs with the reason and ends the waiting ones', () =>
  world(async ({ jobs, ran }) => {
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted',
      async run(job) { ran.push(job.appId); return { state: 'done', result: { success: true, message: 'updated' } }; },
    });
    // Left running by the Control Panel before (an install cut by its stop): it ends interrupted, as at a start.
    const cut = queue.enqueueAppJob({ kind: 'update', appId: 'immich', name: 'Immich', origin: 'user', request: { appId: 'immich' } }).job;
    const cutFile = path.join(jobs, `${cut.id}.json`);
    writeFileSync(cutFile, JSON.stringify({ ...record(jobs, cut.id), state: 'running', startedAt: new Date().toISOString() }), { mode: 0o600 });
    queue.resetAppQueueForTests();
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted',
      async run(job) { ran.push(job.appId); return { state: 'done', result: { success: true, message: 'updated' } }; },
    });
    // Asked for while the Control Panel was starting: written, waiting for a runner that never comes.
    const early = queue.enqueueAppJob({ kind: 'update', appId: 'memos', name: 'Memos', origin: 'user', request: { appId: 'memos' } }).job;
    const waited = queue.waitForAppJob(early.id);
    // Update recovery failed: the start returns before the queue starts.
    queue.stopAppQueue();
    const outcome = await waited;
    assert.equal(outcome.state, 'failed');
    assert.equal(outcome.result?.errorCode, 'queue_stopped');
    assert.equal(outcome.reason, queue.APP_QUEUE_STOPPED_MESSAGE);
    assert.equal(record(jobs, early.id).state, 'failed');
    assert.equal(record(jobs, cut.id).state, 'failed');
    assert.equal(queue.activeAppJob('immich'), null, 'no job of the app reads as running');
    // A new request is refused at once, with the same words, and nothing is written.
    const files = readdirSync(jobs).length;
    assert.throws(
      () => queue.enqueueAppJob({ kind: 'install', appId: 'homebox', name: 'Homebox', origin: 'user', request: { appId: 'homebox' } }),
      (error: unknown) => queue.isAppQueueStopped(error) && (error as { code: string }).code === 'queue_stopped'
        && (error as Error).message === queue.APP_QUEUE_STOPPED_MESSAGE,
    );
    assert.equal(readdirSync(jobs).length, files);
    assert.deepEqual(ran, []);
    // The next start (a restart that recovered) runs jobs again.
    queue.resetAppQueueForTests();
    await queue.startAppQueue();
    const later = queue.enqueueAppJob({ kind: 'update', appId: 'memos', name: 'Memos', origin: 'user', request: { appId: 'memos' } }).job;
    assert.equal((await queue.waitForAppJob(later.id)).state, 'done');
    assert.deepEqual(ran, ['memos']);
  }));

test('a started queue is not stopped by a late stop', () =>
  world(async ({ ran }) => {
    queue.registerAppJobExecutor('update', {
      interrupted: 'interrupted',
      async run(job) { ran.push(job.appId); return { state: 'done', result: { success: true, message: 'updated' } }; },
    });
    await queue.startAppQueue();
    queue.stopAppQueue();
    const job = queue.enqueueAppJob({ kind: 'update', appId: 'memos', name: 'Memos', origin: 'user', request: { appId: 'memos' } }).job;
    assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
  }));

test('a Control Panel restart asked while an install runs comes after it, never under it', () =>
  world(async ({ journal, ran }) => {
    // Spine's restarter (a new address after a boot, a new token in the Control Panel's folder) tries the gate and
    // the lifecycle exclusively every poll; the install holds the lifecycle from its start to its end.
    const installing = deferred();
    let ended = false;
    queue.registerAppJobExecutor('install', {
      interrupted: 'interrupted',
      async run(job) {
        ran.push(job.appId);
        await installing.promise;
        ended = true;
        return { state: 'done' };
      },
    });
    await queue.startAppQueue();
    queue.enqueueAppJob({ kind: 'install', appId: 'memos', name: 'Memos', origin: 'user', request: {} });
    await until(() => ran.length === 1, 'the install runs');
    let restartedWhileInstalling = false;
    let restarted = false;
    const restarter = (async () => {
      for (let tries = 0; tries < 300 && !restarted; tries++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        let gate: AppUpdateExecutorLock | null = null;
        try { gate = systemTakesGate(journal); } catch { continue; }
        const lifecycle = systemTriesLifecycle(journal);
        if (lifecycle) {
          restarted = true;
          restartedWhileInstalling = !ended;
          lifecycle.release();
        }
        gate.release();
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(restarted, false, 'the restart waited while the install ran');
    installing.resolve();
    await restarter;
    assert.equal(restarted, true, 'the restart came once the install had ended');
    assert.equal(restartedWhileInstalling, false);
  }));

test('a job submitted during startup retries runs once after the journal check', () =>
  world(async ({ ran }) => {
    const { startMarket } = await import('../src/lib/market/queue-startup');
    const { PlatformDatabaseUnavailableError } = await import('../src/lib/postgres/platform-transport');
    const sleeps: number[] = [];
    let starts = 0;
    const passed = await startMarket(async () => {
      if (sleeps.length < 2) throw new PlatformDatabaseUnavailableError('starting');
    }, async () => {
      starts++;
      queue.registerAppJobExecutor('install', { interrupted: 'interrupted', async run(job) {
        ran.push(job.appId);
        return { state: 'done', result: { success: true, message: 'installed' } };
      } });
      await queue.startAppQueue();
    }, {
      ready: async () => null, now: () => 0, stop: () => assert.fail(), report: async () => {},
      sleep: async ms => {
        if (!sleeps.length) queue.enqueueAppJob({ appId: 'demo', name: 'Demo', kind: 'install', origin: 'user', request: {} });
        sleeps.push(ms);
        assert.deepEqual(ran, []);
      },
    });
    assert.ok(passed);
    await queue.appQueueIdle();
    assert.equal(starts, 1);
    assert.deepEqual(ran, ['demo']);
    assert.deepEqual(sleeps, [5000, 10000]);
  }));
