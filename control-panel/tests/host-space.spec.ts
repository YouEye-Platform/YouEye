import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SpineHostSpace } from '../src/lib/spine/client';
import { findOpenCriticalIssue, INSTALL_GATE_IGNORED_ISSUES, type HealthIssue } from '../src/lib/health/issues';
import type { NotificationPayload } from '../src/lib/health/notification-bridge';
import {
  DATA_SPACE_ISSUE, HOST_SPACE_ACTION_URL, HOST_SPACE_SOURCE, STATE_SPACE_ISSUE, formatSize, freePercent, hostSpaceTranslator,
  readableArea, syncHostSpace, usedPercent, validHostSpace, wantedSpaceIssues, type HostSpaceDeps,
} from '../src/lib/health/host-space';

const root = process.env.CONTROL_PANEL_ROOT ?? process.cwd();
const contract = (): SpineHostSpace => JSON.parse(readFileSync(join(root, '..', 'contracts', 'spine-cp', 'host-space.json'), 'utf8'));
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

/** A report with State at `stateFree` of 4 GiB free and Data at `dataUsed` of 100 GiB used. */
function report(stateFree: number, dataUsed: number): SpineHostSpace {
  const r = contract();
  r.areas = r.areas.map((area) => {
    if (area.name === 'state') return { ...area, total_bytes: 4 * GiB, free_bytes: stateFree, available_bytes: Math.max(0, stateFree - 205 * MiB), used_bytes: 4 * GiB - stateFree };
    if (area.name === 'data') return { ...area, total_bytes: 100 * GiB, used_bytes: dataUsed, free_bytes: 100 * GiB - dataUsed, available_bytes: 100 * GiB - dataUsed };
    return area;
  });
  return r;
}

/** A box: Spine's report, the local fallback reading and the issue store (it outlives a "restart"). */
function box(initial: SpineHostSpace | null, issues = new Map<string, HealthIssue>(), local: number | null = null) {
  const state = { report: initial as unknown, local, issues, notices: [] as NotificationPayload[], language: 'en' as unknown };
  const deps: HostSpaceDeps = {
    read: async () => validHostSpace(state.report),
    localDataUsage: () => state.local,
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
    language: async () => state.language,
    translator: hostSpaceTranslator,
  };
  return { deps, state };
}

const openIssues = (issues: Map<string, HealthIssue>) => [...issues.values()].filter((issue) => issue.state !== 'resolved');

test('the contract fixture is read: State at 14% free is a warning, Data at 27% and the System image are not', async () => {
  const r = validHostSpace(contract());
  assert.ok(r);
  assert.equal(freePercent(readableArea(r, 'state')!), 14);
  assert.equal(usedPercent(readableArea(r, 'data')!), 27);
  const { wanted, known } = wantedSpaceIssues(r, null, await hostSpaceTranslator('en'), 'en');
  assert.deepEqual([...known].sort(), [DATA_SPACE_ISSUE, STATE_SPACE_ISSUE].sort());
  assert.deepEqual([...wanted.keys()], [STATE_SPACE_ISSUE]);
  const issue = wanted.get(STATE_SPACE_ISSUE)!;
  assert.equal(issue.severity, 'warning');
  assert.equal(issue.title, 'YouEye’s own storage is filling up');
  assert.match(issue.body, /^600 MB of 4 GB is free \(14%\) on State, the part of the disk where YouEye keeps its logs/);
  assert.match(issue.body, /youeye update core prune/);
  assert.match(issue.body, /Settings → General/);
});

