import { incusRequest } from '@/lib/incus/server';
import { waitForIncusOperation } from '@/lib/incus/operations';
import {
  awayPlaces, chosenPlace, forgetHome, noteFoundPlaces, readStoragePlaces, rememberHome, storagePlacesChanges, type HomePlace,
} from '@/lib/storage-places';
import { HOME_POOL, HOME_VOLUME_PREFIX, PERSON_UID_MAX, PERSON_UID_MIN } from './constants';
import type { DriveRefusal } from './refusals';
export { nextHomeUid, restoredHomeUid } from './home-uid';

/**
 * Each person's Home: an Incus custom volume `ye-home-<person>`, mounted only in youeye-drive. A new one is made on
 * internal storage; one on another storage location set up for apps is found there, and when that location can't be read
 * the record of places (storage-places.ts) still knows it, so nobody gets a second, empty Home.
 * Its `size` is the person's limit (on ZFS a refquota, so snapshots don't count against it); the person's own uid
 * (their Home's owner) is kept on it. A removed person's Home stays until an admin deletes it, or until their removal
 * is final when the admin asked so in the removal dialog.
 */

const PERSON_ID = /^[a-z0-9][a-z0-9-]{0,54}$/;
export const HOME_KIND = 'home';
export const HOME_KEYS = {
  kind: 'user.youeye.kind',
  person: 'user.youeye.person',
  username: 'user.youeye.username',
  uid: 'user.youeye.drive_uid',
  /** 'true': deleted with the person when their removal is final (asked in the removal dialog). */
  deleteWithPerson: 'user.youeye.delete_with_person',
  backup: 'user.youeye.backup',
} as const;

export interface HomeVolume {
  person: string;
  /** The person's username when their Home was made (shown for a Home whose person is gone). */
  username: string;
  uid: number;
  name: string;
  pool: string;
  /** The limit in bytes; null when none. */
  limitBytes: number | null;
  deleteWithPerson: boolean;
  /** Instances that mount it. */
  usedBy: string[];
  /** false: on a storage location that can't be read now; its limit, mark and mounts are not known then. */
  available?: false;
}

export type IncusVolume = { name: string; type?: string; content_type?: string; config?: Record<string, string>; used_by?: string[] };

export function homeVolumeName(person: string): string {
  if (!PERSON_ID.test(person)) throw new Error('Invalid person id');
  return `${HOME_VOLUME_PREFIX}${person}`;
}

/** The disk device that mounts a person's Home in youeye-drive. */
export function homeDevice(person: string): string {
  if (!PERSON_ID.test(person)) throw new Error('Invalid person id');
  return `home-${person}`;
}

/** Bytes from an Incus size ("10737418240", "10GiB", "500MB"); null when none or unreadable. */
export function parseIncusSize(value: string | undefined): number | null {
  if (!value) return null;
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*([kKMGTPE]?i?B?)?$/.exec(value.trim());
  if (!match) return null;
  const unit = (match[2] ?? '').replace(/B$/, '');
  const powers: Record<string, number> = { '': 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
    ki: 1024, Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5, Ei: 1024 ** 6 };
  const factor = powers[unit];
  if (factor === undefined) return null;
  return Math.round(Number(match[1]) * factor);
}

/** A Home from an Incus volume; null when it is not one. */
export function homeFromVolume(pool: string, volume: IncusVolume): HomeVolume | null {
  const config = volume.config ?? {};
  const person = config[HOME_KEYS.person] ?? '';
  const uid = Number(config[HOME_KEYS.uid]);
  if (config[HOME_KEYS.kind] !== HOME_KIND || !PERSON_ID.test(person) || volume.name !== `${HOME_VOLUME_PREFIX}${person}`
    || !Number.isInteger(uid) || uid < PERSON_UID_MIN || uid > PERSON_UID_MAX) return null;
  const usedBy = (volume.used_by ?? []).map(entry => {
    const instance = entry.split('?')[0].match(/^\/1\.0\/instances\/([^/]+)$/);
    return instance ? decodeURIComponent(instance[1]) : entry;
  });
  return {
    person, uid, name: volume.name, pool,
    username: config[HOME_KEYS.username] ?? '',
    limitBytes: parseIncusSize(config.size),
    deleteWithPerson: config[HOME_KEYS.deleteWithPerson] === 'true',
    usedBy,
  };
}

