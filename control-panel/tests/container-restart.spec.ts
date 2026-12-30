/**
 * Restarting one container (docs/control-panel.md "Usage"): one way per kind, under the locks that exist. The real
 * admission locks and app lifecycle over a fake Incus.
 */
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import * as incusServer from '../src/lib/incus/server';
import * as executorLock from '../src/lib/market/update-executor-lock';
import * as journalStore from '../src/lib/market/update-journal';
import * as parts from '../src/lib/containers/parts';
import * as snapshot from '../src/lib/incus/snapshot';
import * as operations from '../src/lib/incus/operations';
import * as order from '../src/lib/apps/container-order';
import * as busy from '../src/lib/http/lifecycle-busy';
import * as systemLock from '../src/lib/infrastructure/system-container-lock';
import * as inventory from '../src/lib/containers/inventory';
import { loadSource } from './fixtures/update-provider-harness';

const home = mkdtempSync(path.join(tmpdir(), 'youeye-restart-'));
const journal = path.join(home, 'journal');
mkdirSync(journal, { mode: 0o700 });
process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR = journal;
process.env.INCUS_SOCKET = path.join(home, 'incus.sock');

/** The fake Incus: each container's state, and what was asked of it. */
const states = new Map<string, string>();
const asked: string[] = [];
const incus = http.createServer((request, response) => {
  const url = new URL(request.url ?? '', 'http://incus');
  const [, , , name, what] = url.pathname.split('/');
  const answer = (code: number, body: object) => { response.writeHead(code, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
  let text = '';
  request.on('data', (chunk) => { text += chunk; });
  request.on('end', () => {
    if (!states.has(name)) return answer(404, { type: 'error', error: 'not found', error_code: 404 });
    if (request.method === 'PUT' && what === 'state') {
      const { action } = JSON.parse(text) as { action: string };
      asked.push(`${action} ${name}`);
      states.set(name, action === 'stop' ? 'Stopped' : 'Running');
      return answer(200, { type: 'sync', status_code: 200, metadata: {} });
    }
    answer(200, { type: 'sync', status_code: 200, metadata: what === 'state' ? { status: states.get(name), pid: 1 } : { name, status: states.get(name), config: {}, expanded_devices: {}, devices: {} } });
  });
}).listen(process.env.INCUS_SOCKET);
after(() => { incus.close(); rmSync(home, { recursive: true, force: true }); });

const records = new Map<string, Record<string, unknown>>();
let damaged: string[] = [];
const record = (appId: string, containers: string[], more: Record<string, unknown> = {}) => records.set(appId, {
  appId, lifecycleState: 'active', storageVolumes: [],
  containers: containers.map((name, i) => ({ name: i ? 'db' : 'main', containerName: name, type: 'oci', primary: i === 0, role: i ? 'database' : 'app' })), ...more });
/** The box's install records, in memory. */
const metadata = {
  scanInstalledApps: async () => ({ apps: [...records.values()], damaged }), readInstallMetadata: async (appId: string) => records.get(appId) ?? null,
  listReadableInstalledApps: async () => [...records.values()], saveInstallMetadata: async () => undefined,
};

const admission = loadSource('lib/market/update-admission.ts', (name) => {
  if (name === './metadata') return metadata;
  if (name === '../incus/server') return incusServer;
  if (name === './update-executor-lock') return executorLock;
  if (name === './update-journal') return journalStore;
  if (name === '../containers/parts') return parts;
  if (name === 'node:async_hooks') return { AsyncLocalStorage };
  if (name === 'node:path') return { default: path };
  if (name === 'node:fs') return fs;
  throw new Error(name);
}) as typeof import('../src/lib/market/update-admission');
const lifecycle = loadSource('lib/apps/lifecycle.ts', (name) => {
  if (name === '@/lib/market/ai-switch') return { aiTurnedOff: () => false };
  if (name === '@/lib/market/metadata') return metadata;
  if (name === '@/lib/incus/server') return incusServer;
  if (name === '@/lib/incus/snapshot') return snapshot;
  if (name === '../incus/operations') return operations;
  if (name === './container-order') return order;
  if (name === '@/lib/market/update-admission') return admission;
  if (name === './app-reconciler') return { appReconciler: () => ({ resetCrashLoop: (appId: string) => { settled.push(`fresh count ${appId}`); } }) };
  if (name === '@/lib/incus/default-route-repair') return { repairDefaultRouteAfterStart: async (container: string) => { settled.push(`route ${container}`); } };
  if (name === '@/lib/market/propagation') return { clearEnvRestartPending: async (container: string) => { settled.push(`mark ${container}`); } };
  if (name === '@/lib/bridges/manager') return { requestRewire: (appId: string) => { settled.push(`connections ${appId}`); } };
  if (name === 'crypto') return crypto;
  if (/pointer\/managed-apps|ui\/app-status/.test(name)) return {};
  throw new Error(name);
});
const settled: string[] = [];
const { AppUpdateExecutorLock } = executorLock;

/** A user's wait for a lock, short here. */
const quick = { ...admission, USER_OPERATION_LOCK_WAIT_MS: 80, withUserOperationLockWait: <T>(work: () => T | Promise<T>) => admission.withUserOperationLockWait(work, { timeoutMs: 80, pollMs: 20 }) };
const spine: string[] = [];
let duringSpine: () => Promise<void> = async () => undefined;
let kept: string[] = [];
const restart = loadSource('lib/containers/restart.ts', (name) => {
  if (name === '@/lib/market/update-admission') return quick;
  if (name === '@/lib/market/metadata') return metadata;
  if (name === '@/lib/apps/lifecycle') return lifecycle;
  if (name === '@/lib/incus/server') return incusServer;
  if (name === '@/lib/incus/default-route-repair') return { repairDefaultRouteAfterStart: async () => undefined };
  if (name === '@/lib/infrastructure/system-container-lock') return systemLock;
  if (name === './parts') return parts;
  if (name === './inventory') return inventory;
  if (name === './read') {
    return { readInventory: async () => {
      const { apps, damaged } = await metadata.scanInstalledApps();
      return { inventory: inventory.buildInventory({ apps: apps as never[], damaged, issues: [], held: () => false, names: new Map(), retained: [],
        instances: [...states].map(([name, status]) => ({ name, status, project: 'default', config: kept.includes(name) ? { 'user.youeye.update_operation': 'op', 'user.youeye.app_id': 'photos' } : {} })) }) };
    } };
  }
  if (name === '@/lib/spine/client') {
    return { spineClient: {
      ensureCoreUI: async (options: object) => { spine.push(`ui ${JSON.stringify(options)}`); await duringSpine(); }, restartIdentity: async () => { spine.push('id'); },
      restartControl: async (delay: number) => { spine.push(`control ${delay}`); } } };
  }
  throw new Error(name);
});
let who: 'admin' | 'member' | 'nobody' = 'admin';
const refuse = (status: number) => ({ error: Response.json({ error: 'no' }, { status }) });
const load = (file: string) => loadSource(file, (name) => {
  if (name === 'next/server') return { NextResponse: Response };
  if (name === '@/lib/auth/rbac') {
    return { requireAdminCsrf: async (request: Request) => (who === 'nobody' ? refuse(401) : who === 'member' ? refuse(403)
      : request.headers.get('X-CSRF-Token') === 'valid' ? { session: { isAdmin: true } } : refuse(403)) };
  }
  if (name === '@/lib/auth') return { getSession: () => ({ isAdmin: who === 'admin' }), verifyCSRFToken: (value: string) => value === 'valid' };
  if (name === '@/lib/containers/restart') return restart;
  if (name === '@/lib/http/lifecycle-busy') return busy;
  throw new Error(name);
});
const containerRoute = load('app/api/containers/[project]/[name]/restart/route.ts');
const serviceRoute = load('app/api/health/services/[slug]/restart/route.ts');
const request = (csrf: string) => new Request('https://box.example', { method: 'POST', headers: { 'X-CSRF-Token': csrf } });
const post = (name: string, project = 'default', csrf = 'valid'): Promise<Response> => containerRoute.POST(request(csrf), { params: Promise.resolve({ project, name }) });
const service = (slug: string, csrf = 'valid'): Promise<Response> => serviceRoute.POST(request(csrf), { params: Promise.resolve({ slug }) });

beforeEach(() => {
  states.clear(); asked.length = 0; spine.length = 0; settled.length = 0; kept = []; damaged = []; who = 'admin';
  for (const { container } of parts.YOUEYE_PARTS) states.set(container, 'Running');
  for (const name of ['app-photos', 'app-photos-db', 'app-notes', 'try-one', 'app-photos-old']) states.set(name, 'Running');
  record('photos', ['app-photos', 'app-photos-db']);
  record('notes', ['app-notes'], { enabled: false, desiredState: 'stopped' });
});

test('an app\'s container: only that one is restarted, the others of its app run on', async () => {
  assert.equal((await post('app-photos-db')).status, 200);
  assert.deepEqual(asked, ['stop app-photos-db', 'start app-photos-db']);
  assert.deepEqual(settled, ['fresh count photos', 'route app-photos-db', 'mark app-photos-db'], 'with its default route and its restart mark');
  assert.equal((await post('app-photos')).status, 200);
  assert.ok(settled.includes('connections photos'));
});

test('YouEye\'s parts, each its own way, from Usage and from Services', async () => {
  for (const ask of [(slug: string) => service(slug), (slug: string) => post(parts.YOUEYE_PARTS.find((part) => part.restart === slug)!.container)]) {
    asked.length = 0; spine.length = 0;
    for (const slug of ['pihole', 'caddy', 'postgres', 'pointer', 'ui', 'id', 'control-panel']) {
      const answer = await ask(slug);
      assert.equal(answer.status, 200, slug);
      assert.equal((await answer.json()).success, true, slug);
    }
    assert.deepEqual(asked, ['restart youeye-pihole', 'restart youeye-caddy', 'restart youeye-postgres', 'restart youeye-pointer']);
    assert.deepEqual(spine, ['ui {"start":true,"restart":true}', 'id', 'control 5']);
  }
});

test('a YouEye part that is stopped is started', async () => {
  states.set('youeye-caddy', 'Stopped');
  assert.equal((await service('caddy')).status, 200);
  assert.deepEqual(asked, ['start youeye-caddy']);
});

test('an app\'s damaged record doesn\'t keep a YouEye part from restarting', async () => {
  damaged = ['broken'];
  assert.equal((await service('postgres')).status, 200);
});

test('refused, with why: a part YouEye restarts itself, an app that is off, one that is stopped, a kept and an unknown one', async () => {
  kept = ['app-photos-old'];
  states.set('app-photos-old', 'Stopped');
  states.set('app-photos-db', 'Stopped');
  for (const [name, code] of [['youeye-api', 'restarts_itself'], ['youeye-drive', 'restarts_itself'], ['app-notes', 'app_off'], ['app-photos-db', 'not_running'],
    ['app-photos-old', 'not_restarted_here'], ['try-one', 'not_restarted_here']]) {
    const answer = await post(name);
    assert.deepEqual([name, answer.status, (await answer.json()).code], [name, 409, code]);
  }
  assert.deepEqual(asked, []);
  assert.deepEqual(spine, []);
});

test('a container that doesn\'t exist, another project, a name that is a path: 404, and Incus is not asked', async () => {
  for (const [name, project] of [['app-nothing', 'default'], ['app-photos', 'lab'], ['..', 'default'], ['app-photos/state', 'default']]) {
    assert.equal((await post(name, project)).status, 404, `${project}/${name}`);
  }
  for (const slug of ['spine', 'api', 'drive', '__proto__', 'nothing']) assert.equal((await service(slug)).status, 400, slug);
  assert.deepEqual(asked, []);
});

test('without the CSRF token, a member and nobody: refused before anything is read', async () => {
  assert.equal((await post('app-photos', 'default', 'wrong')).status, 403);
  assert.equal((await service('caddy', 'wrong')).status, 403);
  who = 'member';
  assert.equal((await post('app-photos')).status, 403);
  who = 'nobody';
  assert.equal((await post('app-photos')).status, 401);
  assert.equal((await service('caddy')).status, 401);
  assert.deepEqual(asked, []);
});

test('409 for every part and app container while a System update holds the box', async () => {
  const update = AppUpdateExecutorLock.acquire(path.join(journal, 'core-lifecycle.flock'));
  try {
    for (const { restart: slug, container } of parts.YOUEYE_PARTS) {
      if (!slug) continue;
      const answer = await service(slug);
      assert.deepEqual([slug, answer.status, (await answer.json()).code], [slug, 409, 'operation_in_progress']);
      assert.equal((await post(container)).status, 409, container);
    }
    const answer = await post('app-photos-db');
    assert.equal(answer.status, 409);
    assert.match((await answer.json()).error, /Another operation is in progress/);
  } finally { update.release(); }
  assert.deepEqual(asked, []);
  assert.deepEqual(spine, []);
});

test('409 while the app\'s update, or a part\'s own update or backup, holds it', async () => {
  let let_go!: () => void;
  const held = new Promise<void>((done) => { let_go = done; });
  const update = admission.withAppLifecycle('photos', () => held);
  const backup = systemLock.withSystemContainerLock('youeye-postgres', () => held);
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The update stops the container for a while: still the update is why, not that it doesn't run.
    for (const state of ['Running', 'Stopped']) {
      states.set('app-photos', state);
      const answer = await post('app-photos');
      assert.deepEqual([state, answer.status, (await answer.json()).code], [state, 409, 'operation_in_progress']);
    }
    const answer = await service('postgres');
    assert.equal(answer.status, 409);
    assert.match((await answer.json()).error, /Another operation is in progress/);
  } finally { let_go(); await Promise.all([update, backup]); }
  assert.deepEqual(asked, []);
});

test('409 for YouEye\'s parts while any app is installed, updated or restored: it may be in the middle of them', async () => {
  let let_go!: () => void;
  const install = admission.withAppLifecycle('new-app', () => new Promise<void>((done) => { let_go = done; }));
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const { restart: slug, container } of parts.YOUEYE_PARTS) {
      if (!slug) continue;
      const answer = await service(slug);
      assert.deepEqual([slug, answer.status, (await answer.json()).code], [slug, 409, 'operation_in_progress']);
      assert.equal((await post(container)).status, 409, container);
    }
    assert.deepEqual([asked, spine], [[], []]);
    assert.equal((await post('app-photos')).status, 200, 'another app\'s container is free');
  } finally { let_go(); await install; }
  assert.equal((await service('postgres')).status, 200, 'and the parts are, once it is over');
});

test('an install waits until the part\'s restart is over', async () => {
  const order: string[] = [];
  let let_go!: () => void;
  const held = new Promise<void>((done) => { let_go = done; });
  const part = parts.YOUEYE_PARTS.find((one) => one.part === 'dashboard')!;
  duringSpine = async () => { order.push('restart'); await held; order.push('restarted'); };
  try {
    const restarting = restart.restartPart(part);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const install = admission.withUserOperationLockWait(() => admission.withAppLifecycle('new-app', () => { order.push('install'); }), { timeoutMs: 2000, pollMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    let_go();
    await Promise.all([restarting, install]);
  } finally { duringSpine = async () => undefined; }
  assert.deepEqual(order, ['restart', 'restarted', 'install']);
});

test('Health\'s Fix says busy too, not that it failed', async () => {
  let let_go!: () => void;
  const backup = systemLock.withSystemContainerLock('youeye-postgres', () => new Promise<void>((done) => { let_go = done; }));
  try {
    const answer = await busy.lifecycleBusyResponse(await restart.restartPart(restart.restartablePart('postgres')).catch((error: unknown) => error));
    assert.equal(answer?.status, 409);
  } finally { let_go(); await backup; }
});
