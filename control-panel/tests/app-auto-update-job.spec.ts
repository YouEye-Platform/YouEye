/**
 * The nightly automatic app updates (`lib/market/auto-update/job.ts`) with a fake clock and a fake updater: inside the
 * window only, after the System job, never during a backup or restore, one app at a time, a day after the update
 * appeared; held, skipped and failed updates as the plan says.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as job from '../src/lib/market/auto-update/job';
import { emptyAutoUpdateState, readAutoUpdateStateValue, type AutoUpdateState } from '../src/lib/market/auto-update/state';

const DAY = 24 * 60 * 60;
const WINDOW_START = new Date('2026-12-04T03:00:00Z');
const WINDOW_END = new Date('2026-12-04T05:00:00Z');

function app(appId: string, overrides: Record<string, unknown> = {}): any {
  return {
    appId, type: 'market', installedVersion: '1.0.0', catalogVersion: '2.0.0', candidateVersion: '2.0.0', updateAvailable: true,
    updateBlocked: null, switchPending: false, subdomain: appId,
    // On the market since two days before the window: due.
    candidateSeenVersion: '2.0.0', candidateSeenSequence: Math.floor(WINDOW_START.getTime() / 1000) - 2 * DAY,
    candidateSeenAt: new Date(WINDOW_START.getTime() - 2 * DAY * 1000).toISOString(),
    ...overrides,
  };
}

function world(options: {
  apps?: any[];
  meta?: Record<string, Record<string, unknown>>;
  results?: Record<string, job.AutomaticUpdateResult[]>;
  candidates?: Record<string, job.CandidateInfo>;
} = {}) {
  const w = {
    clock: new Date('2026-12-04T03:10:00Z'),
    settings: { apps: true, window: { start: '03:00', end: '05:00' }, timezone: 'UTC' },
    systemDone: true,
    systemBusy: false,
    recovery: new Set<string>(),
    backup: false,
    apps: options.apps ?? [app('memos')],
    meta: options.meta ?? {},
    pending: new Set<string>(),
    results: options.results ?? {},
    candidates: options.candidates ?? {},
    state: emptyAutoUpdateState() as AutoUpdateState,
    updates: [] as string[],
    versions: [] as string[],
    metaFails: new Set<string>(),
    candidateFails: new Set<string>(),
    notices: [] as job.AutoUpdateNotice[],
    history: [] as job.AutoUpdateHistoryEntry[],
    checks: 0,
    logs: [] as string[],
    failNotify: false,
  };
  const deps: job.AutoUpdateDeps = {
    now: () => new Date(w.clock),
    settings: async () => w.settings,
    windowAt: (now) => {
      // The window of the night of `now` (03:00–05:00 UTC), as the System plan's helper gives it.
      const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      const start = new Date(day.getTime() + 3 * 3600_000);
      const end = new Date(day.getTime() + 5 * 3600_000);
      return { inside: now >= start && now < end, start, end };
    },
    systemJobDoneSince: async () => w.systemDone,
    systemHeldForAppWorkSince: async () => w.systemBusy,
    backupOrRestoreRunning: () => w.backup,
    refreshChecks: async () => { w.checks += 1; },
    listApps: async () => structuredClone(w.apps),
    readMetadata: async (appId) => {
      if (w.metaFails.has(appId)) throw new Error('Unexpected end of JSON input');
      return ({ appId, ...(w.meta[appId] ?? {}) }) as any;
    },
    updatePending: (appId) => w.pending.has(appId),
    awaitsRecovery: (appId) => w.recovery.has(appId),
    candidate: async (a) => {
      if (w.candidateFails.has(a.appId)) throw new Error('market unreachable');
      return w.candidates[a.appId] ?? { name: a.appId.toUpperCase(), releaseNotes: `What's new in ${a.appId}` };
    },
    update: async (appId, version) => {
      w.updates.push(appId);
      w.versions.push(version);
      const queue = w.results[appId];
      const result = queue?.length ? queue.shift()! : { kind: 'installed' as const, from: '1.0.0', to: '2.0.0' };
      if (result.kind === 'installed') {
        const installed = w.apps.find((candidate) => candidate.appId === appId);
        Object.assign(installed, { installedVersion: result.to, updateAvailable: false });
      }
      return result;
    },
    loadState: async () => readAutoUpdateStateValue(structuredClone(w.state)),
    saveState: async (state) => { w.state = structuredClone(state); },
    notify: async (notice) => { if (w.failNotify) throw new Error('UI down'); w.notices.push(notice); },
    recordHistory: async (entry) => { w.history.push(entry); },
    log: (message) => { w.logs.push(message); },
  };
  return { w, deps, tick: () => job.tick(deps) };
}

test('a due app updates inside the window: a quiet history entry with its release notes, no notice', async () => {
  const { w, tick } = world();
  assert.equal(await tick(), 'installed:memos');
  assert.deepEqual(w.updates, ['memos']);
  assert.equal(w.history.length, 1);
  assert.deepEqual({ ...w.history[0], at: undefined }, { appId: 'memos', name: 'MEMOS', from: '1.0.0', to: '2.0.0', at: undefined,
    result: 'installed', notes: 'What\'s new in memos' });
  assert.deepEqual(w.notices, []);
  assert.equal(w.checks, 1, 'the markets are read again once at the start of the night');
  assert.equal(await tick(), 'nothing');
  assert.equal(w.checks, 1);
});

test('nothing outside the window, with the switch off, before the System job is done, or during a backup or restore', async () => {
  const { w, tick } = world();
  w.clock = new Date('2026-12-04T02:59:00Z');
  assert.equal(await tick(), 'outside');
  w.clock = new Date('2026-12-04T05:00:00Z');
  assert.equal(await tick(), 'outside', 'the window ends at 05:00');
  w.clock = new Date('2026-12-04T03:01:00Z');
  w.settings = { ...w.settings, apps: false };
  assert.equal(await tick(), 'off');
  w.settings = { ...w.settings, apps: true };
  w.systemDone = false;
  assert.equal(await tick(), 'system-job', 'after Spine\'s System job of the night');
  w.systemDone = true;
  w.backup = true;
  assert.equal(await tick(), 'backup');
  assert.deepEqual(w.updates, []);
  w.backup = false;
  assert.equal(await tick(), 'installed:memos');
});

test('one app at a time, in a steady order; the window closing stops the next start', async () => {
  const { w, tick } = world({ apps: [app('wiki'), app('memos'), app('hedgedoc')] });
  assert.equal(await tick(), 'installed:hedgedoc');
  assert.deepEqual(w.updates, ['hedgedoc']);
  w.clock = new Date('2026-12-04T03:11:00Z');
  assert.equal(await tick(), 'installed:memos');
  w.clock = new Date('2026-12-04T05:00:30Z');
  assert.equal(await tick(), 'outside');
  assert.deepEqual(w.updates, ['hedgedoc', 'memos'], 'wiki waits for the next night');
  w.clock = new Date('2026-12-05T03:05:00Z');
  assert.equal(await tick(), 'installed:wiki');
});

test('a day after the update appeared on the box\'s market, not before', async () => {
  const fresh = Math.floor(new Date('2026-12-04T03:10:00Z').getTime() / 1000) - DAY + 600;
  const { w, tick } = world({ apps: [app('memos', { candidateSeenSequence: fresh })] });
  assert.equal(await tick(), 'nothing', 'on the market 23 h 50 min');
  w.clock = new Date('2026-12-04T03:21:00Z');
  w.state.attempted = [];
  assert.equal(await tick(), 'installed:memos', 'a day by 03:20: the same window takes it');
});

test('left alone: the app\'s own switch off, no update, a blocked update, a channel switch, a pending recovery, System apps', async () => {
  const { w, tick } = world({
    apps: [
      app('off'), app('none', { updateAvailable: false }), app('blocked', { updateBlocked: { code: 'requires-newer-youeye', message: 'x' } }),
      app('switch', { switchPending: true }), app('stuck'), app('pointer'),
    ],
    meta: { off: { autoUpdate: false } },
  });
  w.pending.add('stuck');
  assert.equal(await tick(), 'nothing');
  assert.deepEqual(w.updates, []);
});

test('held when the catalog says a person is needed: one notice, never tried again for that version', async () => {
  const { w, tick } = world({
    apps: [app('hedgedoc'), app('memos')],
    candidates: { hedgedoc: { name: 'HedgeDoc', manualUpdate: { before: '2.0.0', reason: 'Move the uploads by hand first' } } },
  });
  assert.equal(await tick(), 'installed:memos', 'the held app does not stop the next one');
  assert.deepEqual(w.updates, ['memos']);
  assert.equal(w.notices.length, 1);
  assert.deepEqual(w.notices[0], { kind: 'held', appId: 'hedgedoc', name: 'HedgeDoc', from: '1.0.0', version: '2.0.0',
    code: 'manual-update', message: 'Move the uploads by hand first' });
  assert.equal(w.state.apps.hedgedoc.outcome, 'held');
  w.clock = new Date('2026-12-05T03:05:00Z');
  assert.equal(await tick(), 'nothing');
  assert.equal(w.notices.length, 1, 'one notice');
  // A version from at or above `before` needs nobody: a box that already runs 2.0.0 takes 2.1.0.
  const { w: later, tick: laterTick } = world({
    apps: [app('hedgedoc', { installedVersion: '2.0.0', catalogVersion: '2.1.0', candidateVersion: '2.1.0', candidateSeenVersion: '2.1.0' })],
    candidates: { hedgedoc: { manualUpdate: { before: '2.0.0', reason: 'x' } } },
    results: { hedgedoc: [{ kind: 'installed', from: '2.0.0', to: '2.1.0' }] },
  });
  assert.equal(await laterTick(), 'installed:hedgedoc');
  assert.deepEqual(later.notices, []);
});

test('held when the update needs the owner (inputs, setup files, another source)', async () => {
  for (const code of ['input-required', 'setup-changed', 'source-changed']) {
    const { w, tick } = world({ results: { memos: [{ kind: 'held', code }] } });
    assert.equal(await tick(), 'held:memos');
    assert.equal(w.state.apps.memos.outcome, 'held');
    assert.equal(w.state.apps.memos.code, code);
    assert.equal(w.notices.length, 1);
    w.clock = new Date('2026-12-05T03:05:00Z');
    assert.equal(await tick(), 'nothing', `${code}: not retried`);
  }
});

test('skipped when the update could not start: tried each night, held with one notice after three', async () => {
  const notStarted = { kind: 'not-started' as const, code: 'insufficient-recovery-capacity' };
  const { w, tick } = world({ results: { memos: [notStarted, notStarted, notStarted] } });
  assert.equal(await tick(), 'not-started:memos');
  assert.equal(w.state.apps.memos.outcome, 'skipped');
  assert.equal(w.state.apps.memos.nights, 1);
  assert.match(w.state.apps.memos.message, /too little free space .* tried again the next night/);
  w.clock = new Date('2026-12-04T03:30:00Z');
  assert.equal(await tick(), 'nothing', 'once a night');
  w.clock = new Date('2026-12-05T03:05:00Z');
  assert.equal(await tick(), 'not-started:memos');
  assert.equal(w.state.apps.memos.nights, 2);
  assert.deepEqual(w.notices, [], 'no notice for a skipped night');
  w.clock = new Date('2026-12-06T03:05:00Z');
  assert.equal(await tick(), 'not-started:memos');
  assert.equal(w.state.apps.memos.outcome, 'held');
  assert.equal(w.state.apps.memos.code, 'skipped-nights-space', 'the reason it could not start is kept');
  assert.equal(w.notices.length, 1);
  w.clock = new Date('2026-12-07T03:05:00Z');
  assert.equal(await tick(), 'nothing');
  assert.equal(w.updates.length, 3);
});

test('once a night for each version: another version due later in the night is still taken', async () => {
  const notStarted = { kind: 'not-started' as const, code: 'insufficient-recovery-capacity' };
  const { w, tick } = world({ results: { memos: [notStarted] } });
  assert.equal(await tick(), 'not-started:memos');
  assert.equal(await tick(), 'nothing', '2.0.0 is not tried twice in a night');
  Object.assign(w.apps[0], { catalogVersion: '2.1.0', candidateVersion: '2.1.0', candidateSeenVersion: '2.1.0' });
  assert.equal(await tick(), 'installed:memos');
  assert.deepEqual(w.versions, ['2.0.0', '2.1.0']);
  assert.ok(w.state.attempted.every((key) => key.startsWith('memos@')), 'kept as app and version');
});

test('an app waiting for recovery holds the System job every night, but not the other apps', async () => {
  const { w, tick } = world({ apps: [app('immich'), app('memos')] });
  w.pending.add('immich');
  w.systemDone = false;
  w.systemBusy = true;
  assert.equal(await tick(), 'system-job', 'the unfinished update is not yet known to wait for recovery');
  w.recovery.add('immich');
  assert.equal(await tick(), 'installed:memos', 'the System job held the night for it: the others go on');
  assert.deepEqual(w.updates, ['memos'], 'the app in recovery is left alone');
  w.systemBusy = false;
  Object.assign(w.apps[1], { updateAvailable: true, installedVersion: '1.0.0' });
  w.clock = new Date('2026-12-05T03:10:00Z');
  assert.equal(await tick(), 'system-job', 'a System job that has not held the night for it is waited for');
});

test('failed after the apply phase: rolled back, one notice, a failed history entry, that version not tried again', async () => {
  const { w, tick } = world({ results: { memos: [{ kind: 'rolled-back', code: 'health-check-failed' }] } });
  assert.equal(await tick(), 'rolled-back:memos');
  assert.equal(w.notices.length, 1);
  assert.equal(w.notices[0].kind, 'failed');
  assert.equal(w.history[0].result, 'rolled-back');
  w.clock = new Date('2026-12-05T03:05:00Z');
  assert.equal(await tick(), 'nothing');
  assert.equal(w.updates.length, 1);
  // A newer version is tried.
  Object.assign(w.apps[0], { catalogVersion: '2.1.0', candidateVersion: '2.1.0', candidateSeenVersion: '2.1.0' });
  w.results.memos = [{ kind: 'installed', from: '1.0.0', to: '2.1.0' }];
  w.clock = new Date('2026-12-06T03:05:00Z');
  assert.equal(await tick(), 'installed:memos');
  assert.equal(w.state.apps.memos, undefined, 'the failed entry went with its version');
});

test('a busy app is tried again on the next tick; a notice that could not be sent is sent later', async () => {
  const { w, deps, tick } = world({ results: { memos: [{ kind: 'busy' }, { kind: 'rolled-back', code: 'x' }] } });
  assert.equal(await tick(), 'nothing', 'busy: not counted as tried');
  w.failNotify = true;
  assert.equal(await tick(), 'rolled-back:memos');
  assert.equal(w.notices.length, 0);
  assert.equal(w.state.apps.memos.notified, undefined);
  w.failNotify = false;
  await job.sendPendingNotices(deps);
  assert.equal(w.notices.length, 1);
  assert.equal(w.notices[0].name, 'MEMOS');
  await job.sendPendingNotices(deps);
  assert.equal(w.notices.length, 1, 'once');
});

test('where each app stands, for Settings: tonight, a later night, held, off', () => {
  const state = emptyAutoUpdateState();
  state.apps.held = { outcome: 'held', from: '1.0.0', version: '2.0.0', code: 'manual-update', message: 'x', nights: 1, night: 'n', at: '' };
  const standing = (a: any, extra: Partial<Parameters<typeof job.appStanding>[0]> = {}) =>
    job.appStanding({ app: a, meta: null, state, boxOn: true, pending: false, by: WINDOW_END, ...extra }).standing;
  assert.equal(standing(app('memos')), 'due');
  assert.equal(standing(app('memos', { candidateSeenSequence: Math.floor(WINDOW_END.getTime() / 1000) })), 'waiting');
  assert.equal(standing(app('held')), 'held');
  assert.equal(standing(app('held', { catalogVersion: '2.1.0', candidateVersion: '2.1.0', candidateSeenVersion: '2.1.0' })), 'due',
    'a newer version is not held by the older one\'s entry');
  assert.equal(standing(app('memos'), { meta: { autoUpdate: false } }), 'off');
  assert.equal(standing(app('memos'), { boxOn: false }), 'box-off');
  assert.equal(standing(app('memos', { updateAvailable: false })), 'none');
});

test('the update goes to the version the job decided on, and waits when its manifest can\'t be read or is another version', async () => {
  const { w, tick } = world({ apps: [app('memos')] });
  w.candidateFails.add('memos');
  assert.equal(await tick(), 'not-started:memos');
  assert.deepEqual(w.updates, [], 'no update without knowing whether it needs a person');
  assert.equal(w.state.apps.memos.code, 'manifest-unavailable');
  w.candidateFails.clear();
  w.candidates.memos = { version: '2.1.0', name: 'Memos', manualUpdate: { before: '9.0.0', reason: 'x' } };
  w.clock = new Date('2026-12-05T03:05:00Z');
  assert.equal(await tick(), 'not-started:memos', 'the market moved on to another version: not tonight');
  assert.deepEqual(w.updates, []);
  assert.deepEqual(w.notices, [], 'and not held for a version that is not on offer');
  w.candidates.memos = { version: '2.0.0', name: 'Memos' };
  w.clock = new Date('2026-12-06T03:05:00Z');
  assert.equal(await tick(), 'installed:memos');
  assert.deepEqual(w.versions, ['2.0.0']);
});

test('an unreadable install record or a busy app does not stop the apps after it', async () => {
  const { w, tick } = world({ apps: [app('alpha'), app('beta'), app('gamma')], results: { beta: [{ kind: 'busy' }, { kind: 'busy' }] } });
  w.metaFails.add('alpha');
  assert.equal(await tick(), 'installed:gamma');
  assert.deepEqual(w.updates, ['beta', 'gamma']);
  w.clock = new Date('2026-12-04T03:11:00Z');
  assert.equal(await tick(), 'nothing', 'beta busy again, alpha still unreadable');
  w.clock = new Date('2026-12-04T03:12:00Z');
  assert.equal(await tick(), 'installed:beta');
  assert.ok(w.logs.some((line) => line.includes('alpha') && line.includes('could not be read')));
});

test('a notice that could not be sent goes out with the next tick, once, without losing the entries written since', async () => {
  const { w, tick } = world({ apps: [app('alpha'), app('beta')], results: { alpha: [{ kind: 'rolled-back', code: 'x' }], beta: [{ kind: 'rolled-back', code: 'y' }] } });
  w.failNotify = true;
  assert.equal(await tick(), 'rolled-back:alpha');
  w.failNotify = false;
  w.clock = new Date('2026-12-04T03:11:00Z');
  assert.equal(await tick(), 'rolled-back:beta');
  assert.deepEqual(w.notices.map((notice) => notice.appId), ['alpha', 'beta']);
  assert.equal(w.state.apps.alpha.notified, true);
  assert.equal(w.state.apps.beta.notified, true);
  w.clock = new Date('2026-12-04T03:12:00Z');
  await tick();
  assert.equal(w.notices.length, 2);
});
