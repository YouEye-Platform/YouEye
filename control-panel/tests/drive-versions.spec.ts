/**
 * Drive's older versions (src/lib/drive/versions.ts): the hourly and daily schedule, the space guard, which volumes
 * keep them, and the keeper's part (Spine's folder as youeye-drive's device, the config's places).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DAILY_KEEP_MS, HOURLY_KEEP_MS, VERSION_DESCRIPTION, driveVersions, dueVersion, emptyVersionsState, keepsVersions, localDay, mayHoldWorkingFolder,
  parseVersionsState, versionName, versionTime, versionsRound, type IncusSnapshot, type VersionsIO, type VersionsState,
  type VersionsVolume,
} from '../src/lib/drive/versions';
import { emptyDriveSettings, parseDriveSettings } from '../src/lib/drive/settings';
import { buildDriveConfig } from '../src/lib/drive/config';
import { VERSIONS_DEVICE, versionPlacesOf, versionsVolumes, wantedFolders } from '../src/lib/drive/keeper';
import { isFolderDevice } from '../src/lib/drive/container';

const ANNA = '10000000-0000-4000-8000-000000000001';
const HOME = `ye-home-${ANNA}`;

function drive(name: string, expires: string | null = '2027-01-30T00:00:00Z'): IncusSnapshot {
  return { name: `${HOME}/${name}`, description: VERSION_DESCRIPTION, ...(expires ? { expires_at: expires } : {}) };
}

test('a version is named for its UTC minute, and only Drive names read back as a time', () => {
  const at = new Date('2026-12-21T09:05:30Z');
  assert.equal(versionName(at), 'drive-20261221-0905');
  assert.equal(versionTime('drive-20261221-0905')?.toISOString(), '2026-12-21T09:05:00.000Z');
  for (const name of ['drive-20261321-0905', 'drive-20261221-2460', 'drive-2026122-0905', 'snapshot-1', 'backup-temp-1', 'drive-20261231-2359x']) {
    assert.equal(versionTime(name), null, name);
  }
});

test("only Drive's own snapshots count: the name pattern and the description, newest first", () => {
  const found = driveVersions([
    drive('drive-20261221-0900'),
    drive('drive-20261221-1000'),
    { name: `${HOME}/drive-20261221-1100`, description: 'made by hand' },
    { name: `${HOME}/backup-temp-abc`, description: VERSION_DESCRIPTION },
    { name: 'update-point', description: '' },
    { ...drive('drive-20261220-0000'), expires_at: '0001-01-01T00:00:00Z' },
  ]);
  assert.deepEqual(found.map(version => version.name), ['drive-20261221-1000', 'drive-20261221-0900', 'drive-20261220-0000']);
  assert.equal(found[2].expiresAt, null, 'year 1 is no expiry');
});

test('one version an hour: at the first pass after the hour, never caught up, 48 hours unless it is the first of the day', () => {
  const zone = 'UTC';
  const existing = driveVersions([drive('drive-20261221-0900'), drive('drive-20261221-0000')]);
  // Later in the same hour: none.
  assert.equal(dueVersion(existing, new Set(), new Date('2026-12-21T09:55:00Z'), zone), null);
  // The first pass after the hour.
  const due = dueVersion(existing, new Set(), new Date('2026-12-21T10:02:00Z'), zone);
  assert.equal(due?.name, 'drive-20261221-1002');
  assert.equal(due?.daily, false);
  assert.equal(due!.expiresAt.getTime() - new Date('2026-12-21T10:02:00Z').getTime(), HOURLY_KEEP_MS);
  // A box off from 10 to 14: one at 14, none for the hours missed.
  const later = dueVersion(existing, new Set(), new Date('2026-12-21T14:07:00Z'), zone);
  assert.equal(later?.name, 'drive-20261221-1407');
  // The first of a new day keeps 30 days.
  const daily = dueVersion(existing, new Set(), new Date('2026-12-22T00:04:00Z'), zone);
  assert.equal(daily?.daily, true);
  assert.equal(daily!.expiresAt.getTime() - new Date('2026-12-22T00:04:00Z').getTime(), DAILY_KEEP_MS);
  // A name taken by a snapshot that is not Drive's: left alone, none this minute.
  assert.equal(dueVersion(existing, new Set(['drive-20261221-1002']), new Date('2026-12-21T10:02:00Z'), zone), null);
});

test("the daily one follows the box's time zone, not UTC", () => {
  const zone = 'Asia/Tokyo'; // UTC+9: the local day starts at 15:00 UTC
  assert.equal(localDay(new Date('2026-12-21T14:59:00Z'), zone), '2026-12-21');
  assert.equal(localDay(new Date('2026-12-21T15:00:00Z'), zone), '2026-12-22');
  const existing = driveVersions([drive('drive-20261221-1400'), drive('drive-20261221-0100')]);
  assert.equal(dueVersion(existing, new Set(), new Date('2026-12-21T15:01:00Z'), zone)?.daily, true, 'first of the Tokyo day');
  assert.equal(dueVersion(existing, new Set(), new Date('2026-12-21T15:01:00Z'), 'UTC')?.daily, false, 'not the first of the UTC day');
  assert.equal(dueVersion(driveVersions([drive('drive-20261221-1501')]), new Set(), new Date('2026-12-21T16:00:00Z'), zone)?.daily, false);
  assert.equal(localDay(new Date('2026-12-21T15:00:00Z'), 'Not/AZone'), '2026-12-21', 'an unknown zone is UTC');
});

test('Homes keep versions, a space unless it holds a working folder, and the admin decides', () => {
  const none = emptyDriveSettings();
  assert.equal(keepsVersions(none, 'home'), true);
  assert.equal(keepsVersions(none, 'shared', 'media'), true);
  assert.equal(keepsVersions(none, 'shared', 'downloads', true), false);
  const chosen = { ...none, versions: { homes: false, spaces: { downloads: true, media: false } } };
  assert.equal(keepsVersions(chosen, 'home'), false);
  assert.equal(keepsVersions(chosen, 'shared', 'downloads', true), true);
  assert.equal(keepsVersions(chosen, 'shared', 'media'), false);
  assert.equal(keepsVersions(chosen, 'shared', 'books'), true);
  // Kept in drive-settings; what is not understood is left out.
  assert.deepEqual(parseDriveSettings({ versions: { homes: false, spaces: { media: false, 'Bad Name': true, books: 'yes' } } }).versions,
    { homes: false, spaces: { media: false } });
  assert.equal(parseDriveSettings({ versions: 'off' }).versions, undefined);
  assert.equal(parseDriveSettings({}).versions, undefined);
});

/** A fake box: volumes' snapshots in memory, each holding `perSnapshot` of the pool; the pool's own free room shows what
 * a delete freed only after the round, as ZFS does. */
