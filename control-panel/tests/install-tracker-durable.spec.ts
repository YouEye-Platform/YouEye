import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { SetupHttpFailure, SetupStepError } from '../src/lib/market/setup-output';

let root: string;
let tracker: typeof import('../src/lib/market/install-tracker');

test.before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'youeye-install-operations-'));
  process.env.YOUEYE_INSTALL_OPERATIONS_DIR = root;
  tracker = await import('../src/lib/market/install-tracker');
});

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test('operation progress survives disconnect without persisting diagnostic secrets', async () => {
  tracker.startTracking('durable-app', 'Durable App');
  tracker.trackEvent('durable-app', {
    step: 1,
    totalSteps: 2,
    status: 'error',
    message: 'Bearer unsafe-token password=unsafe-password',
    detail: 'random-credential-value',
    errorContext: {
      url: 'https://user:password@example.test/path?token=unsafe-query#fragment',
      responseBody: 'unsafe-response-value',
      resolvedVars: { API_KEY: 'unsafe-resolved-value' },
      suggestion: 'authorization=unsafe-header',
    },
  });
  tracker.finishTracking('durable-app', 'unsafe-terminal-error');

  const file = path.join(root, 'durable-app.json');
  const record = await readFile(file, 'utf8');
  for (const forbidden of [
    'unsafe-token', 'unsafe-password', 'random-credential-value', 'unsafe-query',
    'unsafe-response-value', 'unsafe-resolved-value', 'unsafe-header', 'unsafe-terminal-error',
  ]) {
    assert.equal(record.includes(forbidden), false, `durable record leaked ${forbidden}`);
  }
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(tracker.getTrackedInstall('durable-app')?.done, true);
});

test('public install failures expose actionable network capacity but hide arbitrary causes', () => {
  const capacity = new Error('App target requires 31 addresses, but /27 provides 30 usable addresses');
  capacity.name = 'AppNetworkCapacityError';
  assert.match(
    tracker.sensitivitySafeInstallError(new Error('install failed', { cause: capacity })),
    /requires 31 addresses/,
  );
  assert.doesNotMatch(
    tracker.sensitivitySafeInstallError(new Error('dependency returned secret=unsafe-value')),
    /unsafe-value/,
  );

  const packagePolicy = new Error('App package contains a symbolic link that leaves the package');
  packagePolicy.name = 'MarketNativeArtifactPolicyError';
  assert.match(
    tracker.sensitivitySafeInstallError(new Error('install failed', { cause: packagePolicy })),
    /symbolic link that leaves the package/,
  );

  const folders = new Error('Only apps the Market lets change all of Media may use it whole');
  folders.name = 'HouseholdFoldersRefusedError';
  assert.equal(tracker.sensitivitySafeInstallError(new Error('install failed', { cause: folders })), folders.message);
  // What an earlier installation of the app left: who can help, or the command that does.
  const named = (name: string, message: string) => tracker.sensitivitySafeInstallError(new Error('install failed', { cause: Object.assign(new Error(message), { name }) }));
  assert.match(named('KeptDataOwnerError', 'Retained application data requires explicit owner adoption'), /^Another administrator kept the data of this app/);
  assert.match(named('KeptDataChoiceError', 'Retained data requires an explicit authenticated owner adoption'), /^You kept the data of this app .* in the Market/);
  assert.match(named('SetAsideAppDataError', 'Application ownership is quarantined'), /youeye user restore <user>$/);
  assert.equal(named('AppLeftoversError', 'Finish its removal first: youeye app remove notes --force --delete-data (deletes them)'),
    'Finish its removal first: youeye app remove notes --force --delete-data (deletes them)');
});

