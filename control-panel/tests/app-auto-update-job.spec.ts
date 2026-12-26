/**
 * The automatic updates at night (`lib/market/auto-update/job.ts`) with a fake clock and a fake updater: inside the
 * window only, after the System job, never during a backup or restore, one update at a time, the first night an update
 * is on offer; the System's parts (Pi-hole, Caddy, PostgreSQL, YouEye AI) before the apps; held, skipped and failed
 * updates as the plan says.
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
  parts?: job.SystemPartUpdate[];
  partResults?: Record<string, job.AutomaticUpdateResult[]>;
} = {}) {
  const w = {
    clock: new Date('2026-12-04T03:10:00Z'),
    settings: { system: true, apps: true, window: { start: '03:00', end: '05:00' }, timezone: 'UTC' },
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
    /** Run by each update check (an update that reaches the market). */
    onCheck: null as null | ((checks: number) => void),
    parts: options.parts ?? [] as job.SystemPartUpdate[],
    partResults: options.partResults ?? {},
    partsFail: false,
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
    systemParts: async () => {
      if (w.partsFail) throw new Error('Incus is not answering');
      return structuredClone(w.parts);
    },
    updateSystemPart: async (id, version) => {
      w.updates.push(id);
      w.versions.push(version);
      const queue = w.partResults[id];
      const part = w.parts.find((candidate) => candidate.id === id)!;
      const result = queue?.length ? queue.shift()! : { kind: 'installed' as const, from: part.from, to: part.version };
      if (result.kind === 'installed') w.parts = w.parts.filter((candidate) => candidate.id !== id);
      return result;
    },
    refreshChecks: async () => { w.checks += 1; w.onCheck?.(w.checks); },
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

test('an update that adds a shared folder says so in its history entry (at once, and it says so)', async () => {
  const { w, tick } = world({ results: { memos: [{ kind: 'installed', from: '1.0.0', to: '2.0.0', addedSharedFolders: ['media'] }] } });
  assert.equal(await tick(), 'installed:memos');
  assert.deepEqual({ ...w.history[0], at: undefined }, { appId: 'memos', name: 'MEMOS', from: '1.0.0', to: '2.0.0', at: undefined,
    result: 'installed', notes: 'What\'s new in memos', addedSharedFolders: ['media'] });
  assert.deepEqual(w.notices, [], 'still a quiet entry: no notice');
});

