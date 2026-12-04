import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SpineDiskHealth } from '../src/lib/spine/client';
import type { HealthIssue } from '../src/lib/health/issues';
import type { NotificationPayload } from '../src/lib/health/notification-bridge';
import {
  DISK_HEALTH_ACTION_URL, DISK_HEALTH_SOURCE, POOL_ISSUE, checkDiskHealth, diskHealthTranslator, reasonText, resetDiskHealthCheck,
  syncDiskHealth, validDiskHealth, wantedDiskIssues, type DiskHealthDeps,
} from '../src/lib/health/disk-health';

const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();
const contract = (): SpineDiskHealth => JSON.parse(readFileSync(join(root, '..', 'contracts', 'spine-cp', 'disk-health.json'), 'utf8'));

/** A healthy report: the contract's pool, one readable NVMe disk at ok and the unreadable one. */
function healthy(): SpineDiskHealth {
  const report = contract();
  report.level = 'ok';
  report.disks[0] = { ...report.disks[0], level: 'ok', reasons: [], percent_used: 3, media_errors: 0 };
  return report;
}

/**
 * A box: Spine's report and the issue store. The store outlives a "restart" (a new box over the same issues), as
 * the issue registry outlives the Control Panel.
 */
function box(initial: SpineDiskHealth | null, issues = new Map<string, HealthIssue>()) {
  const state = { report: initial, issues, notices: [] as NotificationPayload[], reads: 0 };
  const deps: DiskHealthDeps = {
    read: async () => { state.reads++; return validDiskHealth(state.report); },
    issues: async () => [...state.issues.values()],
    observe: async (input) => {
      const before = state.issues.get(input.id);
      const issue: HealthIssue = {
        id: input.id, severity: input.severity, source: input.source, title: input.title, body: input.body,
        firstSeen: before && before.state !== 'resolved' ? before.firstSeen : 'now', lastSeen: 'now', count: (before?.count ?? 0) + 1,
        fixable: input.fixable, state: before && before.state !== 'resolved' ? before.state : 'open',
      };
      state.issues.set(input.id, issue);
      return issue;
    },
    resolve: async (id) => {
      const issue = state.issues.get(id);
      if (issue) state.issues.set(id, { ...issue, state: 'resolved' });
    },
    notify: async (payload) => { state.notices.push(payload); },
    language: async () => 'en',
    translator: diskHealthTranslator,
  };
  return { deps, state };
}

const open = (issues: Map<string, HealthIssue>) => [...issues.values()].filter((issue) => issue.state !== 'resolved');

test('the contract fixture is read; a worn NVMe disk is a warning, the unreadable disk is not', async () => {
  const report = validDiskHealth(contract());
  assert.ok(report);
  const wanted = wantedDiskIssues(report, await diskHealthTranslator('en'));
  assert.deepEqual([...wanted.keys()], ['host.disk.health.nvme0n1']);
  const issue = wanted.get('host.disk.health.nvme0n1')!;
  assert.equal(issue.severity, 'warning');
  assert.equal(issue.title, 'The disk Example NVMe 1TB needs attention');
  assert.match(issue.body, /The disk has used 92% of its rated life\. The disk reports 2 media errors\./);
  assert.match(issue.body, /Keep your backup up to date and plan to replace the disk\./);
  assert.match(issue.body, /Settings → System → This machine/);
});

test('a new issue notifies admins once; the same level again, or after a restart, does not', async () => {
  const { deps, state } = box(contract());
  assert.equal(await syncDiskHealth(deps), true);
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0].type, 'warning');
  assert.equal(state.notices[0].actionUrl, DISK_HEALTH_ACTION_URL);
  assert.equal(state.notices[0].userId, null);
  assert.equal(state.issues.get('host.disk.health.nvme0n1')?.source, DISK_HEALTH_SOURCE);

  await syncDiskHealth(deps);
  assert.equal(state.notices.length, 1, 'same level: no second notice');

  // A Control Panel restart: the issue store is all that is left.
  const restarted = box(contract(), state.issues);
  resetDiskHealthCheck();
  await checkDiskHealth(Date.now(), restarted.deps);
  assert.equal(restarted.state.notices.length, 0, 'restart: no second notice');
  assert.equal(open(restarted.state.issues).length, 1);
});

test('a rising level notifies again, a falling one does not, and a clear report resolves the issue', async () => {
  const { deps, state } = box(contract());
  await syncDiskHealth(deps);
  const failing = contract();
  failing.disks[0].level = 'critical';
  failing.disks[0].reasons.push({ code: 'spare_low', level: 'critical', value: 5, text: 'spare blocks are below the threshold' });
  state.report = failing;
  await syncDiskHealth(deps);
  assert.equal(state.notices.length, 2);
  assert.equal(state.notices[1].type, 'error');
  assert.equal(state.notices[1].title, 'The disk Example NVMe 1TB is failing');
  assert.equal(state.issues.get('host.disk.health.nvme0n1')?.severity, 'critical');
  assert.match(state.issues.get('host.disk.health.nvme0n1')!.body, /Back up now, then replace the disk\./);

  state.report = contract();
  await syncDiskHealth(deps);
  assert.equal(state.notices.length, 2, 'lower level: no notice');
  assert.equal(state.issues.get('host.disk.health.nvme0n1')?.severity, 'warning');

  state.report = healthy();
  await syncDiskHealth(deps);
  assert.equal(open(state.issues).length, 0);
  assert.equal(state.notices.length, 2);

  // Back again later: a new issue, a new notice.
  state.report = contract();
  await syncDiskHealth(deps);
  assert.equal(state.notices.length, 3);
});

