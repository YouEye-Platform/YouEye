/**
 * YouEye Names work enters the platform like other background work and gives way to a System update
 * (update-admission.ts `withIndependentCopyExclusion`): the admission gate shared and never waited for, the lifecycle
 * lock shared, then a refusal while the update's reservation exists. A refusal is a postponement
 * (`isPlatformUpdateRefusal`).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AppLifecycleAdmissionError, isPlatformUpdateRefusal, withIndependentCopyExclusion, withIndependentCopyLifecycle,
  withPlatformLifecycle,
} from '../src/lib/market/update-admission';
import { AppUpdateExecutorLock } from '../src/lib/market/update-executor-lock';
import { AppUpdateJournalStore } from '../src/lib/market/update-journal';

async function journal(work: (directory: string) => Promise<void>) {
  const root = mkdtempSync(path.join(tmpdir(), 'youeye-names-admission-'));
  const directory = path.join(root, 'journal');
  new AppUpdateJournalStore(directory);
  for (const name of ['core-admission.flock', 'core-lifecycle.flock']) AppUpdateExecutorLock.acquire(path.join(directory, name)).release();
  const previous = process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR;
  process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR = directory;
  try { await work(directory); }
  finally {
    if (previous === undefined) delete process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR;
    else process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
}

/** What Spine writes once its update owns the platform. */
function reserve(directory: string) {
  writeFileSync(path.join(directory, 'core-reservation.json'),
    JSON.stringify({ schema: 'youeye.core-lifecycle.v1', request_id: 'update-1', manifest_sha256: 'c'.repeat(64) }), { mode: 0o600 });
}

test('no update: Names work runs, and a broker request inside it reuses the hold', () => journal(async (directory) => {
  const ran = await withIndependentCopyExclusion(async () => {
    // An update waiting for the platform now (it closes the gate) does not refuse the nested request.
    const gate = AppUpdateExecutorLock.acquire(path.join(directory, 'core-admission.flock'), 'exclusive');
    try { return await withIndependentCopyExclusion(async () => 'nested'); }
    finally { gate.release(); }
  });
  assert.equal(ran, 'nested');
}));

test('an update\'s reservation present: refused as a postponement, and the work never runs', () => journal(async (directory) => {
  reserve(directory);
  let ran = false;
  const refused = await withIndependentCopyExclusion(async () => { ran = true; }).then(() => null, (error: unknown) => error);
  assert.equal(ran, false);
  assert.ok(refused instanceof AppLifecycleAdmissionError);
  assert.equal(isPlatformUpdateRefusal(refused), true);
  assert.match((refused as Error).message, /System update owns the platform/);
}));

test('the gate held exclusively (an update waits for the platform): refused at once, nothing held after', () => journal(async (directory) => {
  const gate = AppUpdateExecutorLock.acquire(path.join(directory, 'core-admission.flock'), 'exclusive');
  const started = Date.now();
  let ran = false;
  try {
    const refused = await withIndependentCopyExclusion(async () => { ran = true; }).then(() => null, (error: unknown) => error);
    assert.equal(isPlatformUpdateRefusal(refused), true);
    assert.match((refused as Error).message, /System update is starting/);
  } finally { gate.release(); }
  assert.equal(ran, false);
  assert.ok(Date.now() - started < 2_000, 'never waits');
  // The update takes the lifecycle lock exclusively once the refused work is gone.
  AppUpdateExecutorLock.acquire(path.join(directory, 'core-lifecycle.flock'), 'exclusive').release();
  // The lifecycle lock held by the update (after the gate): refused too.
  const lifecycle = AppUpdateExecutorLock.acquire(path.join(directory, 'core-lifecycle.flock'), 'exclusive');
  try {
    assert.equal(isPlatformUpdateRefusal(await withIndependentCopyExclusion(async () => undefined).then(() => null, (e: unknown) => e)), true);
  } finally { lifecycle.release(); }
}));

test('work inside a platform lifecycle admission reuses it; the copy destination is admitted as before', () => journal(async (directory) => {
  assert.equal(await withPlatformLifecycle(() => withIndependentCopyExclusion(async () => 'inside'), directory), 'inside');
  const request = { request_id: 'copy-test', source_hardware: 'smbios:11111111-1111-1111-1111-111111111111',
    destination_hardware: 'smbios:22222222-2222-2222-2222-222222222222', source_receipt_sha256: 'a'.repeat(64), manifest_sha256: 'b'.repeat(64) };
  writeFileSync(path.join(directory, 'copy-reservation.json'),
    JSON.stringify({ schema: 'youeye.copy-lifecycle.v1', role: 'destination', request }), { mode: 0o600 });
  await assert.rejects(withIndependentCopyExclusion(async () => undefined), /independent copy owns this integration/);
  assert.equal(await withIndependentCopyLifecycle(request, () => withIndependentCopyExclusion(async () => 'copied')), 'copied');
}));

test('a refusal is recognised through causes and across bundles (by its marker, not its class)', () => {
  assert.equal(isPlatformUpdateRefusal(new Error('wrapped', { cause: { refusal: 'platform_update' } })), true);
  assert.equal(isPlatformUpdateRefusal(new AppLifecycleAdmissionError('A System update owns the platform lifecycle')), false);
  assert.equal(isPlatformUpdateRefusal(null), false);
});
