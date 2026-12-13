import assert from 'node:assert/strict';
import test from 'node:test';
import {
  moveAppsToTimezoneNow, nightWorkDoneAfter, resetTimezoneMoveState, timezoneMoveTick, type TimezoneMoveDeps,
} from '../src/lib/market/timezone-move';
import type { InstallMetadata } from '../src/lib/market/types';
import { forgetDashboardTimezone, giveDashboardTimezone } from '../src/lib/ui/timezone';

const app = (appId: string) => ({ appId, containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci' }] }) as unknown as InstallMetadata;

/**
 * A box whose apps were installed on UTC. `zone` is youeye.yaml's; `held` the zone each app's containers hold; a move
 * sets them to the zone unless the app is in `failing`.
 */
function world(input: { zone?: string | null; inside?: boolean; nightDone?: boolean; backup?: boolean; pihole?: string } = {}) {
  const w = {
    zone: input.zone === undefined ? 'Europe/Prague' : input.zone,
    inside: input.inside ?? true,
    nightDone: input.nightDone ?? true,
    backup: input.backup ?? false,
    windowStart: new Date('2026-12-10T02:00:00Z'),
    held: new Map<string, string>([['vikunja', 'UTC'], ['memos', 'Europe/Prague'], ['freshrss', 'UTC']]),
    failing: new Set<string>(),
    moves: [] as Array<string[] | 'all'>,
    logs: [] as string[],
    /** Pi-hole's zone (the box's unless given), whether a restart is owed, and how its moves go. */
    pihole: input.pihole ?? (input.zone === undefined ? 'Europe/Prague' : input.zone ?? 'UTC'),
    piholeOwed: false,
    piholeStopped: false,
    piholeFails: null as string | null,
    piholeMoves: [] as string[],
    piholeRestarts: 0,
    /** The zones handed to the dashboard, and why its bridge fails (null: it answers). */
    dashboard: [] as string[],
    dashboardFails: null as string | null,
  };
  forgetDashboardTimezone();
  const deps: TimezoneMoveDeps = {
    now: () => new Date('2026-12-10T02:30:00Z'),
    settings: async () => ({ timezone: w.zone ?? 'UTC', timezoneSet: w.zone !== null, window: { start: '03:00', end: '05:00' } }),
    windowAt: () => ({ inside: w.inside, start: w.windowStart }),
    nightWorkDone: async () => w.nightDone,
    backupOrRestoreRunning: () => w.backup,
    platform: async () => ({ domain: 'box.example', version: '0.6.25', locale: 'en', timezone: w.zone ?? 'UTC', site_name: 'Home' }),
    listApps: async () => [...w.held.keys()].map(app),
    holds: async (a, platform) => w.held.get(a.appId) === platform.timezone,
    move: async (apps) => {
      w.moves.push(apps ? apps.map(a => a.appId) : 'all');
      const result = { appsUpdated: [] as string[], appsFailed: [] as string[], errors: [] as string[] };
      for (const id of apps ? apps.map(a => a.appId) : [...w.held.keys()]) {
        if (w.held.get(id) === (w.zone ?? 'UTC')) continue;
        if (w.failing.has(id)) { result.appsFailed.push(id); result.errors.push(`${id}: stop failed`); continue; }
        w.held.set(id, w.zone ?? 'UTC');
        result.appsUpdated.push(id);
      }
      return result;
    },
    piholeHolds: async (zone) => w.pihole === zone && !w.piholeOwed,
    movePihole: async (zone) => {
      w.piholeMoves.push(zone);
      // The write goes first and leaves a restart owed until the restart has happened.
      w.pihole = zone;
      w.piholeOwed = true;
      if (w.piholeFails) throw new Error(w.piholeFails);
      w.piholeOwed = false;
      if (w.piholeStopped) return 'stopped';
      w.piholeRestarts += 1;
      return 'restarted';
    },
    dashboard: (zone) => giveDashboardTimezone(zone, async (given) => {
      if (w.dashboardFails) throw new Error(w.dashboardFails);
      w.dashboard.push(given);
    }, (message) => w.logs.push(message)),
    log: (message) => w.logs.push(message),
  };
  return { w, deps };
}

test('a box that updated: its apps move to the box zone in the update window, one app per tick, not at the update', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ inside: false });
  // The first start after the update: the zone is already set; that is not a change, and outside the window nothing moves.
  assert.equal(await timezoneMoveTick(deps), 'outside');
  assert.deepEqual(w.moves, []);
  w.inside = true;
  w.nightDone = false;
  assert.equal(await timezoneMoveTick(deps), 'waiting', 'the System job and app updates of the night go first');
  w.nightDone = true;
  w.backup = true;
  assert.equal(await timezoneMoveTick(deps), 'backup');
  w.backup = false;
  assert.equal(await timezoneMoveTick(deps), 'moved:freshrss');
  assert.equal(await timezoneMoveTick(deps), 'moved:vikunja');
  // memos held the zone already: never taken.
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.deepEqual(w.moves, [['freshrss'], ['vikunja']]);
  // The night is settled: the apps are not looked at again every minute.
  let looks = 0;
  const holds = deps.holds;
  deps.holds = async (...args) => { looks += 1; return holds(...args); };
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.equal(looks, 0);
  assert.deepEqual(w.logs, [
    '[timezone] moved in the update window: freshrss now on Europe/Prague',
    '[timezone] moved in the update window: vikunja now on Europe/Prague',
  ]);
});

