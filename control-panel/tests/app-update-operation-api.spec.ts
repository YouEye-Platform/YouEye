import { transient } from '../src/lib/market/startup-failure';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as incusUnanswered from '../src/lib/incus/unanswered';
import * as inputRules from '../src/lib/market/app-format/inputs';
import * as queue from '../src/lib/market/app-queue';
import * as updateStages from '../src/lib/market/update-stages';
import * as householdLines from '../src/lib/market/household-lines';
import { appOpenUrl } from '../src/components/settings-shell/app-open-url';
import * as updateRows from '../src/components/settings-shell/update-rows';
import * as updateStages from '../src/lib/market/update-stages';
import { freeLifecycle } from './fixtures/free-lifecycle';

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const id = '12345678-1234-4234-8234-123456789abc';
const otherId = '12345678-1234-4234-8234-123456789abd';

// Match the repo's TypeScript-transpilation tests while replacing provider
// boundaries. Execute real route bodies and the real RBAC helper.
function load(path: string, dependencies: Record<string, unknown>, suffix = ''): Record<string, any> {
  const output = ts.transpileModule(readFileSync(join(root, path), 'utf8') + suffix, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    fileName: path,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name === 'next-intl') {
      const messages = JSON.parse(readFileSync(join(root, 'messages/en.json'), 'utf8'));
      return {useTranslations: (namespace = 'interface') => (key: string, values: Record<string, unknown> = {}) => {
        const text = String(messages[namespace]?.[key] ?? key);
        return text.replace(/\{(\w+)\}/g, (_m: string, name: string) => String(values[name] ?? ''));
      }};
    }
    if (/(^|\/)incus\/unanswered$/.test(name)) return incusUnanswered;
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

function operation(overrides = {}) {
  return {
    id, phase: 'recovery_required', committed: false, rolledBack: false,
    cleanupComplete: false, recoveryRequired: true, pending: true, errorCode: 'restore_failed',
    ...overrides,
  };
}

function fixture() {
  // The app queue keeps its jobs (and the update results) in its own folder; each fixture is a fresh box.
  queue.resetAppQueueForTests();
  queue.configureAppQueue({
    directory: join(mkdtempSync(join(tmpdir(), 'youeye-update-queue-')), 'app-queue'),
    hold: freeLifecycle.holdPlatformLifecycle, backupRunning: () => false, outside: (work) => work(), retryMs: 10,
  });
  const state = {
    session: { isAdmin: true } as { isAdmin: boolean; authMethod?: string } | null,
    csrf: true, reads: 0, updates: 0, recoveries: 0, installed: true,
    operation: null as ReturnType<typeof operation> | null,
    readError: false,
    update: async (_config: any, _emit: any): Promise<Record<string, unknown>> => ({ success: true }),
    recover: async (_appId: string, _id: string) => {},
  };
  const next = { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } };
  const rbac = load('src/lib/auth/rbac.ts', {
    'next/server': next, './session': { getSession: async () => state.session },
    '@/lib/identity/unavailable': { identityLooksUnavailable: () => false },
  });
  const dependencies: Record<string, any> = {
    'next/server': next,
    '@/lib/auth/rbac': rbac,
    '@/lib/auth/session': {
      verifyCSRFToken: async (token: string) => state.csrf
        && (token === 'csrf' || state.session?.authMethod === 'cli'),
    },
    '@/lib/market/installed-apps': { getInstalledApp: async () => state.installed ? {} : null },
    '@/lib/market/update-operations': {
      getAppUpdateOperation: () => {
        state.reads++;
        if (state.readError) throw new Error('secret journal /protected/path password=hidden');
        return state.operation;
      },
      recoverAppUpdateOperation: async (appId: string, operationId: string) => {
        state.recoveries++;
        await state.recover(appId, operationId);
      },
    },
    '@/lib/market/updater': {
      updateMarketApp: async (config: any, emit: any) => {
        state.updates++;
        return state.update(config, emit);
      },
    },
    '@/lib/market/update-admission': { withUserOperationLockWait: (work: () => unknown) => Promise.resolve().then(work) },
    '@/lib/market/install-tracker': { logOperationFailure: () => {}, describeErrorChainForLog: (error: unknown) => String(error) },
    '@/lib/market/app-format/inputs': inputRules,
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: (error: unknown) => error instanceof Error && /executor lock is busy|AppLifecycleBusyError/.test(`${error.name} ${error.message}`) },
    // The real display rule: messages and the Apps screen show a native app's version as "0.7".
    '@/lib/version': load('src/lib/version.ts', {}),
    '@/lib/market/app-queue': queue,
    '@/lib/market/update-stages': updateStages,
    '@/lib/market/household-lines': householdLines,
  };
  dependencies['@/lib/market/update-http'] = load('src/lib/market/update-http.ts', dependencies);
  dependencies['@/lib/market/update-http'].registerUpdateJobs();
  void queue.startAppQueue();
  Object.assign(dependencies, {
    '@/lib/auth': { getSession: async () => state.session },
    '@/lib/apps/definitions': { getAppDefinition: (appId: string) => appId === 'caddy' ? { id: 'caddy' } : undefined },
    '@/lib/apps/system-container-update': {}, '@/lib/apps/lxd-updater': {}, '@/lib/apps/lxd-updates': {},
    '@/lib/spine/client': {}, '@/lib/updates/state': {}, '@/lib/infrastructure/system-updater': {},
    '@/lib/health/issues': { assertNoCriticalIssues: async () => {} },
  });
  dependencies['@/lib/auth/session'].getSession = async () => state.session;
  return {
    state,
    canonical: load('src/app/api/apps/[name]/update/route.ts', dependencies).POST,
    settings: load('src/app/settings/api/apps/[appId]/update/route.ts', dependencies).POST,
    http: dependencies['@/lib/market/update-http'] as any,
    status: load('src/app/api/market/update/status/route.ts', dependencies).GET,
    recovery: load('src/app/api/market/update/recovery/route.ts', dependencies).POST,
    update: load('src/app/api/market/update/route.ts', dependencies).POST,
  };
}