function fakeBox(options: { now: string; zone?: string; driver?: string; free?: number; perSnapshot?: number;
  snapshots?: Record<string, IncusSnapshot[]>; state?: VersionsState; spine?: boolean;
  /** Snapshots that can't be deleted (busy); Spine can't say what versions take. */
  busy?: string[]; blind?: boolean;
  /** Volumes whose versions each hold another share of the pool than `perSnapshot`; a share held by hand-made ones. */
  each?: Record<string, number>; byHand?: Record<string, number>;
  /** Spine can't read the pool any more after this many deletes: its answer lacks the volumes. */
  unreadAfter?: number }) {
  const snapshots: Record<string, IncusSnapshot[]> = structuredClone(options.snapshots ?? {});
  let free = options.free ?? 0.5;
  let freed = 0;
  let state = options.state ?? emptyVersionsState();
  const calls: string[] = [];
  const logs: string[] = [];
  let synced: Array<{ pool: string; volume: string; snapshots: string[]; keep?: true }> | null = null;
  const io: VersionsIO = {
    now: () => new Date(options.now),
    timezone: async () => options.zone ?? 'UTC',
    poolDriver: async () => options.driver ?? 'zfs',
    snapshots: async (_pool, volume) => snapshots[volume] ?? [],
    async createSnapshot(_pool, volume, name, expiresAt) {
      calls.push(`create ${volume} ${name} ${expiresAt.toISOString()}`);
      (snapshots[volume] ??= []).push({ name: `${volume}/${name}`, description: VERSION_DESCRIPTION, expires_at: expiresAt.toISOString() });
    },
    async deleteSnapshot(_pool, volume, name) {
      if (options.busy?.includes(name)) throw new Error(`${name} is busy`);
      calls.push(`delete ${volume} ${name}`);
      snapshots[volume] = (snapshots[volume] ?? []).filter(snapshot => !snapshot.name.endsWith(`/${name}`));
      freed += options.each?.[volume] ?? options.perSnapshot ?? 0;
    },
    async release(_pool, volume, names) {
      calls.push(`release ${volume} ${names.join(',')}`);
      return options.spine ?? true;
    },
    async sync(volumes) {
      synced = volumes;
      return options.spine ?? true ? [] : null;
    },
    async space() {
      free += freed;
      freed = 0;
      return { freeBytes: Math.round(free * 1000), totalBytes: 1000 };
    },
    readState: async () => structuredClone(state),
    writeState: async next => { state = structuredClone(next); },
    log: message => logs.push(message),
    held: async () => options.blind ? null : calls.filter(call => call.startsWith('delete ')).length >= (options.unreadAfter ?? Infinity) ? new Map() : new Map(Object.entries(snapshots).map(([volume, found]) =>
      [`default/${volume}`, Math.round((driveVersions(found).length * (options.each?.[volume] ?? options.perSnapshot ?? 0) + (options.byHand?.[volume] ?? 0)) * 1e6) / 1000])),
  };
  return { io, calls, logs, snapshots, get synced() { return synced; }, get state() { return state; } };
}