test('State: 15% free and more is fine, below 15% a warning, below 5% critical; it clears when there is room', async () => {
  const { deps, state } = box(report(Math.round(0.16 * 4 * GiB), 10 * GiB));
  assert.equal(await syncHostSpace(deps), true);
  assert.deepEqual(openIssues(state.issues), []);
  assert.equal(state.notices.length, 0);

  state.report = report(Math.ceil(0.15 * 4 * GiB), 10 * GiB);
  await syncHostSpace(deps);
  assert.deepEqual(openIssues(state.issues), [], 'exactly 15% free is not low');

  state.report = report(Math.round(0.149 * 4 * GiB), 10 * GiB);
  await syncHostSpace(deps);
  let issue = state.issues.get(STATE_SPACE_ISSUE)!;
  assert.equal(issue.severity, 'warning');
  assert.equal(issue.source, HOST_SPACE_SOURCE);
  assert.equal(issue.fixable, false);
  assert.equal(state.notices.length, 1);
  assert.equal(state.notices[0].type, 'warning');
  assert.equal(state.notices[0].actionUrl, HOST_SPACE_ACTION_URL);
  assert.equal(state.notices[0].userId, null);

  await syncHostSpace(deps);
  assert.equal(state.notices.length, 1, 'the same level again: no second notice');

  state.report = report(150 * MiB, 10 * GiB);
  await syncHostSpace(deps);
  issue = state.issues.get(STATE_SPACE_ISSUE)!;
  assert.equal(issue.severity, 'critical');
  assert.equal(issue.title, 'YouEye’s own storage is almost full: updates may fail');
  assert.match(issue.body, /^150 MB of 4 GB is free \(3%\)/);
  assert.equal(state.notices.length, 2, 'a higher level notifies again');
  assert.equal(state.notices[1].type, 'error');

  // A restart over the same store: the same level does not notify again.
  const again = box(state.report as SpineHostSpace, state.issues);
  await syncHostSpace(again.deps);
  assert.equal(again.state.notices.length, 0);

  // A lower level updates the issue without a notice; room again resolves it.
  state.report = report(500 * MiB, 10 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get(STATE_SPACE_ISSUE)?.severity, 'warning');
  assert.equal(state.notices.length, 2);
  // Just past the line (16% free): the open issue stays, so a box on the line doesn't flap and notify.
  state.report = report(Math.ceil(0.16 * 4 * GiB), 10 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get(STATE_SPACE_ISSUE)?.state, 'open');
  state.report = report(Math.ceil(0.149 * 4 * GiB), 10 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.notices.length, 2, 'back below 15%: the same issue, no new notice');
  state.report = report(Math.ceil(0.17 * 4 * GiB), 10 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get(STATE_SPACE_ISSUE)?.state, 'resolved', '17% free clears it');
  state.report = report(2 * GiB, 10 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get(STATE_SPACE_ISSUE)?.state, 'resolved');
  assert.equal(state.notices.length, 2);
});

test('State counts root\'s reserve as free: Spine and the journal write it as root', async () => {
  const r = report(300 * MiB, 10 * GiB);
  const area = readableArea(r, 'state')!;
  assert.equal(area.available_bytes, 95 * MiB);
  assert.equal(freePercent(area), 7);
  const { wanted } = wantedSpaceIssues(r, null, await hostSpaceTranslator('en'), 'en');
  assert.equal(wanted.get(STATE_SPACE_ISSUE)?.severity, 'warning');
});

test('Data keeps its levels: 75% a warning, 90% an error, 95% critical, and says what waits', async () => {
  const t = await hostSpaceTranslator('en');
  const level = (used: number) => wantedSpaceIssues(report(2 * GiB, used * GiB), null, t, 'en').wanted.get(DATA_SPACE_ISSUE);
  assert.equal(level(74), undefined);
  assert.equal(level(75)?.severity, 'warning');
  assert.equal(level(75)?.title, 'Disk space is running low');
  assert.equal(level(75)?.body, '75% of the space for apps and their data is in use: 25 GB free of 100 GB. Remove apps or files you no longer need, or plan for a larger disk.');
  assert.equal(level(90)?.severity, 'error');
  assert.equal(level(90)?.title, 'Disk space is low');
  assert.equal(level(95)?.severity, 'critical');
  assert.equal(level(95)?.title, 'The disk is almost full');
  assert.match(level(95)!.body, /App installs and restores, and updates of YouEye’s own services \(the database, the web server, Pi-hole\), wait until there is room again\./);
});

