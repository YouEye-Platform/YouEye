import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as nextServer from 'next/server';

// The GPU routes: the box's GPUs and an app's switch, administrators only (the CLI token counts as one).

const root = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

/** The route's real body, its imports replaced (the repo's TypeScript-transpilation pattern). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- route modules are loaded untyped
function load(path: string, dependencies: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(join(root, path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: path,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name === 'next/server') return nextServer;
    if (!(name in dependencies)) throw new Error(`Unexpected test dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

class GpuSwitchError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function fixture(session: { isAdmin: boolean } | null) {
  const calls: string[] = [];
  const status = { use: ['video'], required: false, on: true, active: true, host: { vendor: 'intel' }, known: true };
  let change: () => Promise<unknown> = async () => ({ status });
  let queued: () => Promise<unknown> = async () => ({ success: true });
  const appRoute = load('src/app/api/apps/[name]/gpu/route.ts', {
    '@/lib/auth': { getSession: async () => session, verifyCSRFToken: async (token: string) => token === 'ok' },
    '@/lib/market/app-gpu': {
      GpuSwitchError,
      changeAppGpu: async (name: string, on: unknown) => { calls.push(`change ${name} ${on}`); return change(); },
      readAppGpuStatus: async (name: string) => { calls.push(`read ${name}`); return name === 'plain' ? null : status; },
    },
    '@/lib/market/update-admission': {
      withAppLifecycle: async (name: string, work: () => unknown) => { calls.push(`hold ${name}`); return work(); },
      withUserOperationLockWait: async (work: () => unknown) => work(),
    },
    '@/lib/market/install-tracker': { logOperationFailure: () => undefined },
    '@/lib/http/lifecycle-busy': {
      queueStoppedResponse: (error: unknown) => error instanceof Error && error.name === 'AppQueueStoppedError'
        ? nextServer.NextResponse.json({ error: error.message, code: 'queue_stopped' }, { status: 503 }) : null,
    },
    // An image change waits its turn in the app queue, then runs the update transaction.
    '@/lib/market/update-http': {
      runQueuedUpdate: async (config: { appId: string; gpu: boolean }, origin: string) => {
        calls.push(`update ${config.appId} ${config.gpu} (${origin})`); return queued();
      },
    },
  });
  const systemRoute = load('src/app/api/system/gpu/route.ts', {
    '@/lib/auth': { getSession: async () => session },
    '@/lib/market/gpu': {
      readHostGpus: async () => ({
        gpus: [{ vendor: 'intel', driver: 'i915', pci: '0000:00:02.0', render: 'renderD128', supported: true },
          { vendor: 'nvidia', driver: 'nvidia', pci: '0000:01:00.0', render: 'renderD129', supported: false }],
        chosen: { vendor: 'intel', pci: '0000:00:02.0', render: 'renderD128' },
        memoryMiB: 4096,
      }),
    },
  });
  return { appRoute, systemRoute, calls, setChange: (next: typeof change) => { change = next; },
    setQueued: (next: typeof queued) => { queued = next; } };
}

const systemGet = (query = '') => new Request(`http://box.test/api/system/gpu${query}`);
const params = (name: string) => ({ params: Promise.resolve({ name }) });
const patch = (body: unknown, csrf = 'ok') => new nextServer.NextRequest('http://box.test/api/apps/immich/gpu', {
  method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body),
});

test('people who are not administrators are refused, and so is a missing CSRF token', async () => {
  for (const [session, code] of [[null, 401], [{ isAdmin: false }, 403]] as const) {
    const f = fixture(session);
    assert.equal((await f.systemRoute.GET(systemGet())).status, code);
    assert.equal((await f.appRoute.GET(patch({}), params('immich'))).status, code);
    assert.equal((await f.appRoute.PATCH(patch({ on: true }), params('immich'))).status, code);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture({ isAdmin: true });
  assert.equal((await f.appRoute.PATCH(patch({ on: true }, 'bad'), params('immich'))).status, 403);
  assert.equal((await f.appRoute.PATCH(patch({ on: true }), params('Bad Name'))).status, 400);
  assert.deepEqual(f.calls, []);
});

test('GET /api/system/gpu lists the GPUs and marks the one apps use', async () => {
  const f = fixture({ isAdmin: true });
  const response = await f.systemRoute.GET(systemGet());
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).map((gpu: { pci: string; used: boolean }) => [gpu.pci, gpu.used]),
    [['0000:00:02.0', true], ['0000:01:00.0', false]]);
  // ?with=memory: the same list and the box's memory, for the install dialog.
  const withMemory = await (await f.systemRoute.GET(systemGet('?with=memory'))).json();
  assert.equal(withMemory.memoryMiB, 4096);
  assert.deepEqual(withMemory.gpus.map((gpu: { pci: string; used: boolean }) => [gpu.pci, gpu.used]),
    [['0000:00:02.0', true], ['0000:01:00.0', false]]);
});

test('PATCH changes the switch while holding the app; an image change runs the update outside that hold', async () => {
  const f = fixture({ isAdmin: true });
  const live = await f.appRoute.PATCH(patch({ on: false }), params('immich'));
  assert.equal(live.status, 200);
  assert.deepEqual(f.calls, ['hold immich', 'change immich false']);
  f.calls.length = 0;
  f.setChange(async () => ({ update: true }));
  const updated = await f.appRoute.PATCH(patch({ on: true }), params('immich'));
  assert.equal(updated.status, 200);
  assert.deepEqual(f.calls, ['hold immich', 'change immich true', 'update immich true (user)', 'read immich']);
  f.setChange(async () => { throw new GpuSwitchError(409, 'This box has no GPU (AMD or Intel)'); });
  const refused = await f.appRoute.PATCH(patch({ on: true }), params('immich'));
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'This box has no GPU (AMD or Intel)');
  assert.equal((await f.appRoute.GET(patch({}), params('plain'))).status, 404);
  // The app queue stopped (the Control Panel's start gave up): the image change is refused with the reason, at once.
  f.setChange(async () => ({ update: true }));
  f.setQueued(async () => { throw Object.assign(new Error('App installs and updates are refused: …'), { name: 'AppQueueStoppedError' }); });
  const stopped = await f.appRoute.PATCH(patch({ on: true }), params('immich'));
  assert.equal(stopped.status, 503);
  assert.deepEqual(await stopped.json(), { error: 'App installs and updates are refused: …', code: 'queue_stopped' });
});

test('an install takes gpu as true or false, never a restore-only field, and answers a refused GPU with gpu-refused', () => {
  const route = readFileSync(join(root, 'src/lib/market/install-jobs.ts'), 'utf8');
  assert.match(route, /delete config\.restoredGpu;/);
  assert.match(route, /if \(config\.gpu !== undefined && typeof config\.gpu !== 'boolean'\)/);
  assert.match(route, /await planAppGpu\(manifest, config, \{ restoring: false \}\);/);
  assert.match(route, /409, \{ code: 'gpu-refused' \}\)/);
  const restore = readFileSync(join(root, 'src/lib/backup/app-restore.ts'), 'utf8');
  assert.match(restore, /restoredGpu: backedUpGpu\.on/);
});
