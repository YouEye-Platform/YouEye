/**
 * Installs through the app queue: the real install route and install jobs (`install-jobs.ts`), the real update
 * endpoint and the real queue, with the engine and the updater replaced. Three installs asked at once are all
 * accepted and run one after another; an install and an update never run at the same time; the values the owner typed
 * stay only in the 0600 job file and go with it.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as queue from '../src/lib/market/app-queue';
import * as inputRules from '../src/lib/market/app-format/inputs';
import * as installAISettings from '../src/lib/market/install-ai-settings';
import { ManagedAIRefusalError } from '../src/lib/market/managed-ai-refusal';
import { freeLifecycle } from './fixtures/free-lifecycle';
import { load } from './fixtures/market-world';

interface World {
  ran: string[];
  running: number;
  overlap: boolean;
  jobsDir: string;
  install: (body: Record<string, unknown>) => Promise<Response>;
  update: (appId: string) => Promise<Response>;
  /** An update asked for without a stream (the GPU switch): its result, or what it threw. */
  runQueued: (appId: string) => Promise<unknown>;
  /** What the job file held while its install ran. */
  seenWhileRunning: string[];
  /** The box as the job finds it at its turn: the administrator (an Error: it can't be said) and the address. */
  box: { admin: string | null | Error; domain: string };
  /** How many times the platform hold is refused next (a System update or a Control Panel restart goes first). */
  holdRefusals: { count: number };
  /** Pi-hole after a boot: the install's wait for it ends when this resolves; `slow`: it did not answer at first. */
  pihole: { answered: Promise<void>; answer: () => void; slow?: boolean; waits?: number };
  /** The address each install ran with. */
  domains: string[];
  /** Who asks: the CLI, or a person signed in to the dashboard (their YouEye AI settings). */
  asker: 'cli' | 'session';
  /** Whether YouEye AI has a model for the installing person now, and whether it answers at all. */
  ai: { model: boolean; hang?: boolean };
}