function volume(name: string, extra: Partial<VersionsVolume> = {}): VersionsVolume {
  return { kind: name.startsWith('ye-home-') ? 'home' : 'shared', id: name.replace(/^ye-(home|shared)-/, ''), pool: 'default',
    volume: name, keeps: true, mounted: true, ...extra };
}

test('a round makes the due versions, mounts every Drive version of what Drive mounts, and leaves others alone', async () => {
  const box = fakeBox({
    now: '2026-12-21T10:03:00Z',
    snapshots: {
      [HOME]: [drive('drive-20261221-0900'), { name: `${HOME}/drive-20261221-0800`, description: 'by hand' }],
      'ye-shared-downloads': [],
      'ye-shared-old': [{ name: 'ye-shared-old/drive-20261221-0900', description: VERSION_DESCRIPTION, expires_at: '2026-12-23T09:00:00Z' }],
    },
  });
  const result = await versionsRound(box.io, [
    volume(HOME),
    volume('ye-shared-downloads', { keeps: false }),
    volume('ye-shared-old', { mounted: false }),
  ]);
  assert.deepEqual(result.problems, []);
  assert.equal(result.mountable, true);
  assert.deepEqual(box.calls, [
    `create ${HOME} drive-20261221-1003 ${new Date(Date.parse('2026-12-21T10:03:00Z') + HOURLY_KEEP_MS).toISOString()}`,
    'create ye-shared-old drive-20261221-1003 2026-12-23T10:03:00.000Z',
  ]);
  assert.deepEqual(box.synced, [
    { pool: 'default', volume: HOME, snapshots: ['drive-20261221-0900', 'drive-20261221-1003'] },
    { pool: 'default', volume: 'ye-shared-downloads', snapshots: [] },
  ]);
});

test('a pool not on ZFS makes none and keeps a note for Settings', async () => {
  const box = fakeBox({ now: '2026-12-21T10:03:00Z', driver: 'dir' });
  const result = await versionsRound(box.io, [volume(HOME)]);
  assert.deepEqual(box.calls, []);
  assert.deepEqual(box.synced, []);
  assert.equal(box.state.pools.default?.notZfs, true);
  assert.deepEqual(result.problems, []);
});

test('expired Drive versions go (let go by Spine first), not anyone else\'s', async () => {
  const box = fakeBox({
    now: '2026-12-21T10:03:00Z',
    snapshots: { [HOME]: [
      drive('drive-20261219-0900', '2026-12-21T09:00:00Z'),
      { name: `${HOME}/drive-20261219-0800`, description: 'by hand', expires_at: '2026-12-21T08:00:00Z' },
      drive('drive-20261221-1000', '2026-12-23T10:00:00Z'),
    ] },
  });
  await versionsRound(box.io, [volume(HOME)]);
  assert.deepEqual(box.calls.slice(0, 2), [`release ${HOME} drive-20261219-0900`, `delete ${HOME} drive-20261219-0900`]);
  assert.ok(box.snapshots[HOME].some(snapshot => snapshot.name.endsWith('drive-20261219-0800')), 'not Drive\'s: kept');
});

