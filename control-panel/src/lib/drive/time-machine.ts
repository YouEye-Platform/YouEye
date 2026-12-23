import { incusRequest } from '@/lib/incus/server';
import { waitForIncusOperation } from '@/lib/incus/operations';
import {
  awayPlaces, chosenPlace, forgetBackupDisk, noteFoundPlaces, readStoragePlaces, rememberBackupDisk, storagePlacesChanges, type HomePlace,
} from '@/lib/storage-places';
import { PERSON_UID_MAX, PERSON_UID_MIN } from './constants';
import { appStorageVolumes, HOME_KEYS, limitSize, parseIncusSize, type HomeVolume, type IncusVolume } from './homes';

/**
 * Each person's Time Machine disk: an Incus custom volume `ye-timemachine-<person>`, made on the storage location their
 * Home is on and mounted only in youeye-drive, which serves it to that person's device logins alone. It is in no backup
 * and has no older versions. As with Homes, the record of places (storage-places.ts) knows a disk on storage that isn't
 * connected, so nobody gets a second, empty one.
 */
export interface BackupDisk {
  person: string;
  /** The person's username when the disk was made. */
  username: string;
  name: string;
  pool: string;
  uid: number;
  limit: number | null;
  mounted: boolean;
  /** Deleted once the person's removal is final (set at the removal, cleared at a restore). */
  deleteWithPerson: boolean;
  /** false: on a storage location that can't be read now; its limit and mounts are not known then. */
  available?: false;
}

export const BACKUP_DISK_PREFIX = 'ye-timemachine-';
const KIND = 'timemachine';
const PERSON_ID = /^[a-z0-9][a-z0-9-]{0,54}$/;
const volumesPath = (pool: string) => `/1.0/storage-pools/${encodeURIComponent(pool)}/volumes/custom`;
const diskPath = (disk: Pick<BackupDisk, 'pool' | 'name'>) => `${volumesPath(disk.pool)}/${encodeURIComponent(disk.name)}`;
const description = (username: string) => `YouEye Time Machine disk of ${username || 'a removed person'}`;
const placeOf = (disk: BackupDisk): HomePlace => ({ volume: disk.name, pool: disk.pool, uid: disk.uid, username: disk.username });

/** A Time Machine disk from an Incus volume; null when it is not one. */
export function diskFromVolume(pool: string, volume: IncusVolume): BackupDisk | null {
  const config = volume.config ?? {};
  const person = config[HOME_KEYS.person] ?? '';
  const uid = Number(config[HOME_KEYS.uid]);
  if (config[HOME_KEYS.kind] !== KIND || !PERSON_ID.test(person) || volume.name !== BACKUP_DISK_PREFIX + person
    || config[HOME_KEYS.backup] !== 'false' || !Number.isInteger(uid) || uid < PERSON_UID_MIN || uid > PERSON_UID_MAX) return null;
  return { person, username: config[HOME_KEYS.username] ?? '', name: volume.name, pool, uid,
    limit: parseIncusSize(config.size), mounted: Boolean(volume.used_by?.length),
    deleteWithPerson: config[HOME_KEYS.deleteWithPerson] === 'true' };
}

/** Every Time Machine disk of the box, one a person, those on storage that isn't connected included. */
export async function listBackupDisks(): Promise<BackupDisk[]> {
  const changes = storagePlacesChanges();
  const { volumes, readable, complete } = await appStorageVolumes();
  const found: Record<string, BackupDisk[]> = {};
  for (const { pool, volume } of volumes) {
    const disk = diskFromVolume(pool, volume);
    if (disk) (found[disk.person] ??= []).push(disk);
  }
  const places = await noteFoundPlaces(
    { time_machine: Object.fromEntries(Object.entries(found).map(([person, disks]) => [person, disks.map(placeOf)])) },
    { readable, changes, complete });
  const disks = Object.entries(found).map(([person, all]) => chosenPlace(all, places?.time_machine[person])!);
  for (const [person, place] of Object.entries(awayPlaces(places?.time_machine ?? {}, new Set(Object.keys(found)), readable))) {
    disks.push({ person, username: place.username, name: place.volume, pool: place.pool, uid: place.uid, limit: null,
      mounted: false, deleteWithPerson: false, available: false });
  }
  return disks.sort((a, b) => a.person.localeCompare(b.person));
}

export function diskConfig(home: Pick<HomeVolume, 'person' | 'username' | 'uid'>, limit: number, zfs: boolean): Record<string, string> {
  return {
    'security.shifted': 'true', 'initial.mode': '0700', size: limitSize(limit),
    ...(zfs ? { 'zfs.use_refquota': 'true' } : {}),
    [HOME_KEYS.kind]: KIND, [HOME_KEYS.person]: home.person, [HOME_KEYS.username]: home.username,
    [HOME_KEYS.uid]: String(home.uid), [HOME_KEYS.backup]: 'false',
  };
}

