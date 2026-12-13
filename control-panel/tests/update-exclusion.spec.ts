/**
 * The updater's exclusion of manifest updates (`oneUpdateAtATime`, src/lib/market/updater.ts), the real source run on
 * its own: an update that waits longer than its bound answers busy and never runs; the one after it still waits for the
 * one before; the adoption (no bound) waits its turn.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');

type Exclusion = <T>(work: () => Promise<T>, waitMs?: number) => Promise<T>;

function exclusion(): Exclusion {
  const source = readFileSync(path.join(root, 'src/lib/market/updater.ts'), 'utf8');
  const start = source.indexOf('const updateQueue = globalThis');
  const fn = source.indexOf('async function oneUpdateAtATime', start);
  const end = source.indexOf('\n}\n', fn) + 2;
  assert.ok(start > 0 && fn > start && end > fn, 'oneUpdateAtATime is in the updater');
  const body = `${source.slice(start, end)}\nreturn oneUpdateAtATime;`;
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const holder = globalThis as Record<string, unknown>;
  delete holder.__youeyeAppUpdateTail;
  delete holder.__youeyeAppUpdateRunning;
  return new Function('withImageStoreUse', js)((_what: string, work: () => unknown) => work()) as Exclusion;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test('an update that waited past its bound answers busy and never runs; the next still waits for the first', async () => {
  const oneUpdateAtATime = exclusion();
  const order: string[] = [];
  const adoption = deferred();
  const first = oneUpdateAtATime(async () => { order.push('adoption starts'); await adoption.promise; order.push('adoption ends'); });
  let ranLate = false;
  const bounded = oneUpdateAtATime(async () => { ranLate = true; }, 30);
  await assert.rejects(bounded, (error: Error & { code?: string }) =>
    error.name === 'AppLifecycleBusyError' && error.code === 'operation_in_progress' && /still running/.test(error.message));
  // A third caller after the timed-out one: it must not slip in before the first ends.
  const third = oneUpdateAtATime(async () => { order.push('third'); }, 5_000);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(order, ['adoption starts'], 'nothing runs beside the first');
  adoption.resolve();
  await first;
  await third;
  assert.deepEqual(order, ['adoption starts', 'adoption ends', 'third']);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(ranLate, false, 'the timed-out update never runs');
});

test('without a bound it waits its turn; a failed one lets the next go', async () => {
  const oneUpdateAtATime = exclusion();
  const order: string[] = [];
  const gate = deferred();
  const first = oneUpdateAtATime(async () => { await gate.promise; throw new Error('boom'); });
  const second = oneUpdateAtATime(async () => { order.push('second'); return 2; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, []);
  gate.resolve();
  await assert.rejects(first, /boom/);
  assert.equal(await second, 2);
  // Nothing left held: a bounded one runs at once.
  assert.equal(await oneUpdateAtATime(async () => 3, 50), 3);
});