test('the guard: under 15 % free the oldest Drive versions go until 20 %, the note is kept and logged once', async () => {
  const snapshots = {
    [HOME]: [drive('drive-20261201-0000'), drive('drive-20261215-0000'), drive('drive-20261221-0900'),
      { name: `${HOME}/drive-20261101-0000`, description: 'by hand' }],
    'ye-shared-media': [{ name: 'ye-shared-media/drive-20261210-0000', description: VERSION_DESCRIPTION, expires_at: '2027-01-09T00:00:00Z' }],
  };
  const box = fakeBox({ now: '2026-12-21T10:03:00Z', free: 0.12, perSnapshot: 0.03, snapshots });
  await versionsRound(box.io, [volume(HOME), volume('ye-shared-media')]);
  // 12 % → 15 % → 18 % → 21 %: three go, oldest first across the pool; the hand-made one stays.
  assert.deepEqual(box.calls.filter(call => call.startsWith('delete')), [
    `delete ${HOME} drive-20261201-0000`, 'delete ye-shared-media drive-20261210-0000', `delete ${HOME} drive-20261215-0000`]);
  assert.ok(box.snapshots[HOME].some(snapshot => snapshot.name.endsWith('drive-20261101-0000')));
  assert.equal(box.state.pools.default.note?.deleted, 3);
  assert.equal(box.state.pools.default.note?.free, 0.12);
  assert.equal(box.state.pools.default.cleaning, undefined);
  assert.equal(box.logs.length, 1);
  // Room enough again: a version is made this round.
  assert.ok(box.calls.some(call => call.startsWith(`create ${HOME}`)));
});

test("the guard: a version that can't go is skipped, and no more go than the room needs", async () => {
  const snapshots = { [HOME]: [drive('drive-20261201-0000'), drive('drive-20261202-0000'), drive('drive-20261203-0000'),
    drive('drive-20261204-0000'), drive('drive-20261221-0900')] };
  // The oldest is busy (open over SMB): the next oldest go.
  const box = fakeBox({ now: '2026-12-21T10:03:00Z', free: 0.14, perSnapshot: 0.04, snapshots, busy: ['drive-20261201-0000'] });
  const result = await versionsRound(box.io, [volume(HOME)]);
  assert.deepEqual(box.calls.filter(call => call.startsWith('delete')), [`delete ${HOME} drive-20261202-0000`, `delete ${HOME} drive-20261203-0000`],
    '14 % → 18 % → 22 %: two go, not every one the pass may delete');
  assert.ok(result.problems.some(problem => problem.includes('drive-20261201-0000 is busy')));
  assert.equal(box.state.pools.default.cleaning, undefined);
  // Only busy ones left while the disk stays full: the clean-up goes on at the next pass.
  const stuck = fakeBox({ now: '2026-12-21T10:03:00Z', free: 0.12, perSnapshot: 0.03, snapshots: { [HOME]: [drive('drive-20261201-0000')] }, busy: ['drive-20261201-0000'] });
  await versionsRound(stuck.io, [volume(HOME)]);
  assert.equal(stuck.state.pools.default.cleaning, true);
});

test('the guard: a disk full of files, not of versions, keeps its history, pass after pass', async () => {
  const names = Array.from({ length: 30 }, (_, index) => `drive-202612${String(index % 20 + 1).padStart(2, '0')}-${index < 20 ? '00' : '01'}00`);
  const BEN = 'ye-home-10000000-0000-4000-8000-000000000002';
  const both = { [HOME]: names.map(name => drive(name)), [BEN]: names.map(name => ({ ...drive(name), name: `${BEN}/${name}` })) };
  let options = { now: '2026-12-21T10:03:00Z', free: 0.12, perSnapshot: 0.0001, snapshots: both as Record<string, IncusSnapshot[]>, state: emptyVersionsState() };
  let deleted = 0;
  let made = 0;
  for (let pass = 0; pass < 14; pass += 1) {
    const box = fakeBox({ ...options, now: new Date(Date.parse('2026-12-21T10:03:00Z') + pass * 5 * 60_000).toISOString() });
    await versionsRound(box.io, [volume(HOME), volume(BEN)]);
    deleted += box.calls.filter(call => call.startsWith('delete')).length;
    made += box.calls.filter(call => call.startsWith('create')).length;
    options = { ...options, snapshots: box.snapshots, state: box.state };
  }
  assert.equal(deleted, 0, 'they take 0.6 % of the pool: without them it would be as full');
  assert.equal(made, 4, 'one an hour of each Home (two hours began)');
  assert.equal(options.state.pools.default?.note, undefined);
});

