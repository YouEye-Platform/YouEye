/**
 * The app queue (control-panel/src/lib/market/app-queue.ts) and an address change left on disk. The queue starts with
 * the Control Panel, before the box settles a change a power cut or a crash stopped (lib/reconfigure/recovery.ts waits
 * for the box to finish starting first). A job started then reads the address as the change left it, and an install
 * would finish on a name the box then puts back. The queue waits while the change's journal says it is unfinished.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = mkdtempSync(path.join(tmpdir(), 'youeye-queue-journal-'));
const journalFile = path.join(root, 'server-url-change.json');
// Before the modules load: the journal's place is read once.
process.env.YOUEYE_RECONFIGURE_JOURNAL = journalFile;
let queue: typeof import('../../../control-panel/src/lib/market/app-queue');
test.before(async () => { queue = await import('../../../control-panel/src/lib/market/app-queue'); });

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const SUBDOMAINS = { identity: 'id', control: 'control', ui: 'ui' };
function journal(fields: Record<string, unknown>) {
  writeFileSync(journalFile, JSON.stringify({
    oldDomain: 'a.test', oldSubdomains: SUBDOMAINS, newDomain: 'b.test', newSubdomains: SUBDOMAINS,
    oldIdentityOrigin: 'https://id.a.test', phase: 'applying', processStartedAt: 1, ...fields,
  }));
}

/** A queue on a fresh state folder; its install records the box's domain at its start (install-jobs.ts reads it so). */
async function world(settings: { domain: string }, work: (installedOn: string[]) => Promise<void>): Promise<void> {
  const jobs = mkdtempSync(path.join(root, 'jobs-'));
  queue.resetAppQueueForTests();
  // The address-change check is the queue's own: not replaced here.
  queue.configureAppQueue({
    directory: jobs,
    hold: async () => ({ run: async (work) => work(), release: () => undefined }),
    backupRunning: () => false,
    outside: (work) => work(),
    retryMs: 20,
  });
  const installedOn: string[] = [];
  queue.registerAppJobExecutor('install', {
    interrupted: 'interrupted',
    async run() { installedOn.push(settings.domain); return { state: 'done' }; },
  });
  try { await work(installedOn); }
  finally {
    await queue.appQueueIdle();
    queue.resetAppQueueForTests();
    rmSync(journalFile, { force: true });
  }
}

test.after(() => rmSync(root, { recursive: true, force: true }));

test('0.11 range review: a waiting install does not start while a change stopped at its first stage is on disk', () => {
  // The change from a.test to b.test stopped after the settings moved (stage identity): the box puts a.test back.
  const settings = { domain: 'b.test' };
  journal({ stage: 'identity' });
  return world(settings, async (installedOn) => {
    // Asked for while the change ran (it waited), then the Control Panel stopped.
    const job = queue.enqueueAppJob({ kind: 'install', appId: 'notes', name: 'Notes', origin: 'user', request: {} }).job;
    await queue.startAppQueue();
    await until(() => queue.getAppJob(job.id)?.blockedBy === 'address', 'the install waits for the unfinished change');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(installedOn, [], 'nothing installed on the name being put back');
    assert.equal(queue.getAppJob(job.id)?.state, 'waiting');
    // The box's own jobs are not queued meanwhile: they ask again later.
    assert.throws(() => queue.enqueueAppJob({ kind: 'install', appId: 'wiki', name: 'Wiki', origin: 'background', request: {} }), /busy/);
    // Recovery puts a.test back and removes the journal: the install goes, on a.test.
    settings.domain = 'a.test';
    rmSync(journalFile);
    assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
    assert.deepEqual(installedOn, ['a.test']);
  });
});

test('0.11 range review: a change past its first stage holds the queue until it is finished; a finished or unreadable journal does not', async () => {
  // Stage apps: the box runs the same change again to b.test; nothing starts before it ends.
  const settings = { domain: 'b.test' };
  journal({ stage: 'apps' });
  await world(settings, async (installedOn) => {
    await queue.startAppQueue();
    const job = queue.enqueueAppJob({ kind: 'install', appId: 'notes', name: 'Notes', origin: 'user', request: {} }).job;
    await until(() => queue.getAppJob(job.id)?.blockedBy === 'address', 'the install waits for the unfinished change');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(installedOn, []);
    rmSync(journalFile);
    assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
    assert.deepEqual(installedOn, ['b.test']);
  });
  // A change that finished and waits for its Control Panel restart: every name moved already.
  journal({ stage: 'apps', phase: 'restart-scheduled', scheduledAt: Date.now(), processStartedAt: 2 });
  await world(settings, async (installedOn) => {
    await queue.startAppQueue();
    const job = queue.enqueueAppJob({ kind: 'install', appId: 'notes', name: 'Notes', origin: 'user', request: {} }).job;
    assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
    assert.deepEqual(installedOn, ['b.test']);
  });
  // A journal that cannot be read: nothing would ever settle it, so it does not hold the queue for ever.
  writeFileSync(journalFile, '{not json');
  await world(settings, async (installedOn) => {
    await queue.startAppQueue();
    const job = queue.enqueueAppJob({ kind: 'install', appId: 'notes', name: 'Notes', origin: 'user', request: {} }).job;
    assert.equal((await queue.waitForAppJob(job.id)).state, 'done');
    assert.deepEqual(installedOn, ['b.test']);
  });
});