test('a move that fails is logged and tried again the next night, not every minute', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world();
  w.failing.add('freshrss');
  assert.equal(await timezoneMoveTick(deps), 'moved:freshrss');
  assert.match(w.logs[0], /not moved to Europe\/Prague yet .*freshrss: stop failed/);
  assert.equal(await timezoneMoveTick(deps), 'moved:vikunja');
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  w.failing.clear();
  w.windowStart = new Date('2026-12-11T02:00:00Z');
  assert.equal(await timezoneMoveTick(deps), 'moved:freshrss');
  assert.equal(w.held.get('freshrss'), 'Europe/Prague');
});

test('a zone changed outside the Control Panel (the CLI) moves every app at once; a first zone does not', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: null, inside: false });
  w.held = new Map([['vikunja', 'UTC'], ['memos', 'UTC']]);
  assert.equal(await timezoneMoveTick(deps), 'outside');
  // Setup or the first start sets the box's zone: not a change; its apps wait for the window.
  w.zone = 'Australia/Melbourne';
  assert.equal(await timezoneMoveTick(deps), 'outside');
  assert.deepEqual(w.moves, []);
  // `youeye updates timezone Asia/Tokyo`: seen at the next tick, every app moved at once, outside the window too.
  w.zone = 'Asia/Tokyo';
  assert.equal(await timezoneMoveTick(deps), 'changed');
  assert.deepEqual(w.moves, ['all']);
  assert.deepEqual([...w.held.values()], ['Asia/Tokyo', 'Asia/Tokyo']);
  assert.equal(await timezoneMoveTick(deps), 'outside');
});

test('Settings → Updates: the saved zone moves the apps now; the job does not take it for a change made elsewhere', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: 'Europe/Prague', inside: false });
  assert.equal(await timezoneMoveTick(deps), 'outside');
  w.zone = 'America/Chicago';
  await moveAppsToTimezoneNow(deps, 'the time zone changed to America/Chicago in Settings', 'America/Chicago');
  assert.deepEqual(w.moves, ['all']);
  assert.deepEqual([...w.held.values()], ['America/Chicago', 'America/Chicago', 'America/Chicago']);
  assert.equal(await timezoneMoveTick(deps), 'outside');
  assert.deepEqual(w.moves, ['all']);
});

test('a save while a move runs runs it again after, so the last zone wins', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: 'Europe/Prague' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const move = deps.move;
  let first = true;
  deps.move = async (apps) => {
    if (first) { first = false; await gate; }
    return move(apps);
  };
  const running = moveAppsToTimezoneNow(deps, 'saved', 'Europe/Prague');
  w.zone = 'Asia/Tokyo';
  await moveAppsToTimezoneNow(deps, 'saved', 'Asia/Tokyo');
  // The job's tick neither moves nor counts a change while the move runs.
  assert.equal(await timezoneMoveTick(deps), 'busy');
  release();
  await running;
  assert.deepEqual(w.moves, ['all', 'all']);
  assert.deepEqual([...w.held.values()], ['Asia/Tokyo', 'Asia/Tokyo', 'Asia/Tokyo']);
});

