/**
 * A removal refused busy says, for a keep-data request, whether its keep was recorded
 * before it waited; a delete-data request gets the plain busy answer. The real route runs here with the real reply
 * text (lib/http/lifecycle-busy.ts) and a fake uninstaller that throws the busy error the locks throw.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { freeLifecycle } from './fixtures/free-lifecycle';
import { removalBusyMessage } from '../src/lib/http/lifecycle-busy';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();

function route(keepRecorded: boolean | undefined, forced = false,
  outcome: { pending?: boolean; uninstall?: () => unknown; scan?: () => unknown; waiting?: Array<{ id: string; kind: string; name: string }> } = {}) {
  const source = readFileSync(path.join(root, 'src/app/api/market/uninstall/route.ts'), 'utf8');
  const exports: { POST?: (request: Request) => Promise<Response> } = {};
  const busy = () => {
    const error = Object.assign(new Error('Another operation on this app is in progress; try again in a moment'),
      { name: 'AppLifecycleBusyError' });
    if (keepRecorded !== undefined) (error as Error & { keepRecorded?: boolean }).keepRecorded = keepRecorded;
    throw error;
  };
  const mocks: Record<string, unknown> = {
    'next/server': { NextResponse: { json: Response.json } },
    '@/lib/auth/rbac': { requireAdmin: async () => ({ session: { isAdmin: true } }) },
    '@/lib/auth/session': { verifyCSRFToken: async () => true },
    '@/lib/market/update-removal': { pendingRemovalUpdate: () => outcome.pending ? { id: 'operation' } : undefined },
    '@/lib/market/uninstaller': { uninstallApp: async (_: string, options: { recoveryId?: string }) => {
      if (options.recoveryId === 'operation') throw Object.assign(new Error('Run youeye app recover fixture first.'), { code: 'recovery_required' });
      return (outcome.uninstall ?? busy)();
    } },
    '@/lib/market/reconciler': { cleanupAppByScan: async () => (outcome.scan ?? busy)() },
    '@/lib/events/emitter': { emitEvent: () => {} },
    '@/lib/market/update-admission': freeLifecycle,
    '@/lib/market/install-tracker': { logOperationFailure: () => {}, isRestoreInstallCleanupPending: () => false },
    '@/lib/http/lifecycle-busy': {
      isLifecycleBusy: (error: unknown) => error instanceof Error && error.name === 'AppLifecycleBusyError',
      removalBusyMessage,
    },
    '@/lib/incus/app-network': { keepRecordedOf: (error: { keepRecorded?: boolean }) => error.keepRecorded },
    '@/lib/market/app-queue': { holdAppJobs: () => ({ cancel: () => outcome.waiting ?? [], release() {} }) },
  };
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports, Error, Response, require: (name: string) => {
      if (name in mocks) return mocks[name];
      throw new Error(`Unexpected import ${name}`);
    } });
  const body = { appId: 'fixture', keepData: keepRecorded !== undefined, ...(forced ? { force: true } : {}) };
  return exports.POST!(new Request('https://control.example.test/api/market/uninstall', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'valid-fixture' }, body: JSON.stringify(body),
  }));
}

test('a keep refused busy says it was recorded', async () => {
  for (const forced of [false, true]) {
    const response = await route(true, forced);
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.code, 'operation_in_progress');
    assert.equal(body.keepRecorded, true);
    assert.equal(body.success, false);
    assert.match(body.errors[0], /so this removal did not start\. Your choice to keep the data is recorded: a removal of this app that is already running keeps the data it has not deleted yet/);
  }
});

test('a keep refused busy that could not be recorded says so', async () => {
  const body = await (await route(false)).json();
  assert.equal(body.keepRecorded, false);
  assert.match(body.errors[0], /your choice to keep the data could not be recorded\. Try again in a moment\./);
});

test('a delete-data request refused busy gets the plain answer, with no keepRecorded', async () => {
  const response = await route(undefined);
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal('keepRecorded' in body, false);
  assert.equal(body.errors[0], 'Another operation is in progress. Try again in a moment.');
});

test('a delete-data removal a keep request stopped midway says so (code kept_during_removal), for the CLI\'s next step', async () => {
  const kept = { success: false, errors: ['The app data is kept: a keep request came in during the removal'], warnings: [],
    connectionsLeft: [], verification: {}, keptForKeepRequest: true };
  let body = await (await route(undefined, false, { uninstall: () => kept })).json();
  assert.equal(body.code, 'kept_during_removal');
  body = await (await route(undefined, true, { scan: () => ({ repaired: [], unresolved: ['data:fixture:kept, a keep request came in during the removal'] }) })).json();
  assert.equal(body.code, 'kept_during_removal');
  // Any other failure has no code.
  body = await (await route(undefined, false, { uninstall: () => ({ ...kept, keptForKeepRequest: undefined, errors: ['boom'] }) })).json();
  assert.equal('code' in body, false);
  body = await (await route(undefined, true, { scan: () => ({ repaired: [], unresolved: ['instance:app-fixture:boom'] }) })).json();
  assert.equal('code' in body, false);
});

test('a removal that worked cancels the app\'s install or update waiting in the queue, and says so; one that did not cancels nothing', async () => {
  const done = { success: true, errors: [], warnings: [], connectionsLeft: [], verification: {} };
  const body = await (await route(undefined, false, { uninstall: () => done,
    waiting: [{ id: 'job-a-00000001', kind: 'update', name: 'Fixture' }] })).json();
  assert.equal(body.success, true);
  assert.deepEqual(body.cancelledJobs, [{ id: 'job-a-00000001', kind: 'update', name: 'Fixture' }]);
  assert.equal(body.notice, 'Cancelled what waited in the queue for it: the update of Fixture.');
  // A forced removal that cleaned everything cancels too.
  const forced = await (await route(undefined, true, { scan: () => ({ repaired: ['instance:app-fixture'], unresolved: [] }),
    waiting: [{ id: 'job-a-00000001', kind: 'update', name: 'Fixture' }] })).json();
  assert.equal(forced.cancelledJobs.length, 1);
  // Refused busy, failed, or a forced removal that left something: the app is still there, its update still waits.
  const waiting = [{ id: 'job-a-00000001', kind: 'install', name: 'Fixture' }];
  const busy = await (await route(true, false, { waiting })).json();
  assert.equal(busy.cancelledJobs, undefined);
  const failed = await (await route(undefined, false, { waiting,
    uninstall: () => ({ ...done, success: false, errors: ['boom'] }) })).json();
  assert.equal(failed.cancelledJobs, undefined);
  const left = await (await route(undefined, true, { waiting, scan: () => ({ repaired: [], unresolved: ['instance:app-fixture:boom'] }) })).json();
  assert.equal(left.cancelledJobs, undefined);
});

test('a removal refused while the app\'s own update runs in the queue names it', async () => {
  const queue = await import('../src/lib/market/app-queue');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  queue.resetAppQueueForTests();
  queue.configureAppQueue({ directory: path.join(mkdtempSync(path.join(tmpdir(), 'youeye-busy-')), 'q'),
    hold: freeLifecycle.holdPlatformLifecycle, backupRunning: () => false, outside: (work) => work(), retryMs: 10 });
  let release!: () => void;
  const running = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const startedNow = new Promise<void>((resolve) => { started = resolve; });
  queue.registerAppJobExecutor('update', { interrupted: 'x', run: async () => { started(); await running; return { state: 'done' }; } });
  await queue.startAppQueue();
  queue.enqueueAppJob({ kind: 'update', appId: 'fixture', name: 'Fixture', origin: 'user', request: {} });
  await startedNow;
  try {
    assert.equal(removalBusyMessage(undefined, 'fixture'), 'The update of Fixture is running; try again when it finishes.');
    assert.match(removalBusyMessage(true, 'fixture'), /^The update of Fixture is running, so this removal did not start\. Your choice to keep the data is recorded\./);
    // Another app's job may be what holds it (installs and removals take turns): named, not said to be this app's.
    assert.equal(removalBusyMessage(undefined, 'other'),
      'Another operation is in progress (the update of Fixture is running). Try again in a moment.');
    assert.match(removalBusyMessage(true, 'other'),
      /^Another operation is in progress \(the update of Fixture is running\), so this removal did not start\. Your choice/);
  } finally {
    release();
    await queue.appQueueIdle();
    queue.resetAppQueueForTests();
  }
});

test('an unfinished update without failed recovery refuses either removal mode, including force', async () => {
  for (const forced of [false, true]) for (const keep of [true, undefined]) {
    const response = await route(keep, forced, { pending: true });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.code, 'recovery_required');
    assert.match(body.errors[0], /youeye app recover fixture first/);
  }
});
