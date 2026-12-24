import { join } from 'path';
import { DRIVE_CONFIG_FILE, DRIVE_STATE_DIR, HOME_POOL } from './constants';
import type { DriveAppUse, DriveConfig, DriveHouseholdRecord, DrivePerson } from './config';
import { driveFolderRule, driveHousehold, householdWhenUnread, mayUseDrive } from './config';
import type { AppManifest } from '@/lib/market/types';
import { addDriveDevice, listDriveDevices, readPrivateFile, revokeDriveDevice, type DriveDevice } from './client';
import { deleteHome, homeUsage, homeNotConnected, HomeNotFoundError, HomeRefusedError, listHomes, setHomeDeleteWithPerson, setHomeLimit } from './homes';
import type { BackupRoom } from './backup-room';
import type { DriveRefusal } from './refusals';
import { requestDriveReconcile, withDriveLock } from './keeper';
import { backupUsage, deleteBackupDisk, listBackupDisks, setBackupDiskDeleteWithPerson, type BackupDisk } from './time-machine';
import { driveFolderMembers, readDriveSettings, writeDriveSettings, type DriveFolderMembers, type DriveFolderSetting, type DriveSettings } from './settings';
import type { FolderNames } from '../market/household-dictionary';
import { emptyVersionsState, keepsVersions, liveVersionsIO, mayHoldWorkingFolder, readVersionsState, snapshotBytes, type VersionsAppUse, type VersionsState } from './versions';

/** What Settings → Keys and access → Drive passwords shows the signed-in person. */
export interface MyDrive {
  /** The person can use Drive now (their Home is mounted, or its storage isn't connected just now); false while Drive
   * is being set up. */
  available: boolean;
  /** How a computer reaches Drive: SMB (Finder, File Explorer, the Files app) and WebDAV. Null without a domain. */
  smbAddress: string | null;
  davAddress: string | null;
  devices: DriveDevice[];
}

export class DriveRequestError extends Error {
  constructor(message: string, readonly status = 409, readonly code?: DriveRefusal) { super(message); this.name = 'DriveRequestError'; }
}

async function currentConfig(): Promise<DriveConfig | null> {
  try {
    return JSON.parse(await readPrivateFile(join(DRIVE_STATE_DIR, DRIVE_CONFIG_FILE))) as DriveConfig;
  } catch {
    return null;
  }
}

async function boxDomain(): Promise<string | null> {
  const { settingsService } = await import('@/lib/settings/service');
  const domain = (await settingsService.getRaw().catch(() => null))?.domain;
  return typeof domain === 'string' && /^[a-z0-9.-]+$/i.test(domain) ? domain.toLowerCase() : null;
}

export async function myDrive(person: string): Promise<MyDrive> {
  const [config, domain] = await Promise.all([currentConfig(), boxDomain()]);
  const me = config?.people?.find(entry => entry.id === person);
  const available = Boolean(me && (me.home || me.home_available === false));
  const { devices, share } = available ? await listDriveDevices(person) : { devices: [], share: 'home' };
  return {
    available,
    smbAddress: domain ? `smb://${domain}/${share}` : null,
    davAddress: domain ? `https://${domain}/dav/` : null,
    devices,
  };
}

const DEVICE_NAME_MAX = 64;

export async function addMyDevice(person: string, name: unknown) {
  if (typeof name !== 'string' || !name.trim() || [...name.trim()].length > DEVICE_NAME_MAX) {
    throw new DriveRequestError('Give the device a name (up to 64 characters)', 400, 'bad_name');
  }
  if (!(await myDrive(person)).available) throw new DriveRequestError('Drive is being set up for you. Try again in a few minutes', 409, 'setting_up');
  return addDriveDevice(person, name.trim());
}

export async function revokeMyDevice(person: string, device: string): Promise<void> {
  await revokeDriveDevice(person, device);
}

/** A Library folder as Settings shows it: `members` and `level` as they are in force (a setting, or the default). */
export interface DriveLibraryFolder {
  id: string;
  names: FolderNames;
  members: DriveFolderMembers;
  level: 'view' | 'edit';
  /** The installed apps that use it, by name. */
  apps: string[];
}