test('the guard: where versions do take room but not enough, the last of it stays and nothing is made and deleted in turn', async () => {
  // 12 % free, ten versions of 0.4 %: they go while they take 1 % or more, and the room never reaches 20 %.
  let options = { free: 0.12, perSnapshot: 0.004, state: emptyVersionsState(),
    snapshots: { [HOME]: Array.from({ length: 10 }, (_, index) => drive(`drive-202612${String(index + 1).padStart(2, '0')}-0000`)) } as Record<string, IncusSnapshot[]> };
  const counts: string[] = [];
  for (let pass = 0; pass < 14; pass += 1) {
    const box = fakeBox({ ...options, now: new Date(Date.parse('2026-12-21T10:03:00Z') + pass * 5 * 60_000).toISOString() });
    await versionsRound(box.io, [volume(HOME)]);
    counts.push(`${box.calls.filter(call => call.startsWith('delete')).length}/${box.calls.filter(call => call.startsWith('create')).length}`);
    options = { ...options, snapshots: box.snapshots, state: box.state };
  }
  assert.deepEqual(counts, ['8/0', ...Array(11).fill('0/0'), '0/1', '1/0'], 'none is made in the hour some went early; the next hour one is, and the oldest makes room for it');
  assert.equal(options.snapshots[HOME].length, 2);
});

test('the guard: what one person deleted costs nobody else their history', async () => {
  const BEN = 'ye-home-10000000-0000-4000-8000-000000000002';
  const names = Array.from({ length: 20 }, (_, index) => `drive-202612${String(index + 1).padStart(2, '0')}-0000`);
  const of = (home: string, times = names) => times.map(name => ({ ...drive(name), name: `${home}/${name}` }));
  const passes = async (options: Parameters<typeof fakeBox>[0], count = 6) => {
    let box = fakeBox(options);
    const gone: Record<string, number> = {};
    for (let pass = 0; pass < count; pass += 1) {
      box = fakeBox({ ...options, now: new Date(Date.parse(options.now) + pass * 5 * 60_000).toISOString(),
        free: (await box.io.space('default'))!.freeBytes / 1000, snapshots: box.snapshots, state: box.state });
      await versionsRound(box.io, [volume(HOME), volume(BEN)]);
      for (const call of box.calls) if (call.startsWith('delete ')) gone[call.split(' ')[1]] = (gone[call.split(' ')[1]] ?? 0) + 1;
    }
    return { gone, cleaning: box.state.pools.default?.cleaning };
  };
  const now = '2026-12-21T10:03:00Z';
  // Anna's versions hold 17 % of a disk with 13 % free, Ben's next to nothing (and as old as hers): hers go, his stay.
  const deleted = await passes({ now, free: 0.13, each: { [HOME]: 0.0085, [BEN]: 0.000004 }, snapshots: { [HOME]: of(HOME), [BEN]: of(BEN) } });
  assert.deepEqual(deleted, { gone: { [HOME]: 9 }, cleaning: undefined });
  // Hers are all gone, a snapshot made by hand holds the room, and the disk is still full: his would free nothing.
  const byHand = await passes({ now, free: 0.05, each: { [HOME]: 0.004, [BEN]: 0.000004 }, byHand: { [HOME]: 0.1 },
    snapshots: { [HOME]: of(HOME), [BEN]: of(BEN) } });
  assert.deepEqual(byHand.gone, { [HOME]: 20 });
  // Hers can't go now (open over SMB): his don't go in their place, and the clean-up goes on.
  const busy = await passes({ now, free: 0.13, each: { [HOME]: 0.085, [BEN]: 0.000004 }, busy: names.slice(0, 2),
    snapshots: { [HOME]: of(HOME, names.slice(0, 2)), [BEN]: of(BEN, names.slice(2)) } }, 1);
  assert.deepEqual(busy, { gone: {}, cleaning: true });
  // Each holds under 1 %, but together they don't: the one that holds most gives first.
  const small = await passes({ now, free: 0.13, each: { [HOME]: 0.0004, [BEN]: 0.00025 }, snapshots: { [HOME]: of(HOME), [BEN]: of(BEN) } });
  assert.deepEqual(small, { gone: { [HOME]: 8 }, cleaning: undefined });
});

test('the guard: while Spine can\'t say what versions take, one goes a pass', async () => {
  const snapshots = { [HOME]: [drive('drive-20261201-0000'), drive('drive-20261202-0000'), drive('drive-20261203-0000')] };
  const box = fakeBox({ now: '2026-12-21T10:03:00Z', free: 0.12, perSnapshot: 0.03, snapshots, blind: true });
  await versionsRound(box.io, [volume(HOME)]);
  assert.deepEqual(box.calls.filter(call => call.startsWith('delete') || call.startsWith('create')), [`delete ${HOME} drive-20261201-0000`]);
  assert.equal(box.state.pools.default.cleaning, true);
});