test('the terminal install record keeps a setup HTTP reason and withholds the response body', async () => {
  const failure = new SetupHttpFailure('POST', 'POST /signup returned HTTP 500', 500, 'private response body');
  const error = new SetupStepError('setup/install.yaml', 2, 'http', failure.message, failure.output, failure);
  const message = 'setup/install.yaml step 2 (http): POST /signup returned HTTP 500';
  tracker.startTracking('setup-failure', 'Setup Failure');
  tracker.trackEvent('setup-failure', {
    step: 2, totalSteps: 2, status: 'error', message: tracker.sensitivitySafeInstallError(error),
    detail: error.message, errorContext: { method: failure.method, statusCode: failure.statusCode },
  });
  tracker.finishTracking('setup-failure', new Error('install failed', { cause: error }));
  const record = await readFile(path.join(root, 'setup-failure.json'), 'utf8');
  assert.doesNotMatch(record, /private response body/);
  const saved = JSON.parse(record);
  assert.equal(saved.error, message);
  assert.equal(saved.events[0].message, message);
  assert.equal(saved.events[0].errorContext.statusCode, 500);
  assert.match(saved.events[0].detail, /^More is in the Control Panel log/);
});

test('startup recovery closes interrupted records and preserves the durable history', async () => {
  const now = Date.now();
  await writeFile(path.join(root, 'interrupted-app.json'), `${JSON.stringify({
    schema: 'youeye.install-operation/1',
    appId: 'interrupted-app',
    appName: 'Interrupted App',
    events: [],
    done: false,
    startedAt: now,
    updatedAt: now,
  })}\n`, { mode: 0o600 });

  assert.deepEqual(tracker.recoverInterruptedInstalls(), ['interrupted-app']);
  const recovered = tracker.getTrackedInstall('interrupted-app');
  assert.equal(recovered?.done, true);
  assert.match(recovered?.error ?? '', /restarted before the operation reached a terminal state/);
});

test('reconciliation preserves a live operation owned by another module instance', async () => {
  tracker.startTracking('owner-seed', 'Owner Seed');
  const seed = JSON.parse(await readFile(path.join(root, 'owner-seed.json'), 'utf8')) as {
    runtimeOwner?: string;
  };
  assert.match(seed.runtimeOwner ?? '', /^\d+:\d+$/);

  const now = Date.now();
  await writeFile(path.join(root, 'same-runtime-app.json'), `${JSON.stringify({
    schema: 'youeye.install-operation/1',
    appId: 'same-runtime-app',
    appName: 'Same Runtime App',
    events: [],
    done: false,
    startedAt: now,
    updatedAt: now,
    runtimeOwner: seed.runtimeOwner,
  })}\n`, { mode: 0o600 });

  assert.deepEqual(tracker.recoverInterruptedInstalls(), []);
  assert.equal(tracker.getTrackedInstall('same-runtime-app')?.done, false);
  tracker.finishTracking('owner-seed');
  tracker.finishTracking('same-runtime-app');
});

test('reconciliation corrects an interrupted operation when durable app state proves completion', async () => {
  const now = Date.now();
  await writeFile(path.join(root, 'completed-app.json'), `${JSON.stringify({
    schema: 'youeye.install-operation/1',
    appId: 'completed-app',
    appName: 'Completed App',
    events: [],
    done: false,
    startedAt: now,
    updatedAt: now,
  })}\n`, { mode: 0o600 });
  assert.deepEqual(tracker.recoverInterruptedInstalls(), ['completed-app']);
  assert.equal(tracker.reconcileCompletedInstallOperation('completed-app'), true);
  const corrected = tracker.getTrackedInstall('completed-app');
  assert.equal(corrected?.done, true);
  assert.equal(corrected?.error, undefined);
  assert.equal(tracker.reconcileCompletedInstallOperation('completed-app'), false);
});

test('corrupt operation state fails closed instead of being reset', async () => {
  const corrupt = path.join(root, 'corrupt-app.json');
  await writeFile(corrupt, '{"schema":"wrong"}\n', { mode: 0o666 });
  await chmod(corrupt, 0o600);
  assert.throws(
    () => tracker.getAllActiveInstalls(),
    /Durable install operation for corrupt-app is corrupt/,
  );
  assert.equal((await readFile(corrupt, 'utf8')).includes('"schema":"wrong"'), true);
});