function request(body: unknown = { appId: 'wiki', id }, token = 'csrf') {
  return new Request('https://youeye.test/api/market/update', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
    body: JSON.stringify(body),
  });
}
/**
 * A JSON caller gets 202 with its queued job; what the update then answered is kept with the job (`json`): the body
 * and status it would have answered when the update ran inside the request.
 */
async function queuedAnswer(response: Response): Promise<{ status: number; body: Record<string, any>; text: string }> {
  assert.equal(response.status, 202);
  const queued = await response.json() as { status: string; job: { id: string } };
  assert.equal(queued.status, 'queued');
  const outcome = await queue.waitForAppJob(queued.job.id);
  const json = outcome.result?.extra?.json as { body: Record<string, any>; status: number };
  return { status: json.status, body: json.body, text: JSON.stringify(json.body) };
}

const statusRequest = (appId = 'wiki') =>
  new Request(`https://youeye.test/api/market/update/status?appId=${encodeURIComponent(appId)}`);

test('status, update and recovery require an authenticated admin before accessing operations', async () => {
  for (const session of [null, { isAdmin: false }]) {
    const f = fixture();
    f.state.session = session;
    for (const [handler, req] of [[f.status, statusRequest()], [f.update, request()], [f.recovery, request()]] as const) {
      assert.equal((await handler(req)).status, session ? 403 : 401);
    }
    assert.equal(f.state.reads + f.state.updates + f.state.recoveries, 0);
  }
});

test('mutations verify CSRF before reading operations or updating/recovering', async () => {
  const f = fixture();
  f.state.csrf = false;
  assert.equal((await f.update(request())).status, 403);
  assert.equal((await f.recovery(request())).status, 403);
  assert.equal(f.state.reads + f.state.updates + f.state.recoveries, 0);
  f.state.csrf = true;
  assert.equal((await f.update(request(undefined, ''))).status, 403);
  assert.equal((await f.recovery(request(undefined, ''))).status, 403);
  // Status is read-only and does not need a CSRF token.
  assert.equal((await f.status(statusRequest())).status, 200);
});

test('CLI authentication delegates CSRF bypass to the established verifier', async () => {
  const f = fixture();
  f.state.session = { isAdmin: true, authMethod: 'cli' };
  f.state.operation = operation({ pending: false, cleanupComplete: true });
  assert.equal((await f.recovery(request(undefined, ''))).status, 200);
});

test('app and operation IDs are bounded and reject paths, malformed bodies and invalid UUIDs', async () => {
  const f = fixture();
  for (const appId of ['', '../wiki', 'Wiki', 'a'.repeat(64), 'wiki/db', 'wiki\n']) {
    assert.equal((await f.status(statusRequest(appId))).status, 400);
    assert.equal((await f.update(request({ appId }))).status, 400);
    assert.equal((await f.recovery(request({ appId, id }))).status, 400);
  }
  for (const invalid of [null, [], 'text', { appId: 42 }]) {
    assert.equal((await f.update(request(invalid))).status, 400);
  }
  for (const invalidId of ['', '../journal', 'a'.repeat(500), otherId.toUpperCase(), 123]) {
    assert.equal((await f.recovery(request({ appId: 'wiki', id: invalidId }))).status, 400);
  }
  const malformed = () => new Request('https://youeye.test/api/market/update', {
    method: 'POST', headers: { 'X-CSRF-Token': 'csrf' }, body: '{',
  });
  assert.equal((await f.update(malformed())).status, 400);
  assert.equal((await f.recovery(malformed())).status, 400);
  assert.equal(f.state.reads, 0);
});

