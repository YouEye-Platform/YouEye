import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CoreUpdateStatus } from '../src/lib/spine/client';
import type { NotificationPayload } from '../src/lib/health/notification-bridge';
import { DEFAULT_WINDOW, type AutoUpdateChange, type AutoUpdateSettings } from '../src/lib/updates/auto-settings';
import { readUpdateHistory, setUpdateHistoryPathForTests } from '../src/lib/updates/history';
import type { SystemAutoAttempt, SystemAutoRecord } from '../src/lib/updates/system-auto';
import { FAILED_ISSUE, RECOVERY_ISSUE, syncAutomaticUpdates, type AutoUpdateWatchDeps } from '../src/lib/updates/auto-update-watch';

function box(overrides: Partial<{ settings: AutoUpdateSettings; record: SystemAutoRecord | null; status: CoreUpdateStatus | null; admins: { id: string; timezone?: string | null; createdAt?: string | null }[]; config: Record<string, unknown>; notifyFails: boolean }> = {}) {
  setUpdateHistoryPathForTests(join(mkdtempSync(join(tmpdir(), 'update-history-')), 'update-history.json'));
  const state = {
    settings: overrides.settings ?? { timezone: 'Europe/Berlin', timezoneSet: true, system: true, apps: true, window: DEFAULT_WINDOW, noticeShown: true },
    writes: [] as AutoUpdateChange[],
    notices: [] as NotificationPayload[],
    open: new Map<string, { severity: string; body: string }>(),
    notifyFails: overrides.notifyFails ?? false,
  };
  const deps: AutoUpdateWatchDeps = {
    config: async () => overrides.config ?? { setup_completed: true, language: 'en' },
    settings: async () => state.settings,
    write: async (change) => {
      state.writes.push(change);
      state.settings = {
        ...state.settings,
        ...(change.timezone !== undefined ? { timezone: change.timezone, timezoneSet: true } : {}),
        ...(change.noticeShown !== undefined ? { noticeShown: change.noticeShown } : {}),
      };
      return state.settings;
    },
    admins: async () => overrides.admins ?? [],
    notify: async (payload) => {
      if (state.notifyFails) throw new Error('UI not reachable');
      state.notices.push(payload);
    },
    record: async () => overrides.record ?? null,
    status: async () => overrides.status ?? null,
    observe: async (input) => { state.open.set(input.id, { severity: input.severity, body: input.body }); return null; },
    resolve: async (id) => { state.open.delete(id); },
    translator: async () => (key, values) => `${key}${values ? ` ${JSON.stringify(values)}` : ''}`,
    now: () => new Date('2026-12-10T03:00:00Z'),
    log: () => {},
  };
  return { deps, state };
}

const attempt = (fields: Partial<SystemAutoAttempt>): SystemAutoAttempt => ({
  request_id: 'auto-1', manifest_sha256: 'a'.repeat(64), from_version: '0.7.0', target_version: '0.7.1', restart_required: false,
  started_at: '2026-12-09T02:05:00Z', finished_at: '2026-12-09T02:20:00Z', phase: 'committed', result: 'installed', ...fields,
});

const record = (attempts: SystemAutoAttempt[], extra: Partial<SystemAutoRecord> = {}): SystemAutoRecord => ({ schema: 'youeye.system-auto.v1', attempts, ...extra });

const installed = (version: string) => ({ installed: { manifest_sha256: 'b'.repeat(64), release: { version, tag: `v${version}`, sequence: 1, source_tree: 'x' }, accepted_at: '2026-12-09T02:20:00Z', machine_bound: true, payload_observation: 'not-observed' as const } });

test('nothing happens before setup is completed', async () => {
  const { deps, state } = box({ config: { setup_completed: false }, settings: { timezone: 'UTC', timezoneSet: false, system: true, apps: true, window: DEFAULT_WINDOW, noticeShown: false } });
  await syncAutomaticUpdates(deps);
  assert.deepEqual(state.writes, []);
  assert.deepEqual(state.notices, []);
});