test('Data moves through its levels on one issue, the one the gates read', async () => {
  const { deps, state } = box(report(2 * GiB, 80 * GiB));
  await syncHostSpace(deps);
  assert.equal(state.issues.get('host.disk.root')?.severity, 'warning');
  state.report = report(2 * GiB, 96 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get('host.disk.root')?.severity, 'critical');
  assert.equal(state.notices.length, 2);
  state.report = report(2 * GiB, 74 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get('host.disk.root')?.state, 'open', '74%: still open, not resolved');
  assert.equal(state.issues.get('host.disk.root')?.severity, 'warning', '74%: stepped down to a warning');
  state.report = report(2 * GiB, 72 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get('host.disk.root')?.state, 'resolved');
});

for (const [from, used, gated] of [['critical', 96, true], ['error', 91, false]] as const) {
  test(`Data from ${from} down to 73-74% used: a warning with today's numbers, installs go ahead, no notice`, async () => {
    const { deps, state } = box(report(2 * GiB, used * GiB));
    await syncHostSpace(deps);
    assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, from);
    const gate = () => findOpenCriticalIssue([...state.issues.values()], 'sonarr', INSTALL_GATE_IGNORED_ISSUES)?.id ?? null;
    assert.equal(gate(), gated ? DATA_SPACE_ISSUE : null);
    assert.equal(state.notices.length, 1);

    for (const band of [74, 73]) {
      state.report = report(2 * GiB, band * GiB);
      await syncHostSpace(deps);
      const issue = state.issues.get(DATA_SPACE_ISSUE)!;
      assert.equal(issue.state, 'open', `${band}%: the issue stays open`);
      assert.equal(issue.severity, 'warning', `${band}%: a warning`);
      assert.equal(issue.title, 'Disk space is running low');
      assert.equal(issue.body, `${band}% of the space for apps and their data is in use: ${100 - band} GB free of 100 GB. Remove apps or files you no longer need, or plan for a larger disk.`);
      assert.equal(gate(), null, `${band}%: app installs, restores and system-container updates go ahead`);
    }
    assert.equal(state.notices.length, 1, 'a lower level sends no notice');

    // Back over the warning line: the same warning, no new notice.
    state.report = report(2 * GiB, 76 * GiB);
    await syncHostSpace(deps);
    assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'warning');
    assert.equal(state.notices.length, 1, 'warning again: not a higher level');
    state.report = report(2 * GiB, 72 * GiB);
    await syncHostSpace(deps);
    assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.state, 'resolved');
  });
}

test('a box on a level\'s line keeps that level: no flapping, one notice; 2 points past it steps down', async () => {
  const { deps, state } = box(report(2 * GiB, 95 * GiB));
  await syncHostSpace(deps);
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'critical');
  for (const used of [94, 95, 94, 93, 95]) {
    state.report = report(2 * GiB, used * GiB);
    await syncHostSpace(deps);
    const issue = state.issues.get(DATA_SPACE_ISSUE)!;
    assert.equal(issue.severity, 'critical', `${used}%: critical kept`);
    assert.match(issue.body, new RegExp(`^${used}% of the space`), `${used}%: today's numbers`);
  }
  assert.equal(state.notices.length, 1, 'one notice for the whole stretch');
  state.report = report(2 * GiB, 92 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'error', '92%: past the critical line by 2, an error');
  state.report = report(2 * GiB, 89 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'error', '89%: error kept');
  state.report = report(2 * GiB, 90 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.notices.length, 1, 'back to 90%: no notice, the level did not rise');
  state.report = report(2 * GiB, 87 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'warning');
  state.report = report(2 * GiB, 95 * GiB);
  await syncHostSpace(deps);
  assert.equal(state.notices.length, 2, 'a real rise to critical notifies again');

  const s = box(report(150 * MiB, 10 * GiB));
  await syncHostSpace(s.deps);
  assert.equal(s.state.issues.get(STATE_SPACE_ISSUE)?.severity, 'critical');
  for (const free of [0.055, 0.045, 0.065]) {
    s.state.report = report(Math.ceil(free * 4 * GiB), 10 * GiB);
    await syncHostSpace(s.deps);
    assert.equal(s.state.issues.get(STATE_SPACE_ISSUE)?.severity, 'critical', `${free * 100}% free: critical kept`);
  }
  s.state.report = report(Math.ceil(0.07 * 4 * GiB), 10 * GiB);
  await syncHostSpace(s.deps);
  assert.equal(s.state.issues.get(STATE_SPACE_ISSUE)?.severity, 'warning', '7% free: a warning');
  assert.equal(s.state.notices.length, 1);
});