test('status returns a no-store, explicitly projected operation or null without journal handles', async () => {
  const f = fixture();
  const empty = { market: true, result: null, results: [], running: false, queued: null };
  assert.deepEqual(await (await f.status(statusRequest())).json(), { operation: null, ...empty });
  f.state.operation = Object.assign(operation({ committed: true, phase: 'cleanup', recoveryRequired: false }), {
    checkpoints: [{ reference: '/secret/dump.sql' }], resources: ['private'], credentials: 'hidden',
  });
  const response = await f.status(statusRequest());
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(),
    { operation: operation({ committed: true, phase: 'cleanup', recoveryRequired: false }), ...empty });
  // A built-in app is updated by its own updater, which records no Market update.
  assert.equal((await (await f.status(statusRequest('caddy'))).json()).market, false);
  f.state.operation.errorCode = '/secret/path password=hidden';
  assert.equal((await (await f.status(statusRequest())).json()).operation.errorCode, null);
  f.state.readError = true;
  const failed = await f.status(statusRequest());
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /secret|protected|password|hidden/);
});

test('recovery refuses absent or stale operations and does not look up a supplied foreign ID', async () => {
  const f = fixture();
  assert.equal((await f.recovery(request())).status, 404);
  f.state.operation = operation();
  assert.equal((await f.recovery(request({ appId: 'wiki', id: otherId }))).status, 409);
  assert.equal(f.state.recoveries, 0);
});

test('recovery targets the current exact operation; repeated completed recovery is a no-op', async () => {
  const f = fixture();
  f.state.operation = operation();
  f.state.recover = async (appId, operationId) => {
    assert.equal(appId, 'wiki');
    assert.equal(operationId, id);
    f.state.operation = operation({
      phase: 'rolled_back', rolledBack: true, pending: false,
      cleanupComplete: true, recoveryRequired: false,
    });
  };
  assert.deepEqual(await (await f.recovery(request())).json(), { success: true });
  assert.deepEqual(await (await f.recovery(request())).json(), { success: true });
  assert.equal(f.state.recoveries, 2);
  assert.equal(f.state.updates, 0);
});

test('completed recovery clears only verified current health evidence without provider effects', async () => {
  const record: any = { id, appId: 'wiki', createdAt: '2026-01-01', cleanupComplete: true,
    rollbackVerifiedAt: '2026-01-01' };
  const records = [record];
  const resolved: string[] = [];
  const operations = load('src/lib/market/update-operations.ts', {
    './startup-failure': { transient },
    './install-tracker': { logOperationFailure: () => {} },
    './update-executor-lock': { isAppUpdateExecutorLockBusy: () => false },
    './update-admission': { appUpdateJournalStore: () => ({ read: () => record, list: () => records }),
      withAppLifecycle: () => { throw new Error('Completed recovery must not acquire a provider executor'); } },
    './update-transaction': {}, './update-provider': {},
    '../pointer/release-metadata': { PointerReleaseMetadataProvider: class { constructor() { throw new Error('Completed recovery must not create a Pointer provider'); } } },
    './update-release-metadata': { ReleaseMetadataUpdateProvider: class { constructor() { throw new Error('Completed recovery must not create a release provider'); } } },
    '@/lib/health/issues': { resolveIssue: async (issue: string) => { resolved.push(issue); }, observeIssue: async () => {} },
  });
  await operations.recoverAppUpdateOperation('wiki', id);
  assert.deepEqual(resolved, ['app.wiki.update-recovery']);
  record.rollbackVerifiedAt = undefined;
  await assert.rejects(operations.recoverAppUpdateOperation('wiki', id), /not verified complete/);
  record.commit = { at: '2026-01-01' };
  await operations.recoverAppUpdateOperation('wiki', id);
  records.push({ id: otherId, appId: 'wiki', createdAt: '2026-01-02', cleanupComplete: false });
  await assert.rejects(operations.recoverAppUpdateOperation('wiki', id), /not verified complete/);
  assert.equal(resolved.length, 2);
});

