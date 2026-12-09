import assert from 'node:assert/strict';
import test from 'node:test';
import {
  moveAppsToTimezoneNow, nightWorkDoneAfter, resetTimezoneMoveState, timezoneMoveTick, type TimezoneMoveDeps,
} from '../src/lib/market/timezone-move';
import type { InstallMetadata } from '../src/lib/market/types';

const app = (appId: string) => ({ appId, containers: [{ name: 'main', containerName: `app-${appId}`, type: 'oci' }] }) as unknown as InstallMetadata;

/**
 * A box whose apps were installed on UTC. `zone` is youeye.yaml's; `held` the zone each app's containers hold; a move
 * sets them to the zone unless the app is in `failing`.
 */
function world(input: { zone?: string | null; inside?: boolean; nightDone?: boolean; backup?: boolean } = {}) {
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
  };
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
