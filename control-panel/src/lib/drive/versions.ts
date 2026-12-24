import { readFile } from 'fs/promises';
import { dirname, join } from 'path';
import { writeJsonAtomically } from '@/lib/bridges/atomic-json-store';
import { DRIVE_SETTINGS_FILE } from './constants';
import type { DriveAppUse, DriveHouseholdRecord } from './config';
import type { DriveSettings } from './settings';
import { VERSIONS_PAUSE_BELOW } from './backup-room';

/**
 * Drive's older versions: an Incus snapshot of each Home and household space every hour, kept 48 hours, the first of
 * each day (in the box's time zone) kept 30 days. Incus deletes them when they expire; Spine mounts them for
 * youeye-drive (docs/spine.md "Drive's older versions"), so Drive's pages and Previous Versions over SMB can read them.
 *
 * Only Drive's own snapshots are ever touched: a name `drive-YYYYMMDD-HHMM` AND the description `youeye-drive-version`
 * (an app update's point, a backup's temporary snapshot, a `drive-` name someone made by hand are left alone).
 *
 * Versions count against the box's disk, not a person's limit (a Home's limit is a refquota). The guard: under 15 %
 * free on a pool, Drive's oldest snapshots there go until 20 % is free, or until what is left of them takes under 1 %
 * of the pool: a disk full of files stays full without them, so people keep that much history (ZFS counts a volume's
 * snapshots together, so one made by hand there counts too). Under 10 % none are made. What it did is kept for
 * Settings → Drive.
 */

export const VERSION_DESCRIPTION = 'youeye-drive-version';
export const VERSION_NAME = /^drive-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})$/;
export const HOURLY_KEEP_MS = 48 * 3600_000;
export const DAILY_KEEP_MS = 30 * 24 * 3600_000;
/** Below this share of free room the oldest versions go, until RESUME is free again. */
export const GUARD_DELETE_BELOW = 0.15;
export const GUARD_RESUME_AT = 0.20;
/** Below this share none are made. */
export const GUARD_PAUSE_BELOW = VERSIONS_PAUSE_BELOW;
/** Versions that together take less than this share of a pool are not what fills it: they stay. */
export const GUARD_KEEP_SHARE = 0.01;
/** At most this many deleted early in one pass (the pass after looks again). */
export const GUARD_DELETES_PER_PASS = 12;
/** Versions that can't be deleted before the guard stops for this pass (a busy one is skipped, not waited on). */
export const GUARD_FAILURES_PER_PASS = 3;
/** Deleted early in one pass while Spine can't say what versions take (what a delete frees isn't known then). */
export const GUARD_BLIND_DELETES_PER_PASS = 1;
/** A guard note stays this long for Settings (every version it removed would be gone by then anyway). */
const NOTE_KEEP_MS = DAILY_KEEP_MS;

export const DRIVE_VERSIONS_STATE_FILE = join(dirname(DRIVE_SETTINGS_FILE), 'versions-state.json');

export interface IncusSnapshot {
  name: string;
  description?: string;
  /** ISO time; Incus shows "no expiry" as year 1. */
  expires_at?: string;
  created_at?: string;
}

/** A Home or shared folder volume the round looks after. */
export interface VersionsVolume {
  kind: 'home' | 'shared';
  /** The person's id or the space's group. */
  id: string;
  pool: string;
  volume: string;
  /** New versions are made (the admin's choice, else the default). */
  keeps: boolean;
  /** youeye-drive mounts the volume now, so its versions are mounted for it. */
  mounted: boolean;
}

/** A Drive snapshot as the round sees it. */
export interface DriveVersion {
  name: string;
  takenAt: Date;
  expiresAt: Date | null;
}

export interface GuardNote {
  /** When it last deleted versions early, and how many in that stretch. */
  at: string;
  deleted: number;
  /** The free share it found (0..1). */
  free: number;
}

export interface VersionsState {
  schema: 'youeye.drive-versions-state.v1';
  pools: Record<string, {
    /** Deleting early until RESUME is reached (set under DELETE_BELOW). */
    cleaning?: boolean;
    /** None are made (under PAUSE_BELOW), since `paused`. */
    paused?: string;
    /** Not on ZFS: no versions there. */
    notZfs?: boolean;
    note?: GuardNote;
  }>;
}

export function emptyVersionsState(): VersionsState {
  return { schema: 'youeye.drive-versions-state.v1', pools: {} };
}