test('committed cleanup can be retried without starting another update', async () => {
  const f = fixture();
  f.state.operation = operation({ committed: true, phase: 'cleanup', recoveryRequired: false });
  f.state.recover = async () => { f.state.operation = operation({ committed: true, pending: false, cleanupComplete: true }); };
  assert.equal((await f.update(request())).status, 409);
  assert.equal((await f.recovery(request())).status, 200);
  assert.equal(f.state.updates, 0);
  assert.equal(f.state.recoveries, 1);
});

test('a busy or failed recovery returns a safe retry response and preserves pending evidence', async () => {
  const f = fixture();
  f.state.operation = operation();
  f.state.recover = async () => { throw new Error('password=hidden /secret/dump.sql journal-handle'); };
  const response = await f.recovery(request());
  assert.equal(response.status, 409);
  assert.doesNotMatch(await response.text(), /hidden|secret|dump.sql|journal-handle/);
  assert.equal((await (await f.status(statusRequest())).json()).operation.pending, true);
  assert.equal((await f.update(request())).status, 409);
  assert.equal(f.state.updates, 0);
});

test('repeated update requests observe pending state and cannot start a second update', async () => {
  const f = fixture();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  f.state.update = async () => {
    f.state.operation = operation({ phase: 'applying', recoveryRequired: false });
    await gate;
    f.state.operation = operation({ phase: 'committed', committed: true, pending: false, cleanupComplete: true, recoveryRequired: false });
    return { success: true };
  };
  const first = await f.update(request());
  assert.equal(first.headers.get('content-type'), 'text/event-stream');
  assert.equal((await f.update(request())).status, 409);
  assert.equal(f.state.updates, 1);
  finish();
  assert.match(await first.text(), /"stage":"completed"/);
});

test('a second update of an app started while one runs waits its turn instead of failing', async () => {
  const f = fixture();
  let running = 0;
  let mutations = 0;
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  f.state.update = async () => {
    if (running) throw new Error('App update executor lock is busy');
    running++;
    mutations++;
    if (mutations === 1) await gate;
    running--;
    return { success: true };
  };
  const first = await f.update(request());
  const second = await f.update(request());
  const firstText = first.text();
  const secondText = second.text();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(mutations, 1, 'the second waits while the first runs');
  finish();
  assert.match(await firstText, /"stage":"completed"/);
  const text = await secondText;
  assert.match(text, /"stage":"queued"/);
  assert.match(text, /"stage":"completed"/);
  assert.doesNotMatch(text, /operation_in_progress|"stage":"failed"/);
  assert.equal(mutations, 2);
});

// The 30 s cutoff is gone: updates of four apps started together all finish, one after another, in order.
test('updates of four apps started at once all finish in order, none refused busy', async () => {
  const f = fixture();
  const order: string[] = [];
  let running = 0;
  f.state.update = async (config: any) => {
    if (running) throw new Error('App update executor lock is busy');
    running++;
    order.push(config.appId);
    await new Promise((resolve) => setTimeout(resolve, 15));
    running--;
    return { success: true, operationId: id };
  };
  const apps = ['wiki', 'notes', 'photos', 'media'];
  const responses = await Promise.all(apps.map((appId) => f.update(request({ appId }))));
  const texts = await Promise.all(responses.map((response) => response.text()));
  assert.deepEqual(order, apps);
  texts.forEach((text, index) => {
    assert.match(text, /"stage":"completed"/);
    assert.doesNotMatch(text, /operation_in_progress|"stage":"failed"/);
    if (index > 0) assert.ok(text.includes(`"after":{"appId":"${apps[index - 1]}"`), 'a waiting update says what it waits after');
  });
  assert.match(texts[3], /"position":3/);
});

test('concurrent recovery requests respect the parent executor without a second recovery mutation', async () => {
  const f = fixture();
  f.state.operation = operation();
  let mutations = 0;
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  f.state.recover = async () => {
    if (mutations) throw new Error('App update executor lock is busy');
    mutations++;
    await gate;
    f.state.operation = operation({ cleanupComplete: true, pending: false });
  };
  const first = f.recovery(request());
  // Yield until the first handler has entered the mocked executor.
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((await f.recovery(request())).status, 409);
  assert.equal(mutations, 1);
  finish();
  assert.equal((await first).status, 200);
  assert.equal(f.state.updates, 0);
});