test("a box set up before this release takes the first admin's zone, else UTC, and waits for a UI that says", async () => {
  const unset: AutoUpdateSettings = { timezone: 'UTC', timezoneSet: false, system: true, apps: true, window: DEFAULT_WINDOW, noticeShown: true };
  const first = box({ settings: unset, admins: [
    { id: 'b', timezone: 'Europe/Paris', createdAt: '2025-06-01T00:00:00Z' },
    { id: 'a', timezone: 'Australia/Melbourne', createdAt: '2025-01-01T00:00:00Z' },
    { id: 'c', timezone: null, createdAt: '2024-01-01T00:00:00Z' },
  ] });
  await syncAutomaticUpdates(first.deps);
  assert.deepEqual(first.state.writes, [{ timezone: 'Australia/Melbourne' }]);

  const none = box({ settings: { ...unset }, admins: [{ id: 'a', timezone: 'Mars/Olympus', createdAt: '2025-01-01T00:00:00Z' }] });
  await syncAutomaticUpdates(none.deps);
  assert.deepEqual(none.state.writes, [{ timezone: 'UTC' }]);

  // An older UI sends no zone fields: nothing is decided yet.
  const older = box({ settings: { ...unset }, admins: [{ id: 'a' }] });
  await syncAutomaticUpdates(older.deps);
  assert.deepEqual(older.state.writes, []);

  const set = box({ settings: { ...unset, timezone: 'Asia/Tokyo', timezoneSet: true }, admins: [{ id: 'a', timezone: 'Europe/Paris' }] });
  await syncAutomaticUpdates(set.deps);
  assert.deepEqual(set.state.writes, []);
});

test('the notice that automatic updates are on is sent once, then marked shown', async () => {
  const { deps, state } = box({ settings: { timezone: 'Europe/Berlin', timezoneSet: true, system: true, apps: true, window: DEFAULT_WINDOW, noticeShown: false } });
  await syncAutomaticUpdates(deps);
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0].title, 'noticeTitle');
  // Both switches on: the notice speaks of YouEye and of apps.
  assert.match(state.notices[0].message!, /^noticeBoth .*"zone":"Europe\/Berlin"/);
  assert.equal(state.notices[0].actionUrl, '/settings/updates');
  assert.equal(state.notices[0].userId, null);
  assert.deepEqual(state.writes, [{ noticeShown: true }]);
  await syncAutomaticUpdates(deps);
  assert.equal(state.notices.length, 1);
});

test('the notice waits for the zone it names: an older UI during the update leaves it unsent', async () => {
  const unset: AutoUpdateSettings = { timezone: 'UTC', timezoneSet: false, system: true, apps: true, window: DEFAULT_WINDOW, noticeShown: false };
  const older = box({ settings: unset, admins: [{ id: 'a' }] });
  await syncAutomaticUpdates(older.deps);
  assert.deepEqual(older.state.notices, []);
  assert.deepEqual(older.state.writes, []);

  // The new UI answers with the admins' zones: the zone is set and the notice names it.
  const newer = box({ settings: { ...unset }, admins: [{ id: 'a', timezone: 'Australia/Melbourne', createdAt: '2025-01-01T00:00:00Z' }] });
  await syncAutomaticUpdates(newer.deps);
  assert.deepEqual(newer.state.writes, [{ timezone: 'Australia/Melbourne' }, { noticeShown: true }]);
  assert.match(newer.state.notices[0].message!, /"zone":"Australia\/Melbourne"/);
});

test('the notice is tried again while the UI is down, and skipped silently when everything is off', async () => {
  const down = box({ settings: { timezone: 'UTC', timezoneSet: true, system: true, apps: true, window: DEFAULT_WINDOW, noticeShown: false }, notifyFails: true });
  await syncAutomaticUpdates(down.deps);
  assert.deepEqual(down.state.writes, []);
  down.state.notifyFails = false;
  await syncAutomaticUpdates(down.deps);
  assert.equal(down.state.notices.length, 1);
  assert.deepEqual(down.state.writes, [{ noticeShown: true }]);

  // Only the apps switch on: the notice speaks of apps.
  const appsOnly = box({ settings: { timezone: 'UTC', timezoneSet: true, system: false, apps: true, window: DEFAULT_WINDOW, noticeShown: false } });
  await syncAutomaticUpdates(appsOnly.deps);
  assert.match(appsOnly.state.notices[0].message!, /^noticeApps /);

  const off = box({ settings: { timezone: 'UTC', timezoneSet: true, system: false, apps: false, window: DEFAULT_WINDOW, noticeShown: false } });
  await syncAutomaticUpdates(off.deps);
  assert.deepEqual(off.state.notices, []);
  assert.deepEqual(off.state.writes, [{ noticeShown: true }]);
});

test('an installed update is a quiet entry; deferred and cancelled attempts are none', async () => {
  const { deps, state } = box({
    record: record([attempt({}), attempt({ request_id: 'auto-2', result: 'deferred', phase: 'cancelled' }), attempt({ request_id: 'auto-3', result: 'cancelled', phase: 'cancelled' })]),
    status: installed('0.7.1') as CoreUpdateStatus,
  });
  await syncAutomaticUpdates(deps);
  const history = await readUpdateHistory();
  assert.deepEqual(history.map(entry => [entry.id, entry.result, entry.from, entry.to, entry.automatic]), [['auto-1', 'installed', '0.7.0', '0.7.1', true]]);
  assert.deepEqual(state.notices, []);
  assert.equal(state.open.size, 0);
});