export interface VersionsIO {
  now(): Date;
  timezone(): Promise<string>;
  /** The pool's driver ('zfs', 'dir', …); null when Incus can't say. */
  poolDriver(pool: string): Promise<string | null>;
  snapshots(pool: string, volume: string): Promise<IncusSnapshot[]>;
  /** Make the snapshot with Drive's description and its expiry. */
  createSnapshot(pool: string, volume: string, name: string, expiresAt: Date): Promise<void>;
  deleteSnapshot(pool: string, volume: string, name: string): Promise<void>;
  /** Spine lets go of these snapshots' mounts; false when Spine has no such route (nothing is mounted then). */
  release(pool: string, volume: string, snapshots: string[]): Promise<boolean>;
  /** Spine mounts exactly these (`keep`: the volume's mounts stay as they are). What it could not do; null when Spine
   * has no such route. */
  sync(volumes: Array<{ pool: string; volume: string; snapshots: string[]; keep?: true }>): Promise<string[] | null>;
  /** The room each volume's snapshots take ("pool/volume" → bytes; one it could not read is left out); null when Spine
   * can't say. */
  held(): Promise<ReadonlyMap<string, number> | null>;
  /** The pool's room; null when it can't be read. */
  space(pool: string): Promise<{ freeBytes: number; totalBytes: number } | null>;
  readState(): Promise<VersionsState>;
  writeState(state: VersionsState): Promise<void>;
  log(message: string): void;
}

export interface VersionsRoundResult {
  /** Spine mounts versions (its route answered): youeye-drive gets its `versions` device. Null when Spine did not
   * answer: it stays as it was. */
  mountable: boolean | null;
  /** Per volume ("pool/volume"), the Drive versions there after the round, newest first. */
  versions: Record<string, DriveVersion[]>;
  /** The volumes whose versions could not be read now: what was known of them still goes. */
  unread: string[];
  problems: string[];
}

/** Whether a volume keeps versions: the admin's choice, else on (a space that may hold a working folder: off). */
export function keepsVersions(settings: DriveSettings, kind: 'home' | 'shared', group?: string,
  holdsWorkingFolder = false): boolean {
  const chosen = settings.versions;
  if (kind === 'home') return chosen?.homes ?? true;
  const space = group ? chosen?.spaces?.[group] : undefined;
  return space ?? !holdsWorkingFolder;
}

/** What an installed app says of the shared folders, as far as older versions need it. */
export type VersionsAppUse = Pick<DriveAppUse, 'household' | 'whole'>;

/**
 * Whether a space holds, or may hold, a folder whose files come and go (the Market's dictionary says `working`, as for
 * downloads): snapshots of its volume would keep every finished download for a month. It may while nobody can say: the
 * record or the apps can't be read, or one changes now ('unknown'), or an installed app has the whole space and names no folder of it (one
 * from before the household folders, such as a download app that keeps its downloads there).
 */
export function mayHoldWorkingFolder(household: Pick<DriveHouseholdRecord, 'folders'> | 'unknown' | null,
  apps: readonly VersionsAppUse[] | 'unknown', group: string): boolean {
  if (household === 'unknown' || apps === 'unknown') return true;
  const folders = household?.folders ?? {};
  if (Object.values(folders).some(folder => folder.space === group && folder.working === true)) return true;
  return apps.some(app => app.whole?.includes(group)
    && !app.household?.some(({ kind }) => Object.hasOwn(folders, kind) && folders[kind].space === group));
}

export function versionName(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `drive-${at.getUTCFullYear()}${pad(at.getUTCMonth() + 1)}${pad(at.getUTCDate())}-${pad(at.getUTCHours())}${pad(at.getUTCMinutes())}`;
}

/** The time a Drive snapshot's name says (UTC); null for any other name. */
export function versionTime(name: string): Date | null {
  const match = VERSION_NAME.exec(name);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const at = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day || hour > 23 || minute > 59) return null;
  return at;
}

function bareName(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

function expiry(value: string | undefined): Date | null {
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) || at.getUTCFullYear() <= 1 ? null : at;
}

/** Drive's own snapshots among a volume's (the name AND the description), newest first. */
export function driveVersions(snapshots: IncusSnapshot[]): DriveVersion[] {
  const found: DriveVersion[] = [];
  for (const snapshot of snapshots) {
    const name = bareName(snapshot.name);
    const takenAt = versionTime(name);
    if (!takenAt || snapshot.description !== VERSION_DESCRIPTION) continue;
    found.push({ name, takenAt, expiresAt: expiry(snapshot.expires_at) });
  }
  return found.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime());
}