test('SSE never exposes provider output or reports intermediate steps as update success', async () => {
  const f = fixture();
  f.state.update = async (_config, emit) => {
    emit({ status: 'success', step: 1, totalSteps: 2, message: 'password=hidden /secret/provider.log' });
    f.state.operation = operation({ committed: true, phase: 'cleanup', recoveryRequired: false });
    return { success: true };
  };
  const text = await (await f.update(request({ appId: 'wiki', confirm_switch: true }))).text();
  assert.match(text, /"stage":"pending"/);
  assert.doesNotMatch(text, /"stage":"completed"|hidden|secret|provider.log/);
  f.state.operation = null;
  f.state.update = async () => { throw Object.assign(new Error('/secret'), { code: 'unsupported-shared-resource' }); };
  assert.match(await (await f.update(request())).text(), /storage or its database has writers outside this app/);
});

// A client whose stream dropped reads the update's own outcome from the status: running until the update returns,
// then its result as the stream said it.
test('status records each update\'s returned result, on the stream and in JSON', async () => {
  const f = fixture();
  const read = async () => await (await f.status(statusRequest())).json();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const failedAfterCommit = 'The new version is installed and the app is open, but a step after the update failed; the '
    + 'cause is in the Control Panel log.';
  f.state.update = async () => {
    f.state.operation = operation({ phase: 'applying', recoveryRequired: false });
    await gate;
    // Committed and cleaned up; then a step after the update (access reconciliation) threw.
    f.state.operation = operation({ phase: 'committed', committed: true, pending: false, cleanupComplete: true,
      recoveryRequired: false });
    return { success: false, operationId: id, errorCode: 'committed-post-update-failed', error: '/secret' };
  };
  const streamed = await f.update(request());
  assert.deepEqual({ running: (await read()).running, result: (await read()).result }, { running: true, result: null });
  finish();
  const text = await streamed.text();
  assert.match(text, /"stage":"failed"/);
  const status = await read();
  assert.equal(status.running, false);
  assert.deepEqual({ ...status.result, at: typeof status.result.at }, { operationId: id, success: false,
    errorCode: 'committed-post-update-failed', message: failedAfterCommit, at: 'string' });
  assert.ok(text.includes(JSON.stringify(failedAfterCommit)));

  // Left pending as it returned: the result says so (not a success) and names the recovery.
  f.state.operation = null;
  f.state.update = async () => {
    f.state.operation = operation({ committed: true, phase: 'cleanup', recoveryRequired: false, reopened: true });
    return { success: true, operationId: otherId };
  };
  assert.match(await (await f.update(request())).text(), /"stage":"pending"/);
  assert.deepEqual((({ at: _at, ...rest }) => rest)((await read()).result), { operationId: otherId, success: false,
    errorCode: 'operation_pending', message: 'The new version is installed and the app is open; removing the update\'s '
      + 'recovery points did not finish. Retry recovery (youeye app recover wiki); the cause is in the Control Panel '
      + 'log.' });

  // The dashboard's JSON answer is recorded the same way, a success with its operation included.
  f.state.operation = null;
  f.state.update = async () => {
    f.state.operation = operation({ phase: 'committed', committed: true, pending: false, cleanupComplete: true,
      recoveryRequired: false });
    return { success: true, operationId: id };
  };
  const json = await queuedAnswer(await f.http.handleMarketUpdate(request(), 'wiki', 'json'));
  assert.equal(json.status, 200);
  assert.deepEqual((({ at: _at, ...rest }) => rest)((await read()).result),
    { operationId: id, success: true, errorCode: null, message: "Update complete; the app's data was kept." });

  // A refusal thrown before any operation is recorded too, without one.
  f.state.operation = null;
  f.state.update = async () => { throw Object.assign(new Error('/secret'), { code: 'unsupported-shared-resource' }); };
  await (await f.update(request())).text();
  const refused = (await read()).result;
  assert.equal(refused.operationId, null);
  assert.equal(refused.errorCode, 'unsupported-shared-resource');
  assert.match(refused.message, /writers outside this app/);
  assert.equal((await read()).running, false);

  // Every result stays readable by its operation (newest last): a later update of the app does not hide the first
  // one's failure from a client still following it.
  const kept = (await read()).results as Array<{ operationId: string | null; errorCode: string | null }>;
  assert.deepEqual(kept.map((r) => r.operationId), [id, otherId, id, null]);
  assert.equal(kept[0].errorCode, 'committed-post-update-failed');

  // The stream names this update's operation with its progress, once the operation exists.
  f.state.operation = null;
  f.state.update = async (_config, emit) => {
    emit({ step: 1, totalSteps: 4, status: 'running', message: 'before the operation' });
    f.state.operation = operation({ phase: 'applying', recoveryRequired: false });
    emit({ step: 2, totalSteps: 4, status: 'running', message: 'with the operation' });
    f.state.operation = operation({ phase: 'committed', committed: true, pending: false, cleanupComplete: true,
      recoveryRequired: false });
    return { success: true, operationId: id };
  };
  const named = await (await f.update(request())).text();
  const progress = named.split('\n').filter((line) => line.startsWith('data: ') && line.includes('"rebuilding"'));
  assert.equal(progress.length, 2);
  assert.ok(!progress[0].includes('operationId'));
  assert.ok(progress[1].includes(`"operationId":"${id}"`));

  // A thrown code that is not a plain identifier is not recorded.
  f.state.update = async () => { throw Object.assign(new Error('x'), { code: 'Not A Code / with spaces' }); };
  await (await f.update(request())).text();
  assert.equal((await read()).result.errorCode, null);
});