test('a rollback is an entry, one bell notice and a Health issue until a later update installs', async () => {
  const rolled = attempt({ request_id: 'auto-9', result: 'rolled-back', phase: 'rolled-back', reason: 'health check failed' });
  const first = box({ record: record([rolled]), status: { schema: 'youeye.core-status.v1', managed: true, ...installed('0.7.0') } });
  await syncAutomaticUpdates(first.deps);
  await syncAutomaticUpdates(first.deps);
  const history = await readUpdateHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].result, 'rolled-back');
  assert.equal(history[0].reason, 'health check failed');
  assert.equal(first.state.notices.length, 1);
  assert.equal(first.state.notices[0].type, 'warning');
  assert.match(first.state.notices[0].message!, /rolledBackBody .*health check failed/);
  assert.equal(first.state.open.get(FAILED_ISSUE)?.severity, 'warning');

  // A newer release installs the next night: the issue resolves.
  const later = attempt({ request_id: 'auto-10', target_version: '0.7.2', started_at: '2026-12-10T02:05:00Z', finished_at: '2026-12-10T02:20:00Z' });
  const next = box({ record: record([rolled, later]), status: { schema: 'youeye.core-status.v1', managed: true, ...installed('0.7.2') } });
  next.state.open.set(FAILED_ISSUE, { severity: 'warning', body: '' });
  await syncAutomaticUpdates(next.deps);
  assert.equal(next.state.open.has(FAILED_ISSUE), false);

  // Or the owner installs something else by hand.
  const manual = box({ record: record([rolled]), status: { schema: 'youeye.core-status.v1', managed: true, ...installed('0.7.3') } });
  manual.state.open.set(FAILED_ISSUE, { severity: 'warning', body: '' });
  await syncAutomaticUpdates(manual.deps);
  assert.equal(manual.state.open.has(FAILED_ISSUE), false);
});

test('a release refused for space night after night is told once, as tried again; each night is in the history', async () => {
  const reason = 'not enough free space for the recovery point';
  const nights = [
    attempt({ request_id: 'auto-20', result: 'failed', phase: 'cancelled', step: 'checkpoint', retry: true, reason }),
    attempt({ request_id: 'auto-21', result: 'failed', phase: 'cancelled', step: 'checkpoint', retry: true, reason, started_at: '2026-12-10T02:05:00Z', finished_at: '2026-12-10T02:06:00Z' }),
  ];
  const { deps, state } = box({ record: record(nights), status: { schema: 'youeye.core-status.v1', managed: true, ...installed('0.7.0') } });
  await syncAutomaticUpdates(deps);
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0].title, 'retryTitle');
  assert.match(state.notices[0].message!, /^retrySpaceBody .*not enough free space/);
  assert.match(state.open.get(FAILED_ISSUE)?.body ?? '', /^retrySpaceBody /);
  const history = await readUpdateHistory();
  assert.deepEqual(history.filter(entry => entry.result === 'failed').map(entry => entry.retry), [true, true]);
});

test('a release refused because an app\'s last start has not finished names the app, not the disk', async () => {
  const reason = 'checkpoint preflight refused before any writer was stopped: the last start or stop of navidrome has not finished';
  const refused = attempt({ request_id: 'auto-25', result: 'failed', phase: 'cancelled', step: 'checkpoint', retry: true, reason });
  const status = { schema: 'youeye.core-status.v1', managed: true, ...installed('0.7.0') } as const;
  const { deps, state } = box({ record: record([refused]), status });
  await syncAutomaticUpdates({ ...deps, appName: async (appId) => ({ navidrome: 'Navidrome' })[appId] ?? 'another app' });
  assert.match(state.notices[0].message!, /^retryAppBody .*Navidrome/);
  const busy = box({ record: record([{ ...refused, request_id: 'auto-26', reason: 'checkpoint preflight refused before any writer was stopped: native provider operation remains unsettled' }]), status });
  await syncAutomaticUpdates(busy.deps);
  assert.match(busy.state.notices[0].message!, /^retryBody /, 'only a full disk asks for space');
});

test('the status names the app beside its id', async () => {
  const { nameUnsettledApp } = await import('../src/lib/updates/unsettled-app');
  const nameOf = async (appId: string) => appId === 'navidrome' ? 'Navidrome' : 'another app';
  const status = (steps: object[]) => ({ schema: 'youeye.core-status.v1', managed: true, transaction: { steps } }) as any;
  const named = await nameUnsettledApp(status([{ name: 'verify-members' }, { name: 'checkpoint', code: 'app_unsettled', app: 'navidrome' }]), nameOf);
  assert.deepEqual(named.transaction!.steps[1], { name: 'checkpoint', code: 'app_unsettled', app: 'navidrome', app_name: 'Navidrome' });
  const other = status([{ name: 'checkpoint', code: 'checkpoint_preflight_refused' }]);
  assert.equal(await nameUnsettledApp(other, nameOf), other);
});