type AppStorageVolumes = { volumes: Array<{ pool: string; volume: IncusVolume }>; readable: Set<string>; complete: () => Promise<boolean>;
  /** `storagePlacesChanges` before the list was read, for `noteFoundPlaces`. */
  changes: number };

/**
 * What one Drive pass asks of the volumes, asked once: such a list makes Incus work out every volume's users and size,
 * seconds of its CPU on a box with many apps, and a pass needs it for the Homes, those set aside, the backup disks and
 * the shared folders. Read before the pass changes anything.
 */
export interface VolumeRound { volumes?: Promise<AppStorageVolumes> }

/** The custom volumes of every storage location set up for apps that can be read, and what says so. */
export function appStorageVolumes(round?: VolumeRound): Promise<AppStorageVolumes> {
  return round ? round.volumes ??= readAppStorageVolumes() : readAppStorageVolumes();
}

async function readAppStorageVolumes(): Promise<AppStorageVolumes> {
  const changes = storagePlacesChanges();
  const { listStorageLocations, unreachableAppStorage } = await import('@/lib/market/storage');
  const locations = await listStorageLocations();
  // Homes are made on internal storage: without it nothing can be said of them.
  if (!locations.some(location => location.id === HOME_POOL)) throw new Error('Could not list the Home folders');
  const volumes: Array<{ pool: string; volume: IncusVolume }> = [];
  for (const { id: pool } of locations) {
    const response = await incusRequest<IncusVolume[]>('GET', `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom?recursion=1`);
    if (response.type === 'error' || !Array.isArray(response.metadata)) throw new Error('Could not list the Home folders');
    for (const volume of response.metadata) volumes.push({ pool, volume });
  }
  return { volumes, changes, readable: new Set(locations.map(location => location.id)),
    complete: async () => (await unreachableAppStorage(locations)).length === 0 };
}

const placeOf = (home: HomeVolume): HomePlace => ({ volume: home.name, pool: home.pool, uid: home.uid, username: home.username });

/**
 * Every Home of the box, one a person: those on the storage locations that can be read, and those recorded on one that
 * can't (`available: false`). With two volumes for a person, the one on the recorded location.
 */
export async function listHomes(round?: VolumeRound): Promise<HomeVolume[]> {
  const { volumes, readable, complete, changes } = await appStorageVolumes(round);
  const found: Record<string, HomeVolume[]> = {};
  for (const { pool, volume } of volumes) {
    const home = homeFromVolume(pool, volume);
    if (home) (found[home.person] ??= []).push(home);
  }
  const places = await noteFoundPlaces({ homes: Object.fromEntries(Object.entries(found).map(([person, homes]) => [person, homes.map(placeOf)])) },
    { readable, changes, complete });
  const homes = Object.entries(found).map(([person, volumesOf]) => chosenPlace(volumesOf, places?.homes[person])!);
  for (const [person, place] of Object.entries(awayPlaces(places?.homes ?? {}, new Set(Object.keys(found)), readable))) {
    homes.push({ person, uid: place.uid, name: place.volume, pool: place.pool, username: place.username, limitBytes: null,
      deleteWithPerson: false, usedBy: [], available: false });
  }
  return homes.sort((a, b) => a.person.localeCompare(b.person));
}

/**
 * A volume that holds someone's Home under another name than `ye-home-<person>`: the live Home Spine set aside
 * during a restore (`ye-replaced-…`) or the copy it is putting in place. While one exists for a person, no new Home is
 * made for them (Spine puts the right one back), and its uid stays taken.
 */
export interface HomeAside { person: string; name: string; uid: number | null }