test('the guard: an answer from Spine without the volumes is not one that says versions take nothing', async () => {
  const many = Array.from({ length: 5 }, (_, i) => drive(`drive-202612${String(i + 10)}-0000`, '2027-01-19T00:00:00Z'));
  // From the first read: as while Spine can't say, one a pass, and the clean-up goes on.
  const never = fakeBox({ now: '2026-12-21T10:00:00Z', free: 0.12, perSnapshot: 0.02, unreadAfter: 0, snapshots: { [HOME]: many } });
  await versionsRound(never.io, [volume(HOME)]);
  assert.deepEqual(never.calls.filter(call => /^(delete|create)/.test(call)), [`delete ${HOME} drive-20261210-0000`]);
  assert.equal(never.state.pools.default.cleaning, true);
  // After the first delete: what the versions held does not count as freed, so none is made under 10 %.
  const later = fakeBox({ now: '2026-12-21T10:00:00Z', free: 0.05, perSnapshot: 0.06, unreadAfter: 1, snapshots: { [HOME]: many } });
  await versionsRound(later.io, [volume(HOME)]);
  assert.deepEqual(later.calls.filter(call => /^(delete|create)/.test(call)), [`delete ${HOME} drive-20261210-0000`]);
  assert.equal(later.state.pools.default.cleaning, true);
  assert.equal(later.state.pools.default.paused, '2026-12-21T10:00:00.000Z');
});

test('between 15 and 20 % nothing goes unless a clean-up is under way; under 10 % none are made', async () => {
  const snapshots = { [HOME]: [drive('drive-20261201-0000'), drive('drive-20261221-0900')] };
  const calm = fakeBox({ now: '2026-12-21T10:03:00Z', free: 0.17, perSnapshot: 0.01, snapshots });
  await versionsRound(calm.io, [volume(HOME)]);
  assert.deepEqual(calm.calls.filter(call => call.startsWith('delete')), []);

  const going = fakeBox({ now: '2026-12-21T10:03:00Z', free: 0.17, perSnapshot: 0.01, snapshots, state: { schema: 'youeye.drive-versions-state.v1', pools: { default: { cleaning: true } } } });
  await versionsRound(going.io, [volume(HOME)]);
  assert.deepEqual(going.calls.filter(call => call.startsWith('delete')).length, 2, 'goes on until 20 % or none are left');
  assert.equal(going.state.pools.default.cleaning, undefined, 'stops once there are none left');

  // Deleting doesn't free enough (the room is taken by something else): none are made under 10 %.
  const full = fakeBox({ now: '2026-12-21T10:03:00Z', free: 0.07, perSnapshot: 0.01, snapshots });
  await versionsRound(full.io, [volume(HOME)]);
  assert.equal(full.calls.filter(call => call.startsWith('create')).length, 0);
  assert.ok(full.state.pools.default.paused);
  assert.equal(full.logs.length, 2, 'the early deletes and the pause, each once');
  const again = fakeBox({ now: '2026-12-21T11:03:00Z', free: 0.08, snapshots: {}, state: full.state });
  await versionsRound(again.io, [volume(HOME)]);
  assert.equal(again.calls.filter(call => call.startsWith('create')).length, 0);
  assert.equal(again.logs.length, 0, 'not logged again while it stays so');
});

test('a Spine without versions: nothing to mount, the device stays off', async () => {
  const box = fakeBox({ now: '2026-12-21T10:03:00Z', spine: false });
  assert.equal((await versionsRound(box.io, [volume(HOME)])).mountable, false);
});

test('a volume or a pool that could not be read keeps its mounts, and the others go on', async () => {
  const other = 'ye-shared-media';
  const box = fakeBox({ now: '2026-12-21T10:03:00Z', snapshots: { [other]: [] } });
  const read = box.io.snapshots;
  box.io.snapshots = async (pool, name) => { if (name === HOME) throw new Error('Incus is restarting'); return read(pool, name); };
  const result = await versionsRound(box.io, [volume(HOME), volume(other)]);
  assert.deepEqual(box.synced, [{ pool: 'default', volume: HOME, snapshots: [], keep: true },
    { pool: 'default', volume: other, snapshots: ['drive-20261221-1003'] }]);
  assert.deepEqual(result.unread, [`default/${HOME}`]);
  assert.equal(result.mountable, true);
  assert.equal(result.problems.length, 1);
  // Its place in Drive stays when it had versions before.
  assert.deepEqual([...versionPlacesOf(result.versions, result.unread, new Set([`default/${HOME}`, 'default/gone']))].sort(), [`default/${HOME}`, `default/${other}`]);
  assert.deepEqual([...versionPlacesOf(result.versions, result.unread)], [`default/${other}`]);

  const pool = fakeBox({ now: '2026-12-21T10:03:00Z' });
  pool.io.poolDriver = async () => { throw new Error('timeout'); };
  await versionsRound(pool.io, [volume(HOME), volume(other, { mounted: false })]);
  assert.deepEqual(pool.synced, [{ pool: 'default', volume: HOME, snapshots: [], keep: true }]);
  assert.deepEqual(pool.calls, []);
});