async function world(work: (world: World) => Promise<void>) {
  const jobsDir = path.join(mkdtempSync(path.join(tmpdir(), 'youeye-install-queue-')), 'app-queue');
  queue.resetAppQueueForTests();
  const holdRefusals = { count: 0 };
  queue.configureAppQueue({ directory: jobsDir, backupRunning: () => false, outside: (fn) => fn(), retryMs: 10,
    hold: async () => {
      if (holdRefusals.count > 0) { holdRefusals.count--; throw new Error('busy: a Control Panel restart is waiting'); }
      return freeLifecycle.holdPlatformLifecycle();
    } });
  const state: World = { ran: [], running: 0, overlap: false, jobsDir, seenWhileRunning: [], domains: [], holdRefusals,
    box: { admin: '20000000-0000-4000-8000-000000000001', domain: 'box.example.test' }, asker: 'cli', ai: { model: true },
    pihole: (() => { let answer!: () => void; const answered = new Promise<void>((done) => { answer = done; }); answer(); return { answered, answer }; })(),
    install: async () => new Response(), update: async () => new Response(), runQueued: async () => null };
  const work_ = async (what: string) => {
    if (state.running) state.overlap = true;
    state.running++;
    state.ran.push(what);
    for (const file of readdirSync(jobsDir)) state.seenWhileRunning.push(readFileSync(path.join(jobsDir, file), 'utf8'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    state.running--;
  };
  const session = async () => ({ session: { username: 'owner', isAdmin: true, authMethod: state.asker } });
  // SiYuan uses YouEye AI (AI Settings): on by default for a signed-in person.
  const manifest = (id: string) => ({ metadata: { id, name: id.toUpperCase(), defaultSubdomain: id },
    capabilities: id === 'siyuan' ? { ai_api: true } : {},
    inputs: id === 'vault' ? [{ name: 'api_key', label: 'API key', secret: true, required: true }] : [] });
  const jobs = load('src/lib/market/install-jobs.ts', {
    '@/lib/market/app-queue': queue,
    '@/lib/market/catalog': {
      isMarketAppUnavailable: () => false, fetchBundle: async () => null,
      resolveCatalogApp: async (appId: string) => ({ manifest: manifest(appId),
        source: { id: 'official', name: 'Official', url: '' },
        reference: { path: `apps/${appId}/youeye-app.yaml`, repo: 'https://market.example.test/', branch: '', digest: 'd' } }),
    },
    '@/lib/market/source': { directAppRefusal: () => null, isMarketSourceConsentError: () => false, OFFICIAL_MARKET_SOURCE_ID: 'official' },
    '@/lib/market/engine': { installApp: async (m: { metadata: { id: string } }, config: { domain: string }) => {
      state.domains.push(config.domain);
      return work_(`install ${m.metadata.id}`);
    }, connectInstalledApp: async () => {},
    assertManagedAISelectable: async (m: { capabilities: { ai_api?: boolean } }, ai: { enabled: boolean }) => {
      if (state.ai.hang) await new Promise(() => {});
      if (m.capabilities.ai_api && ai.enabled && !state.ai.model) throw new ManagedAIRefusalError('ai-no-model');
    } },
    '@/lib/market/reconciler': { waitForInterruptedInstallCleanup: async () => {} },
    '@/lib/apps/pihole-ready': { waitForPiholeWeb: async (_io?: unknown, _waitMs?: number, onWaiting?: () => void) => {
      state.pihole.waits = (state.pihole.waits ?? 0) + 1;
      if (state.pihole.slow) onWaiting?.();
      await state.pihole.answered;
    } },
    '@/lib/market/install-tracker': {
      startTracking: () => new AbortController(), trackEvent() {}, finishTracking() {}, logOperationFailure() {},
      sanitiseInstallEvent: (event: unknown) => event, sensitivitySafeInstallError: () => 'failed', cancelInstall: () => false,
      installErrorCode: () => undefined,
    },
    '@/lib/market/update-admission': freeLifecycle,
    '@/lib/health/notification-bridge': { sendNotificationToUI: async () => {} },
    '@/lib/events/emitter': { emitEvent() {} },
    '@/lib/settings': { settingsService: { getRaw: async () => ({ domain: state.box.domain }) } },
    '@/lib/health/issues': { hasOpenCriticalIssue: async () => null, INSTALL_GATE_IGNORED_ISSUES: [] },
    '@/lib/admission/management': { admissionAdministrator: async () => {
      if (state.box.admin instanceof Error) throw state.box.admin;
      return state.box.admin;
    } },
    '@/lib/identity/store': { getUserByUsername: async (username: string) => ({ id: '20000000-0000-4000-8000-000000000001', username }) },
    '@/lib/market/install-ai-settings': installAISettings,
    '@/lib/market/direct-apps': { getDirectMarketApp: async () => null },
    '@/lib/market/installed-apps': { updateInstalledAppSource: async () => {} },
    '@/lib/market/bundle-installer': {},
  });
  jobs.INSTALL_AI_CHECK.waitMs = 100;
  jobs.registerInstallJobs();
  const route = load('src/app/api/market/install/route.ts', {
    'next/server': {},
    '@/lib/market/install-jobs': jobs,
    '@/lib/market/app-queue': queue,
    '@/lib/market/install-tracker': { logOperationFailure() {} },
    '@/lib/identity/unavailable': { identityUnavailableResponse: () => null },
    '@/lib/http/lifecycle-busy': { queueStoppedResponse: (error: unknown) => queue.isAppQueueStopped(error)
      ? Response.json({ error: error.message, code: error.code }, { status: 503 }) : null },
    '@/lib/auth/rbac': { requireAdmin: session },
    '@/lib/auth/session': { verifyCSRFToken: async () => true },
  });
  const http = load('src/lib/market/update-http.ts', {
    'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
    '@/lib/auth/rbac': { requireAdmin: session },
    '@/lib/auth/session': { verifyCSRFToken: async () => true },
    '@/lib/market/installed-apps': { getInstalledApp: async () => ({}) },
    '@/lib/market/updater': { updateMarketApp: async (config: { appId: string }) => { await work_(`update ${config.appId}`); return { success: true }; } },
    '@/lib/market/update-operations': { getAppUpdateOperation: () => null },
    '@/lib/market/update-admission': freeLifecycle,
    '@/lib/market/install-tracker': { logOperationFailure() {} },
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: () => false },
    '@/lib/market/app-format/inputs': inputRules,
    '@/lib/version': { displayRelease: (value: string) => value },
    '@/lib/market/app-queue': queue,
  });
  http.registerUpdateJobs();
  state.runQueued = (appId) => http.runQueuedUpdate({ appId }, 'user');
  await queue.startAppQueue();
  state.install = (body) => route.POST(new Request('https://cp.example.test/api/market/install', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf' }, body: JSON.stringify(body),
  }));
  state.update = (appId) => http.handleMarketUpdate(new Request('https://cp.example.test/api/market/update', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf' }, body: JSON.stringify({ appId }),
  }));
  try { await work(state); } finally {
    await queue.appQueueIdle();
    queue.resetAppQueueForTests();
  }
}