export function homeAsideFromVolume(volume: IncusVolume): HomeAside | null {
  const config = volume.config ?? {};
  const person = config[HOME_KEYS.person] ?? '';
  if (config[HOME_KEYS.kind] !== HOME_KIND || !PERSON_ID.test(person) || volume.name === `${HOME_VOLUME_PREFIX}${person}`) return null;
  const uid = Number(config[HOME_KEYS.uid]);
  return { person, name: volume.name, uid: Number.isInteger(uid) && uid >= PERSON_UID_MIN && uid <= PERSON_UID_MAX ? uid : null };
}

/** Every Home set aside on a storage location that can be read. */
export async function listHomesAside(round?: VolumeRound): Promise<HomeAside[]> {
  return (await appStorageVolumes(round)).volumes.map(({ volume }) => homeAsideFromVolume(volume)).filter((aside): aside is HomeAside => aside !== null);
}

async function poolDriver(): Promise<string> {
  const response = await incusRequest<{ driver?: string }>('GET', `/1.0/storage-pools/${HOME_POOL}`);
  if (response.type === 'error' || !response.metadata?.driver) throw new Error('Internal storage could not be read');
  return response.metadata.driver;
}

async function volume(pool: string, name: string): Promise<IncusVolume | null> {
  const response = await incusRequest<IncusVolume>('GET', `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(name)}`);
  if (response.type === 'error' && (response.error_code === 404 || response.status_code === 404)) return null;
  if (response.type === 'error' || !response.metadata) throw new Error(`${name} could not be read`);
  return response.metadata;
}

/** The size key Incus takes for a limit ('' removes it). */
export function limitSize(limitBytes: number | null): string {
  if (limitBytes === null) return '';
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 1024 ** 3) throw new Error('A Home limit is at least 1 GiB');
  return String(limitBytes);
}

/** A person's Home on the box; refused while its storage isn't connected. */
async function reachableHome(person: string): Promise<HomeVolume> {
  homeVolumeName(person);
  const home = (await listHomes()).find(entry => entry.person === person);
  if (!home) throw new HomeNotFoundError();
  if (home.available === false) throw new HomeRefusedError(homeNotConnected(home), 'storage_not_connected');
  return home;
}

/** What is said of a Home whose storage location can't be read. */
export function homeNotConnected(home: { username: string }): string {
  return `The Home of ${home.username || 'a removed person'} is on storage that isn't connected`;
}

function homeDescription(username: string): string {
  return `YouEye Home of ${username || 'a removed person'}`;
}

/** Make a person's Home on internal storage, empty and theirs alone (Drive sets its top folder's owner at every reload). */
export async function createHome(person: { id: string; username: string }, uid: number, limitBytes: number | null): Promise<HomeVolume> {
  const name = homeVolumeName(person.id);
  if (!Number.isInteger(uid) || uid < PERSON_UID_MIN || uid > PERSON_UID_MAX) throw new Error('Invalid Home uid');
  // Never beside a Home on storage that isn't connected; a record that can't be read says nobody knows of one.
  const recorded = (await readStoragePlaces()).homes[person.id];
  if (recorded && recorded.pool !== HOME_POOL) {
    const { listStorageLocations } = await import('@/lib/market/storage');
    if (!(await listStorageLocations()).some(location => location.id === recorded.pool)) throw new Error(homeNotConnected(person));
  }
  const zfs = (await poolDriver()) === 'zfs';
  const size = limitSize(limitBytes);
  const created = await incusRequest('POST', `/1.0/storage-pools/${HOME_POOL}/volumes/custom`, {
    name, type: 'custom', content_type: 'filesystem',
    description: homeDescription(person.username),
    config: {
      'security.shifted': 'true',
      'initial.mode': '0700',
      ...(zfs ? { 'zfs.use_refquota': 'true' } : {}),
      ...(size ? { size } : {}),
      [HOME_KEYS.kind]: HOME_KIND,
      [HOME_KEYS.person]: person.id,
      [HOME_KEYS.username]: person.username,
      [HOME_KEYS.uid]: String(uid),
      [HOME_KEYS.backup]: 'true',
    },
  });
  if (created.type === 'error') throw new Error(`The Home of ${person.username} could not be made: ${created.error || 'Incus refused'}`);
  await waitForIncusOperation(created, 60, `The Home of ${person.username}`);
  const made = await volume(HOME_POOL, name);
  const home = made ? homeFromVolume(HOME_POOL, made) : null;
  if (!home || home.uid !== uid) throw new Error(`The Home of ${person.username} did not read back`);
  await rememberHome(person.id, placeOf(home));
  return home;
}