/** The storage locations where older versions are kept now, of the Homes or of a space. */
export function versionPools(versions: Pick<DriveVersionsOverview, 'available' | 'homes' | 'spaces'>, homes: ReadonlyArray<{ pool: string }>,
  shared: ReadonlyArray<{ group: string; pool: string }>, state: Pick<VersionsState, 'pools'>): Set<string> {
  const on = new Set(versions.spaces.filter(space => space.on).map(space => space.group));
  return new Set([...(versions.available && versions.homes.on ? homes : []), ...shared.filter(folder => on.has(folder.group))]
    .map(volume => volume.pool).filter(pool => !state.pools[pool]?.notZfs));
}

/** Where the Time Machine disks of people who may use Drive are (a new one is made where its person's Home is).
 * `space`: what is free on each storage location and its size; `versions`: those that keep older versions. */
export function backupRooms(ids: readonly string[], homes: ReadonlyArray<{ person: string; pool: string }>,
  disks: ReadonlyArray<{ person: string; pool: string; used: number | null }>, space: ReadonlyMap<string, { free: number; size: number | null }>,
  versions: ReadonlySet<string>): BackupRoom[] {
  const rooms = new Map<string, BackupRoom>();
  for (const id of ids) {
    const disk = disks.find(item => item.person === id);
    const pool = (disk ?? homes.find(item => item.person === id))?.pool;
    const has = pool === undefined ? undefined : space.get(pool);
    if (pool === undefined || has === undefined) continue;
    const room = rooms.get(pool) ?? { people: 0, used: 0, free: has.free, size: has.size, versions: versions.has(pool) };
    rooms.set(pool, { ...room, people: room.people + 1, used: room.used + (disk?.used ?? 0) });
  }
  return [...rooms.values()];
}

/** What an admin sees: each Home with its limit and use (never its files), each shared folder with who may use it. */
export interface DriveOverview {
  time_machine: DriveSettings['time_machine'] & {
    /** Each storage location the disks are on, or would be made on: how many people's, what they use, what is free,
     * its size, and whether older versions are kept there. */
    rooms: BackupRoom[];
    disks: Array<{ person: string; name: string; used: number | null; mounted: boolean;
      /** false: on storage that isn't connected (its use is not known then). */
      available?: false }>;
  };
  defaultHomeLimitBytes: number | null;
  homes: Array<{
    person: string;
    username: string;
    name: string;
    /** 'active': may use Drive; 'disabled'; 'removed' (restorable); 'gone' (their removal is final). */
    state: 'active' | 'disabled' | 'removed' | 'gone';
    limitBytes: number | null;
    usedBytes: number | null;
    deleteWithPerson: boolean;
    /** false: on storage that isn't connected (its limit and use are not known then). */
    available?: false;
  }>;
  /** Each shared folder: who may use it in Drive, its size (all its storage locations) and the apps that use it. */
  shared: Array<{ group: string; members: 'everyone' | string[]; sizeBytes: number | null; apps: string[];
    /** false: on storage that isn't connected. */
    available?: false;
    /** A space of the Library: its names by language, and its folders, each with who sees it and what people may do. */
    names?: FolderNames; folders?: DriveLibraryFolder[] }>;
  people: Array<{ id: string; username: string; name: string }>;
  /** Older versions (versions.ts): what is on, the room they take, and what the guard did. */
  versions: DriveVersionsOverview;
  /** The installed apps that open files, and whether Drive offers each under Open with. */
  openWith: DriveOpener[];
}

export interface DriveVersionsOverview {
  /** False when the Homes' storage is not on ZFS: no versions on this box. */
  available: boolean;
  homes: { on: boolean; chosen: boolean | null; bytes: number | null };
  /** Each space: on (the admin's choice, else the default), the default, and the room its versions take. */
  spaces: Array<{ group: string; on: boolean; chosen: boolean | null; defaultOn: boolean; bytes: number | null;
    /** Its storage is not on ZFS: it keeps none, whatever the choice. */
    available?: false }>;
  /** The last time the guard deleted versions early (within 30 days): when, how many, the free share it found. */
  note: { at: string; deleted: number; free: number } | null;
  /** None are made now: under 10 % free since then. */
  pausedSince: string | null;
}