test('insecure durable operation permissions fail closed', async () => {
  const now = Date.now();
  const insecure = path.join(root, 'insecure-app.json');
  await writeFile(insecure, `${JSON.stringify({
    schema: 'youeye.install-operation/1',
    appId: 'insecure-app',
    appName: 'Insecure App',
    events: [],
    done: true,
    startedAt: now,
    updatedAt: now,
  })}\n`, { mode: 0o600 });
  await chmod(insecure, 0o644);
  assert.throws(
    () => tracker.getTrackedInstall('insecure-app'),
    /corrupt or insecure/,
  );
});

test('insecure durable operation directory fails closed', async () => {
  await chmod(root, 0o755);
  assert.throws(
    () => tracker.getAllActiveInstalls(),
    /directory must be a real directory with mode 0700/,
  );
  await chmod(root, 0o700);
});

const imageDnsFailure = () => new Error('App installation failed (installer stage failed); rollback verified clean', {
  cause: new Error('Operation failed: Failed getting remote image info: Failed to run: skopeo --insecure-policy inspect '
    + 'docker://docker.io/docuseal/docuseal@sha256:' + '0'.repeat(64) + ' --no-tags: exit status 1 (Get '
    + '"https://production.cloudfront.docker.com/registry-v2/blob?Expires=1700000000&Signature=unsafe-signature&Key-Pair-Id=K1": '
    + 'dial tcp: lookup production.cloudfront.docker.com: i/o timeout) Bearer unsafe-bearer password=unsafe-password'),
});

test('well-known install failures map to short safe messages; unknown causes stay generic', () => {
  assert.equal(tracker.sensitivitySafeInstallError(imageDnsFailure()),
    'Downloading the app image failed (network/DNS timeout); try again');
  assert.equal(tracker.sensitivitySafeInstallError(new Error('App installation failed', {
    cause: new Error('Operation failed: Failed getting remote image info: Failed to run: skopeo inspect docker://ghcr.io/x/y:1: manifest unknown'),
  })), 'The app image is not available from its registry');
  const busy = new Error('Another operation on this app is in progress; try again in a moment');
  busy.name = 'AppLifecycleBusyError';
  assert.equal(tracker.sensitivitySafeInstallError(new Error('wrapped', { cause: busy })),
    'Another operation on this app is in progress; try again in a moment');
  assert.equal(tracker.sensitivitySafeInstallError(new Error('App update executor lock is busy')),
    'Another operation on this app is in progress; try again in a moment');
  assert.equal(tracker.sensitivitySafeInstallError(new Error('Installation cancelled by user')),
    'Installation was cancelled');
  assert.match(tracker.sensitivitySafeInstallError(new Error('Postgres said password=unsafe-value')),
    /^Installation failed; use the supported Health/);
  // A DNS-looking failure without image context is not claimed to be an image download.
  assert.match(tracker.sensitivitySafeInstallError(new Error('lookup id.example: i/o timeout')),
    /^Installation failed; use the supported Health/);
});

test('known safe messages reach the durable record; other terminal errors stay generic', () => {
  tracker.startTracking('busy-app', 'Busy App');
  tracker.finishTracking('busy-app', 'Another operation on this app is in progress; try again in a moment');
  assert.equal(tracker.getTrackedInstall('busy-app')?.error,
    'Another operation on this app is in progress; try again in a moment');
});

test('the full cause chain is logged once, redacted and without URL query strings', () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { tracker.logOperationFailure('Install of docuseal', imageDnsFailure()); }
  finally { console.error = original; }
  assert.equal(lines.length, 1);
  const [line] = lines;
  assert.match(line, /Install of docuseal failed: App installation failed .* <cause> Operation failed: Failed getting remote image info/);
  assert.match(line, /i\/o timeout/);
  assert.match(line, /https:\/\/production\.cloudfront\.docker\.com\/registry-v2\/blob"/);
  for (const forbidden of ['unsafe-signature', 'Expires=', 'Key-Pair-Id', 'unsafe-bearer', 'unsafe-password']) {
    assert.equal(line.includes(forbidden), false, `log leaked ${forbidden}`);
  }
});