test('an ignored issue is kept ignored and only a higher level notifies', async () => {
  const issues = new Map<string, HealthIssue>();
  const { deps, state } = box(contract(), issues);
  await syncDiskHealth(deps);
  issues.set('host.disk.health.nvme0n1', { ...issues.get('host.disk.health.nvme0n1')!, state: 'ignored' });
  await syncDiskHealth(deps);
  assert.equal(state.notices.length, 1);
  assert.equal(issues.get('host.disk.health.nvme0n1')?.state, 'ignored');
});

test('the pool: damaged data is an error, a pool not ONLINE is critical, a repair is a warning', async () => {
  const report = healthy();
  report.level = report.pool.level = 'critical';
  report.pool.state = 'DEGRADED';
  report.pool.reasons = [
    { code: 'pool_state', level: 'critical', state: 'DEGRADED', text: 'the pool is DEGRADED' },
    { code: 'pool_data_errors', level: 'error', value: 3, text: '3 permanent data errors' },
    { code: 'pool_io_errors', level: 'error', value: 1033, text: '0 read, 0 write and 1033 checksum errors' },
  ];
  const { deps, state } = box(report);
  await syncDiskHealth(deps);
  const issue = state.issues.get(POOL_ISSUE)!;
  assert.equal(issue.severity, 'critical');
  assert.equal(issue.title, "The server's storage is not healthy (DEGRADED)");
  assert.match(issue.body, /The storage is DEGRADED: a disk is missing or failing\. 3 permanent errors: /);
  assert.match(issue.body, /The disk returned 1,033 read, write or checksum errors since the server started\./);
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0].type, 'error');

  const repaired = healthy();
  repaired.level = repaired.pool.level = 'warning';
  repaired.pool.reasons = [{ code: 'scrub_repaired', level: 'warning', value: 4096, text: 'the last scrub repaired 4096 bytes' }];
  const t = await diskHealthTranslator('en');
  const wanted = wantedDiskIssues(repaired, t).get(POOL_ISSUE)!;
  assert.equal(wanted.severity, 'warning');
  assert.equal(wanted.title, 'The server repaired damaged data on its disk');
});

test('no report changes nothing: an older Spine (404), not read yet, Spine away, or a pool that could not be read', async () => {
  const issues = new Map<string, HealthIssue>();
  const first = box(contract(), issues);
  await syncDiskHealth(first.deps);
  for (const report of [null, { ...contract(), error: 'zpool status: exit status 1' }, { ...contract(), schema: 'youeye.disk-health.v2' }]) {
    const { deps, state } = box(report as SpineDiskHealth | null, issues);
    assert.equal(await syncDiskHealth(deps), false);
    assert.equal(open(state.issues).length, 1, 'the open issue stays');
    assert.equal(state.notices.length, 0);
  }
  const { deps } = box(null);
  deps.read = async () => { throw new Error('Spine 404'); };
  assert.equal(await syncDiskHealth(deps), false);
});

test('the monitor hook reads at the first tick, then hourly; without a report it asks again after 5 minutes', async () => {
  resetDiskHealthCheck();
  const { deps, state } = box(null);
  const start = 1_800_000_000_000;
  await checkDiskHealth(start, deps);
  await checkDiskHealth(start + 60_000, deps);
  assert.equal(state.reads, 1);
  state.report = healthy();
  await checkDiskHealth(start + 5 * 60_000, deps);
  assert.equal(state.reads, 2);
  await checkDiskHealth(start + 30 * 60_000, deps);
  assert.equal(state.reads, 2, 'read: next in an hour');
  await checkDiskHealth(start + 65 * 60_000, deps);
  assert.equal(state.reads, 3);
});

test('reasons are worded in the box language; an unknown code keeps Spine\'s English', async () => {
  const ru = await diskHealthTranslator('ru');
  assert.equal(reasonText({ code: 'media_errors', level: 'warning', value: 3, text: '' }, ru), 'Диск сообщает о 3 ошибках носителя.');
  assert.equal(reasonText({ code: 'pending_sectors', level: 'error', value: 1, text: '' }, ru), '1 блок не читается.');
  const de = await diskHealthTranslator('de');
  assert.equal(reasonText({ code: 'wear_high', level: 'warning', value: 91, text: '' }, de), 'Die Festplatte hat 91 % ihrer vorgesehenen Lebensdauer verbraucht.');
  assert.equal(reasonText({ code: 'a_new_code', level: 'warning', text: 'something new' }, de), 'something new');
});