export interface DriveOpener {
  app: string;
  name: string;
  on: boolean;
  /** An office app: Drive serves it the files (WOPI), and it says itself which types it opens. */
  office: boolean;
  /** The file types its manifest names (none for an office app that names none). */
  types: string[];
}

function personState(person: DrivePerson | undefined): DriveOverview['homes'][number]['state'] {
  if (!person) return 'gone';
  if (person.removed_at && !person.is_active) return 'removed';
  return mayUseDrive(person) ? 'active' : 'disabled';
}

async function people(): Promise<DrivePerson[]> {
  const { listIdentityUsers } = await import('@/lib/identity/store');
  return listIdentityUsers();
}

/** The installed apps that use shared folders, by name, with the Library folders each uses. */
async function sharedFolderApps(): Promise<DriveAppUse[]> {
  const [{ listInstalledApps }, { readInstalledAppManifest }, { wholeSpacesOf }] = await Promise.all([
    import('@/lib/market/metadata'), import('@/lib/market/frozen-manifest'), import('@/lib/market/household-folders')]);
  const found: DriveAppUse[] = [];
  for (const app of await listInstalledApps()) {
    const folders = [...new Set((app.storageVolumes ?? []).map(volume => volume.sharedGroup).filter((group): group is string => !!group))];
    if (!folders.length) continue;
    const name = await readInstalledAppManifest(app.appId).then(manifest => manifest.metadata?.name || app.appId, () => app.appId);
    found.push({ id: app.appId, name, folders,
      household: (app.householdFolders ?? []).map(({ kind, access }) => ({ kind, access })), whole: wholeSpacesOf(app.storageVolumes) });
  }
  return found;
}

/**
 * The shared folders as the admin page lists them: one row per folder (its volumes on every pool together, a size
 * only when each part's is known), who may use it, and the apps that use it by name. A space of the Library also has
 * its folders.
 */
export function sharedFolderRows(parts: ReadonlyArray<{ group: string; sizeBytes: number | null; available?: false }>,
  settings: Pick<DriveSettings, 'shared'> & Partial<Pick<DriveSettings, 'folders'>>, apps: readonly DriveAppUse[],
  record: DriveHouseholdRecord | null = null): DriveOverview['shared'] {
  const library = record ? driveHousehold(record, apps) : [];
  const libraryOf = (group: string) => {
    const folders = library.filter(folder => folder.space === group).map(folder => ({
      id: folder.id, names: folder.names, ...driveFolderRule(folder, settings),
      apps: folder.usedBy.map(use => use.name).sort((a, b) => a.localeCompare(b)),
    }));
    const names = record?.spaces[group]?.names;
    return folders.length ? { ...(names ? { names } : {}), folders } : {};
  };
  return [...new Set(parts.map(folder => folder.group))].sort().map(group => {
    const mine = parts.filter(folder => folder.group === group);
    return {
      group, members: settings.shared[group]?.members ?? 'everyone',
      sizeBytes: mine.some(folder => folder.sizeBytes === null) ? null : mine.reduce((sum, folder) => sum + (folder.sizeBytes ?? 0), 0),
      apps: apps.filter(app => app.folders.includes(group)).map(app => app.name).sort((a, b) => a.localeCompare(b)),
      ...(mine.every(folder => folder.available === false) ? { available: false as const } : {}),
      ...libraryOf(group),
    };
  });
}