test('failed installs are kept 14 days and at most 50; finished ones go after a day', async () => {
  const day = 24 * 60 * 60_000;
  const write = async (appId: string, ageDays: number, error?: string, cancelled?: boolean) => {
    const at = Date.now() - ageDays * day;
    const record = { schema: 'youeye.install-operation/1', appId, appName: appId, events: [], done: true, startedAt: at, updatedAt: at,
      ...(error ? { error } : {}), ...(cancelled ? { cancelled: true } : {}) };
    const file = path.join(root, `${appId}.json`);
    await writeFile(file, JSON.stringify(record));
    await chmod(file, 0o600);
  };
  const exists = (appId: string) => stat(path.join(root, `${appId}.json`)).then(() => true, () => false);
  // Earlier tests leave records (one corrupt on purpose): start from an empty directory.
  for (const entry of await readdir(root)) await rm(path.join(root, entry), { force: true });
  await write('ok-old', 2);
  await write('ok-new', 0.5);
  await write('failed-recent', 13, 'image pull failed');
  await write('failed-old', 15, 'image pull failed');
  await write('cancelled-old', 2, 'cancelled by the owner', true);
  tracker.pruneCompletedInstallOperations();
  assert.deepEqual(await Promise.all(['ok-old', 'ok-new', 'failed-recent', 'failed-old', 'cancelled-old'].map(exists)), [false, true, true, false, false]);

  for (let i = 0; i < 4; i++) await write(`failed-${i}`, 1 + i, 'boom');
  tracker.pruneCompletedInstallOperations(undefined, undefined, 3);
  // failed-recent (13 days) and failed-3 (4 days) are the oldest past the three newest.
  assert.deepEqual(await Promise.all(['failed-0', 'failed-1', 'failed-2', 'failed-3', 'failed-recent'].map(exists)), [true, true, true, false, false]);
  assert.equal(tracker.FAILED_INSTALL_OPERATIONS_MAX, 50);
  assert.equal(tracker.FAILED_INSTALL_OPERATION_KEEP_MS, 14 * day);
});

test('a removal with data forgets the finished install record, never a running one; a reinstall works either way', async () => {
  tracker.startTracking('removed-app', 'Removed App');
  assert.equal(tracker.forgetInstallOperation('removed-app'), false, 'a running install is never forgotten');
  tracker.finishTracking('removed-app');
  // A reinstall right after works with the finished record present.
  tracker.startTracking('removed-app', 'Removed App');
  tracker.finishTracking('removed-app');
  assert.equal(tracker.forgetInstallOperation('removed-app'), true);
  assert.equal((await readdir(root)).includes('removed-app.json'), false);
  assert.equal(tracker.getTrackedInstall('removed-app'), undefined);
  assert.equal(tracker.forgetInstallOperation('removed-app'), false);
  tracker.startTracking('removed-app', 'Removed App');
  tracker.finishTracking('removed-app');
});

// ─── An install cut by a Control Panel restart (the instances it creates, its cleanup) ──────────────────────────