test('three installs asked at once are all accepted and run one after another', () => world(async (w) => {
  const responses = await Promise.all(['notes', 'wiki', 'vault'].map((appId) =>
    w.install({ appId, ...(appId === 'vault' ? { inputs: { api_key: 'typed-secret-value' } } : {}) })));
  assert.deepEqual(responses.map((response) => response.status), [200, 200, 200]);
  for (const response of responses) assert.match(response.headers.get('X-App-Job') ?? '', /^job-[a-z0-9]{1,16}-[a-f0-9]{8}$/);
  const texts = await Promise.all(responses.map((response) => response.text()));
  assert.deepEqual(w.ran, ['install notes', 'install wiki', 'install vault']);
  assert.equal(w.overlap, false, 'never two at once');
  assert.match(texts[2], /"status":"queued","message":"Waiting, after WIKI"/);
  assert.match(texts[1], /"position":1/);
  for (const text of texts) assert.doesNotMatch(text, /typed-secret-value|"status":"error"/);
  // The value the owner typed was in the private job file while it waited, and is gone with the job.
  assert.ok(w.seenWhileRunning.some((file) => file.includes('typed-secret-value')));
  for (const file of readdirSync(w.jobsDir)) assert.doesNotMatch(readFileSync(path.join(w.jobsDir, file), 'utf8'), /typed-secret-value/);
}));

test('a second install of an app already waiting is refused; a refused install queues nothing', () => world(async (w) => {
  const first = await w.install({ appId: 'notes' });
  const second = await w.install({ appId: 'notes' });
  assert.equal(second.status, 409);
  assert.equal((await second.json()).code, 'install-queued');
  await first.text();
  assert.equal((await w.install({ appId: 'Not An App' })).status, 400);
  assert.deepEqual(w.ran, ['install notes']);
}));

test('an install and an update run one after the other, in the order they came', () => world(async (w) => {
  const install = await w.install({ appId: 'notes' });
  const update = await w.update('immich');
  const install2 = await w.install({ appId: 'wiki' });
  const texts = await Promise.all([install.text(), update.text(), install2.text()]);
  assert.deepEqual(w.ran, ['install notes', 'update immich', 'install wiki']);
  assert.equal(w.overlap, false);
  assert.match(texts[1], /"stage":"queued","message":"Waiting, after NOTES"/);
  assert.match(texts[1], /"stage":"completed"/);
}));