/** The person's disk with this limit and their uid: made beside their Home when they have none. */
export async function ensureBackupDisk(home: HomeVolume, limit: number, existing?: BackupDisk): Promise<BackupDisk> {
  if (existing?.available === false) throw new Error('its storage isn\'t connected');
  if (existing && existing.limit === limit && existing.uid === home.uid) return existing;
  const name = BACKUP_DISK_PREFIX + home.person;
  const pool = existing?.pool ?? home.pool;
  if (existing) {
    // Incus clears a description a PATCH leaves out.
    const changed = await incusRequest('PATCH', diskPath(existing),
      { description: description(home.username), config: { size: limitSize(limit), [HOME_KEYS.uid]: String(home.uid) } });
    if (changed.type === 'error') throw new Error(`the disk's size could not be set: ${changed.error || 'Incus refused'}`);
    await waitForIncusOperation(changed, 60, 'Updating the Time Machine disk');
  } else {
    // Never beside one on storage that isn't connected; a record that can't be read says nobody knows of one.
    const recorded = (await readStoragePlaces()).time_machine[home.person];
    if (recorded && recorded.pool !== pool) {
      const { listStorageLocations } = await import('@/lib/market/storage');
      if (!(await listStorageLocations()).some(location => location.id === recorded.pool)) throw new Error('its storage isn\'t connected');
    }
    const storage = await incusRequest<{ driver?: string }>('GET', `/1.0/storage-pools/${encodeURIComponent(pool)}`);
    if (storage.type === 'error' || !storage.metadata?.driver) throw new Error('the Home\'s storage could not be read');
    const created = await incusRequest('POST', volumesPath(pool), {
      name, type: 'custom', content_type: 'filesystem', description: description(home.username),
      config: diskConfig(home, limit, storage.metadata.driver === 'zfs'),
    });
    if (created.type === 'error') throw new Error(`the disk could not be made: ${created.error || 'Incus refused'}`);
    await waitForIncusOperation(created, 60, 'Making the Time Machine disk');
  }
  const after = await incusRequest<IncusVolume>('GET', diskPath({ pool, name }));
  const disk = after.metadata && diskFromVolume(pool, after.metadata);
  if (!disk || disk.uid !== home.uid || disk.limit !== limit) throw new Error('the disk did not read back as set');
  await rememberBackupDisk(home.person, placeOf(disk));
  return disk;
}

/** Mark (or unmark) a disk to be deleted when its person's removal is final. */
export async function setBackupDiskDeleteWithPerson(disk: BackupDisk, on: boolean): Promise<void> {
  const marked = await incusRequest('PATCH', diskPath(disk),
    { description: description(disk.username), config: { [HOME_KEYS.deleteWithPerson]: on ? 'true' : '' } });
  if (marked.type === 'error') throw new Error(`The Time Machine disk could not be marked: ${marked.error || 'Incus refused'}`);
  await waitForIncusOperation(marked, 60, 'Marking the Time Machine disk');
  const after = await incusRequest<IncusVolume>('GET', diskPath(disk));
  if (!after.metadata || diskFromVolume(disk.pool, after.metadata)?.deleteWithPerson !== on) throw new Error('The Time Machine disk\'s mark did not read back');
}

/** How much a disk holds, in bytes; null when Incus can't say (its storage isn't connected). */
export async function backupUsage(disk: BackupDisk): Promise<number | null> {
  if (disk.available === false) return null;
  const result = await incusRequest<{ usage?: { used?: number } }>('GET', `${diskPath(disk)}/state`);
  const used = result.type === 'error' ? undefined : result.metadata?.usage?.used;
  return typeof used === 'number' && Number.isFinite(used) ? used : null;
}

/** Delete a disk and the backups on it. Refused while anything mounts it. */
export async function deleteBackupDisk(disk: BackupDisk): Promise<void> {
  if (disk.available === false) throw new Error('The Time Machine disk is on storage that isn\'t connected');
  const current = await incusRequest<IncusVolume>('GET', diskPath(disk));
  const found = current.type !== 'error' && current.metadata ? diskFromVolume(disk.pool, current.metadata) : null;
  if (!found || found.person !== disk.person || found.mounted) throw new Error('The Time Machine disk is in use or could not be read');
  const result = await incusRequest('DELETE', diskPath(disk));
  if (result.type === 'error') throw new Error(`The Time Machine backups could not be deleted: ${result.error || 'Incus refused'}`);
  await waitForIncusOperation(result, 120, 'Deleting Time Machine backups');
  await forgetBackupDisk(disk.person, disk.pool);
}