test('a zone saved while the night moves one app: every app moves to it right after, not the next night', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: 'Europe/Prague' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const move = deps.move;
  deps.move = async (apps) => {
    if (apps) await gate;
    return move(apps);
  };
  const night = timezoneMoveTick(deps);
  await new Promise(resolve => setImmediate(resolve));
  w.zone = 'Asia/Tokyo';
  await moveAppsToTimezoneNow(deps, 'the time zone changed to Asia/Tokyo in Settings', 'Asia/Tokyo');
  assert.deepEqual(w.moves, [], 'the save waits for the app being moved');
  release();
  assert.equal(await night, 'moved:freshrss');
  assert.deepEqual(w.moves, [['freshrss'], 'all']);
  assert.deepEqual([...w.held.values()], ['Asia/Tokyo', 'Asia/Tokyo', 'Asia/Tokyo']);
  assert.equal(w.logs.at(-1), '[timezone] the time zone changed to Asia/Tokyo in Settings: vikunja, memos now on Asia/Tokyo');
});

test('a CLI change seen while a Settings move runs moves the apps again right after, to the last zone', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: 'Europe/Prague', inside: false });
  assert.equal(await timezoneMoveTick(deps), 'outside');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const move = deps.move;
  let first = true;
  const targets: string[] = [];
  deps.move = async (apps) => {
    const target = w.zone ?? 'UTC';
    if (first) { first = false; await gate; }
    targets.push(target);
    return move(apps);
  };
  w.zone = 'Europe/Berlin';
  const saving = moveAppsToTimezoneNow(deps, 'the time zone changed to Europe/Berlin in Settings', 'Europe/Berlin');
  await new Promise(resolve => setImmediate(resolve));
  // `youeye updates timezone Asia/Tokyo` while the Berlin move runs (it rendered Berlin already).
  w.zone = 'Asia/Tokyo';
  assert.equal(await timezoneMoveTick(deps), 'busy');
  release();
  await saving;
  assert.deepEqual(targets, ['Europe/Berlin', 'Asia/Tokyo']);
  assert.deepEqual([...w.held.values()], ['Asia/Tokyo', 'Asia/Tokyo', 'Asia/Tokyo']);
});

test("the night is the zone's once the app job has nothing left, or, with app updates off, once the System job is done", async () => {
  const start = new Date('2026-12-10T02:00:00Z');
  const asked: Date[] = [];
  const system = (done: boolean) => async (windowStart: Date) => { asked.push(windowStart); return done; };
  assert.equal(await nightWorkDoneAfter('nothing', system(false))(start), true);
  assert.equal(await nightWorkDoneAfter('off', system(true))(start), true);
  assert.deepEqual(asked, [start]);
  assert.equal(await nightWorkDoneAfter('off', system(false))(start), false);
  for (const outcome of ['system-job', 'backup', 'updated:vikunja', 'window-closed', 'running', 'failed']) {
    assert.equal(await nightWorkDoneAfter(outcome, system(true))(start), false, outcome);
  }
});

// ── Pi-hole ─────────────────────────────────────────────────────────────────────────────────────────────────────────

test('a box that updated with Pi-hole on New York: Pi-hole moves in the window after the apps, restarted once', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ inside: false, pihole: 'America/New_York' });
  assert.equal(await timezoneMoveTick(deps), 'outside');
  w.inside = true;
  w.nightDone = false;
  assert.equal(await timezoneMoveTick(deps), 'waiting');
  w.nightDone = true;
  w.backup = true;
  assert.equal(await timezoneMoveTick(deps), 'backup');
  w.backup = false;
  assert.deepEqual(w.piholeMoves, [], 'nothing before the night\'s work, outside the window or during a backup');
  assert.equal(await timezoneMoveTick(deps), 'moved:freshrss');
  assert.equal(await timezoneMoveTick(deps), 'moved:vikunja');
  assert.equal(await timezoneMoveTick(deps), 'moved:pihole');
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.deepEqual(w.piholeMoves, ['Europe/Prague']);
  assert.equal(w.piholeRestarts, 1);
  assert.equal(w.logs.at(-1), '[timezone] Pi-hole now on Europe/Prague');
});