/** The older versions part of the overview. */
export function versionsOverview(input: {
  settings: DriveSettings;
  homes: ReadonlyArray<{ pool: string; name: string }>;
  shared: ReadonlyArray<{ group: string; pool: string; name: string }>;
  bytes: ReadonlyMap<string, number>;
  state: VersionsState;
  homesOnZfs: boolean;
  /** The household folders' record ('unknown': it can't be read), for the spaces that keep none by default. */
  household?: Pick<DriveHouseholdRecord, 'folders'> | 'unknown' | null;
  /** What the installed apps have of the shared folders ('unknown': they can't be read), for the same. */
  apps: readonly VersionsAppUse[] | 'unknown';
  now: Date;
}): DriveVersionsOverview {
  const sum = (volumes: ReadonlyArray<{ pool: string; name: string }>) => {
    if (!volumes.length) return 0;
    if (!volumes.every(volume => input.bytes.has(`${volume.pool}/${volume.name}`))) return null;
    return volumes.reduce((total, volume) => total + input.bytes.get(`${volume.pool}/${volume.name}`)!, 0);
  };
  const groups = [...new Set(input.shared.map(folder => folder.group))].sort();
  let note: DriveVersionsOverview['note'] = null;
  let pausedSince: string | null = null;
  for (const entry of Object.values(input.state.pools)) {
    if (entry.note && (!note || entry.note.at > note.at)
      && input.now.getTime() - Date.parse(entry.note.at) <= 30 * 24 * 3600_000) note = entry.note;
    if (entry.paused && (!pausedSince || entry.paused < pausedSince)) pausedSince = entry.paused;
  }
  return {
    available: input.homesOnZfs,
    homes: { on: keepsVersions(input.settings, 'home'), chosen: input.settings.versions?.homes ?? null, bytes: sum(input.homes) },
    spaces: groups.map(group => {
      const mayHold = mayHoldWorkingFolder(input.household ?? null, input.apps, group);
      // What the last round found: a storage location not on ZFS keeps no versions.
      const all = input.shared.filter(folder => folder.group === group);
      const able = all.filter(folder => !input.state.pools[folder.pool]?.notZfs);
      return { group, on: keepsVersions(input.settings, 'shared', group, mayHold), chosen: input.settings.versions?.spaces?.[group] ?? null,
        defaultOn: !mayHold, bytes: sum(able), ...(able.length ? {} : { available: false as const }) };
    }),
    note,
    pausedSince,
  };
}

/** The installed apps whose manifest has `opens:`, by name. */
async function installedOpeners(settings: Pick<DriveSettings, 'openWith'>): Promise<DriveOpener[]> {
  const [{ listInstalledApps }, { readInstalledAppManifest }] = await Promise.all([
    import('@/lib/market/metadata'), import('@/lib/market/frozen-manifest')]);
  const found = await Promise.all((await listInstalledApps()).map(async app =>
    openerRow(app.appId, await readInstalledAppManifest(app.appId).catch(() => null), settings)));
  return found.filter((row): row is DriveOpener => row !== null).sort((a, b) => a.name.localeCompare(b.name));
}

/** An app's row under Open with; null when it opens no files. */
export function openerRow(app: string, manifest: Pick<AppManifest, 'opens'> & { metadata?: { name?: string } } | null,
  settings: Pick<DriveSettings, 'openWith'>): DriveOpener | null {
  const opens = manifest?.opens;
  if (!opens) return null;
  return { app, name: manifest.metadata?.name || app, on: settings.openWith[app] !== false, office: Boolean(opens.wopi),
    types: [...new Set((opens.files ?? []).flatMap(file => file.types))].sort() };
}

/** Offer an app that opens files under Open with in Drive, or not. Files open in it now stop saving once it is off. */
export async function setOpenWith(app: string, on: unknown): Promise<void> {
  if (typeof on !== 'boolean') throw new DriveRequestError('on is true or false', 400);
  if (!GROUP.test(app)) throw new DriveRequestError('No such app', 404, 'no_such_app');
  await withDriveLock(async () => {
    const settings = await readDriveSettings();
    if (!(await installedOpeners(settings)).some(row => row.app === app)) throw new DriveRequestError('No such app', 404, 'no_such_app');
    await writeDriveSettings({ ...settings, openWith: { ...settings.openWith, [app]: on } });
  });
  requestDriveReconcile();
}