test('an install records its instances before the first create; a restart that cuts it leaves a cleanup to do', async () => {
  tracker.startTracking('cut-app', 'Cut App');
  tracker.recordInstallContainers('cut-app', ['app-cut-app-db', 'app-cut-app', 'app-cut-app', 'app-cut-app-migrate']);
  const persisted = JSON.parse(await readFile(path.join(root, 'cut-app.json'), 'utf8'));
  assert.deepEqual(persisted.containers, ['app-cut-app-db', 'app-cut-app', 'app-cut-app-migrate']);
  // The Control Panel restarted: the record on disk belongs to a process that is gone.
  await writeFile(path.join(root, 'cut-app.json'), `${JSON.stringify({ ...persisted, runtimeOwner: '1:1' })}\n`, { mode: 0o600 });
  const fresh = await import(`../src/lib/market/install-tracker?restart=${Date.now()}`) as typeof tracker;
  assert.deepEqual(fresh.recoverInterruptedInstalls(), ['cut-app']);
  assert.deepEqual(fresh.interruptedInstallCleanups().filter(c => c.appId === 'cut-app'),
    [{ appId: 'cut-app', containers: ['app-cut-app-db', 'app-cut-app', 'app-cut-app-migrate'] }]);
  assert.equal(fresh.isInterruptedInstallCleanupPending('cut-app'), true);
  // A new install waits for the cleanup, and says how to finish it now.
  assert.throws(() => fresh.startTracking('cut-app', 'Cut App'),
    /was cut by a Control Panel restart and its leftovers are being removed; try again in a minute, or remove them now with: youeye app remove cut-app --force/);
  assert.equal(fresh.finishInterruptedInstallCleanup('cut-app'), true);
  assert.equal(fresh.finishInterruptedInstallCleanup('cut-app'), false);
  assert.deepEqual(fresh.interruptedInstallCleanups().filter(c => c.appId === 'cut-app'), []);
  fresh.startTracking('cut-app', 'Cut App');
  fresh.finishTracking('cut-app');
});

test('a record from before the instances were recorded is read as before, and its cleanup knows no instance', async () => {
  const now = Date.now();
  await writeFile(path.join(root, 'older-app.json'), `${JSON.stringify({
    schema: 'youeye.install-operation/1', appId: 'older-app', appName: 'Older App', events: [], done: false,
    startedAt: now, updatedAt: now,
  })}\n`, { mode: 0o600 });
  assert.ok(tracker.recoverInterruptedInstalls().includes('older-app'));
  assert.deepEqual(tracker.interruptedInstallCleanups().filter(c => c.appId === 'older-app'), [{ appId: 'older-app', containers: [] }]);
  // A record whose instance names are not names is refused like any other damaged record.
  await writeFile(path.join(root, 'damaged-app.json'), `${JSON.stringify({
    schema: 'youeye.install-operation/1', appId: 'damaged-app', appName: 'Damaged', events: [], done: true,
    startedAt: now, updatedAt: now, containers: ['../escape'],
  })}\n`, { mode: 0o600 });
  assert.throws(() => tracker.getTrackedInstall('damaged-app'), /corrupt or insecure/);
  await rm(path.join(root, 'damaged-app.json'));
  // An install that got as far as an installed app has nothing to clean up.
  assert.equal(tracker.reconcileCompletedInstallOperation('older-app'), true);
  assert.equal(tracker.isInterruptedInstallCleanupPending('older-app'), false);
});

test("a restore's install says so in its record, and its cleanup after a restart knows it", async () => {
  tracker.startTracking('restored-app', 'Restored App', { forRestore: true });
  tracker.recordInstallContainers('restored-app', ['app-restored-app']);
  const persisted = JSON.parse(await readFile(path.join(root, 'restored-app.json'), 'utf8'));
  await writeFile(path.join(root, 'restored-app.json'), `${JSON.stringify({ ...persisted, runtimeOwner: '1:1' })}\n`, { mode: 0o600 });
  const fresh = await import(`../src/lib/market/install-tracker?restore=${Date.now()}`) as typeof tracker;
  assert.ok(fresh.recoverInterruptedInstalls().includes('restored-app'));
  assert.deepEqual(fresh.interruptedInstallCleanups().filter(c => c.appId === 'restored-app'),
    [{ appId: 'restored-app', containers: ['app-restored-app'], forRestore: true }]);
  assert.equal(fresh.isRestoreInstallCleanupPending('restored-app'), true);
  // A later install of the app is its own.
  fresh.finishInterruptedInstallCleanup('restored-app');
  fresh.startTracking('restored-app', 'Restored App');
  assert.equal('forRestore' in fresh.getTrackedInstall('restored-app')!, false);
  fresh.finishTracking('restored-app');
  await writeFile(path.join(root, 'restored-app.json'), `${JSON.stringify({ ...persisted, forRestore: 'yes' })}\n`, { mode: 0o600 });
  await assert.rejects(async () => (await import(`../src/lib/market/install-tracker?bad=${Date.now()}`)).getTrackedInstall('restored-app'), /corrupt or insecure/);
  const damaged = await import(`../src/lib/market/install-tracker?bad=1`) as typeof tracker;
  assert.equal(damaged.isRestoreInstallCleanupPending('restored-app'), false, 'a damaged record never stops a forced removal');
  await rm(path.join(root, 'restored-app.json'));
  const f = interruptedCleanup({ meta: null });
  assert.equal(await f.run(['app-jellyfin'], true), 'clean');
  assert.equal(f.calls[1], 'cleanup:jellyfin:{"keepData":false,"force":true,"forRestore":true}');
});