test('an update that needs values passes them on, and answers with the inputs to ask for', async () => {
  const f = fixture();
  const configs: any[] = [];
  const prompt = [{ name: 'api_key', label: 'API key', secret: true, required: true }];
  f.state.update = async (config: any) => {
    configs.push(config);
    if (config.inputs?.api_key) return { success: true, operationId: id };
    return { success: false, errorCode: 'input-required', error: 'Demo needs a value before it can update: API key (api_key).', inputs: prompt };
  };
  const streamed = await (await f.update(request({ appId: 'wiki' }))).text();
  assert.match(streamed, /"code":"input-required"/);
  assert.ok(streamed.includes(JSON.stringify(prompt)));
  const json = await queuedAnswer(await f.settings(request({}), { params: Promise.resolve({ appId: 'wiki' }) }));
  assert.equal(json.status, 409);
  const body = json.body;
  assert.equal(body.code, 'input-required');
  assert.deepEqual(body.inputs, prompt);
  assert.equal((await f.update(request({ appId: 'wiki', inputs: { api_key: 'a\nb' } }))).status, 400);
  assert.equal((await f.update(request({ appId: 'wiki', inputs: ['x'] }))).status, 400);
  await (await f.update(request({ appId: 'wiki', inputs: { api_key: ' k ' } }))).text();
  assert.deepEqual(configs.at(-1).inputs, { api_key: 'k' });
  assert.equal(configs[0].inputs, undefined);
});

test('an unavailable status fails closed before update; missing installed apps return 404', async () => {
  const f = fixture();
  f.state.readError = true;
  assert.equal((await f.update(request())).status, 503);
  assert.equal(f.state.updates, 0);
  f.state.readError = false;
  f.state.installed = false;
  assert.equal((await f.update(request())).status, 404);
});