test('two installs of one app asked at the same moment with different choices: one is queued, the other refused', () => world(async (w) => {
  const [a, b] = await Promise.all([w.install({ appId: 'notes', subdomain: 'notes-a' }), w.install({ appId: 'notes', subdomain: 'notes-b' })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  await Promise.all([a.text(), b.text()]);
  assert.deepEqual(w.ran, ['install notes'], 'the app is installed once');
}));

test('at its turn an install reads the box again: the address now, and whether its asker is still the administrator', () => world(async (w) => {
  // Each case: an install that runs first, then one that waits while the box changes.
  const waitedThrough = async (change: () => void, appId: string) => {
    const ahead = w.install({ appId: `${appId}-ahead` });
    const waiting = w.install({ appId });
    const [first, second] = await Promise.all([ahead, waiting]);
    change();
    const [, text] = await Promise.all([first.text(), second.text()]);
    return text;
  };
  const moved = await waitedThrough(() => { w.box.domain = 'new.example.test'; }, 'moved');
  assert.doesNotMatch(moved, /"status":"error"/);
  assert.equal(w.domains.at(-1), 'new.example.test', 'the address of the box now, not the one when it was asked');

  const noAddress = await waitedThrough(() => { w.box.domain = ''; }, 'nowhere');
  assert.match(noAddress, /address is not configured; nothing was installed/);
  w.box.domain = 'box.example.test';

  const lost = await waitedThrough(() => { w.box.admin = '30000000-0000-4000-8000-000000000002'; }, 'lost');
  assert.match(lost, /no longer an active administrator; nothing was installed/);
  w.box.admin = '20000000-0000-4000-8000-000000000001';

  const unknown = await waitedThrough(() => { w.box.admin = new Error('identity store down'); }, 'unknown');
  assert.match(unknown, /could not be checked; nothing was installed/);

  assert.ok(!w.ran.some((what) => /install (nowhere|lost|unknown)$/.test(what)), w.ran.join(', '));
  assert.ok(w.ran.includes('install moved'));
}));

test('while the queue is stopped (the start gave up) an install and an update are refused at once with the reason, not left waiting', () => world(async (w) => {
  // The Control Panel's start returned before the queue started (update recovery failed): nothing would run a job.
  queue.resetAppQueueForTests();
  queue.stopAppQueue();
  const install = await w.install({ appId: 'notes' });
  assert.equal(install.status, 503);
  assert.deepEqual(await install.json(), { error: queue.APP_QUEUE_STOPPED_MESSAGE, code: 'queue_stopped' });
  const update = await w.update('memos');
  assert.equal(update.status, 503);
  assert.deepEqual(await update.json(), { error: queue.APP_QUEUE_STOPPED_MESSAGE, code: 'queue_stopped' });
  assert.deepEqual(readdirSync(w.jobsDir), [], 'nothing queued');
  assert.deepEqual(w.ran, []);
}));

test('an update asked for while the Control Panel starts, then the start gives up: its caller hears why, not busy', () => world(async (w) => {
  queue.resetAppQueueForTests();
  const asked = w.runQueued('immich');
  await new Promise((resolve) => setTimeout(resolve, 20));
  queue.stopAppQueue();
  await assert.rejects(asked, (error: unknown) => queue.isAppQueueStopped(error) && (error as Error).message === queue.APP_QUEUE_STOPPED_MESSAGE);
  assert.deepEqual(w.ran, []);
}));

test('an install asked right after a boot waits for Pi-hole, which holds its DNS records, and then runs', () => world(async (w) => {
  let answer!: () => void;
  w.pihole = { answered: new Promise<void>((done) => { answer = done; }), answer: () => answer(), slow: true };
  const response = w.install({ appId: 'notes' });
  // The update is asked for once the install is in the queue (the install's own checks come first).
  for (let i = 0; i < 100 && !queue.listAppJobs().length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  const update = w.update('vikunja');
  await new Promise((resolve) => setTimeout(resolve, 150));
  try {
    assert.deepEqual(w.ran, [], 'the install did not start before Pi-hole answered');
    // The queue says why the install waits, and the update behind it waits after it.
    const [first, second] = queue.listAppJobs();
    assert.equal(first.blockedBy, 'starting');
    assert.equal(second.after?.appId, 'notes');
    assert.equal(queue.appQueueBlockedBy(), 'starting');
  } finally {
    w.pihole.answer();
  }
  const text = await (await response).text();
  await (await update).text();
  assert.deepEqual(w.ran, ['install notes', 'update vikunja']);
  assert.doesNotMatch(text, /"status":"error"/);
  assert.match(text, /"message":"Waiting: the box is still starting \(Pi-hole does not answer yet\)"[^}]*"blockedBy":"starting"/);
  assert.equal(queue.appQueueBlockedBy(), null);
  assert.equal(w.pihole.waits, 1, 'the update does not wait for Pi-hole');
}));

test('an install whose platform hold is refused after its Pi-hole wait does not wait for Pi-hole again', () => world(async (w) => {
  let answer!: () => void;
  w.pihole = { answered: new Promise<void>((done) => { answer = done; }), answer: () => answer(), slow: true };
  w.holdRefusals.count = 3;
  const response = w.install({ appId: 'notes' });
  for (let i = 0; i < 100 && !queue.listAppJobs().length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  w.pihole.answer();
  await (await response).text();
  assert.deepEqual(w.ran, ['install notes']);
  assert.equal(w.holdRefusals.count, 0, 'the hold was refused three times');
  assert.equal(w.pihole.waits, 1, 'one wait for Pi-hole, not one per turn');
}));

test('an install cancelled while it waits for Pi-hole leaves no "still starting" behind', () => world(async (w) => {
  let answer!: () => void;
  w.pihole = { answered: new Promise<void>((done) => { answer = done; }), answer: () => answer(), slow: true };
  const response = w.install({ appId: 'notes' });
  for (let i = 0; i < 100 && !queue.listAppJobs().length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 50));
  try {
    assert.equal(queue.appQueueBlockedBy(), 'starting');
    const [job] = queue.listAppJobs();
    queue.cancelAppJob(job.id);
    await (await response).text();
    // At once, though the wait itself ends only when Pi-hole answers (at most 3 minutes).
    assert.equal(queue.appQueueBlockedBy(), null);
  } finally {
    w.pihole.answer();
  }
  await queue.appQueueIdle();
  assert.deepEqual(w.ran, []);
  assert.equal(queue.appQueueBlockedBy(), null);
}));

test('an install waits for Pi-hole once, even when its turn comes round again', async () => {
  const jobs = load('src/lib/market/install-jobs.ts', {});
  let waits = 0;
  const why: string[] = [];
  const wait = async (options: { onWaiting: () => void }) => { waits++; options.onWaiting(); return false; };
  await jobs.waitForPiholeOnce('job-1', (reason: string) => why.push(reason), wait);
  await jobs.waitForPiholeOnce('job-1', (reason: string) => why.push(reason), wait);
  assert.equal(waits, 1);
  assert.deepEqual(why, [jobs.PIHOLE_WAIT_REASON]);
  await jobs.waitForPiholeOnce('job-2', () => {}, wait);
  assert.equal(waits, 2, 'another job waits for itself');
});

test('a Pi-hole the wait refuses (stopped while the box runs) lets the job go on at once, to fail with the reason', async () => {
  const jobs = load('src/lib/market/install-jobs.ts', {});
  const why: string[] = [];
  const started = Date.now();
  await jobs.waitForPiholeOnce('job-stopped', (reason: string) => why.push(reason), async () => { throw new Error('stopped'); });
  assert.deepEqual(why, []);
  assert.ok(Date.now() - started < 1000);
});

test('an install with AI Settings on and no YouEye AI model is refused with the reason before it is queued; with AI off it installs', () => world(async (w) => {
  w.asker = 'session';
  w.ai.model = false;
  const refused = await w.install({ appId: 'siyuan' });
  assert.equal(refused.status, 409);
  assert.deepEqual(await refused.json(), {
    error: 'YouEye AI has no chat model yet: add a provider in Settings → AI, or install with AI off', code: 'ai-no-model',
  });
  assert.deepEqual(readdirSync(w.jobsDir), [], 'nothing queued');
  assert.deepEqual(w.ran, []);
  const off = await w.install({ appId: 'siyuan', aiSettings: { enabled: false } });
  assert.equal(off.status, 200);
  assert.doesNotMatch(await off.text(), /"status":"error"/);
  assert.deepEqual(w.ran, ['install siyuan']);
  // An app that does not use YouEye AI never asks.
  const notes = await w.install({ appId: 'notes' });
  assert.equal(notes.status, 200);
  await notes.text();
}));

test('a YouEye AI that does not answer holds an install request only a moment: it is queued, and its own check decides', () => world(async (w) => {
  w.asker = 'session';
  w.ai.hang = true;
  const started = Date.now();
  const response = await w.install({ appId: 'siyuan' });
  assert.equal(response.status, 200);
  await response.text();
  assert.ok(Date.now() - started < 2_000, `held ${Date.now() - started} ms`);
  assert.deepEqual(w.ran, ['install siyuan']);
}));

test('an install queued while YouEye AI had a model asks again at its turn and fails with the reason when it has none', () => world(async (w) => {
  w.asker = 'session';
  let answer!: () => void;
  w.pihole = { answered: new Promise<void>((done) => { answer = done; }), answer: () => answer() };
  const response = w.install({ appId: 'siyuan' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  w.ai.model = false;
  w.pihole.answer();
  const text = await (await response).text();
  assert.deepEqual(w.ran, []);
  assert.match(text, /"status":"error","message":"YouEye AI has no chat model yet: add a provider in Settings → AI, or install with AI off"/);
  assert.match(text, /"code":"ai-no-model"/);
}));