test('a download that failed says it is tried again; a failure that is not retried says so', async () => {
  const download = attempt({ request_id: 'auto-30', result: 'failed', phase: 'cancelled', step: 'verify-members', retry: true, reason: 'complete selected members did not verify' });
  const retried = box({ record: record([download]), status: { schema: 'youeye.core-status.v1', managed: true, ...installed('0.7.0') } });
  await syncAutomaticUpdates(retried.deps);
  assert.deepEqual(retried.state.notices.map(notice => notice.title), ['retryTitle']);
  assert.match(retried.state.notices[0].message!, /^retryBody .*did not verify/);

  const final = attempt({ request_id: 'auto-31', result: 'failed', phase: 'cancelled', step: 'apply-cp', reason: 'apply failed' });
  const once = box({ record: record([final]), status: { schema: 'youeye.core-status.v1', managed: true, ...installed('0.7.0') } });
  await syncAutomaticUpdates(once.deps);
  assert.deepEqual(once.state.notices.map(notice => notice.title), ['failedTitle']);
  assert.match(once.state.notices[0].message!, /^failedBody /);
  assert.equal((await readUpdateHistory())[0].retry, undefined);
});

test("the job's own request needing a decision is an error notice and issue; an owner's waiting restart is told once", async () => {
  const current = attempt({ request_id: 'auto-5', phase: 'needs-recovery', result: undefined, finished_at: undefined });
  const stuck = box({
    record: record([], { current }),
    status: { schema: 'youeye.core-status.v1', managed: true, transaction: { request_id: 'auto-5', manifest_sha256: 'a', phase: 'needs-recovery', restart_required: true, activation_requested: true, target_version: '0.8.0', complete: false, steps: [
      { name: 'verify-members', state: 'succeeded' }, { name: 'checkpoint', state: 'succeeded' }, { name: 'apply-cp', state: 'started' }, { name: 'authenticated-health', state: 'pending' },
    ] } },
  });
  await syncAutomaticUpdates(stuck.deps);
  assert.equal(stuck.state.open.get(RECOVERY_ISSUE)?.severity, 'error');
  assert.equal(stuck.state.notices.filter(notice => notice.type === 'error').length, 1);

  // Stopped while still downloading: nothing changed and the job cancels it itself, so nobody is asked to decide.
  const downloading = box({
    record: record([], { current }),
    status: { schema: 'youeye.core-status.v1', managed: true, transaction: { request_id: 'auto-5', manifest_sha256: 'a', phase: 'needs-recovery', restart_required: true, activation_requested: true, target_version: '0.8.0', complete: false, steps: [
      { name: 'verify-members', state: 'started' }, { name: 'stage-host', state: 'pending' }, { name: 'checkpoint', state: 'pending' }, { name: 'apply-cp', state: 'pending' },
    ] } },
  });
  downloading.state.open.set(RECOVERY_ISSUE, { severity: 'error', body: '' });
  await syncAutomaticUpdates(downloading.deps);
  assert.deepEqual(downloading.state.notices, []);
  assert.equal(downloading.state.open.has(RECOVERY_ISSUE), false);

  const waiting = box({
    record: record([], { held: { night: '2026-12-10', code: 'owner-request-awaiting-restart', at: '2026-12-10T02:01:00Z' } }),
    status: { schema: 'youeye.core-status.v1', managed: true, transaction: { request_id: 'owner-1', manifest_sha256: 'a', phase: 'awaiting-restart', restart_required: true, activation_requested: false, target_version: '0.8.0', complete: false, steps: [] } },
  });
  waiting.state.open.set(RECOVERY_ISSUE, { severity: 'error', body: '' });
  await syncAutomaticUpdates(waiting.deps);
  await syncAutomaticUpdates(waiting.deps);
  assert.equal(waiting.state.open.has(RECOVERY_ISSUE), false);
  assert.deepEqual(waiting.state.notices.map(notice => notice.title), ['awaitingRestartTitle']);
});

test('an update someone started by hand is an entry once it finishes', async () => {
  const { deps } = box({
    status: { schema: 'youeye.core-status.v1', managed: true, ...installed('0.7.1'), transaction: { request_id: 'cp-42', manifest_sha256: 'a', phase: 'committed', restart_required: false, activation_requested: true, target_version: '0.7.1', from_version: '0.7.0', complete: true, steps: [] } },
  });
  await syncAutomaticUpdates(deps);
  await syncAutomaticUpdates(deps);
  const history = await readUpdateHistory();
  assert.deepEqual(history.map(entry => [entry.id, entry.result, entry.from, entry.to, entry.automatic]), [['cp-42', 'installed', '0.7.0', '0.7.1', false]]);
});