test('a Spine that does not answer says nothing about the device; its problems with one mount do not either', async () => {
  const down = fakeBox({ now: '2026-12-21T10:03:00Z' });
  down.io.sync = async () => { throw new Error('connect ECONNREFUSED'); };
  assert.equal((await versionsRound(down.io, [volume(HOME)])).mountable, null);
  const partly = fakeBox({ now: '2026-12-21T10:03:00Z' });
  partly.io.sync = async () => ['ye-home-x is being restored'];
  const result = await versionsRound(partly.io, [volume(HOME)]);
  assert.equal(result.mountable, true);
  assert.deepEqual(result.problems, ['older versions could not be mounted for Drive: ye-home-x is being restored']);
});

test('the state file keeps only what it understands', () => {
  assert.deepEqual(parseVersionsState({ pools: { default: { cleaning: true, note: { at: '2026-12-21T10:00:00Z', deleted: 3, free: 0.12 }, extra: 1 },
    'bad pool!': { cleaning: true }, other: { paused: 'nonsense' } } }), {
    schema: 'youeye.drive-versions-state.v1',
    pools: { default: { cleaning: true, note: { at: '2026-12-21T10:00:00Z', deleted: 3, free: 0.12 } }, other: {} },
  });
  assert.deepEqual(parseVersionsState(null), emptyVersionsState());
});

test('a space may hold a working folder: one recorded, or an app that has it whole and names no folder of it', () => {
  const names = { en: 'x', ru: 'x', es: 'x', de: 'x', fr: 'x' };
  const movies = { space: 'media', at: 'movies', names, icon: 'film' };
  const downloads = { space: 'media', at: 'downloads', names, icon: 'download', working: true as const };
  const scans = { space: 'office', at: 'scans', names, icon: 'file' };
  const old = { whole: ['media'], household: [] };
  const player = { whole: ['media'], household: [{ kind: 'movies', access: 'whole' as const }] };
  // An install from before the household folders: off, before and after its downloads are known.
  assert.equal(mayHoldWorkingFolder({ folders: {} }, [old], 'media'), true);
  assert.equal(mayHoldWorkingFolder(null, [old], 'media'), true);
  assert.equal(mayHoldWorkingFolder({ folders: { movies, downloads } }, [player], 'media'), true);
  // Another app was updated first and Movies is known: the old one still says nothing.
  assert.equal(mayHoldWorkingFolder({ folders: { movies } }, [player, old], 'media'), true);
  // Every app that has it whole says what it uses, and none of it is a working folder.
  assert.equal(mayHoldWorkingFolder({ folders: { movies } }, [player], 'media'), false);
  // A folder of another space says nothing of this one.
  assert.equal(mayHoldWorkingFolder({ folders: { movies, scans } }, [{ whole: ['media'], household: [{ kind: 'scans', access: 'write' }] }], 'media'), true);
  // Nobody has it whole: a plain shared folder, and one whose apps have only parts of it.
  assert.equal(mayHoldWorkingFolder({ folders: {} }, [old], 'photos'), false);
  assert.equal(mayHoldWorkingFolder({ folders: {} }, [{ whole: [], household: [] }], 'media'), false);
  assert.equal(mayHoldWorkingFolder({ folders: { movies, downloads, scans } }, [], 'office'), false);
  // Nobody can say.
  assert.equal(mayHoldWorkingFolder('unknown', [], 'media'), true);
  assert.equal(mayHoldWorkingFolder({ folders: {} }, 'unknown', 'media'), true);
});