test('Data at 73-74% used with no issue open raises nothing', async () => {
  const { deps, state } = box(report(2 * GiB, 74 * GiB));
  await syncHostSpace(deps);
  assert.deepEqual(openIssues(state.issues), []);
  assert.equal(state.notices.length, 0);
});

test('State from critical up to 15-16% free: a warning with today\'s numbers, no notice', async () => {
  const { deps, state } = box(report(150 * MiB, 10 * GiB));
  await syncHostSpace(deps);
  assert.equal(state.issues.get(STATE_SPACE_ISSUE)?.severity, 'critical');
  assert.equal(state.notices.length, 1);
  state.report = report(Math.ceil(0.16 * 4 * GiB), 10 * GiB);
  await syncHostSpace(deps);
  const issue = state.issues.get(STATE_SPACE_ISSUE)!;
  assert.equal(issue.state, 'open');
  assert.equal(issue.severity, 'warning');
  assert.equal(issue.title, 'YouEye’s own storage is filling up');
  assert.match(issue.body, /^655 MB of 4 GB is free \(16%\)/);
  assert.equal(state.notices.length, 1);
});

test('an older Spine (no report): Data from inside the container, State left as it is', async () => {
  const stateIssue: HealthIssue = {
    id: STATE_SPACE_ISSUE, severity: 'warning', source: HOST_SPACE_SOURCE, title: 'old', body: 'old', firstSeen: 'then',
    lastSeen: 'then', count: 1, fixable: false, state: 'open',
  };
  const { deps, state } = box(null, new Map([[STATE_SPACE_ISSUE, stateIssue]]), 91);
  assert.equal(await syncHostSpace(deps), true);
  const data = state.issues.get(DATA_SPACE_ISSUE)!;
  assert.equal(data.severity, 'error');
  assert.equal(data.body, '91% of the space for apps and their data is in use. Remove apps or files you no longer need, or plan for a larger disk.');
  assert.equal(state.issues.get(STATE_SPACE_ISSUE)?.state, 'open', 'no evidence about State: not resolved');

  state.local = null;
  assert.equal(await syncHostSpace(deps), false, 'nothing read at all');
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.state, 'open', 'nothing read: nothing resolved');
});

test('an area Spine could not read changes nothing for its issue; a pool it could not read falls back', async () => {
  const r = report(150 * MiB, 10 * GiB);
  r.areas = r.areas.map((area) => area.name === 'data' ? { name: 'data', path: 'default', total_bytes: 0, used_bytes: 0, free_bytes: 0, available_bytes: 0, error: 'zfs list default: exit status 1' } : area);
  const dataIssue: HealthIssue = {
    id: DATA_SPACE_ISSUE, severity: 'warning', source: HOST_SPACE_SOURCE, title: 'old', body: 'old', firstSeen: 'then',
    lastSeen: 'then', count: 1, fixable: false, state: 'open',
  };
  const { deps, state } = box(r, new Map([[DATA_SPACE_ISSUE, dataIssue]]), null);
  await syncHostSpace(deps);
  assert.equal(state.issues.get(STATE_SPACE_ISSUE)?.severity, 'critical');
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.state, 'open');
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.title, 'old');

  // The fallback reading counts the unused system reserve as free: it never lowers or clears an open Data issue.
  state.local = 40;
  await syncHostSpace(deps);
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.state, 'open', 'the fallback reading does not clear it');
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'warning');
  state.local = 92;
  await syncHostSpace(deps);
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'error', 'the fallback reading raises it');

  r.areas = r.areas.map((area) => area.name === 'state' ? { ...area, error: 'not a mounted file system' } : area);
  state.report = r;
  await syncHostSpace(deps);
  assert.equal(state.issues.get(STATE_SPACE_ISSUE)?.state, 'open', 'a State Spine could not read stays as it was');
});