test('a Pi-hole that holds the zone with no restart owed is left alone; one that owes its restart is restarted', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world();
  w.held = new Map([['memos', 'Europe/Prague']]);
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.deepEqual(w.piholeMoves, []);
  assert.equal(w.piholeRestarts, 0);

  resetTimezoneMoveState();
  const owed = world();
  owed.w.held = new Map([['memos', 'Europe/Prague']]);
  // The zone written, the restart cut off (the Control Panel stopped): finished the next night.
  owed.w.piholeOwed = true;
  assert.equal(await timezoneMoveTick(owed.deps), 'moved:pihole');
  assert.equal(owed.w.piholeRestarts, 1);
  assert.equal(owed.w.piholeOwed, false);
  assert.equal(await timezoneMoveTick(owed.deps), 'nothing');
});

test('a Pi-hole move that fails is logged and not tried again that night, only the next', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ pihole: 'America/New_York' });
  w.held = new Map([['memos', 'Europe/Prague']]);
  w.piholeFails = 'youeye-pihole did not stop within 60 s';
  assert.equal(await timezoneMoveTick(deps), 'moved:pihole');
  assert.equal(w.logs.at(-1), '[timezone] Pi-hole: not moved to Europe/Prague tonight (tried again in the next update '
    + 'window): youeye-pihole did not stop within 60 s');
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.deepEqual(w.piholeMoves, ['Europe/Prague'], 'once a night');
  w.piholeFails = null;
  w.windowStart = new Date('2026-12-11T02:00:00Z');
  assert.equal(await timezoneMoveTick(deps), 'moved:pihole');
  assert.equal(w.piholeRestarts, 1);
  assert.equal(w.logs.at(-1), '[timezone] Pi-hole now on Europe/Prague');

  // A Pi-hole whose container can't be read is not looked at again that night either.
  resetTimezoneMoveState();
  const unreadable = world({ pihole: 'America/New_York' });
  unreadable.w.held = new Map();
  let looks = 0;
  unreadable.deps.piholeHolds = async () => { looks += 1; throw new Error('Incus timed out'); };
  assert.equal(await timezoneMoveTick(unreadable.deps), 'nothing');
  assert.equal(await timezoneMoveTick(unreadable.deps), 'nothing');
  assert.equal(looks, 1);
  assert.match(unreadable.w.logs[0], /Pi-hole: its container could not be read: Incus timed out/);
});

test('a stopped Pi-hole gets the zone and reads it at its next start; no restart', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ pihole: 'America/New_York' });
  w.held = new Map();
  w.piholeStopped = true;
  assert.equal(await timezoneMoveTick(deps), 'moved:pihole');
  assert.equal(w.piholeRestarts, 0);
  assert.equal(w.logs.at(-1), '[timezone] Pi-hole now on Europe/Prague from its next start (it is stopped)');

  // A System update that wrote the zone while the move waited for it: nothing restarted.
  resetTimezoneMoveState();
  const held = world({ pihole: 'America/New_York' });
  held.w.held = new Map();
  held.deps.movePihole = async (zone) => { held.w.pihole = zone; return 'held'; };
  assert.equal(await timezoneMoveTick(held.deps), 'moved:pihole');
  assert.equal(held.w.logs.at(-1), '[timezone] Pi-hole already on Europe/Prague');
  assert.equal(await timezoneMoveTick(held.deps), 'nothing');
});

test('a zone change moves the apps at once and Pi-hole only in the window, once', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: 'Europe/Berlin', inside: false });
  w.held = new Map([['vikunja', 'Europe/Berlin'], ['memos', 'Europe/Berlin']]);
  assert.equal(await timezoneMoveTick(deps), 'outside');
  // `youeye updates timezone Asia/Tokyo` outside the window: the apps move, Pi-hole does not.
  w.zone = 'Asia/Tokyo';
  assert.equal(await timezoneMoveTick(deps), 'changed');
  assert.deepEqual([...w.held.values()], ['Asia/Tokyo', 'Asia/Tokyo']);
  assert.deepEqual(w.piholeMoves, []);
  // Settings → Updates saves another: the same.
  w.zone = 'Asia/Seoul';
  await moveAppsToTimezoneNow(deps, 'the time zone changed to Asia/Seoul in Settings', 'Asia/Seoul');
  assert.deepEqual(w.piholeMoves, []);
  assert.equal(w.pihole, 'Europe/Berlin');
  w.inside = true;
  assert.equal(await timezoneMoveTick(deps), 'moved:pihole');
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.deepEqual(w.piholeMoves, ['Asia/Seoul']);
  assert.equal(w.piholeRestarts, 1);
});