test('nothing outside the window, with the switch off, before the System job is done, or during a backup or restore', async () => {
  const { w, tick } = world();
  w.clock = new Date('2026-12-04T02:59:00Z');
  assert.equal(await tick(), 'outside');
  w.clock = new Date('2026-12-04T05:00:00Z');
  assert.equal(await tick(), 'outside', 'the window ends at 05:00');
  w.clock = new Date('2026-12-04T03:01:00Z');
  w.settings = { ...w.settings, apps: false, system: false };
  assert.equal(await tick(), 'off');
  w.settings = { ...w.settings, system: true };
  assert.equal(await tick(), 'nothing', 'the apps\' switch off: no app is taken');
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

test('an update seen ten minutes before the window opens installs in that window', async () => {
  const seenAt = WINDOW_START.getTime() - 10 * 60_000;
  const { w, tick } = world({ apps: [app('memos', { candidateSeenSequence: Math.floor(seenAt / 1000), candidateSeenAt: new Date(seenAt).toISOString() })] });
  w.clock = new Date('2026-12-04T03:01:00Z');
  assert.equal(await tick(), 'installed:memos', 'no day\'s wait');
  // An app the box has no seen record for (it just took this release) is due as well.
  const { tick: unseenTick } = world({ apps: [app('wiki', { candidateSeenVersion: null, candidateSeenSequence: null, candidateSeenAt: null })] });
  assert.equal(await unseenTick(), 'installed:wiki');
});

test('an update that reaches the market while the window is open installs in it: the markets are read every half hour', async () => {
  const { w, tick } = world({ apps: [app('memos', { updateAvailable: false, candidateVersion: null, catalogVersion: '1.0.0' })] });
  // The market gets memos 2.0.0 after the window's first check.
  w.onCheck = (checks) => {
    if (checks === 2) Object.assign(w.apps[0], { updateAvailable: true, candidateVersion: '2.0.0', catalogVersion: '2.0.0' });
  };
  w.clock = new Date('2026-12-04T03:00:30Z');
  assert.equal(await tick(), 'nothing');
  w.clock = new Date('2026-12-04T03:29:00Z');
  assert.equal(await tick(), 'nothing', 'the half hour is not over: no second check yet');
  assert.equal(w.checks, 1);
  w.clock = new Date('2026-12-04T03:31:00Z');
  assert.equal(await tick(), 'installed:memos', 'the second check sees it and the same window installs it');
  assert.equal(w.checks, 2);
});

test('an update seen after the window has closed waits for the next night', async () => {
  const { w, tick } = world();
  w.clock = new Date('2026-12-04T05:10:00Z');
  assert.equal(await tick(), 'outside');
  w.clock = new Date('2026-12-04T23:00:00Z');
  assert.equal(await tick(), 'outside');
  assert.deepEqual(w.updates, []);
  w.clock = new Date('2026-12-05T03:00:30Z');
  assert.equal(await tick(), 'installed:memos');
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
  for (const code of ['input-required', 'setup-changed', 'source-changed', 'folders-widened', 'folders-refused']) {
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

test('rolled back because the box still held a part of the app: the night says to restart the box', async () => {
  const { w, tick } = world({ results: { memos: [{ kind: 'rolled-back', code: 'runtime-busy' }] } });
  assert.equal(await tick(), 'rolled-back:memos');
  assert.equal(w.history[0].result, 'rolled-back');
  assert.equal(w.state.apps.memos.outcome, 'failed');
  assert.equal(w.state.apps.memos.code, 'runtime-busy');
  assert.match(w.state.apps.memos.message, /Restart the box, then update the app again\./);
  assert.equal(w.notices.length, 1);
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

test('where each app stands, for Settings: tonight, held, off', () => {
  const state = emptyAutoUpdateState();
  state.apps.held = { outcome: 'held', from: '1.0.0', version: '2.0.0', code: 'manual-update', message: 'x', nights: 1, night: 'n', at: '' };
  const standing = (a: any, extra: Partial<Parameters<typeof job.appStanding>[0]> = {}) =>
    job.appStanding({ app: a, meta: null, state, boxOn: true, pending: false, ...extra }).standing;
  assert.equal(standing(app('memos')), 'due');
  assert.equal(standing(app('memos', { candidateSeenSequence: Math.floor(WINDOW_END.getTime() / 1000) })), 'due',
    'whenever it was seen: tonight');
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

// ── The System's parts: Pi-hole, Caddy, PostgreSQL, YouEye AI ──────────────────────────────────────────────────────

const PARTS: job.SystemPartUpdate[] = [
  { id: 'pointer', name: 'YouEye AI', from: '0.7.0', version: '0.8.0' },
  { id: 'postgres', name: 'PostgreSQL', from: '18.7', version: '18.8' },
  { id: 'caddy', name: 'Caddy', from: '2.11.4', version: '2.11.9' },
  { id: 'pihole', name: 'Pi-Hole', from: '2026.05.0', version: '2026.11.0' },
];

test('the System\'s parts go first, one per tick: Pi-hole, Caddy, PostgreSQL, YouEye AI, then the apps; each in the history', async () => {
  const { w, tick } = world({ parts: structuredClone(PARTS) });
  const outcomes: string[] = [];
  for (let minute = 1; minute <= 6; minute += 1) {
    w.clock = new Date(Date.UTC(2026, 11, 4, 3, minute));
    outcomes.push(await tick());
  }
  assert.deepEqual(outcomes, ['installed:pihole', 'installed:caddy', 'installed:postgres', 'installed:pointer', 'installed:memos', 'nothing']);
  assert.deepEqual(w.versions, ['2026.11.0', '2.11.9', '18.8', '0.8.0', '2.0.0'], 'each to the version it was offered');
  assert.deepEqual(w.history.map((entry) => [entry.appId, entry.name, entry.from, entry.to, entry.result]), [
    ['pihole', 'Pi-Hole', '2026.05.0', '2026.11.0', 'installed'],
    ['caddy', 'Caddy', '2.11.4', '2.11.9', 'installed'],
    ['postgres', 'PostgreSQL', '18.7', '18.8', 'installed'],
    ['pointer', 'YouEye AI', '0.7.0', '0.8.0', 'installed'],
    ['memos', 'MEMOS', '1.0.0', '2.0.0', 'installed'],
  ]);
  assert.deepEqual(w.notices, []);
});

test('the parts wait for the night\'s System update like the apps, never run beside a backup, and follow the System\'s switch', async () => {
  const { w, tick } = world({ parts: structuredClone(PARTS.filter((part) => part.id === 'caddy')) });
  w.systemDone = false;
  assert.equal(await tick(), 'system-job', 'Spine\'s System update of the night goes first');
  w.systemDone = true;
  w.backup = true;
  assert.equal(await tick(), 'backup');
  w.backup = false;
  w.settings = { ...w.settings, system: false };
  assert.equal(await tick(), 'installed:memos', 'automatic YouEye updates off: the parts wait for a click, the apps go on');
  assert.deepEqual(w.updates, ['memos']);
  w.settings = { ...w.settings, system: true, apps: false };
  w.clock = new Date('2026-12-04T03:11:00Z');
  assert.equal(await tick(), 'installed:caddy', 'the parts follow the System\'s switch, not the apps\'');
});

test('a part busy with other work is asked again on the next tick, and the parts after it wait for it', async () => {
  const { w, tick } = world({ parts: structuredClone(PARTS), partResults: { pihole: [{ kind: 'busy' }] } });
  assert.equal(await tick(), 'busy:pihole');
  assert.deepEqual(w.updates, ['pihole'], 'Caddy does not go before Pi-hole');
  w.clock = new Date('2026-12-04T03:11:00Z');
  assert.equal(await tick(), 'installed:pihole');
});

test('a part that failed was put back: one notice, a history entry, not again that night; the next nights try again, then it waits for the owner', async () => {
  const rolledBack = { kind: 'rolled-back' as const, code: 'rolled-back' };
  const { w, tick } = world({ apps: [], parts: structuredClone(PARTS.filter((part) => part.id === 'caddy')),
    partResults: { caddy: [rolledBack, rolledBack, rolledBack] } });
  assert.equal(await tick(), 'rolled-back:caddy');
  assert.deepEqual(w.notices.map((notice) => [notice.kind, notice.part, notice.appId, notice.code]), [['failed', true, 'caddy', 'rolled-back']]);
  assert.match(w.notices[0].message, /put back as it was\. It is tried again the next night/);
  assert.deepEqual(w.history.map((entry) => [entry.appId, entry.result]), [['caddy', 'rolled-back']]);
  assert.equal(job.partStanding({ part: w.parts[0], state: w.state, boxOn: true, night: WINDOW_START.toISOString() }).standing, 'failed');
  w.clock = new Date('2026-12-04T03:40:00Z');
  assert.equal(await tick(), 'nothing', 'not again that night, even after the half-hour check');
  assert.equal(job.partStanding({ part: w.parts[0], state: w.state, boxOn: true, night: null }).standing, 'due', 'the next night tries again');
  w.clock = new Date('2026-12-05T03:05:00Z');
  assert.equal(await tick(), 'rolled-back:caddy');
  assert.equal(w.notices.length, 1, 'the same update is told once');
  w.clock = new Date('2026-12-06T03:05:00Z');
  assert.equal(await tick(), 'rolled-back:caddy');
  assert.equal(w.state.parts.caddy.outcome, 'held');
  assert.equal(w.state.parts.caddy.code, 'skipped-nights');
  assert.deepEqual(w.notices.map((notice) => notice.kind), ['failed'], 'held after three nights; the update was told once');
  w.clock = new Date('2026-12-07T03:05:00Z');
  assert.equal(await tick(), 'nothing');
  assert.equal(w.updates.length, 3);
  // A newer pin is a new update: tried again.
  w.parts = [{ ...w.parts[0], version: '2.11.10' }];
  w.partResults.caddy = [];
  w.clock = new Date('2026-12-08T03:05:00Z');
  assert.equal(await tick(), 'installed:caddy');
  assert.equal(w.state.parts.caddy, undefined);
});

test('a part that could not be put back waits for the owner: one notice, a history entry, never tried again by itself', async () => {
  const { w, tick } = world({ apps: [], parts: structuredClone(PARTS.filter((part) => part.id === 'pihole')),
    partResults: { pihole: [{ kind: 'recovery-required', code: 'recovery-required' }] } });
  assert.equal(await tick(), 'recovery-required:pihole');
  assert.equal(w.state.parts.pihole.outcome, 'held');
  assert.equal(w.state.parts.pihole.code, 'recovery-required');
  assert.deepEqual(w.notices.map((notice) => [notice.kind, notice.code]), [['failed', 'recovery-required']]);
  assert.deepEqual(w.history.map((entry) => [entry.appId, entry.result]), [['pihole', 'failed']]);
  w.clock = new Date('2026-12-05T03:05:00Z');
  assert.equal(await tick(), 'nothing', 'not the next night either');
  assert.deepEqual(w.updates, ['pihole']);
});

test('a held part keeps its entry through a read that left it out, and is not tried again', async () => {
  const { w, tick } = world({ apps: [], parts: structuredClone(PARTS.filter((part) => part.id === 'pihole')),
    partResults: { pihole: [{ kind: 'recovery-required', code: 'recovery-required' }] } });
  assert.equal(await tick(), 'recovery-required:pihole');
  const listed = w.parts;
  w.parts = [];
  w.clock = new Date('2026-12-05T03:05:00Z');
  assert.equal(await tick(), 'nothing', 'Incus did not answer: the list is short');
  assert.equal(w.state.parts.pihole.outcome, 'held');
  w.parts = listed;
  w.clock = new Date('2026-12-06T03:05:00Z');
  assert.equal(await tick(), 'nothing');
  assert.deepEqual(w.updates, ['pihole'], 'never tried again by itself');
  assert.equal(w.notices.length, 1);
  w.parts = [{ ...listed[0], version: '2026.12.0' }];
  w.clock = new Date('2026-12-07T03:05:00Z');
  assert.equal(await tick(), 'installed:pihole', 'another version is a new update');
});

test('a part that could not start is skipped without a notice and tried the next night; an unreadable list does not stop the apps', async () => {
  const { w, tick } = world({ parts: structuredClone(PARTS.filter((part) => part.id === 'postgres')),
    partResults: { postgres: [{ kind: 'not-started', code: 'image-download-failed' }] } });
  assert.equal(await tick(), 'not-started:postgres');
  assert.equal(w.state.parts.postgres.outcome, 'skipped');
  assert.deepEqual(w.notices, []);
  assert.deepEqual(w.history, [], 'nothing changed: no history entry');
  w.clock = new Date('2026-12-04T03:11:00Z');
  assert.equal(await tick(), 'installed:memos', 'the apps go on that night');
  w.clock = new Date('2026-12-05T03:05:00Z');
  assert.equal(await tick(), 'installed:postgres');
  w.partsFail = true;
  w.apps = [app('wiki')];
  w.clock = new Date('2026-12-05T03:06:00Z');
  assert.equal(await tick(), 'installed:wiki');
});

test('where a part stands, for Settings: tonight with the System\'s switch on, a click only with it off', () => {
  const part = PARTS[2];
  const state = emptyAutoUpdateState();
  assert.equal(job.partStanding({ part, state, boxOn: true, night: null }).standing, 'due');
  assert.equal(job.partStanding({ part, state, boxOn: false, night: null }).standing, 'box-off');
  state.parts.caddy = { outcome: 'held', from: part.from, version: part.version, code: 'skipped-nights', message: 'x', nights: 3, night: 'n', at: '' };
  assert.equal(job.partStanding({ part, state, boxOn: true, night: null }).standing, 'held');
  assert.equal(job.partStanding({ part: { ...part, version: '2.12.0' }, state, boxOn: true, night: null }).standing, 'due',
    'an entry about another version does not count');
  // The state file keeps the parts beside the apps, and an older file without them reads as none.
  const read = readAutoUpdateStateValue(JSON.parse(JSON.stringify({ ...state, checkedAt: '2026-12-04T03:00:00.000Z' })));
  assert.equal(read.parts.caddy.outcome, 'held');
  assert.equal(read.checkedAt, '2026-12-04T03:00:00.000Z');
  assert.deepEqual(readAutoUpdateStateValue({ schema: 'youeye.app-auto-updates.v1', attempted: [], apps: {} }).parts, {});
});
