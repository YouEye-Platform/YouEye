import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spineClient } from '../src/lib/spine/client';
import { appendUpdateHistory, MAX_ENTRIES, notifyOnce, readUpdateHistory, setUpdateHistoryPathForTests } from '../src/lib/updates/history';
import { readSystemAutoRecord, setSystemAutoRecordPathForTests, systemJobDoneSince, systemJobSettled } from '../src/lib/updates/system-auto';

const dir = () => mkdtempSync(join(tmpdir(), 'updates-'));

test('the history keeps one entry per id, newest first, at most MAX_ENTRIES', async () => {
  setUpdateHistoryPathForTests(join(dir(), 'update-history.json'));
  assert.deepEqual(await readUpdateHistory(), []);
  const entry = (id: string, at: string) => ({ id, kind: 'app' as const, appId: 'notes', name: 'Notes', from: '1', to: '2', at, result: 'installed' as const, automatic: true });
  assert.equal(await appendUpdateHistory(entry('a', '2026-12-01T00:00:00Z')), true);
  assert.equal(await appendUpdateHistory(entry('a', '2026-12-02T00:00:00Z')), false);
  await Promise.all([appendUpdateHistory(entry('b', '2026-12-03T00:00:00Z')), appendUpdateHistory(entry('c', '2026-11-30T00:00:00Z'))]);
  assert.deepEqual((await readUpdateHistory()).map(e => e.id), ['b', 'a', 'c']);
  for (let i = 0; i < MAX_ENTRIES + 5; i++) await appendUpdateHistory(entry(`n${i}`, `2027-01-01T00:00:${String(i % 60).padStart(2, '0')}Z`));
  assert.equal((await readUpdateHistory()).length, MAX_ENTRIES);
});

test('a notice is sent once per key; a failed send is tried again', async () => {
  setUpdateHistoryPathForTests(join(dir(), 'update-history.json'));
  let sent = 0;
  await assert.rejects(notifyOnce('k', async () => { throw new Error('down'); }));
  assert.equal(await notifyOnce('k', async () => { sent++; }), true);
  assert.equal(await notifyOnce('k', async () => { sent++; }), false);
  assert.equal(sent, 1);
});

test("the System job's record: settled and done with a window", async (t) => {
  const path = join(dir(), 'system-auto.json');
  setSystemAutoRecordPathForTests(path);
  assert.equal(await readSystemAutoRecord(), null);
  let config: Record<string, unknown> = {};
  t.mock.method(spineClient, 'getConfig', async () => config);
  let transaction: unknown = undefined;
  t.mock.method(spineClient, 'getCoreUpdateStatus', async () => ({ schema: 'youeye.core-status.v1', managed: true, transaction }));
  const windowStart = new Date('2026-12-10T02:00:00Z');
  const write = (record: unknown) => writeFileSync(path, JSON.stringify({ schema: 'youeye.system-auto.v1', attempts: [], ...record as object }));

  // No record yet: not done (an older Spine, or no night).
  assert.equal(await systemJobDoneSince(windowStart), false);
  write({ last_check: { at: '2026-12-10T02:01:00Z', result: 'up-to-date' } });
  assert.equal(await systemJobSettled(), true);
  assert.equal(await systemJobDoneSince(windowStart), true);
  // An update found and started is not done until it finishes.
  write({ last_check: { at: '2026-12-10T02:01:00Z', result: 'available', version: '0.7.1' }, current: { request_id: 'auto-1' } });
  assert.equal(await systemJobSettled(), false);
  assert.equal(await systemJobDoneSince(windowStart), false);
  write({ last_check: { at: '2026-12-10T02:01:00Z', result: 'available' }, attempts: [{ request_id: 'auto-1', finished_at: '2026-12-10T02:20:00Z' }] });
  assert.equal(await systemJobDoneSince(windowStart), true);
  // A check from last night does not count; a hold that lasts the night does, one it waits out does not.
  write({ last_check: { at: '2026-12-09T02:01:00Z', result: 'up-to-date' }, held: { night: '2026-12-10', code: 'backup', at: '2026-12-10T02:01:00Z' } });
  assert.equal(await systemJobDoneSince(windowStart), false);
  write({ held: { night: '2026-12-10', code: 'failed-before', detail: '0.7.1', at: '2026-12-10T02:01:00Z' } });
  assert.equal(await systemJobDoneSince(windowStart), true);
  // An unfinished request someone started holds everything.
  transaction = { request_id: 'cp-1', complete: false };
  assert.equal(await systemJobSettled(), false);
  // With the switch off, the System job has nothing to do.
  config = { updates: { system: false } };
  assert.equal(await systemJobDoneSince(windowStart), true);
});