function uiFixture(op: ReturnType<typeof operation> | null, updateAvailable = false, unavailable = false) {
  const app = { id: 'wiki', displayName: 'Wiki', category: 'user', icon: 'book', updateAvailable };
  const values: any[] = [
    [app], false, false, new Map(), new Map([['wiki', op]]),
    unavailable ? new Set(['wiki']) : new Set(), new Set(), null, false, false,
  ];
  let index = 0;
  const activeRequests = { current: new Set<string>() };
  const stub = () => null;
  const dependencies = {
    react: {
      useState: () => {
        const slot = index++;
        return [values[slot], (value: any) => { values[slot] = typeof value === 'function' ? value(values[slot]) : value; }];
      },
      useRef: () => activeRequests,
      useMemo: (fn: () => unknown) => fn(), useCallback: (fn: unknown) => fn, useEffect: () => {},
    },
    'react/jsx-runtime': require('react/jsx-runtime'),
    'next/link': { default: stub },
    'next/navigation': { useRouter: () => ({ push: stub, replace: stub }), useSearchParams: () => new URLSearchParams() },
    'lucide-react': new Proxy({}, { get: () => stub }),
    '@youeye/branding/app-icon': { AppIcon: () => null },
    '@/components/ui/button': { Button: ({ children, ...props }: any) => React.createElement('button', props, children) },
    '@/components/ui/badge': { Badge: stub },
    '@/components/ui/alert': { Alert: stub },
    '@/components/ui/confirm-dialog': { ConfirmDialog: stub },
    '@/components/ui/label': { Label: stub },
    '@/components/ui/select': {},
    '@/components/ui/switch': {},
    '@/components/ui/input': {},
    '@/components/market/app-access-settings': {},
    '@/components/market/auto-update-standing': {
      useAutoUpdateOverview: () => ({ overview: null, reload: async () => {} }),
      useAutoUpdateStandingText: () => () => null,
    },
    '@/components/market/app-management': { AppUninstall: () => React.createElement('button', null, 'Remove…') },
    '@/components/market/app-devices': { AppDevices: () => null },
    '@/components/market/app-remote-access': { AppRemoteAccess: () => null },
    '@/components/market/app-inputs': {
      AppInputs: () => null, InputFields: stub, inputProblem: () => null, missingInputs: () => [], typedInputs: (values: unknown) => values,
    },
    '@/components/market/app-ports': { AppPorts: () => null },
    '@/components/market/ai-job-list': { AIJobList: () => null, AIJobPreviewList: () => null, useAIJobText: () => ({}) },
    '@/lib/pointer/model-jobs': { aiJobsPreview: () => [] },
    '@/lib/market/install-ai-settings': { installAIGroupUsable: () => true },
    '@/components/market/app-notifications': { AppNotifications: () => null },
    '@/lib/market/household-lines': householdLines,
    '@/components/market/household-folder-lines': { HouseholdFolderLines: () => null, useFolderRefusals: () => () => '' },
    './app-section': { AppSection: ({ children }: any) => React.createElement('section', null, children), groupClass: '', selectClass: '' },
    './app-tabs': {},
    './app-tab-navigation': { AppTabBar: stub, AppOverview: stub },
    './app-connections': { AppConnections: stub },
    './app-connections-model': { approvableCount: () => 0 },
    // The Apps list's shared suggestion list: empty, never fetched here.
    './connection-suggestions-store': { connectionSuggestions: { current: () => null, refresh: async () => null, subscribe: () => () => {} } },
    '@/components/setup/WordArtPickerInline': {},
    '@/components/market/update-blocked': { UpdateBlockedNote: stub },
    // The app queue: nothing waits or runs.
    '@/components/market/app-queue-status': {
      useAppQueue: () => ({ jobs: [], blockedBy: null, loaded: true }), activeJobOf: () => null,
      refreshAppQueue: async () => {}, QueuedNote: () => null,
      useUpdateStageText: () => (progress: { message?: string } | undefined, fallback = '') => progress?.message || fallback,
    },
    './api-base': {},
    './app-open-url': { appOpenUrl },
    './update-rows': updateRows,
    '@/lib/market/update-stages': updateStages,
    './section-reads': {},
    './page-header': { PageHeader: stub },
    './update-channels': {},
    '@/lib/version': load('src/lib/version.ts', {}),
    '@/lib/usage/address': load('src/lib/usage/address.ts', {}),
  };
  const client = load('src/components/settings-shell/apps-client.tsx', dependencies, '\nexport { AdminAppSections };');
  return {
    app, values,
    tree: () => { index = 0; return client.AdminAppSections({ onOpen: stub, part: 'updates' }); },
    html: () => {
      index = 0;
      return renderToStaticMarkup(React.createElement(client.AdminAppSections, { onOpen: stub, part: 'updates' }));
    },
  };
}

function buttons(tree: any): any[] {
  if (Array.isArray(tree)) return tree.flatMap(buttons);
  if (!React.isValidElement(tree)) return [];
  const props = tree.props as any;
  return [...(props.onClick ? [tree] : []), ...buttons(props.children)];
}
function buttonLabel(button: any) {
  return React.Children.toArray(button.props.children).filter((child) => typeof child === 'string').join('');
}

test('existing update UI renders pending and cleanup recovery even without an update badge', () => {
  const recovery = uiFixture(operation()).html();
  assert.match(recovery, /Wiki/);
  assert.doesNotMatch(recovery, /Remove…/);
  assert.match(uiFixture(operation({ recoveryFailed: true })).html(), /Remove…/);
  assert.match(recovery, /Retry recovery/);
  assert.match(recovery, /Recovery required/);
  assert.match(recovery, /disabled=""/);
  assert.match(recovery, /Writable shared storage.*preflight/);
  const cleanup = uiFixture(operation({ phase: 'cleanup', committed: true, recoveryRequired: false })).html();
  assert.match(cleanup, /Update committed; cleanup is pending/);
  assert.match(cleanup, /Retry recovery/);
  assert.doesNotMatch(cleanup, /Update complete/);
});