/** The reconciler's interrupted-install cleanup, with Incus operations, the forced cleanup and the issues observed. */
function interruptedCleanup(state: {
  meta?: Record<string, unknown> | null; operations?: { remaining?: string[]; ended?: string[] };
  cleanup?: { repaired: string[]; unresolved: string[] }; kept?: 'retained' | 'unreadable';
  /** The cleanup is due (the install tracker's record); an Incus wait that never ends. */
  pending?: boolean; hang?: boolean;
  /** The reconciler's clock (ms); the real one without it. */
  now?: number;
}) {
  const calls: string[] = [];
  const exports: Record<string, any> = {};
  const code = ts.transpileModule(readFileSync(path.join(import.meta.dirname, '../src/lib/market/reconciler.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const mocks: Record<string, unknown> = {
    './metadata': {
      readInstallMetadata: async () => state.meta ?? null,
      readRetainedInstallMetadata: async () => (state.kept === 'retained' ? { appId: 'jellyfin' } : null),
    },
    '@/lib/admission/store': { getAdmissionPolicy: async () => {
      if (state.kept === 'unreadable') throw new Error('database starting');
      return null;
    } },
    '@/lib/admission/lifecycle': {
      isUnfinishedFreshInstall: (meta: { lifecycleState?: string; recoveryPreserveData?: boolean }) =>
        meta.lifecycleState === 'installing' && meta.recoveryPreserveData !== true,
    },
    '@/lib/incus/operations': { waitOutInstanceOperations: async (names: string[]) => {
      calls.push(`wait:${names.join(',')}`);
      if (state.hang) await new Promise(() => {});
      return { ended: state.operations?.ended ?? [], cancelled: [], remaining: state.operations?.remaining ?? [] };
    } },
    './install-tracker': {
      describeErrorChainForLog: (error: unknown) => String(error),
      finishInterruptedInstallCleanup: (appId: string) => { calls.push(`install-record:${appId}`); state.pending = false; return true; },
      isInterruptedInstallCleanupPending: () => state.pending === true,
      interruptedInstallCleanups: () => (state.pending ? [{ appId: 'jellyfin', containers: ['app-jellyfin'] }] : []),
    },
  };
  class Clock extends Date { static override now() { return state.now ?? Date.now(); } }
  vm.runInNewContext(code, { exports, module: { exports }, console: { ...console, log: () => {}, warn: () => {}, error: () => {} }, URL, setTimeout, clearTimeout, Date: Clock,
    require: (name: string) => (name in mocks ? mocks[name] : new Proxy({}, { get: (_t, property) => property === '__esModule' ? true
      : () => { throw new Error(`Unexpected effect: ${name}.${String(property)}`); } })) });
  const cleanup = async (appId: string, options: unknown) => {
    calls.push(`cleanup:${appId}:${JSON.stringify(options)}`);
    const result = state.cleanup ?? { repaired: ['instance:app-jellyfin'], unresolved: [] };
    // The forced cleanup clears the install block itself when it is clean (cleanupAppByScanUnderLifecycle).
    if (result.unresolved.length === 0) calls.push('block-cleared');
    return result;
  };
  return {
    run: (recorded: string[], forRestore?: boolean) => exports.cleanupInterruptedInstall('jellyfin', recorded, cleanup, forRestore), calls, state,
    waitBeforeInstall: (timeoutMs?: number) => exports.waitForInterruptedInstallCleanup('jellyfin', timeoutMs) as Promise<void>,
    /** One reconcile pass's look at the interrupted installs. */
    pass: () => exports.startInterruptedInstallCleanups() as Promise<void>,
    tries: () => calls.filter(call => call.startsWith('wait:')).length,
  };
}

test('an interrupted install with no install record: its running create is waited out, then it is cleaned and unblocked', async () => {
  const f = interruptedCleanup({ meta: null, operations: { ended: ['create-1'] } });
  assert.equal(await f.run(['app-jellyfin']), 'clean');
  assert.deepEqual(f.calls, ['wait:app-jellyfin', 'cleanup:jellyfin:{"keepData":false,"force":true,"cutInstall":true}', 'block-cleared']);
});

test('an interrupted install with its install record: the record\'s instances are waited out too', async () => {
  const meta = { appId: 'jellyfin', lifecycleState: 'installing', containers: [{ containerName: 'app-jellyfin-db' }, { containerName: 'app-jellyfin' }] };
  const f = interruptedCleanup({ meta });
  assert.equal(await f.run(['app-jellyfin']), 'clean');
  assert.equal(f.calls[0], 'wait:app-jellyfin,app-jellyfin-db');
  // Its jobs' containers too (manifest `jobs:`): a job's create cut the same way would land after a clean cleanup.
  const withJobs = interruptedCleanup({ meta: { ...meta, jobContainers: ['app-jellyfin-migrate'] } });
  assert.equal(await withJobs.run(['app-jellyfin']), 'clean');
  assert.equal(withJobs.calls[0], 'wait:app-jellyfin,app-jellyfin-db,app-jellyfin-migrate');
});

test('an unclean cleanup keeps the block and is tried again; a create still running holds the cleanup', async () => {
  const unclean = interruptedCleanup({ meta: null, cleanup: { repaired: [], unresolved: ['instance:app-jellyfin:operation-or-verification-failed'] } });
  assert.equal(await unclean.run(['app-jellyfin']), 'unclean');
  assert.ok(!unclean.calls.includes('block-cleared') && !unclean.calls.some(call => call.startsWith('install-record:')));
  const running = interruptedCleanup({ meta: null, operations: { remaining: ['create-1'] } });
  assert.equal(await running.run(['app-jellyfin']), 'unclean');
  assert.deepEqual(running.calls, ['wait:app-jellyfin']);
});

test('an interrupted install that left an installed app, or kept data, is never cleaned up', async () => {
  const installed = interruptedCleanup({ meta: { appId: 'jellyfin', lifecycleState: 'active', containers: [] } });
  assert.equal(await installed.run(['app-jellyfin']), 'kept');
  assert.deepEqual(installed.calls, ['install-record:jellyfin']);
  const restoring = interruptedCleanup({ meta: { appId: 'jellyfin', lifecycleState: 'installing', recoveryPreserveData: true, containers: [] } });
  assert.equal(await restoring.run([]), 'kept');
  // A restore that got as far as an installed app is left too.
  const restored = interruptedCleanup({ meta: { appId: 'jellyfin', lifecycleState: 'active', containers: [] } });
  assert.equal(await restored.run([], true), 'kept');
  const kept = interruptedCleanup({ meta: null, kept: 'retained' });
  assert.equal(await kept.run(['app-jellyfin']), 'kept');
  assert.ok(!kept.calls.some(call => call.startsWith('cleanup:')));
  // Kept data that cannot be read yet: nothing is removed, and the cleanup is tried again.
  const unreadable = interruptedCleanup({ meta: null, kept: 'unreadable' });
  assert.equal(await unreadable.run(['app-jellyfin']), 'unclean');
  assert.ok(!unreadable.calls.some(call => call.startsWith('cleanup:') || call.startsWith('install-record:')));
});

test("a restore's install that a restart cut after its install record is cleaned up as one cut before it", async () => {
  // Left alone, the half-made app could be neither removed nor restored: its containers have no owner yet.
  const meta = { appId: 'jellyfin', lifecycleState: 'installing', recoveryPreserveData: true, containers: [{ containerName: 'app-jellyfin' }] };
  const f = interruptedCleanup({ meta });
  assert.equal(await f.run([], true), 'clean');
  assert.deepEqual(f.calls, ['wait:app-jellyfin', 'cleanup:jellyfin:{"keepData":false,"force":true,"forRestore":true}', 'block-cleared']);
});

test('an install asked for while its interrupted install is cleaned up waits for the cleanup instead of a refusal', async () => {
  // The cleanup is due: the install runs it and goes on once the leftovers are gone.
  const due = interruptedCleanup({ pending: true, meta: { appId: 'jellyfin', lifecycleState: 'active', containers: [] } });
  await due.waitBeforeInstall();
  assert.equal(due.state.pending, false);
  assert.deepEqual(due.calls, ['install-record:jellyfin']);
  // Nothing to clean up: nothing runs.
  const none = interruptedCleanup({ pending: false });
  await none.waitBeforeInstall();
  assert.deepEqual(none.calls, []);
  // A cleanup that outlasts the bound: the install goes on to its refusal, which says how to finish it now.
  const slow = interruptedCleanup({ pending: true, meta: null, hang: true });
  const started = Date.now();
  await slow.waitBeforeInstall(50);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(slow.state.pending, true);
  // An unclean cleanup waits its backoff: a second install does not run it again.
  const unclean = interruptedCleanup({ pending: true, meta: null });
  await unclean.waitBeforeInstall();
  assert.equal(unclean.state.pending, true);
  const waits = unclean.calls.filter(call => call.startsWith('wait:')).length;
  assert.equal(waits, 1);
  await unclean.waitBeforeInstall();
  assert.equal(unclean.calls.filter(call => call.startsWith('wait:')).length, waits);
});

test('a cleanup that failed is tried again after 1, 5 and 15 minutes, though passes in between found nothing due', async () => {
  // The network shield was off when the Control Panel came back, so the first cleanup failed at its DNS step.
  const f = interruptedCleanup({ pending: true, meta: null, now: 0, operations: { remaining: ['create-1'] } });
  const at = async (minutes: number) => { f.state.now = minutes * 60_000; await f.pass(); return f.tries(); };
  assert.equal(await at(0), 1);
  assert.equal(await at(0.5), 1, 'its backoff');
  assert.equal(await at(1), 2);
  assert.deepEqual([await at(1.5), await at(5.5)], [2, 2]);
  assert.equal(await at(6), 3);
  assert.equal(await at(20.5), 3);
  // What stopped it is gone by now: the cleanup ends.
  f.state.meta = { appId: 'jellyfin', lifecycleState: 'active', containers: [] };
  await at(21);
  assert.equal(f.state.pending, false);
});

test('passes that find no interrupted install do not stop the cleanup of a later one', async () => {
  const f = interruptedCleanup({ pending: false, meta: { appId: 'jellyfin', lifecycleState: 'active', containers: [] } });
  await f.pass();
  await f.pass();
  f.state.pending = true;
  await f.pass();
  assert.equal(f.state.pending, false);
});

test('passes while a cleanup runs join it', async () => {
  const f = interruptedCleanup({ pending: true, meta: null, hang: true });
  void f.pass();
  void f.pass();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.tries(), 1);
});
