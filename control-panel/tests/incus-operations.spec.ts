// Incus operations still running on an app's instances (lib/incus/operations.ts): an install's create cut by a
// Control Panel restart goes on in Incus, and the next install or the cleanup must wait it out (bounded), then cancel it.
// Run: node --import tsx --test tests/incus-operations.spec.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadSource } from './fixtures/update-provider-harness';

type Op = { id: string; status_code: number; description?: string; resources?: Record<string, string[]> | null;
  /** Waits until it ends: the operation ends after this many seconds of waiting, never when undefined. */
  endsAfter?: number; cancellable?: boolean };

function incus(operations: Op[], options: { listFails?: boolean; onWait?: (seconds: number) => void; forget?: string[] } = {}) {
  const calls: string[] = [];
  const waited = new Map<string, number>();
  const incusRequest = async (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    if (path === '/1.0/operations?recursion=1') {
      if (options.listFails) return { type: 'error', error: 'Incus is not answering', status_code: 500 };
      return { type: 'sync', metadata: {
        running: operations.filter(op => op.status_code === 103).map(({ endsAfter: _e, cancellable: _c, ...op }) => op),
        success: operations.filter(op => op.status_code !== 103).map(({ endsAfter: _e, cancellable: _c, ...op }) => op),
      } };
    }
    const wait = /^\/1\.0\/operations\/([^/]+)\/wait\?timeout=(\d+)$/.exec(path);
    const op = operations.find(candidate => candidate.id === decodeURIComponent((wait ?? /^\/1\.0\/operations\/([^/]+)$/.exec(path))![1]));
    if (!op || (wait && options.forget?.includes(op.id))) return { type: 'error', error: 'not found', status_code: 404 };
    if (wait) {
      options.onWait?.(Number(wait[2]));
      const total = (waited.get(op.id) ?? 0) + Number(wait[2]);
      waited.set(op.id, total);
      if (op.endsAfter !== undefined && total >= op.endsAfter) op.status_code = 200;
      return { type: 'sync', metadata: { id: op.id, status_code: op.status_code } };
    }
    if (method === 'DELETE') {
      if (!op.cancellable) return { type: 'error', error: 'This operation cannot be cancelled', status_code: 403 };
      op.status_code = 401;
      return { type: 'sync', metadata: {} };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const operationsModule = loadSource('lib/incus/operations.ts', (name) => {
    if (name === './server') return { incusRequest };
    throw new Error(`unexpected require ${name}`);
  });
  return { operationsModule, calls };
}

const create = (id: string, name: string, extra: Partial<Op> = {}): Op =>
  ({ id, status_code: 103, description: 'Creating instance', resources: { instances: [`/1.0/instances/${name}`] }, ...extra });

test('only unfinished operations on the named instances are found; a name that merely starts the same is not', async () => {
  const { operationsModule } = incus([
    create('a', 'app-jellyfin'),
    create('b', 'app-jellyfin-db'),
    create('c', 'app-jellyfin2'),
    { id: 'd', status_code: 200, resources: { instances: ['/1.0/instances/app-jellyfin'] } },
    { id: 'e', status_code: 103, resources: { instances: ['/1.0/instances/app-jellyfin?project=default'] } },
    { id: 'f', status_code: 103, resources: null },
  ]);
  const found = await operationsModule.unfinishedInstanceOperations(['app-jellyfin']);
  assert.deepEqual(found.map((op: Op) => op.id).sort(), ['a', 'e']);
  assert.deepEqual(await operationsModule.unfinishedInstanceOperations([]), []);
});

test('nothing running: nothing is waited for', async () => {
  const f = incus([{ id: 'done', status_code: 200, resources: { instances: ['/1.0/instances/app-jellyfin'] } }]);
  assert.deepEqual(await f.operationsModule.waitOutInstanceOperations(['app-jellyfin']), { ended: [], cancelled: [], remaining: [] });
  assert.deepEqual(f.calls, ['GET /1.0/operations?recursion=1']);
});

test('a running create is waited out until it ends, failed or not, and nothing is cancelled', async () => {
  const f = incus([create('create-1', 'app-jellyfin', { endsAfter: 30 })]);
  assert.deepEqual(await f.operationsModule.waitOutInstanceOperations(['app-jellyfin'], { timeoutSec: 300 }),
    { ended: ['create-1'], cancelled: [], remaining: [] });
  assert.ok(!f.calls.some(call => call.startsWith('DELETE')));
  // An operation Incus has forgotten meanwhile (404 on its wait) has ended too.
  const gone = incus([create('create-2', 'app-jellyfin')], { forget: ['create-2'] });
  assert.deepEqual(await gone.operationsModule.waitOutInstanceOperations(['app-jellyfin']), { ended: ['create-2'], cancelled: [], remaining: [] });
});

test('one that runs past the bound is cancelled, and counts as cancelled once it ended', async () => {
  const f = incus([create('create-1', 'app-jellyfin', { cancellable: true })]);
  assert.deepEqual(await f.operationsModule.waitOutInstanceOperations(['app-jellyfin'], { timeoutSec: 5, cancelTimeoutSec: 10 }),
    { ended: [], cancelled: ['create-1'], remaining: [] });
  assert.deepEqual(f.calls.slice(1), [
    'GET /1.0/operations/create-1/wait?timeout=5', 'DELETE /1.0/operations/create-1', 'GET /1.0/operations/create-1/wait?timeout=10',
  ]);
});

test('one Incus cannot cancel is left running and returned, so the caller does not go ahead', async (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const f = incus([create('create-1', 'app-jellyfin', { cancellable: false })]);
  assert.deepEqual(await f.operationsModule.waitOutInstanceOperations(['app-jellyfin'], { timeoutSec: 5, cancelTimeoutSec: 10 }),
    { ended: [], cancelled: [], remaining: ['create-1'] });
  assert.match(String(warn.mock.calls[0].arguments[0]), /operation create-1 \(Creating instance\) could not be cancelled: This operation cannot be cancelled/);
});

test('the bound is shared: a second operation gets only the time the first left', async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const f = incus([create('first', 'app-jellyfin', { endsAfter: 1 }), create('second', 'app-jellyfin-db', { cancellable: true })],
    { onWait: () => { now += 8_000; } });
  const result = await f.operationsModule.waitOutInstanceOperations(['app-jellyfin', 'app-jellyfin-db'], { timeoutSec: 10, cancelTimeoutSec: 5 });
  assert.deepEqual(result, { ended: ['first'], cancelled: ['second'], remaining: [] });
  // The first wait used 8 of the 10 s: the second is waited for 2 s, then cancelled.
  assert.ok(f.calls.includes('GET /1.0/operations/second/wait?timeout=2'), f.calls.join('\n'));
});

test('an Incus that cannot list its operations is an error, never "nothing running"', async () => {
  const f = incus([], { listFails: true });
  await assert.rejects(f.operationsModule.waitOutInstanceOperations(['app-jellyfin']), /Incus operations could not be listed: Incus is not answering/);
});

// ─── waitForIncusOperation: the one wait every caller uses ───────────────────────────────────────────────────────────

type Answer = { type: string; status_code?: number; error_code?: number; error?: string; metadata?: unknown };

/** A fake Incus that answers each `/wait` with the next of `answers` (a thrown Error is a socket failure). */
function waiter(answers: Array<Answer | Error>) {
  const calls: string[] = [];
  const incusRequest = async (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    const next = answers.shift();
    if (!next) throw new Error(`unexpected ${method} ${path}`);
    if (next instanceof Error) throw next;
    return next;
  };
  const operationsModule = loadSource('lib/incus/operations.ts', (name) => {
    if (name === './server') return { incusRequest };
    throw new Error(`unexpected require ${name}`);
  });
  return { wait: operationsModule.waitForIncusOperation, IncusOperationError: operationsModule.IncusOperationError, calls };
}

const running = { type: 'sync', metadata: { status: 'Running', status_code: 103 } };

test('a successful operation returns its metadata (an exec\'s exit code)', async () => {
  const f = waiter([{ type: 'sync', metadata: { status: 'Success', status_code: 200, metadata: { return: 3 } } }]);
  assert.deepEqual(await f.wait('/1.0/operations/abc', 20), { return: 3 });
  assert.deepEqual(f.calls, ['GET /1.0/operations/abc/wait?timeout=20']);
  // An id alone is an operation path too.
  const byId = waiter([{ type: 'sync', metadata: { status: 'Success', status_code: 200 } }]);
  assert.deepEqual(await byId.wait('abc', 5), {});
  assert.deepEqual(byId.calls, ['GET /1.0/operations/abc/wait?timeout=5']);
});

test('a failed operation throws with Incus\'s reason, and the label says which', async () => {
  const f = waiter([{ type: 'sync', metadata: { status: 'Failure', status_code: 400, err: 'Failed to start device "eth0"' } }]);
  await assert.rejects(f.wait('/1.0/operations/abc', 20, 'Starting app-memos'), (error: any) => {
    assert.ok(error instanceof f.IncusOperationError);
    assert.equal(error.outcome, 'failure');
    assert.equal(error.message, 'Starting app-memos failed: Failed to start device "eth0"');
    return true;
  });
});

test('a cancelled operation throws as cancelled', async () => {
  const f = waiter([{ type: 'sync', metadata: { status: 'Cancelled', status_code: 401, err: '' } }]);
  await assert.rejects(f.wait('/1.0/operations/abc', 20), (error: any) => error.outcome === 'cancelled' && /was cancelled/.test(error.message));
});

test('an operation still running at the bound throws as timed out, after waits of at most 30 s each', async () => {
  const f = waiter([running, running, running]);
  await assert.rejects(f.wait('/1.0/operations/abc', 70, 'Restarting youeye-caddy'), (error: any) => {
    assert.equal(error.outcome, 'timeout');
    assert.equal(error.message, 'Restarting youeye-caddy did not finish within 70 s');
    return true;
  });
  assert.deepEqual(f.calls, ['GET /1.0/operations/abc/wait?timeout=30', 'GET /1.0/operations/abc/wait?timeout=30', 'GET /1.0/operations/abc/wait?timeout=10']);
});

test('a socket failure on one wait is retried; three in a row end the wait', async () => {
  const f = waiter([new Error('Socket error: reset'), { type: 'sync', metadata: { status: 'Success', status_code: 200 } }]);
  assert.deepEqual(await f.wait('/1.0/operations/abc', 60), {});
  const g = waiter([new Error('Socket error: a'), new Error('Socket error: b'), new Error('Socket error: c')]);
  await assert.rejects(g.wait('/1.0/operations/abc', 600), /could not be followed: Socket error: c/);
});

test('a whole Incus answer: an error throws with its reason, a sync answer is done, an async one is waited for', async () => {
  const refused = waiter([]);
  await assert.rejects(refused.wait({ type: 'error', error: 'Instance is busy', status_code: 400 }, 30, 'Stopping app-x'),
    (error: any) => error.outcome === 'request' && error.message === 'Stopping app-x failed: Instance is busy');
  assert.deepEqual(refused.calls, []);
  const sync = waiter([]);
  assert.deepEqual(await sync.wait({ type: 'sync', metadata: { name: 'acl' } }, 30), { name: 'acl' });
  const async = waiter([{ type: 'sync', metadata: { status: 'Success', status_code: 200 } }]);
  assert.deepEqual(await async.wait({ type: 'async', operation: '/1.0/operations/xyz' }, 30), {});
  assert.deepEqual(async.calls, ['GET /1.0/operations/xyz/wait?timeout=30']);
});

test('an operation Incus has already forgotten has ended with an outcome nobody can read: null', async () => {
  const f = waiter([{ type: 'error', error: 'Operation not found', error_code: 404 }]);
  assert.equal(await f.wait('/1.0/operations/abc', 20), null);
});