test('a round whose pool reading failed never steps a critical Data issue down: the next good round notifies nothing', async () => {
  const critical = report(3 * GiB, 96 * GiB);
  const { deps, state } = box(critical);
  await syncHostSpace(deps);
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'critical');
  assert.equal(state.notices.length, 1);
  // zfs list timed out under heavy I/O: the Control Panel's own reading counts the unused reserve as free (90%).
  const failed = report(3 * GiB, 96 * GiB);
  failed.areas = failed.areas.map((area) => area.name === 'data' ? { name: 'data', path: 'default', total_bytes: 0, used_bytes: 0, free_bytes: 0, available_bytes: 0, error: 'zfs list default: signal: killed' } : area);
  state.report = failed;
  state.local = 90;
  await syncHostSpace(deps);
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'critical', 'kept critical: the install gate stays shut');
  state.report = critical;
  state.local = null;
  await syncHostSpace(deps);
  assert.equal(state.issues.get(DATA_SPACE_ISSUE)?.severity, 'critical');
  assert.equal(state.notices.length, 1, 'no second notification for the same critical issue');
});

test('reports this Control Panel does not read, and numbers that make no sense, are no evidence', () => {
  assert.equal(validHostSpace(null), null);
  assert.equal(validHostSpace({ schema: 'youeye.host-space.v2', areas: [] }), null);
  assert.equal(validHostSpace({ schema: 'youeye.host-space.v1' }), null);
  const r = contract();
  r.areas[0] = { ...r.areas[0], free_bytes: r.areas[0].total_bytes + 1 };
  assert.equal(readableArea(r, 'state'), null);
  r.areas[0] = { ...r.areas[0], total_bytes: 0 };
  assert.equal(readableArea(r, 'state'), null);
  assert.equal(readableArea(r, 'missing'), null);
});

test('the copy is translated in the five languages, sizes in the language\'s own units', async () => {
  for (const language of ['ru', 'es', 'de', 'fr']) {
    const t = await hostSpaceTranslator(language);
    const english = await hostSpaceTranslator('en');
    const { wanted } = wantedSpaceIssues(report(150 * MiB, 96 * GiB), null, t, t.locale);
    const stateIssue = wanted.get(STATE_SPACE_ISSUE)!;
    const dataIssue = wanted.get(DATA_SPACE_ISSUE)!;
    assert.notEqual(stateIssue.title, english('stateCriticalTitle'), language);
    assert.notEqual(dataIssue.title, english('dataCriticalTitle'), language);
    assert.match(stateIssue.body, /youeye update core prune/, language);
    assert.match(stateIssue.body, /\b3\b/, language);
    assert.match(dataIssue.body, /96/, language);
  }
  assert.equal(formatSize(150 * MiB, 'en'), '150 MB');
  assert.equal(formatSize(3.44 * GiB, 'en'), '3.4 GB');
  assert.match(formatSize(3.44 * GiB, 'de'), /^3,4\sGB$/);
});

test('the message files hold the same keys and placeholders in every language', () => {
  const read = (language: string) => JSON.parse(readFileSync(join(root, 'messages', `${language}.json`), 'utf8')).hostSpace as Record<string, string>;
  const english = read('en');
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const language of ['ru', 'es', 'de', 'fr']) {
    const other = read(language);
    assert.deepEqual(Object.keys(other).sort(), Object.keys(english).sort(), language);
    for (const key of Object.keys(english)) assert.deepEqual(placeholders(other[key]), placeholders(english[key]), `${language} ${key}`);
  }
});

test('a notification that can not be sent leaves the issue raised and says so in the log', async () => {
  const { deps, state } = box(report(150 * MiB, 10 * GiB));
  deps.notify = async () => { throw new Error('No admin users found in YE-UI'); };
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    assert.equal(await syncHostSpace(deps), true);
  } finally {
    console.error = original;
  }
  assert.equal(state.issues.get(STATE_SPACE_ISSUE)?.severity, 'critical');
  assert.equal(logged.length, 1);
  assert.match(String(logged[0][0]), /\[host-space\] notification failed/);
  assert.match(String(logged[0][1]), /No admin users found/);
});