test('a zone changed in the window after the night settled: Pi-hole moves in this window if not moved tonight yet', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: 'Europe/Berlin' });
  w.held = new Map([['memos', 'Europe/Berlin']]);
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  w.zone = 'Asia/Tokyo';
  assert.equal(await timezoneMoveTick(deps), 'changed');
  assert.equal(w.held.get('memos'), 'Asia/Tokyo');
  assert.equal(await timezoneMoveTick(deps), 'moved:pihole');
  assert.equal(w.pihole, 'Asia/Tokyo');
  // A second change that night to a zone of the same offset (the window's start stays): the apps move, Pi-hole waits
  // for the next night (once a night). Another offset would move the window's start: a new night.
  w.zone = 'Asia/Seoul';
  assert.equal(await timezoneMoveTick(deps), 'changed');
  assert.equal(await timezoneMoveTick(deps), 'nothing');
  assert.deepEqual(w.piholeMoves, ['Asia/Tokyo']);
  w.windowStart = new Date('2026-12-11T02:00:00Z');
  assert.equal(await timezoneMoveTick(deps), 'moved:pihole');
  assert.deepEqual(w.piholeMoves, ['Asia/Tokyo', 'Asia/Seoul']);
});

test('the dashboard gets the box zone at the first tick, once, and every change at once (apps ask it for the platform)', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: 'Europe/Berlin', inside: false });
  assert.equal(await timezoneMoveTick(deps), 'outside');
  assert.equal(await timezoneMoveTick(deps), 'outside');
  assert.deepEqual(w.dashboard, ['Europe/Berlin']);
  // Settings → Updates: the dashboard before the apps.
  w.zone = 'Australia/Melbourne';
  await moveAppsToTimezoneNow(deps, 'the time zone changed to Australia/Melbourne in Settings', 'Australia/Melbourne');
  assert.deepEqual(w.dashboard, ['Europe/Berlin', 'Australia/Melbourne']);
  // The CLI: seen at the next tick.
  w.zone = 'Asia/Tokyo';
  assert.equal(await timezoneMoveTick(deps), 'changed');
  assert.equal(await timezoneMoveTick(deps), 'outside');
  assert.deepEqual(w.dashboard, ['Europe/Berlin', 'Australia/Melbourne', 'Asia/Tokyo']);
});

test('a box without a zone of its own gives the dashboard the zone apps get; a set zone given later follows', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: null, inside: false });
  const settings = deps.settings;
  deps.settings = async () => ({ ...(await settings()), platformZone: w.zone ?? 'Etc/UTC' });
  await timezoneMoveTick(deps);
  assert.deepEqual(w.dashboard, ['Etc/UTC']);
  w.zone = 'Europe/Berlin';
  await timezoneMoveTick(deps);
  assert.deepEqual(w.dashboard, ['Etc/UTC', 'Europe/Berlin']);
});

test('a dashboard that cannot take the zone is said once and tried every minute; the apps still move', async () => {
  resetTimezoneMoveState();
  const { w, deps } = world({ zone: 'Europe/Prague', inside: false });
  w.dashboardFails = 'the dashboard did not answer';
  await timezoneMoveTick(deps);
  await timezoneMoveTick(deps);
  w.zone = 'Europe/Berlin';
  await moveAppsToTimezoneNow(deps, 'the time zone changed to Europe/Berlin in Settings', 'Europe/Berlin');
  assert.deepEqual([...w.held.values()], ['Europe/Berlin', 'Europe/Berlin', 'Europe/Berlin']);
  assert.deepEqual(w.dashboard, []);
  assert.deepEqual(w.logs.filter(line => line.includes('dashboard')), [
    '[timezone] the dashboard was not given Europe/Prague yet (tried again every minute): the dashboard did not answer',
    '[timezone] the dashboard was not given Europe/Berlin yet (tried again every minute): the dashboard did not answer',
  ]);
  w.dashboardFails = null;
  await timezoneMoveTick(deps);
  assert.deepEqual(w.dashboard, ['Europe/Berlin']);
});