/** The app was removed: installing it again offers it again. */
export async function forgetOpenWith(app: string): Promise<void> {
  await withDriveLock(async () => {
    const settings = await readDriveSettings();
    if (!(app in settings.openWith)) return;
    const openWith = { ...settings.openWith };
    delete openWith[app];
    await writeDriveSettings({ ...settings, openWith });
  });
}

export async function driveOverview(): Promise<DriveOverview> {
  const [everyone, homes, disks, settings, { listSharedFolderVolumes, listStorageLocations }, { readHouseholdRecord }] = await Promise.all([
    people(), listHomes(), listBackupDisks(), readDriveSettings(), import('@/lib/market/storage'), import('@/lib/market/household-folders')]);
  const openWith = await installedOpeners(settings).catch(() => []);
  const byId = new Map(everyone.map(person => [person.id, person]));
  const shared = await listSharedFolderVolumes();
  const apps = await sharedFolderApps().catch(() => null);
  const record = await readHouseholdRecord().catch(() => null);
  const space = new Map((await listStorageLocations().catch(() => [])).flatMap(location =>
    typeof location.availableBytes === 'number' ? [[location.id, { free: location.availableBytes, size: location.totalBytes }] as const] : []));
  const backups = await Promise.all(disks.map(async disk => ({ ...disk, used: await backupUsage(disk) })));
  const [bytes, state, homesOnZfs] = await Promise.all([
    snapshotBytes().then(found => found ?? new Map<string, number>()), readVersionsState().catch(() => emptyVersionsState()),
    liveVersionsIO.poolDriver(HOME_POOL).then(driver => driver === 'zfs', () => true)]);
  const versions = versionsOverview({ settings, homes, shared, bytes, state, homesOnZfs, household: record ?? householdWhenUnread(await currentConfig(), settings), apps: apps ?? 'unknown', now: new Date() });
  return {
    time_machine: { ...settings.time_machine,
      rooms: backupRooms(everyone.filter(mayUseDrive).map(person => person.id), homes, backups, space, versionPools(versions, homes, shared, state)),
      disks: backups.map(disk => {
        const owner = byId.get(disk.person);
        return { person: disk.person, name: owner?.name || owner?.username || disk.username || disk.person,
          used: disk.used, mounted: disk.mounted, ...(disk.available === false ? { available: false as const } : {}) };
      }) },
    defaultHomeLimitBytes: settings.defaultHomeLimitBytes,
    homes: await Promise.all(homes.map(async home => {
      const person = byId.get(home.person);
      return {
        person: home.person, username: person?.username ?? home.username, name: person?.name ?? '',
        state: personState(person), limitBytes: home.limitBytes, usedBytes: await homeUsage(home),
        deleteWithPerson: home.deleteWithPerson, ...(home.available === false ? { available: false as const } : {}),
      };
    })),
    shared: sharedFolderRows(shared, settings, apps ?? [], record),
    people: everyone.filter(mayUseDrive).map(person => ({ id: person.id, username: person.username, name: person.name ?? '' })),
    versions,
    openWith,
  };
}

/**
 * The admin's choice of older versions: `homes` (on or off for every Home) and `spaces` (per space, its group; null
 * puts the default back). A space the box doesn't have is 404. Versions already kept stay until they expire.
 */