test("the keeper: youeye-drive gets Spine's versions folder once Spine mounts them, and the config says where each place's are", () => {
  const people = [{ id: ANNA, username: 'anna', is_active: true, removed_at: null }];
  const homes = [{ person: ANNA, username: 'anna', uid: 20001, name: HOME, pool: 'default', limitBytes: null, deleteWithPerson: false, usedBy: [] }];
  const shared = [{ group: 'media', pool: 'fast', name: 'ye-shared-media' }];
  assert.equal(VERSIONS_DEVICE in wantedFolders(people, homes, shared), false);
  const folders = wantedFolders(people, homes, shared, true);
  assert.deepEqual(folders[VERSIONS_DEVICE], { type: 'disk', source: '/var/lib/youeye/drive-versions', path: '/drive/versions', propagation: 'rslave', recursive: 'true' });
  assert.equal(isFolderDevice(VERSIONS_DEVICE), true);
  assert.deepEqual(versionsVolumes(people, homes, shared, { ...emptyDriveSettings(), versions: { spaces: { media: false } } }, folders, null, []), [
    { kind: 'home', id: ANNA, pool: 'default', volume: HOME, keeps: true, mounted: true },
    { kind: 'shared', id: 'media', pool: 'fast', volume: 'ye-shared-media', keeps: false, mounted: true },
  ]);
  // What isn't connected is left out, and a shared folder on two storage locations counts as Drive's where Drive has it.
  const usb = { group: 'media', pool: 'usb', name: 'ye-shared-media' };
  assert.deepEqual(versionsVolumes(people, [{ ...homes[0], available: false }], [...shared, usb], emptyDriveSettings(), folders, null, [])
    .map(volume => [volume.pool, volume.mounted]), [['fast', true], ['usb', false]]);
  assert.deepEqual(versionsVolumes(people, [], [{ ...usb, available: false }], emptyDriveSettings(), folders, null, []), []);
  // A space with a folder whose files come and go keeps none, unless the admin chose; nor one nobody can say that of now.
  const names = { en: 'x', ru: 'x', es: 'x', de: 'x', fr: 'x' };
  const record = { folders: { movies: { space: 'media', at: 'movies', names, icon: 'film' }, scans: { space: 'office', at: 'scans', names, icon: 'file' },
    downloads: { space: 'media', at: 'downloads', names, icon: 'download', working: true as const } } };
  const office = { group: 'office', pool: 'default', name: 'ye-shared-office' };
  const keeps = (settings: ReturnType<typeof emptyDriveSettings>, household: Parameters<typeof versionsVolumes>[5],
    apps: Parameters<typeof versionsVolumes>[6] = []) => versionsVolumes(people, homes, [...shared, office], settings, folders, household, apps).map(volume => volume.keeps);
  assert.deepEqual(keeps(emptyDriveSettings(), { spaces: {}, ...record }), [true, false, true]);
  assert.deepEqual(keeps({ ...emptyDriveSettings(), versions: { spaces: { media: true, office: false } } }, { spaces: {}, ...record }), [true, true, false]);
  assert.deepEqual(keeps(emptyDriveSettings(), 'unknown'), [true, false, false]);
  assert.deepEqual(keeps(emptyDriveSettings(), null), [true, true, true]);
  // An app from before the household folders has the whole space and says nothing of its folders: it may be a download app.
  const old = { whole: ['media'], household: [] };
  assert.deepEqual(keeps(emptyDriveSettings(), { spaces: {}, folders: {} }, [old]), [true, false, true]);
  assert.deepEqual(keeps({ ...emptyDriveSettings(), versions: { spaces: { media: true } } }, { spaces: {}, folders: {} }, [old]), [true, true, true]);
  const config = buildDriveConfig({ people, homes, mountedHomes: new Set([ANNA]), mountedShared: ['media'], folders: shared, settings: emptyDriveSettings(), apps: [],
    versions: { homes: { [ANNA]: `default/${HOME}` }, shared: { media: 'fast/ye-shared-media' } } });
  assert.equal(config.people[0].versions, `default/${HOME}`);
  assert.equal(config.shared[0].versions, 'fast/ye-shared-media');
  const without = buildDriveConfig({ people, homes, mountedHomes: new Set([ANNA]), mountedShared: ['media'], folders: shared, settings: emptyDriveSettings(), apps: [] });
  assert.equal(without.people[0].versions, undefined);
  const bad = buildDriveConfig({ people, homes, mountedHomes: new Set([ANNA]), mountedShared: ['media'], folders: shared, settings: emptyDriveSettings(), apps: [],
    versions: { homes: { [ANNA]: '../etc' }, shared: { media: 'fast/app-x' } } });
  assert.equal(bad.people[0].versions, undefined);
  assert.equal(bad.shared[0].versions, undefined);
});