async function patchHome(person: string, config: Record<string, string>, what: string, refusal: DriveRefusal): Promise<HomeVolume> {
  const { name, pool, username } = await reachableHome(person);
  // Incus clears a description a PATCH leaves out.
  const patched = await incusRequest('PATCH', `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(name)}`,
    { description: homeDescription(username), config });
  if (patched.type === 'error') throw new HomeRefusedError(`${what}: ${patched.error || 'Incus refused'}`, refusal);
  await waitForIncusOperation(patched, 60, what);
  const after = await volume(pool, name);
  const home = after ? homeFromVolume(pool, after) : null;
  if (!home) throw new Error(`${what} did not read back`);
  return home;
}

export class HomeNotFoundError extends Error {
  constructor() { super('This person has no Home folder'); this.name = 'HomeNotFoundError'; }
}

export class HomeRefusedError extends Error {
  constructor(message: string, readonly code: DriveRefusal) { super(message); this.name = 'HomeRefusedError'; }
}

/** Set (or take off, null) a Home's limit. A limit below what the Home holds now is refused by the storage. */
export async function setHomeLimit(person: string, limitBytes: number | null): Promise<HomeVolume> {
  const home = await patchHome(person, { size: limitSize(limitBytes) }, 'The Home limit could not be set', 'limit_refused');
  if (home.limitBytes !== limitBytes) throw new Error('The Home limit did not read back');
  return home;
}

/** Mark (or unmark) a Home to be deleted when its person's removal is final. */
export async function setHomeDeleteWithPerson(person: string, on: boolean): Promise<void> {
  const home = await patchHome(person, { [HOME_KEYS.deleteWithPerson]: on ? 'true' : '' }, 'The Home could not be marked', 'storage_refused');
  if (home.deleteWithPerson !== on) throw new Error('The Home mark did not read back');
}

/** Delete a Home and all its files. Refused while anything mounts it. */
export async function deleteHome(person: string): Promise<void> {
  const home = await reachableHome(person);
  const { name, pool } = home;
  if (home.usedBy.length) throw new HomeRefusedError(`The Home is still mounted by ${home.usedBy.join(', ')}`, 'still_in_use');
  // Its older versions mounted for Drive keep it from being deleted (a mounted snapshot is busy): Spine lets go first.
  await (await import('./versions')).releaseDriveVersions(pool, name);
  const deleted = await incusRequest('DELETE', `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom/${encodeURIComponent(name)}`);
  if (deleted.type === 'error') throw new HomeRefusedError(`The Home could not be deleted: ${deleted.error || 'Incus refused'}`, 'storage_refused');
  await waitForIncusOperation(deleted, 120, 'Deleting the Home');
  if (await volume(pool, name)) throw new Error('The Home remained after deletion');
  await forgetHome(person, pool);
}

/** How much a Home holds, in bytes; null when Incus can't say (its storage isn't connected). */
export async function homeUsage(home: Pick<HomeVolume, 'name' | 'pool' | 'available'>): Promise<number | null> {
  if (home.available === false) return null;
  const response = await incusRequest<{ usage?: { used?: number } }>(
    'GET', `/1.0/storage-pools/${encodeURIComponent(home.pool)}/volumes/custom/${encodeURIComponent(home.name)}/state`);
  const used = response.type === 'error' ? undefined : response.metadata?.usage?.used;
  return typeof used === 'number' && Number.isFinite(used) ? used : null;
}