export async function setVersions(value: unknown): Promise<void> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DriveRequestError('Send homes or spaces', 400);
  const body = value as { homes?: unknown; spaces?: unknown };
  const unknownKeys = Object.keys(body).filter(key => key !== 'homes' && key !== 'spaces');
  if (unknownKeys.length || (!('homes' in body) && !('spaces' in body))) throw new DriveRequestError('Send homes or spaces', 400);
  if ('homes' in body && typeof body.homes !== 'boolean' && body.homes !== null) throw new DriveRequestError('homes is true, false or null', 400);
  let spaces: Array<[string, boolean | null]> = [];
  if ('spaces' in body) {
    if (!body.spaces || typeof body.spaces !== 'object' || Array.isArray(body.spaces)) throw new DriveRequestError('spaces maps a space to true, false or null', 400);
    spaces = Object.entries(body.spaces as Record<string, unknown>).map(([group, on]) => {
      if (typeof on !== 'boolean' && on !== null) throw new DriveRequestError('spaces maps a space to true, false or null', 400);
      if (!GROUP.test(group)) throw new DriveRequestError('No such space', 404, 'no_such_folder');
      return [group, on];
    });
    if (spaces.length > 1000) throw new DriveRequestError('Too many spaces', 400);
  }
  await withDriveLock(async () => {
    if (spaces.length) {
      const { listSharedFolderVolumes } = await import('@/lib/market/storage');
      const known = new Set((await listSharedFolderVolumes({ sizes: false })).map(folder => folder.group));
      const missing = spaces.find(([group]) => !known.has(group));
      if (missing) throw new DriveRequestError('No such space', 404, 'no_such_folder');
    }
    const settings = await readDriveSettings();
    const versions: NonNullable<DriveSettings['versions']> = { ...settings.versions, spaces: { ...settings.versions?.spaces } };
    if ('homes' in body) {
      if (body.homes === null) delete versions.homes;
      else versions.homes = body.homes as boolean;
    }
    for (const [group, on] of spaces) {
      if (on === null) delete versions.spaces![group];
      else versions.spaces![group] = on;
    }
    if (!Object.keys(versions.spaces!).length) delete versions.spaces;
    const next: DriveSettings = { ...settings, versions };
    if (!Object.keys(versions).length) delete next.versions;
    await writeDriveSettings(next);
  });
  requestDriveReconcile();
}

function limitFrom(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1024 ** 3) {
    throw new DriveRequestError('A limit is a whole number of bytes, at least 1 GiB, or null for none', 400);
  }
  return value;
}

const PERSON = /^[a-z0-9][a-z0-9-]{0,54}$/;
const GROUP = /^[a-z0-9][a-z0-9-]{0,52}$/;

function homeError(error: unknown): never {
  if (error instanceof HomeNotFoundError) throw new DriveRequestError(error.message, 404, 'no_such_home');
  if (error instanceof HomeRefusedError) throw new DriveRequestError(error.message, 409, error.code);
  throw error;
}

export async function setLimit(person: string, value: unknown): Promise<void> {
  if (!PERSON.test(person)) throw new DriveRequestError('No such person', 404, 'no_such_person');
  const limit = limitFrom(value);
  await withDriveLock(() => setHomeLimit(person, limit)).catch(homeError);
}

export async function setDefaultLimit(value: unknown): Promise<void> {
  const limit = limitFrom(value);
  await withDriveLock(async () => {
    const settings = await readDriveSettings();
    await writeDriveSettings({ ...settings, defaultHomeLimitBytes: limit });
  });
}

/** Delete a Home whose person can't use Drive (removed, disabled, or gone): with all its files. */
export async function deleteKeptHome(person: string): Promise<void> {
  if (!PERSON.test(person)) throw new DriveRequestError('No such person', 404, 'no_such_person');
  await withDriveLock(async () => {
    const owner = (await people()).find(entry => entry.id === person);
    if (owner && mayUseDrive(owner)) throw new DriveRequestError(`${owner.username} uses this Home: remove them first`, 409, 'home_in_use');
    const config = await currentConfig();
    if (config?.people?.some(entry => entry.id === person)) {
      throw new DriveRequestError('Drive still serves this Home. Try again in a minute', 409, 'still_in_use');
    }
    await deleteHome(person);
  }).catch(homeError);
}