test('recovery UI sends the exact operation and CSRF token once on repeated clicks', async (t) => {
  const ui = uiFixture(operation());
  const calls: { url: string; options?: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    calls.push({ url: input, options });
    if (input === '/settings/api/auth/csrf') return Response.json({ csrfToken: 'csrf' });
    if (input === '/api/market/update/recovery') return Response.json({ success: true });
    if (input.startsWith('/api/market/update/status')) {
      return Response.json({ operation: operation({ rolledBack: true, pending: false, cleanupComplete: true }) });
    }
    if (input === '/api/apps/unified') return Response.json({ apps: [ui.app] });
    throw new Error(`Unexpected request ${input}`);
  });
  const retry = buttons(ui.tree()).find((button) => buttonLabel(button) === 'Retry recovery');
  assert.ok(retry);
  await Promise.all([retry.props.onClick(), retry.props.onClick()]);
  const recoveries = calls.filter((call) => call.url === '/api/market/update/recovery');
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].options?.method, 'POST');
  assert.equal(new Headers(recoveries[0].options?.headers).get('X-CSRF-Token'), 'csrf');
  assert.deepEqual(JSON.parse(recoveries[0].options?.body as string), { appId: 'wiki', id });
  assert.equal(calls.some((call) => call.url === '/api/market/update'), false);
  assert.ok(calls.some((call) => call.url === '/api/market/update/status?appId=wiki'));
  assert.equal((ui.values[4] as Map<string, any>).get('wiki').rolledBack, true);
});

test('pending or unavailable status disables updates and the click handler cannot bypass the guard', async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => { calls.push(input); return Response.json({}); });
  for (const ui of [uiFixture(operation(), true), uiFixture(null, true, true)]) {
    const update = buttons(ui.tree()).find((button) => ['Pending', 'Update'].includes(buttonLabel(button)));
    assert.ok(update);
    assert.equal(update.props.disabled, true);
    await update.props.onClick();
  }
  assert.deepEqual(calls, []);
});

test('the Market update UI handles a truncated SSE stream as interrupted and refreshes durable status', async (t) => {
  const ui = uiFixture(null, true);
  const calls: { url: string; options?: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    calls.push({ url: input, options });
    if (input === '/settings/api/auth/csrf') return Response.json({ csrfToken: 'csrf' });
    if (input === '/api/market/update') {
      return new Response('event: update\ndata: {"stage":"rebuilding","message":"Updating application...","progress":10}\n\n');
    }
    if (input.startsWith('/api/market/update/status')) return Response.json({ operation: operation() });
    if (input === '/api/apps/unified') return Response.json({ apps: [ui.app] });
    throw new Error(`Unexpected request ${input}`);
  });
  const update = buttons(ui.tree()).find((button) => buttonLabel(button) === 'Update');
  assert.ok(update);
  await Promise.all([update.props.onClick(), update.props.onClick()]);
  const updates = calls.filter((call) => call.url === '/api/market/update');
  assert.equal(updates.length, 1);
  assert.deepEqual(JSON.parse(updates[0].options?.body as string), { appId: 'wiki' });
  assert.equal((ui.values[3] as Map<string, any>).get('wiki').status, 'failed');
  assert.equal((ui.values[4] as Map<string, any>).get('wiki').recoveryRequired, true);
  assert.match(ui.html(), /Retry recovery/);
});

for (const [route, parameter] of [['canonical', 'name'], ['settings', 'appId']] as const) {
  test(`${route} Market updates require admin and CSRF on every route`, async () => {
    const f = fixture();
    const params = { params: Promise.resolve({ [parameter]: 'wiki' }) };
    f.state.session = { isAdmin: false };
    assert.equal((await f[route](request(), params)).status, 403);
    assert.equal(f.state.updates, 0);
    f.state.session = { isAdmin: true };
    f.state.csrf = false;
    assert.equal((await f[route](request(), params)).status, 403);
    assert.equal(f.state.updates, 0);
  });
  test(`${route} uses durable pending state and sanitized final outcome`, async () => {
    const f = fixture();
    const params = { params: Promise.resolve({ [parameter]: 'wiki' }) };
    f.state.operation = operation();
    assert.equal((await f[route](request(), params)).status, 409);
    assert.equal(f.state.updates, 0);
    f.state.operation = null;
    f.state.update = async (_config, emit) => {
      emit({ status: 'success', step: 1, totalSteps: 2, message: 'secret-provider-output' });
      f.state.operation = operation({ committed: true, phase: 'cleanup' });
      return { success: true };
    };
    const answer = async (response: Response) => response.status === 202 ? (await queuedAnswer(response)).text : await response.text();
    const text = await answer(await f[route](request(), params));
    assert.match(text, /pending/);
    assert.doesNotMatch(text, /secret-provider-output|"stage":"completed"|"status":"success"/);
    f.state.operation = null;
    f.state.update = async () => { throw new Error('secret-provider-output'); };
    assert.doesNotMatch(await answer(await f[route](request(), params)), /secret-provider-output/);
  });
}