/** The calendar day of a moment in a time zone ("2026-12-21"); UTC when the zone is unknown. */
export function localDay(at: Date, timeZone: string): string {
  const format = (zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  try {
    return format(timeZone || 'UTC');
  } catch {
    return format('UTC');
  }
}

/**
 * Whether a version is due now: none taken yet in this UTC hour (a missed hour is skipped, never caught up). When due,
 * the name it takes and its expiry: 30 days for the first of the day in the box's time zone, else 48 hours.
 */
export function dueVersion(existing: DriveVersion[], snapshotNames: Set<string>, now: Date, timeZone: string):
  { name: string; expiresAt: Date; daily: boolean } | null {
  const hour = versionName(now).slice(0, -2);
  if (existing.some(version => versionName(version.takenAt).slice(0, -2) === hour)) return null;
  const name = versionName(now);
  // A snapshot of this name that is not Drive's (made by hand) is left as it is, and none is made this minute.
  if (snapshotNames.has(name)) return null;
  const today = localDay(now, timeZone);
  const daily = !existing.some(version => localDay(version.takenAt, timeZone) === today);
  return { name, expiresAt: new Date(now.getTime() + (daily ? DAILY_KEEP_MS : HOURLY_KEEP_MS)), daily };
}

/** The share of a pool that is free (0..1); null when unknown. */
function freeShare(space: { freeBytes: number; totalBytes: number } | null): number | null {
  if (!space || !(space.totalBytes > 0) || !(space.freeBytes >= 0)) return null;
  return space.freeBytes / space.totalBytes;
}

/**
 * One round, from the keeper's pass (under Drive's lock): per pool, the guard, then Drive's expired snapshots go (Incus
 * deletes them itself; this is for a box that was off), then a version of each volume that keeps them when one is
 * due, then Spine mounts the versions of the volumes youeye-drive mounts.
 */
export async function versionsRound(io: VersionsIO, volumes: VersionsVolume[]): Promise<VersionsRoundResult> {
  const problems: string[] = [];
  const now = io.now();
  const timeZone = await io.timezone().catch(() => 'UTC');
  const state = await io.readState().catch(() => emptyVersionsState());
  const before = JSON.stringify(state);
  const versions: Record<string, DriveVersion[]> = {};
  const names: Record<string, Set<string>> = {};
  let mountable: boolean | null = null;

  const pools = [...new Set(volumes.map(volume => volume.pool))].sort();
  const zfsPools = new Set<string>();
  const unreadPools = new Set<string>();
  for (const pool of pools) {
    const driver = await io.poolDriver(pool).catch(() => null);
    const entry = (state.pools[pool] ??= {});
    if (driver === null) {
      problems.push(`older versions: the storage location ${pool} could not be read`);
      unreadPools.add(pool);
      continue;
    }
    if (driver !== 'zfs') {
      entry.notZfs = true;
      continue;
    }
    delete entry.notZfs;
    zfsPools.add(pool);
  }

  const unread = new Set<string>();
  for (const volume of volumes) {
    const key = `${volume.pool}/${volume.volume}`;
    if (unreadPools.has(volume.pool)) unread.add(key);
    if (!zfsPools.has(volume.pool)) continue;
    try {
      const snapshots = await io.snapshots(volume.pool, volume.volume);
      names[key] = new Set(snapshots.map(snapshot => bareName(snapshot.name)));
      versions[key] = driveVersions(snapshots);
    } catch (error) {
      unread.add(key);
      problems.push(`older versions of ${volume.volume} could not be read: ${(error as Error).message}`);
    }
  }

  const remove = async (volume: VersionsVolume, version: DriveVersion): Promise<boolean> => {
    const key = `${volume.pool}/${volume.volume}`;
    try {
      await io.release(volume.pool, volume.volume, [version.name]);
      await io.deleteSnapshot(volume.pool, volume.volume, version.name);
      versions[key] = (versions[key] ?? []).filter(other => other.name !== version.name);
      names[key]?.delete(version.name);
      return true;
    } catch (error) {
      problems.push(`an older version of ${volume.volume} could not be deleted: ${(error as Error).message}`);
      return false;
    }
  };

  // Expired ones (a box that was off while they expired; Incus deletes the rest itself).
  for (const volume of volumes) {
    for (const version of versions[`${volume.pool}/${volume.volume}`] ?? []) {
      if (version.expiresAt && version.expiresAt.getTime() <= now.getTime()) await remove(volume, version);
    }
  }

  const paused = new Set<string>();
  for (const pool of zfsPools) {
    const entry = state.pools[pool];
    const space = await io.space(pool).catch(() => null);
    let free = freeShare(space);
    if (free === null) {
      problems.push(`older versions: the room on ${pool} could not be read`);
      paused.add(pool);
      continue;
    }
    if (free < GUARD_DELETE_BELOW) entry.cleaning = true;
    let cleaned = false;
    if (entry.cleaning) {
      let deleted = 0;
      const lowest = free;
      // What versions take, before and after each delete: ZFS says so at once, while the pool's own free room follows
      // seconds later. So nothing waits here (the round runs under Drive's lock).
      const total = space!.totalBytes;
      const here = volumes.filter(volume => volume.pool === pool).map(volume => ({ volume, key: `${volume.pool}/${volume.volume}` }));
      const took = async (): Promise<Map<string, number> | null> => {
        const held = await io.held().catch(() => null);
        // A volume missing from the answer could not be read: nothing is known then, not that its versions take nothing.
        if (!held || here.some(({ key }) => !held.has(key))) return null;
        return new Map(here.map(({ key }) => [key, held.get(key)! / total]));
      };
      const sum = (shares: Map<string, number>) => [...shares.values()].reduce((all, share) => all + share, 0);
      const start = await took();
      let left = start;
      const tried = new Set<DriveVersion>();
      // The oldest that is worth deleting: of the volumes whose versions fill the disk (one person's deleted films),
      // never of one whose versions take next to nothing, which would lose its history and free no room. When each
      // takes little but all together do not, of the one that takes most.
      const having = () => here.filter(({ key }) => (versions[key] ?? []).length > 0);
      const share = (key: string) => left?.get(key) ?? 0;
      const next = () => {
        const some = having();
        const least = Math.min(GUARD_KEEP_SHARE, Math.max(...some.map(({ key }) => share(key))));
        return some.filter(({ key }) => left === null || share(key) >= least)
          .flatMap(({ volume, key }) => versions[key].filter(version => !tried.has(version)).map(version => ({ volume, version })))
          .sort((a, b) => a.version.takenAt.getTime() - b.version.takenAt.getTime())[0];
      };
      const most = start === null ? GUARD_BLIND_DELETES_PER_PASS : GUARD_DELETES_PER_PASS;
      // (What a volume without versions of Drive's still holds is somebody else's snapshots.)
      const little = () => left !== null && having().reduce((all, { key }) => all + share(key), 0) < GUARD_KEEP_SHARE;
      let failed = 0;
      for (let oldest = next(); oldest; oldest = next()) {
        if (free >= GUARD_RESUME_AT || little() || deleted >= most || failed >= GUARD_FAILURES_PER_PASS) break;
        const { volume, version } = oldest;
        tried.add(version);
        // One that can't go (a file open in it over SMB keeps it busy) doesn't stop the next oldest going.
        if (!(await remove(volume, version))) {
          failed += 1;
          continue;
        }
        deleted += 1;
        if (left === null || start === null) continue;
        left = await took();
        if (left === null) break;
        free = lowest + Math.max(0, sum(start) - sum(left));
      }
      if (deleted > 0) {
        cleaned = true;
        const recent = entry.note && now.getTime() - new Date(entry.note.at).getTime() < 3600_000;
        entry.note = { at: now.toISOString(), deleted: (recent ? entry.note!.deleted : 0) + deleted, free: Math.min(lowest, recent ? entry.note!.free : 1) };
        if (!recent) io.log(`[drive] ${pool} was nearly full (${Math.round(lowest * 100)} % free): ${deleted} older versions were deleted early`);
      }
      if (free >= GUARD_RESUME_AT || little() || (!next() && failed === 0)) delete entry.cleaning;
    }
    if (free < GUARD_PAUSE_BELOW) {
      if (!entry.paused) io.log(`[drive] ${pool} has under ${GUARD_PAUSE_BELOW * 100} % free: no older versions are made until there is more room`);
      entry.paused ??= now.toISOString();
      paused.add(pool);
    } else {
      delete entry.paused;
      // Versions went early this hour and the disk is still nearly full: the next is made in the next hour, or one
      // just deleted would be made again every few minutes.
      const thisHour = entry.note && entry.note.at.slice(0, 13) === now.toISOString().slice(0, 13);
      if (free < GUARD_RESUME_AT && (cleaned || thisHour)) paused.add(pool);
    }
    if (entry.note && now.getTime() - new Date(entry.note.at).getTime() > NOTE_KEEP_MS) delete entry.note;
  }

  for (const volume of volumes) {
    const key = `${volume.pool}/${volume.volume}`;
    if (!volume.keeps || !zfsPools.has(volume.pool) || paused.has(volume.pool) || !versions[key]) continue;
    const due = dueVersion(versions[key], names[key] ?? new Set(), now, timeZone);
    if (!due) continue;
    try {
      await io.createSnapshot(volume.pool, volume.volume, due.name, due.expiresAt);
      versions[key] = [{ name: due.name, takenAt: versionTime(due.name)!, expiresAt: due.expiresAt }, ...versions[key]];
    } catch (error) {
      problems.push(`an older version of ${volume.volume} could not be made: ${(error as Error).message}`);
    }
  }

  // Spine mounts the versions of what youeye-drive mounts (also of a volume that no longer makes new ones: they stay
  // readable until they expire).
  const wanted = volumes.flatMap(volume => {
    const key = `${volume.pool}/${volume.volume}`;
    if (!volume.mounted) return [];
    // The request is the whole wanted state, so one that could not be read is named too: its mounts stay.
    if (unread.has(key)) return [{ pool: volume.pool, volume: volume.volume, snapshots: [], keep: true as const }];
    return versions[key] ? [{ pool: volume.pool, volume: volume.volume, snapshots: versions[key].map(version => version.name).sort() }] : [];
  });
  try {
    const undone = await io.sync(wanted);
    mountable = undone !== null;
    problems.push(...(undone ?? []).map(problem => `older versions could not be mounted for Drive: ${problem}`));
  } catch (error) {
    problems.push(`older versions could not be mounted for Drive: ${(error as Error).message}`);
  }

  for (const pool of Object.keys(state.pools)) {
    if (Object.keys(state.pools[pool]).length === 0) delete state.pools[pool];
  }
  if (JSON.stringify(state) !== before) await io.writeState(state).catch(error => problems.push(`older versions' notes could not be kept: ${(error as Error).message}`));
  return { mountable, versions, unread: [...unread], problems };
}

export function parseVersionsState(raw: unknown): VersionsState {
  const state = emptyVersionsState();
  if (!raw || typeof raw !== 'object') return state;
  const pools = (raw as { pools?: unknown }).pools;
  if (!pools || typeof pools !== 'object') return state;
  for (const [pool, value] of Object.entries(pools as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(pool) || !value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    const kept: VersionsState['pools'][string] = {};
    if (entry.cleaning === true) kept.cleaning = true;
    if (entry.notZfs === true) kept.notZfs = true;
    if (typeof entry.paused === 'string' && !Number.isNaN(Date.parse(entry.paused))) kept.paused = entry.paused;
    const note = entry.note as Record<string, unknown> | undefined;
    if (note && typeof note.at === 'string' && !Number.isNaN(Date.parse(note.at)) && Number.isSafeInteger(note.deleted)
      && typeof note.free === 'number' && note.free >= 0 && note.free <= 1) {
      kept.note = { at: note.at, deleted: note.deleted as number, free: note.free };
    }
    state.pools[pool] = kept;
  }
  return state;
}

export async function readVersionsState(file = DRIVE_VERSIONS_STATE_FILE): Promise<VersionsState> {
  try {
    return parseVersionsState(JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyVersionsState();
    throw error;
  }
}

/** The room each volume's snapshots take ("pool/volume" → bytes; one it could not read is left out); null while Spine
 * can't say (or is one before it). */
export async function snapshotBytes(): Promise<Map<string, number> | null> {
  const { spineClient } = await import('@/lib/spine/client');
  const use = await spineClient.snapshotUse().catch(() => null);
  return use && new Map(use.volumes.map(volume => [`${volume.pool}/${volume.volume}`, volume.snapshot_bytes]));
}

/** The box's own IO: Incus for the snapshots, Spine for the room and the mounts. */
export const liveVersionsIO: VersionsIO = {
  now: () => new Date(),
  async timezone() {
    return (await import('@/lib/updates/auto-settings')).readPlatformTimezone();
  },
  async poolDriver(pool) {
    const { incusRequest } = await import('@/lib/incus/server');
    const response = await incusRequest<{ driver?: string }>('GET', `/1.0/storage-pools/${encodeURIComponent(pool)}`);
    return response.type === 'error' ? null : response.metadata?.driver ?? null;
  },
  async snapshots(pool, volume) {
    const { incusRequest } = await import('@/lib/incus/server');
    const response = await incusRequest<IncusSnapshot[]>('GET',
      `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(volume)}/snapshots?recursion=1`);
    if (response.type === 'error') throw new Error(response.error || 'Incus refused');
    return Array.isArray(response.metadata) ? response.metadata : [];
  },
  async createSnapshot(pool, volume, name, expiresAt) {
    const [{ incusRequest }, { waitForIncusOperation }] = await Promise.all([import('@/lib/incus/server'), import('@/lib/incus/operations')]);
    const base = `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(volume)}/snapshots`;
    const created = await incusRequest('POST', base, { name, expires_at: expiresAt.toISOString() });
    if (created.type === 'error') throw new Error(created.error || 'Incus refused');
    await waitForIncusOperation(created, 120, `An older version of ${volume}`);
    // Incus takes no description in the POST: it is set right after, the expiry with it.
    const described = await incusRequest('PUT', `${base}/${encodeURIComponent(name)}`,
      { description: VERSION_DESCRIPTION, expires_at: expiresAt.toISOString() });
    if (described.type === 'error') {
      // Without the description it is not Drive's: it would never be deleted early nor mounted, so it goes now.
      const removed = await incusRequest('DELETE', `${base}/${encodeURIComponent(name)}`);
      if (removed.type !== 'error') await waitForIncusOperation(removed, 120, `An older version of ${volume}`).catch(() => undefined);
      throw new Error(described.error || 'Incus refused the description');
    }
    await waitForIncusOperation(described, 60, `An older version of ${volume}`);
  },
  async deleteSnapshot(pool, volume, name) {
    const [{ incusRequest }, { waitForIncusOperation }] = await Promise.all([import('@/lib/incus/server'), import('@/lib/incus/operations')]);
    const deleted = await incusRequest('DELETE',
      `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(volume)}/snapshots/${encodeURIComponent(name)}`);
    if (deleted.type === 'error') throw new Error(deleted.error || 'Incus refused');
    await waitForIncusOperation(deleted, 120, `Deleting an older version of ${volume}`);
  },
  async release(pool, volume, snapshots) {
    return releaseDriveVersions(pool, volume, snapshots);
  },
  async sync(volumes) {
    const { spineClient, SpineAPIError } = await import('@/lib/spine/client');
    try {
      return (await spineClient.syncDriveVersions(volumes)).problems ?? [];
    } catch (error) {
      if (error instanceof SpineAPIError && (error.statusCode === 404 || error.statusCode === 405)) return null;
      throw error;
    }
  },
  held: () => snapshotBytes(),
  async space(pool) {
    if (pool === 'default') {
      const { spineClient } = await import('@/lib/spine/client');
      const data = (await spineClient.hostSpace()).areas.find(area => area.name === 'data');
      return data && !data.error ? { freeBytes: data.free_bytes, totalBytes: data.total_bytes } : null;
    }
    const { incusRequest } = await import('@/lib/incus/server');
    const response = await incusRequest<{ space?: { used?: number; total?: number } }>('GET', `/1.0/storage-pools/${encodeURIComponent(pool)}/resources`);
    const space = response.type === 'error' ? undefined : response.metadata?.space;
    return space && typeof space.total === 'number' && typeof space.used === 'number'
      ? { freeBytes: Math.max(0, space.total - space.used), totalBytes: space.total } : null;
  },
  readState: () => readVersionsState(),
  writeState: state => writeJsonAtomically(DRIVE_VERSIONS_STATE_FILE, state),
  log: message => console.warn(message),
};

/**
 * Spine lets go of a volume's Drive version mounts (all of them, or the snapshots named) before they or the volume are
 * deleted: a mounted snapshot can't be destroyed. False when Spine has none to let go of (a Spine before versions).
 */
export async function releaseDriveVersions(pool: string, volume: string, snapshots?: string[]): Promise<boolean> {
  const { spineClient, SpineAPIError } = await import('@/lib/spine/client');
  try {
    await spineClient.releaseDriveVersions(pool, volume, snapshots);
    return true;
  } catch (error) {
    if (error instanceof SpineAPIError && (error.statusCode === 404 || error.statusCode === 405)) return false;
    throw error;
  }
}