export async function setSharedMembers(group: string, value: unknown): Promise<void> {
  if (!GROUP.test(group)) throw new DriveRequestError('No such shared folder', 404, 'no_such_folder');
  let members: 'everyone' | string[];
  if (value === 'everyone') members = 'everyone';
  else if (Array.isArray(value) && value.length <= 1000 && value.every(id => typeof id === 'string' && PERSON.test(id))) {
    members = [...new Set(value as string[])].sort();
  } else {
    throw new DriveRequestError('members is "everyone" or a list of people', 400);
  }
  await withDriveLock(async () => {
    const { listSharedFolderVolumes } = await import('@/lib/market/storage');
    if (!(await listSharedFolderVolumes({ sizes: false })).some(folder => folder.group === group)) {
      throw new DriveRequestError('No such shared folder', 404, 'no_such_folder');
    }
    const settings = await readDriveSettings();
    await writeDriveSettings({ ...settings, shared: { ...settings.shared, [group]: { members } } });
  });
  requestDriveReconcile();
}

/** The settings with a Library folder's `members` or `level` changed; a request that can't be meant is refused. */
export function withLibraryFolder(settings: DriveSettings, id: string, change: { members?: unknown; level?: unknown },
  box: { folders: Record<string, { space: string }>; people: readonly string[] }): DriveSettings {
  if (!GROUP.test(id) || !Object.hasOwn(box.folders, id)) throw new DriveRequestError('No such folder', 404, 'no_such_folder');
  const before = settings.folders[id];
  const setting: DriveFolderSetting = { ...before };
  if (change.members === undefined && change.level === undefined) throw new DriveRequestError('Send members or level', 400);
  if (change.members !== undefined) {
    const members = driveFolderMembers(change.members);
    if (!members) throw new DriveRequestError('members is "everyone", "admins" or a list of people', 400);
    // Someone already on the list who was removed since doesn't refuse a change of the others.
    // (A folder with no list of its own shows its space's.)
    const listed = before?.members ?? settings.shared[box.folders[id].space]?.members;
    const known = new Set([...box.people, ...(Array.isArray(listed) ? listed : [])]);
    if (Array.isArray(members) && members.some(member => !known.has(member))) {
      throw new DriveRequestError('One of them is not a person here', 400, 'no_such_person');
    }
    setting.members = members;
  }
  if (change.level !== undefined) {
    if (change.level !== 'view' && change.level !== 'edit') throw new DriveRequestError('level is "view" or "edit"', 400);
    setting.level = change.level;
  }
  return { ...settings, folders: { ...settings.folders, [id]: setting } };
}

/** Who sees a Library folder (`members`), and whether they may change what is in it (`level`): what is sent is set. */
export async function setLibraryFolder(id: string, change: { members?: unknown; level?: unknown }): Promise<void> {
  await withDriveLock(async () => {
    const { readHouseholdRecord } = await import('@/lib/market/household-folders');
    const [{ folders }, everyone, settings] = await Promise.all([readHouseholdRecord(), people(), readDriveSettings()]);
    await writeDriveSettings(withLibraryFolder(settings, id, change, { folders, people: everyone.map(person => person.id) }));
  });
  requestDriveReconcile();
}

/** The settings without what an admin set for these Library folders; null when nothing was set for them. */
export function withoutLibraryFolders(settings: DriveSettings, ids: readonly string[]): DriveSettings | null {
  const folders = Object.fromEntries(Object.entries(settings.folders).filter(([id]) => !ids.includes(id)));
  return Object.keys(folders).length === Object.keys(settings.folders).length ? null : { ...settings, folders };
}

/**
 * These Library folders are about to leave the household folders' record for good (their space was deleted, or the
 * install that made them failed): what an admin set for them goes first. A setting without a record means a damaged
 * record (lostFolders), and Drive then closes the shared folders the record tells nothing of.
 */
export async function forgetLibraryFolders(ids: readonly string[]): Promise<void> {
  if (!ids.length) return;
  await withDriveLock(async () => {
    const next = withoutLibraryFolders(await readDriveSettings(), ids);
    if (next) await writeDriveSettings(next);
  });
}

/**
 * At a removal: whether the person's Home goes with them when the removal is final (the removal dialog asks). Set at
 * every removal and cleared at a restore, so an earlier answer never decides a later removal. Answers the mark it had
 * before, so a removal that is refused can put it back; null when there is no Home (nothing to do).
 */
export async function setHomeGoesWithPerson(person: string, on: boolean): Promise<boolean | null> {
  return withDriveLock(async () => {
    const home = (await listHomes()).find(entry => entry.person === person);
    if (!home) return null;
    if (home.available === false) {
      // It can't be marked now: it stays until an admin deletes it, never the other way round.
      if (on) console.warn(`[drive] ${homeNotConnected(home)}: it is kept`);
      return null;
    }
    if (home.deleteWithPerson !== on) await setHomeDeleteWithPerson(person, on);
    return home.deleteWithPerson;
  });
}

/**
 * At a removal: the person's Time Machine backups go with them once it is final (the removal dialog says so); a restore,
 * or a removal that is refused, clears it. Answers the mark it had before (null: no disk to mark). A disk on storage that isn't connected is kept until an admin deletes it.
 */
export async function setBackupsGoWithPerson(person: string, on: boolean): Promise<boolean | null> {
  return withDriveLock(async () => {
    const disk = (await listBackupDisks()).find(entry => entry.person === person);
    if (!disk) return null;
    if (disk.available === false) {
      if (on) console.warn(`[drive] the Time Machine disk of ${disk.username || person} is on storage that isn't connected: it is kept`);
      return null;
    }
    if (disk.deleteWithPerson !== on) await setBackupDiskDeleteWithPerson(disk, on);
    return disk.deleteWithPerson;
  });
}

export type { DriveDevice };

/** Time Machine for everyone who may use Drive: on or off, and each person's limit. */
export async function setTimeMachine(value: unknown, io = {
  people, settings: readDriveSettings, save: writeDriveSettings, disks: listBackupDisks, usage: backupUsage,
}): Promise<void> {
  const request = value as Partial<DriveSettings['time_machine']>;
  if (typeof request?.enabled !== 'boolean' || request.limit_bytes == null) throw new DriveRequestError('Invalid Time Machine settings', 400);
  const enabled = request.enabled;
  const limit = limitFrom(request.limit_bytes)!;
  await withDriveLock(async () => {
    const settings = await io.settings();
    if (enabled) {
      // The disk of someone who can't use Drive keeps its size: it doesn't hold the others' back.
      const using = new Set((await io.people()).filter(mayUseDrive).map(person => person.id));
      for (const disk of await io.disks()) {
        if (!using.has(disk.person) || disk.available === false || (disk.limit !== null && limit >= disk.limit)) continue;
        const used = await io.usage(disk);
        if (used === null || used > limit) throw new DriveRequestError('Check how much each backup uses before lowering the limit.', 409, 'backup_over_limit');
      }
    }
    await io.save({ ...settings, time_machine: { enabled, limit_bytes: enabled ? limit : settings.time_machine.limit_bytes } });
  });
  requestDriveReconcile();
}

/** Delete one person's Time Machine backups, once nothing serves them. */
export async function deleteTimeMachineBackups(person: string, io: {
  people: typeof people; settings: typeof readDriveSettings; disks: () => Promise<BackupDisk[]>; remove: typeof deleteBackupDisk;
} = { people, settings: readDriveSettings, disks: listBackupDisks, remove: deleteBackupDisk }): Promise<void> {
  await withDriveLock(async () => {
    const owner = (await io.people()).find(entry => entry.id === person);
    // Someone who can't use Drive gets no new disk while Time Machine is on: theirs can go.
    if (owner && mayUseDrive(owner) && (await io.settings()).time_machine.enabled) throw new DriveRequestError('Turn off Time Machine first.', 409, 'time_machine_on');
    const disk = (await io.disks()).find(d => d.person === person);
    if (!disk) throw new DriveRequestError('No such Time Machine disk', 404, 'no_such_disk');
    if (disk.available === false) throw new DriveRequestError('Its storage isn\'t connected. Connect it, then try again.', 409, 'storage_not_connected');
    if (disk.mounted) throw new DriveRequestError('The disk is still in use. Try again in a minute.', 409, 'still_in_use');
    await io.remove(disk);
  });
}
