import { incusRequest } from '../incus/server';
import type { AppManifest, InstallConfig, StorageVolumeMeta } from './types';
import { withAppLifecycle } from './update-admission';
import { waitForIncusOperation } from '../incus/operations';
import {
  awayPlaces, forgetSpacePlace, noteFoundPlaces, readStoragePlaces, rememberSpace, storagePlacesChanges, type SpacePlace,
} from '../storage-places';
import type { VolumeRound } from '../drive/homes';

const SAFE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DEFAULT_POOL = 'default';

type IncusPool = {
  name: string;
  driver: string;
  status: string;
  description?: string;
  config?: Record<string, string>;
};

type IncusPoolResources = { space?: { total?: number; used?: number } };

type IncusCustomVolume = {
  name: string;
  type: 'custom';
  content_type: 'filesystem' | 'block' | 'iso';
  description?: string;
  config?: Record<string, string>;
  used_by?: string[];
  created_at?: string;
};

export interface StorageLocation {
  id: string;
  name: string;
  driver: string;
  internal: boolean;
  availableBytes: number | null;
  totalBytes: number | null;
}

export interface PlannedStorageVolume extends StorageVolumeMeta {
  created: boolean;
}

export interface AppStorageStatus {
  available: boolean;
  detail: string;
  unavailable: Array<{ pool: string; volume: string; reason: 'pool-disconnected' | 'volume-missing' }>;
}

function encode(value: string): string {
  return encodeURIComponent(value);
}

function assertName(value: string, label: string): void {
  if (!SAFE_NAME.test(value)) throw new Error(`${label} is invalid`);
}

async function complete(result: Awaited<ReturnType<typeof incusRequest>>): Promise<void> {
  await waitForIncusOperation(result, 60, 'Incus storage operation');
}

export function appVolumeName(appId: string, containerName: string, volumeName: string): string {
  for (const [value, label] of [[appId, 'App ID'], [containerName, 'Container name'], [volumeName, 'Volume name']] as const) {
    assertName(value, label);
  }
  const value = `ye-${appId}-${containerName}-${volumeName}`;
  if (value.length > 63) throw new Error('App storage volume name is too long');
  return value;
}

export function sharedVolumeName(group: string): string {
  assertName(group, 'Storage group');
  const value = `ye-shared-${group}`;
  if (value.length > 63) throw new Error('Shared storage volume name is too long');
  return value;
}

export async function listStorageLocations(): Promise<StorageLocation[]> {
  const response = await incusRequest<IncusPool[]>('GET', '/1.0/storage-pools?recursion=1');
  if (response.type === 'error' || !Array.isArray(response.metadata)) {
    throw new Error('Storage locations are unavailable');
  }
  const locations: StorageLocation[] = [];
  for (const pool of response.metadata) {
    if (!SAFE_NAME.test(pool.name) || pool.status !== 'Created') continue;
    if (pool.name !== DEFAULT_POOL && pool.config?.['user.youeye.app_storage'] !== 'true') continue;
    const resources = await incusRequest<IncusPoolResources>(
      'GET',
      `/1.0/storage-pools/${encode(pool.name)}/resources`,
    );
    // Incus retains the configured pool status as Created when removable ZFS
    // vdevs disappear. A real resources read is the non-mutating reachability
    // proof; do not offer a configured-but-disconnected pool for new data.
    if (resources.type === 'error') continue;
    const total = resources.metadata?.space?.total ?? null;
    const used = resources.metadata?.space?.used ?? null;
    locations.push({
      id: pool.name,
      name: pool.description?.trim() || (pool.name === DEFAULT_POOL ? 'Internal storage' : pool.name),
      driver: pool.driver,
      internal: pool.name === DEFAULT_POOL,
      availableBytes: total === null || used === null ? null : Math.max(0, total - used),
      totalBytes: total,
    });
  }
  return locations.sort((a, b) => Number(b.internal) - Number(a.internal) || a.name.localeCompare(b.name));
}

async function customVolume(pool: string, name: string): Promise<IncusCustomVolume | null> {
  const response = await incusRequest<IncusCustomVolume>(
    'GET',
    `/1.0/storage-pools/${encode(pool)}/volumes/custom/${encode(name)}`,
  );
  if (response.type === 'error' && (response.error_code === 404 || response.status_code === 404)) return null;
  if (response.type === 'error' || !response.metadata) throw new Error('Could not inspect app storage');
  return response.metadata;
}

async function findCustomVolume(name: string, pools: StorageLocation[]): Promise<{ pool: string; volume: IncusCustomVolume } | null> {
  const found: Array<{ pool: string; volume: IncusCustomVolume }> = [];
  for (const location of pools) {
    const volume = await customVolume(location.id, name);
    if (volume) found.push({ pool: location.id, volume });
  }
  if (found.length > 1) throw new Error('App storage identity is ambiguous across storage locations');
  return found[0] ?? null;
}

function assertOwnedVolume(volume: IncusCustomVolume, expected: Omit<StorageVolumeMeta, 'pool'>): void {
  const config = volume.config ?? {};
  if (volume.name !== expected.name || volume.type !== 'custom' || volume.content_type !== 'filesystem'
    || config['user.youeye.kind'] !== (expected.sharedGroup ? 'shared' : 'app')
    || (!expected.attachmentOnly && !expected.sharedGroup
      && (config['user.youeye.logical_name'] !== expected.logicalName
        || config['user.youeye.volume_type'] !== expected.type))
    || (expected.sharedGroup
      ? config['user.youeye.storage_group'] !== expected.sharedGroup
      : config['user.youeye.app_id'] !== expected.appId)) {
    throw new Error('Existing storage volume is not owned by this YouEye app');
  }
  if ((expected.installationId && config['user.youeye.installation_id'] !== expected.installationId)
    || (expected.dataOwnerId && config['user.youeye.data_owner_id'] !== expected.dataOwnerId)
    || (expected.shareId && config['user.youeye.share_id'] !== expected.shareId)) {
    throw new Error('Existing storage volume has foreign or unresolved household ownership');
  }
}

export async function bindSharedVolumeOwnership(volume: StorageVolumeMeta, shareId: string, ownerId: string) {
  if (!volume.sharedGroup) throw new Error('Shared ownership requires an explicit storage group');
  const current = await customVolume(volume.pool, volume.name);
  if (!current) throw new Error('Shared persistent volume is unavailable');
  assertOwnedVolume(current, { ...volume, installationId: undefined, shareId: undefined, dataOwnerId: undefined });
  const config = current.config || {};
  if ((config['user.youeye.share_id'] && config['user.youeye.share_id'] !== shareId)
    || (config['user.youeye.data_owner_id'] && config['user.youeye.data_owner_id'] !== ownerId)) {
    throw new Error('Shared volume has foreign stable ownership');
  }
  if (!config['user.youeye.share_id'] || !config['user.youeye.data_owner_id']) {
    await complete(await incusRequest('PUT',
      `/1.0/storage-pools/${encode(volume.pool)}/volumes/custom/${encode(volume.name)}`, {
        description: current.description || '', config: { ...config,
          'user.youeye.share_id': shareId, 'user.youeye.data_owner_id': ownerId },
      }));
  }
  const updated = await customVolume(volume.pool, volume.name);
  if (!updated) throw new Error('Shared owned volume did not read back');
  assertOwnedVolume(updated, { ...volume, shareId, dataOwnerId: ownerId });
  volume.shareId = shareId;
  volume.dataOwnerId = ownerId;
}

/** Additive v1 baseline only after exact old app/logical-volume checks. */
export async function bindAppVolumeOwnership(volume: StorageVolumeMeta, installationId: string, ownerId: string) {
  if (volume.sharedGroup) throw new Error('Shared storage needs an explicit stable share declaration');
  const current = await customVolume(volume.pool, volume.name);
  if (!current) throw new Error('Persistent volume is unavailable');
  assertOwnedVolume(current, { ...volume, installationId: undefined, dataOwnerId: undefined });
  const config = current.config || {};
  const oldInstallation = config['user.youeye.installation_id'];
  const oldOwner = config['user.youeye.data_owner_id'];
  if ((oldInstallation && oldInstallation !== installationId) || (oldOwner && oldOwner !== ownerId)) {
    throw new Error('Persistent volume belongs to a different installation or data owner');
  }
  if (!oldInstallation || !oldOwner) {
    await complete(await incusRequest('PUT',
      `/1.0/storage-pools/${encode(volume.pool)}/volumes/custom/${encode(volume.name)}`, {
        description: current.description || '', config: { ...config,
          'user.youeye.installation_id': installationId, 'user.youeye.data_owner_id': ownerId },
      }));
  }
  const updated = await customVolume(volume.pool, volume.name);
  if (!updated) throw new Error('Owned volume did not read back');
  assertOwnedVolume(updated, { ...volume, installationId, dataOwnerId: ownerId });
  volume.installationId = installationId;
  volume.dataOwnerId = ownerId;
}

/**
 * A volume a restore just brought back with the owner it had in the backup (`from`), for the app's present owner
 * (validateResourceRestore decided it): only this app's own volume, of this installation.
 */
export async function takeOverRestoredVolume(volume: { pool: string; name: string },
  binding: { appId: string; installationId: string; from: string; to: string }): Promise<void> {
  const mine = (config: Record<string, string>, owner: string) => config['user.youeye.kind'] === 'app'
    && config['user.youeye.app_id'] === binding.appId && config['user.youeye.installation_id'] === binding.installationId
    && config['user.youeye.data_owner_id'] === owner;
  const current = await customVolume(volume.pool, volume.name);
  if (!current || !mine(current.config ?? {}, binding.from)) throw new Error('Restored volume has foreign or unresolved household ownership');
  await complete(await incusRequest('PUT',
    `/1.0/storage-pools/${encode(volume.pool)}/volumes/custom/${encode(volume.name)}`, {
      description: current.description ?? '', config: { ...current.config, 'user.youeye.data_owner_id': binding.to },
    }));
  const updated = await customVolume(volume.pool, volume.name);
  if (!updated || !mine(updated.config ?? {}, binding.to)) throw new Error('The owner of a restored volume did not persist');
}

function selectedPool(config: InstallConfig, type: StorageVolumeMeta['type']): string {
  return config.storage?.placements?.[type] || config.storage?.pool || DEFAULT_POOL;
}

/** A new custom volume as an install makes it (empty, open to the app's users, shifted), read back as `expected`. */
async function createVolume(pool: string, made: { description: string; appId: string; type: StorageVolumeMeta['type'] },
  expected: Omit<StorageVolumeMeta, 'pool'>): Promise<void> {
  await complete(await incusRequest('POST', `/1.0/storage-pools/${encode(pool)}/volumes/custom`, {
    name: expected.name,
    type: 'custom',
    content_type: 'filesystem',
    description: made.description,
    config: {
      'initial.mode': '0777',
      'security.shifted': 'true',
      'user.youeye.kind': expected.sharedGroup ? 'shared' : 'app',
      'user.youeye.app_id': made.appId,
      'user.youeye.logical_name': expected.logicalName,
      'user.youeye.volume_type': made.type,
      'user.youeye.storage_group': expected.sharedGroup ?? '',
      'user.youeye.backup': String(expected.backup !== false),
      ...(expected.installationId ? { 'user.youeye.installation_id': expected.installationId } : {}),
      ...(expected.dataOwnerId ? { 'user.youeye.data_owner_id': expected.dataOwnerId } : {}),
    },
  }));
  const readBack = await customVolume(pool, expected.name);
  if (!readBack) throw new Error('Created app storage did not read back');
  assertOwnedVolume(readBack, expected);
  if ((readBack.config?.['user.youeye.backup'] !== 'false') !== expected.backup) throw new Error('Volume backup setting did not persist');
  if (expected.sharedGroup) await rememberSpace(expected.sharedGroup, { volume: expected.name, pool });
}

/**
 * A shared folder no reachable storage location holds while a location set up for apps can't be read (an external
 * drive unplugged): it may be there, so none is made (a second, empty one would shadow it).
 */
export class SharedFolderUnavailableError extends Error {
  constructor(readonly group: string, readonly locations: string[]) {
    super(`The shared folder ${group} is not on any connected storage location, and ${locations.join(', ')} `
      + `${locations.length > 1 ? 'are' : 'is'} not connected: it may be there. Connect it and try again.`);
    this.name = 'SharedFolderUnavailableError';
  }
}

/** Storage locations set up for apps that can't be read now (not in `locations`, listStorageLocations()). */
export async function unreachableAppStorage(locations: StorageLocation[]): Promise<string[]> {
  const response = await incusRequest<IncusPool[]>('GET', '/1.0/storage-pools?recursion=1');
  if (response.type === 'error' || !Array.isArray(response.metadata)) throw new Error('Storage locations are unavailable');
  return response.metadata.filter((pool) => SAFE_NAME.test(pool.name)
    && (pool.name === DEFAULT_POOL || pool.config?.['user.youeye.app_storage'] === 'true')
    && !locations.some((location) => location.id === pool.name)).map((pool) => pool.name).sort();
}

/** Before a shared folder is made: refuse while a location that may hold it can't be read. */
async function assertSharedFolderNowhere(group: string, locations: StorageLocation[]): Promise<void> {
  const unreachable = await unreachableAppStorage(locations);
  // Known to be on a location that can't be read (also one Incus no longer lists): the record says where.
  const recorded = await readStoragePlaces().then((places) => places.spaces[group]?.pool, () => undefined);
  if (recorded && !locations.some((location) => location.id === recorded)) throw new SharedFolderUnavailableError(group, [recorded]);
  if (unreachable.length) throw new SharedFolderUnavailableError(group, unreachable);
}

/** A shared folder's household volume (`ye-shared-<group>`): where it is, or null when no app has made it yet. */
export interface SharedFolderPlacement {
  group: string;
  pool: string;
  name: string;
  /** Made now (by `ensureSharedFolderVolumes` with `create`). */
  created: boolean;
}

/**
 * The household volumes of the shared folders an app update adds (update-inventory.ts `addedSharedFolders`): each one
 * an app already made (on whichever storage location it is), checked to be a shared volume of that group; one no app
 * has made yet is made empty on `pool`, as an install makes it, only with `create` (without, it is reported as on
 * `pool`, not made). A volume made here stays when the update is undone: it is household storage, deletable in
 * Settings → Drive → Library. The caller holds the app's lifecycle lock (the update does).
 */
export async function ensureSharedFolderVolumes(groups: string[], options: { pool: string; create: boolean }):
  Promise<SharedFolderPlacement[]> {
  const locations = await listStorageLocations();
  const placements: SharedFolderPlacement[] = [];
  for (const group of groups) {
    const name = sharedVolumeName(group);
    const expected: Omit<StorageVolumeMeta, 'pool'> = {
      appId: '', name, logicalName: group, containerName: '', containerPath: '', type: 'media', sharedGroup: group,
      readOnly: false, backup: true,
    };
    const existing = await findCustomVolume(name, locations);
    if (existing) {
      assertOwnedVolume(existing.volume, expected);
      placements.push({ group, pool: existing.pool, name, created: false });
      continue;
    }
    await assertSharedFolderNowhere(group, locations);
    if (!locations.some((location) => location.id === options.pool)) throw new Error('Selected storage location is unavailable');
    if (!options.create) {
      placements.push({ group, pool: options.pool, name, created: false });
      continue;
    }
    try {
      await createVolume(options.pool, { description: `YouEye shared ${group} storage`, appId: '', type: 'media' }, expected);
    } catch (error) {
      // Another app's install made it meanwhile: use that one.
      const made = await findCustomVolume(name, locations);
      if (!made) throw error;
      assertOwnedVolume(made.volume, expected);
      placements.push({ group, pool: made.pool, name, created: false });
      continue;
    }
    placements.push({ group, pool: options.pool, name, created: true });
  }
  return placements;
}

/**
 * Where an update makes a shared folder no app has made yet: where the app keeps its own media, else its own data, else
 * its configuration (the storage location chosen at its install), else internal storage.
 */
export function sharedFolderPoolFor(volumes: StorageVolumeMeta[] | undefined): string {
  const own = (volumes ?? []).filter((volume) => !volume.sharedGroup && !volume.attachmentOnly);
  for (const type of ['media', 'data', 'config'] as const) {
    const found = own.find((volume) => volume.type === type);
    if (found) return found.pool;
  }
  return DEFAULT_POOL;
}

/** The Incus device that mounts shared folder `group` in a container an update gave it (an install's are `volume<i>`). */
export function sharedFolderDevice(group: string): string {
  assertName(group, 'Storage group');
  return `shared-${group}`;
}

/** The Incus device of a household folder an update mounts (`folder-<volume name>`; an install's are `volume<i>`). */
export function householdFolderDevice(logicalName: string): string {
  assertName(logicalName, 'Folder');
  return `folder-${logicalName}`;
}

/** What an update changes of the folders one app container mounts. */
export interface FolderMountChange {
  /** Shared folders the release adds, each mounted whole. */
  shared?: Array<{ group: string; pool: string; name: string; containerPath: string }>;
  /** Household folders the release mounts (a folder inside a space's volume). */
  add?: Array<{ logicalName: string; pool: string; name: string; sourcePath: string; containerPath: string; readOnly: boolean }>;
  /** Mounts the release no longer has: a path folder, or a whole space it replaced with folders inside it. */
  drop?: Array<{ pool: string; name: string; sourcePath?: string; containerPath: string }>;
}

/**
 * Change the folders an app container mounts (an update, before the container's rebuild), in one write: Incus refuses
 * two disks at one container path, and a release may put a whole space where a folder of it was, or the other way
 * round. The dropped mounts are found by what they mount (pool, volume, place, path); then each shared folder is added
 * as `shared-<group>` (as an install mounts it) and each household folder as `folder-<name>` (its space's volume at its
 * place, read-only unless it writes). A device of that name that is already the same mount is left; any other is
 * refused. Read back as set. The update's restore puts the container's old devices back.
 */
export async function changeFolderMounts(containerName: string, change: FolderMountChange): Promise<void> {
  const url = `/1.0/instances/${encode(containerName)}`;
  type Device = Record<string, string>;
  const current = await incusRequest<Record<string, unknown> & { devices?: Record<string, Device> }>('GET', url);
  if (current.type === 'error' || !current.metadata) throw new Error(`${containerName} could not be read`);
  const devices = { ...(current.metadata.devices ?? {}) };
  const source = (name: string, sourcePath?: string) => sourcePath ? `${name}/${sourcePath}` : name;
  const same = (a: Device | undefined, b: Device) => !!a && Object.keys(a).length === Object.keys(b).length
    && Object.entries(b).every(([key, value]) => a[key] === value);
  const wanted = new Map<string, { device: Device; what: string }>();
  for (const folder of change.shared ?? []) {
    wanted.set(sharedFolderDevice(folder.group), { what: `the shared folder ${folder.group}`,
      device: { type: 'disk', pool: folder.pool, source: folder.name, path: folder.containerPath } });
  }
  for (const folder of change.add ?? []) {
    wanted.set(householdFolderDevice(folder.logicalName), { what: 'the folder it mounts',
      device: { type: 'disk', pool: folder.pool, source: source(folder.name, folder.sourcePath), path: folder.containerPath,
        ...(folder.readOnly ? { readonly: 'true' } : {}) } });
  }
  const dropped = (device: Device) => device.type === 'disk' && (change.drop ?? []).some((mount) => device.pool === mount.pool
    && device.source === source(mount.name, mount.sourcePath) && device.path === mount.containerPath);
  let changed = false;
  for (const [name, device] of Object.entries(devices)) {
    if (!dropped(device) || same(device, wanted.get(name)?.device ?? {})) continue;
    delete devices[name];
    changed = true;
  }
  for (const [name, { device, what }] of wanted) {
    if (same(devices[name], device)) continue;
    if (devices[name]) throw new Error(`${containerName} has a device named ${name} that is not ${what}`);
    devices[name] = device;
    changed = true;
  }
  if (!changed) return;
  const body: Record<string, unknown> = { ...current.metadata, devices };
  delete body.expanded_devices;
  await complete(await incusRequest('PUT', url, body));
  const readBack = await incusRequest<{ devices?: Record<string, Device> }>('GET', url);
  const after = readBack.metadata?.devices ?? {};
  // A folder that only became writable (or read-only) has the dropped mount's place and path: that is the new one.
  if (readBack.type === 'error' || [...wanted].some(([name, { device }]) => !same(after[name], device))
    || Object.entries(after).some(([name, device]) => !wanted.has(name) && dropped(device))) {
    throw new Error(`The folders of ${containerName} did not read back as set`);
  }
}

export async function ensureAppStorage(
  manifest: AppManifest,
  config: InstallConfig,
): Promise<PlannedStorageVolume[]> {
  return withAppLifecycle(manifest.metadata.id, () => ensureAppStorageLocked(manifest, config));
}

async function ensureAppStorageLocked(
  manifest: AppManifest,
  config: InstallConfig,
): Promise<PlannedStorageVolume[]> {
  const locations = await listStorageLocations();
  if (locations.length === 0) throw new Error('No eligible app storage location is available');
  const locationIds = new Set(locations.map((location) => location.id));
  const planned: PlannedStorageVolume[] = [];
  const runtimeNameOf = (container: string) => manifest.containers.length === 1
    ? `app-${manifest.metadata.id}`
    : `app-${manifest.metadata.id}-${container}`;

  // Real volumes first, for every container: a sidecar's alias may point at main's, and main comes last.
  for (const container of manifest.containers) {
    const runtimeName = runtimeNameOf(container.name);
    for (const volume of container.volumes) {
      if (volume.type === 'cache') continue;
      if (volume.sourceVolume) continue;
      // A household folder is a place in its space's volume: resolved at install (household-folders.ts) or refused.
      if (volume.householdFolder && !volume.storageGroup) throw new Error(`The folder ${volume.householdFolder} has no place on this box yet`);
      const name = volume.storageGroup
        ? sharedVolumeName(volume.storageGroup)
        : appVolumeName(manifest.metadata.id, container.name, volume.name);
      const expected: Omit<StorageVolumeMeta, 'pool'> = {
        appId: manifest.metadata.id,
        installationId: volume.storageGroup ? undefined : config.admissionInstallationId,
        dataOwnerId: volume.storageGroup ? undefined : config.admissionResourceOwners?.[name] || config.admissionDataOwnerId,
        name,
        logicalName: volume.name,
        containerName: runtimeName,
        containerPath: volume.container,
        type: volume.type,
        sharedGroup: volume.storageGroup,
        readOnly: volume.read_only,
        backup: volume.backup !== false,
        // A household folder mounts its place in the space's volume (`media/movies`), not the whole volume.
        ...(volume.storageGroup && volume.sourcePath ? { sourcePath: volume.sourcePath } : {}),
      };
      const existing = await findCustomVolume(name, locations);
      if (existing) {
        assertOwnedVolume(existing.volume, expected);
        if (!expected.sharedGroup && (existing.volume.config?.['user.youeye.backup'] !== 'false') !== expected.backup) {
          await setVolumeBackup({ ...expected, pool: existing.pool });
        }
        planned.push({ ...expected, pool: existing.pool, created: false });
        continue;
      }
      const pool = selectedPool(config, volume.type);
      if (volume.storageGroup) await assertSharedFolderNowhere(volume.storageGroup, locations);
      if (!locationIds.has(pool)) throw new Error('Selected storage location is unavailable');
      await createVolume(pool, {
        description: volume.storageGroup
          ? `YouEye shared ${volume.storageGroup} storage`
          : `YouEye ${manifest.metadata.name} ${volume.name} storage`,
        appId: volume.storageGroup ? '' : manifest.metadata.id,
        type: volume.type,
      }, expected);
      planned.push({ ...expected, pool, created: true });
    }
  }
  // Aliases: a subpath of a volume of the same container, or (sidecar `from: main`) a whole volume of main. The
  // attachment belongs to the container that mounts it; the volume stays the source's (attachmentOnly).
  for (const container of manifest.containers) {
    const runtimeName = runtimeNameOf(container.name);
    for (const volume of container.volumes.filter((candidate) => candidate.sourceVolume)) {
      const sourceRuntime = runtimeNameOf(volume.sourceContainer ?? container.name);
      const source = planned.find((candidate) => !candidate.attachmentOnly
        && candidate.containerName === sourceRuntime && candidate.logicalName === volume.sourceVolume);
      if (!source || source.sharedGroup || (!volume.sourcePath && sourceRuntime === runtimeName)) {
        throw new Error('App storage alias references an unknown volume');
      }
      planned.push({
        ...source,
        containerName: runtimeName,
        logicalName: volume.name,
        containerPath: volume.container,
        type: volume.type === 'cache' ? source.type : volume.type,
        readOnly: volume.read_only,
        sourcePath: volume.sourcePath,
        attachmentOnly: true,
        created: false,
      });
    }
  }
  return planned;
}

/**
 * This app's own volumes in every app storage location: kind `app` with `user.youeye.app_id` = `appId`, with the
 * ownership tags they carry. Shared volumes are never listed. For finishing a removal whose install record is gone
 * and for refusing a fresh install over an earlier installation's data.
 */
export async function findAppOwnedVolumes(appId: string): Promise<StorageVolumeMeta[]> {
  const found: StorageVolumeMeta[] = [];
  for (const location of await listStorageLocations()) {
    const response = await incusRequest<IncusCustomVolume[]>('GET',
      `/1.0/storage-pools/${encode(location.id)}/volumes/custom?recursion=1`);
    if (response.type === 'error' || !Array.isArray(response.metadata)) throw new Error('Could not list app storage');
    for (const volume of response.metadata) {
      const config = volume.config ?? {};
      if (volume.type !== 'custom' || config['user.youeye.kind'] !== 'app' || config['user.youeye.app_id'] !== appId) continue;
      const type = config['user.youeye.volume_type'];
      found.push({
        appId,
        pool: location.id,
        name: volume.name,
        installationId: config['user.youeye.installation_id'] || undefined,
        dataOwnerId: config['user.youeye.data_owner_id'] || undefined,
        logicalName: config['user.youeye.logical_name'] ?? '',
        type: type === 'config' || type === 'media' ? type : 'data',
        containerName: '',
        containerPath: '',
        readOnly: false,
        backup: config['user.youeye.backup'] !== 'false',
      });
    }
  }
  return found;
}

/** A shared folder as Incus has it: `ye-shared-<group>` with `user.youeye.kind=shared`. */
export interface SharedFolderVolume {
  group: string;
  pool: string;
  name: string;
  /** Instances that mount it (Incus `used_by`, instance names). */
  usedBy: string[];
  /** Space it takes on its storage location; null when Incus can't say. */
  sizeBytes: number | null;
  /** Its household access marker (HOUSEHOLD_ACCESS_KEY): '1', 'removed' or '' (none). */
  householdAccess: string;
  /** false: on a storage location that can't be read now (storage-places.ts); nothing more is known of it then. */
  available?: false;
}

function sharedFolderVolume(pool: string, volume: Pick<IncusCustomVolume, 'name' | 'config' | 'used_by'>): Omit<SharedFolderVolume, 'sizeBytes' | 'householdAccess'> | null {
  const config = volume.config ?? {};
  const group = config['user.youeye.storage_group'] ?? '';
  if (config['user.youeye.kind'] !== 'shared' || !SAFE_NAME.test(group) || volume.name !== `ye-shared-${group}`) return null;
  // Instances by name; anything else that names it (a profile, a snapshot) as Incus says it.
  const usedBy = (volume.used_by ?? []).map(entry => {
    const instance = entry.split('?')[0].match(/^\/1\.0\/instances\/([^/]+)$/);
    return instance ? decodeURIComponent(instance[1]) : entry;
  });
  return { group, pool, name: volume.name, usedBy };
}

async function volumeUsage(pool: string, name: string): Promise<number | null> {
  const response = await incusRequest<{ usage?: { used?: number } }>(
    'GET', `/1.0/storage-pools/${encode(pool)}/volumes/custom/${encode(name)}/state`);
  const used = response.type === 'error' ? undefined : response.metadata?.usage?.used;
  return typeof used === 'number' && Number.isFinite(used) ? used : null;
}

/**
 * The household access marker on a shared folder's volume: "1" once Spine's pass gave the household group (gid 1000)
 * access to every file in it, "removed" once its owner took that access off (`youeye shared-folders access <name>
 * --remove`). No marker: the pass is still to run. A shared folder restore imports the volume without it.
 */
export const HOUSEHOLD_ACCESS_KEY = 'user.youeye.household_access';

/**
 * A shared folder's household access marker ('' when none) and when Incus made its volume; null when it is not a
 * shared folder.
 */
export async function sharedFolderAccessMarker(pool: string, name: string): Promise<{ marker: string; created: string } | null> {
  assertName(pool, 'Storage location');
  const volume = await customVolume(pool, name);
  if (!volume || !sharedFolderVolume(pool, volume)) return null;
  const config = volume.config ?? {};
  return { marker: config[HOUSEHOLD_ACCESS_KEY] ?? '', created: volume.created_at ?? '' };
}

/**
 * Sets a shared folder's household access marker ('' takes it off), only while it still is `expected` (when given):
 * false when it was changed meanwhile (the owner took access off while a pass finished). Incus merges a PATCH into
 * the volume's config, so nothing else of it is written back, and '' unsets the key; a description left out is cleared.
 */
export async function setSharedFolderAccessMarker(
  pool: string, name: string, marker: '' | '1' | 'removed', expected?: string,
): Promise<boolean> {
  assertName(pool, 'Storage location');
  const current = await customVolume(pool, name);
  if (!current || !sharedFolderVolume(pool, current)) throw new Error(`${name} is not a YouEye shared folder`);
  const now = current.config?.[HOUSEHOLD_ACCESS_KEY] ?? '';
  if (now === marker) return true;
  if (expected !== undefined && now !== expected) return false;
  await complete(await incusRequest('PATCH', `/1.0/storage-pools/${encode(pool)}/volumes/custom/${encode(name)}`,
    { description: current.description ?? '', config: { [HOUSEHOLD_ACCESS_KEY]: marker } }));
  return true;
}

/** The custom volumes on the storage locations that can be read, asked now. */
async function sharedFolderPlaces() {
  const changes = storagePlacesChanges();
  const locations = await listStorageLocations();
  const volumes: Array<{ pool: string; volume: IncusCustomVolume }> = [];
  for (const { id: pool } of locations) {
    const response = await incusRequest<IncusCustomVolume[]>('GET', `/1.0/storage-pools/${encode(pool)}/volumes/custom?recursion=1`);
    if (response.type === 'error' || !Array.isArray(response.metadata)) throw new Error('Could not list shared folders');
    for (const volume of response.metadata) volumes.push({ pool, volume });
  }
  return { volumes, changes, readable: new Set(locations.map((location) => location.id)),
    complete: async () => (await unreachableAppStorage(locations)).length === 0 };
}

/**
 * Every shared folder of the box, with its size: those on the storage locations that can be read, and those recorded on
 * one that can't (`available: false`), so a folder on an unplugged drive never looks like one that is gone.
 * `sizes: false` leaves the sizes unread (null): measuring asks Incus and Spine, which can take a while on a busy disk.
 * `round`: a Drive pass's one list of the volumes (drive/homes.ts VolumeRound).
 */
export async function listSharedFolderVolumes({ sizes = true, round }: { sizes?: boolean; round?: VolumeRound } = {}): Promise<SharedFolderVolume[]> {
  const found: SharedFolderVolume[] = [];
  const { volumes, readable, complete, changes } = round
    ? await (await import('../drive/homes')).appStorageVolumes(round) : await sharedFolderPlaces();
  let snapshots: Promise<ReadonlyMap<string, number> | null> | undefined;
  for (const { pool, volume } of volumes) {
    const folder = sharedFolderVolume(pool, volume);
    if (folder && !sizes) {
      found.push({ ...folder, sizeBytes: null, householdAccess: volume.config?.[HOUSEHOLD_ACCESS_KEY] ?? '' });
    } else if (folder) {
      // On ZFS Incus counts the volume's snapshots in (Drive's older versions, which are not copied with the folder).
      snapshots ??= import('../drive/versions').then((versions) => versions.snapshotBytes()).catch(() => null);
      const used = await volumeUsage(pool, volume.name);
      const older = volume.config?.['zfs.use_refquota'] === 'true' ? 0 : (await snapshots)?.get(`${pool}/${volume.name}`) ?? 0;
      found.push({ ...folder, sizeBytes: used === null ? null : Math.max(0, used - older),
        householdAccess: volume.config?.[HOUSEHOLD_ACCESS_KEY] ?? '' });
    }
  }
  const spaces: Record<string, SpacePlace[]> = {};
  for (const folder of found) (spaces[folder.group] ??= []).push({ volume: folder.name, pool: folder.pool });
  const places = await noteFoundPlaces({ spaces }, { readable, changes, complete });
  for (const [group, place] of Object.entries(awayPlaces(places?.spaces ?? {}, new Set(Object.keys(spaces)), readable))) {
    found.push({ group, pool: place.pool, name: place.volume, usedBy: [], sizeBytes: null, householdAccess: '', available: false });
  }
  return found.sort((a, b) => a.group.localeCompare(b.group) || a.pool.localeCompare(b.pool));
}

/**
 * Deletes one shared folder and reads that it is gone. The caller holds the app inventory and has checked that no
 * app, kept data or install counts it (`deleteUnusedSharedFolder`); this re-checks what Incus itself says.
 */
export async function deleteSharedFolderVolume(pool: string, group: string): Promise<void> {
  assertName(pool, 'Storage location');
  const name = sharedVolumeName(group);
  const current = await customVolume(pool, name);
  if (!current) throw new Error(`Shared folder ${group} was not found`);
  const folder = sharedFolderVolume(pool, current);
  if (!folder || folder.group !== group) throw new Error(`${name} is not a YouEye shared folder`);
  if (folder.usedBy.length) throw new Error(`Shared folder ${group} is still mounted by ${folder.usedBy.join(', ')}`);
  // Drive's older versions of it, mounted for Drive, keep it from being deleted (a mounted snapshot is busy).
  await (await import('@/lib/drive/versions')).releaseDriveVersions(pool, name);
  await complete(await incusRequest('DELETE', `/1.0/storage-pools/${encode(pool)}/volumes/custom/${encode(name)}`));
  if (await customVolume(pool, name)) throw new Error(`Shared folder ${group} remained after deletion`);
  await forgetSpacePlace(group, pool);
}

export async function deleteAppStorage(
  volumes: StorageVolumeMeta[],
  options: { onlyCreated?: Set<string>; keep?: () => Promise<boolean> } = {},
): Promise<void> {
  const appIds = [...new Set(volumes.map(volume => volume.appId))].sort();
  const admit = (index: number): Promise<void> => {
    if (index === appIds.length) return deleteAppStorageLocked(volumes, options);
    const appId = appIds[index];
    return withAppLifecycle(appId, () => admit(index + 1), {
      resources: volumes.filter(volume => volume.appId === appId).map(volume => ({
        kind: 'volume', scope: volume.pool, name: volume.name, ownerAppId: appId, mutable: true,
      })),
    });
  };
  return admit(0);
}

async function deleteAppStorageLocked(
  volumes: StorageVolumeMeta[],
  options: { onlyCreated?: Set<string>; keep?: () => Promise<boolean> },
): Promise<void> {
  // A shared folder belongs to the household, not to the app: removing an app (the last one on it included), a
  // restore's removal or an install rollback never deletes it. Deleting an unused one is an explicit choice
  // (`deleteUnusedSharedFolder`).
  const unique = new Map(volumes.filter(v => !v.attachmentOnly && !v.sharedGroup)
    .map((volume) => [`${volume.pool}/${volume.name}`, volume]));
  for (const [key, volume] of unique) {
    if (options.onlyCreated && !options.onlyCreated.has(key)) continue;
    if (await options.keep?.()) return;
    const current = await customVolume(volume.pool, volume.name);
    if (!current) continue;
    if (!volume.dataOwnerId || !volume.installationId) {
      throw new Error('Storage cleanup requires resolved installation and data ownership');
    }
    assertOwnedVolume(current, volume);
    if ((current.used_by?.length ?? 0) > 0) throw new Error('App storage is still attached to a container');
    if (await options.keep?.()) return;
    await complete(await incusRequest(
      'DELETE',
      `/1.0/storage-pools/${encode(volume.pool)}/volumes/custom/${encode(volume.name)}`,
    ));
    if (await customVolume(volume.pool, volume.name)) throw new Error('App storage remained after deletion');
  }
}

/** Check all ownership before uninstall starts changing containers or databases. */
export async function verifyAppStorageOwnership(volumes: StorageVolumeMeta[]): Promise<void> {
  for (const volume of volumes.filter(v => !v.attachmentOnly)) {
    if (!volume.dataOwnerId || (volume.sharedGroup ? !volume.shareId : !volume.installationId)) {
      throw new Error('Storage cleanup requires resolved installation and data ownership');
    }
    const current = await customVolume(volume.pool, volume.name);
    if (current) assertOwnedVolume(current, volume);
  }
}

/** Cleanup of an install that never finished: each app volume that exists carries this installation's id. */
export async function verifyUnfinishedInstallStorage(volumes: StorageVolumeMeta[], installationId: string): Promise<void> {
  for (const volume of volumes.filter(v => !v.attachmentOnly && !v.sharedGroup)) {
    if (volume.installationId && volume.installationId !== installationId) {
      throw new Error('Storage cleanup requires the matching installation identity');
    }
    const current = await customVolume(volume.pool, volume.name);
    if (current) assertOwnedVolume(current, { ...volume, installationId, dataOwnerId: undefined });
  }
}

export async function verifyAppStorageRemoval(volumes: StorageVolumeMeta[]): Promise<boolean> {
  // A shared folder stays by design (see deleteAppStorageLocked), so it never makes a removal read as unfinished.
  const unique = new Map(
    volumes
      .filter((volume) => !volume.attachmentOnly && !volume.sharedGroup)
      .map((volume) => [`${volume.pool}/${volume.name}`, volume]),
  );
  for (const volume of unique.values()) {
    const current = await customVolume(volume.pool, volume.name);
    if (!current) continue;
    assertOwnedVolume(current, volume);
    return false;
  }
  return true;
}

export async function deleteCreatedRecoveryStorage(
  appId: string,
  refs: Array<{ pool: string; name: string }>,
): Promise<void> {
  return withAppLifecycle(appId, () => deleteCreatedRecoveryStorageLocked(appId, refs), {
    resources: refs.map(ref => ({
      kind: 'volume', scope: ref.pool, name: ref.name, ownerAppId: appId, mutable: true,
    })),
  });
}

async function deleteCreatedRecoveryStorageLocked(
  appId: string,
  refs: Array<{ pool: string; name: string }>,
): Promise<void> {
  assertName(appId, 'App ID');
  for (const ref of refs) {
    assertName(ref.pool, 'Storage pool');
    assertName(ref.name, 'Storage volume');
    const current = await customVolume(ref.pool, ref.name);
    if (!current) continue;
    const config = current.config ?? {};
    const kind = config['user.youeye.kind'];
    if ((kind === 'app' && config['user.youeye.app_id'] !== appId)
      || (kind !== 'app' && kind !== 'shared')) {
      throw new Error('Recovery storage is not owned by this YouEye app');
    }
    if ((current.used_by?.length ?? 0) > 0) throw new Error('Recovery storage is still attached to an instance');
    await complete(await incusRequest(
      'DELETE',
      `/1.0/storage-pools/${encode(ref.pool)}/volumes/custom/${encode(ref.name)}`,
    ));
  }
}

export function volumesForContainer(
  volumes: StorageVolumeMeta[],
  containerName: string,
): StorageVolumeMeta[] {
  return volumes.filter((volume) => volume.containerName === containerName);
}

/**
 * One round of checks over many apps: each storage location is asked once for all of them, and its volumes come from
 * one list of names. A location asked longer than STORAGE_ROUND_FRESH_MS ago is asked again, so a drive unplugged
 * during a long round is noticed in it.
 */
export type StorageRound = Map<string, { at: number; look: Promise<{ available: boolean; volumes: Set<string> | null }> }>;
export const STORAGE_ROUND_FRESH_MS = 5_000;

async function poolReachable(name: string): Promise<boolean> {
  const pool = await incusRequest<IncusPool>('GET', `/1.0/storage-pools/${encode(name)}`);
  if (pool.type === 'error' || pool.metadata?.status !== 'Created') return false;
  // Incus keeps saying Created when a drive is unplugged: reading its space proves it is there.
  const resources = await incusRequest<IncusPoolResources>('GET', `/1.0/storage-pools/${encode(name)}/resources`);
  return resources.type !== 'error';
}

/** The names of a pool's custom volumes (the plain list: Incus works out nothing per volume); null when unreadable. */
async function customVolumeNames(pool: string): Promise<Set<string> | null> {
  const listed = await incusRequest<string[]>('GET', `/1.0/storage-pools/${encode(pool)}/volumes/custom`);
  if (listed.type === 'error' || !Array.isArray(listed.metadata)) return null;
  return new Set(listed.metadata.map((url) => decodeURIComponent(url.split('?')[0].split('/').pop() ?? '')));
}

async function lookAtPool(name: string, round: StorageRound): Promise<{ available: boolean; volumes: Set<string> | null }> {
  const now = Date.now();
  const seen = round.get(name);
  if (seen && now - seen.at >= 0 && now - seen.at <= STORAGE_ROUND_FRESH_MS) return seen.look;
  const look = (async () => {
    const available = await poolReachable(name);
    return { available, volumes: available ? await customVolumeNames(name) : null };
  })();
  round.set(name, { at: now, look });
  return look;
}

/**
 * Verify that every durable volume recorded for an app is still reachable.
 * This is intentionally read-only: an unplugged drive must never cause YouEye
 * to recreate an empty replacement volume on another pool.
 * `round`: the checks of many apps share what they read (StorageRound). A volume its list does not show is read on
 * its own before it counts as missing.
 */
export async function inspectAppStorage(volumes: StorageVolumeMeta[] = [], verifyOwner = false,
  round?: StorageRound): Promise<AppStorageStatus> {
  const durable = new Map(
    volumes
      .filter((volume) => !volume.attachmentOnly)
      .map((volume) => [`${volume.pool}/${volume.name}`, volume]),
  );
  const unavailable: AppStorageStatus['unavailable'] = [];
  const poolState = new Map<string, boolean>();

  for (const volume of durable.values()) {
    let poolAvailable = poolState.get(volume.pool);
    if (poolAvailable === undefined) {
      poolAvailable = round ? (await lookAtPool(volume.pool, round)).available : await poolReachable(volume.pool);
      poolState.set(volume.pool, poolAvailable);
    }
    if (!poolAvailable) {
      unavailable.push({ pool: volume.pool, volume: volume.name, reason: 'pool-disconnected' });
      continue;
    }
    if (round && !verifyOwner && (await lookAtPool(volume.pool, round)).volumes?.has(volume.name)) continue;
    const current = await customVolume(volume.pool, volume.name);
    if (current && verifyOwner) assertOwnedVolume(current, volume);
    if (!current) {
      // A pool can disappear between the initial probe and a volume's 404.
      if (verifyOwner && (await incusRequest('GET', `/1.0/storage-pools/${encode(volume.pool)}/resources`)).type === 'error') {
        throw new Error('App storage disconnected during verification');
      }
      unavailable.push({ pool: volume.pool, volume: volume.name, reason: 'volume-missing' });
    }
  }

  if (unavailable.length === 0) {
    return { available: true, detail: 'App storage is connected', unavailable };
  }
  const first = unavailable[0];
  const reason = first.reason === 'pool-disconnected'
    ? `storage location ${first.pool} is disconnected`
    : `storage volume ${first.volume} is missing from ${first.pool}`;
  return {
    available: false,
    detail: `App storage unavailable: ${reason}`,
    unavailable,
  };
}

/** Only the backup mark changes. A volume absent from an old manifest defaults to inclusion. */
export function changedBackupPolicies(volumes: StorageVolumeMeta[], manifest: AppManifest): StorageVolumeMeta[] {
  const changes: StorageVolumeMeta[] = [];
  for (const spec of manifest.containers) {
    const runtime = manifest.containers.length === 1 ? `app-${manifest.metadata.id}` : `app-${manifest.metadata.id}-${spec.name}`;
    for (const folder of spec.volumes) {
      if (folder.storageGroup || folder.sourceVolume || folder.type === 'cache') continue;
      const volume = volumes.find(v => v.containerName === runtime && v.logicalName === folder.name && !v.attachmentOnly);
      if (volume && (volume.backup !== false) !== (folder.backup !== false)) {
        changes.push({ ...volume, backup: folder.backup !== false });
      }
    }
  }
  return changes;
}

export async function setVolumeBackup(volume: StorageVolumeMeta) {
  const current = await customVolume(volume.pool, volume.name);
  if (!current || volume.sharedGroup || volume.attachmentOnly) throw new Error('App volume is unavailable');
  assertOwnedVolume(current, volume);
  const mark = String(volume.backup !== false);
  if (current.config?.['user.youeye.backup'] === mark) return;
  await complete(await incusRequest('PUT',
    `/1.0/storage-pools/${encode(volume.pool)}/volumes/custom/${encode(volume.name)}`, {
      description: current.description ?? '', config: { ...current.config, 'user.youeye.backup': mark },
    }));
  const updated = await customVolume(volume.pool, volume.name);
  if (!updated || updated.config?.['user.youeye.backup'] !== mark) throw new Error('Volume backup setting did not persist');
  assertOwnedVolume(updated, volume);
}

/** Restore of an uninstalled app has no installer to recreate its omitted folders. */
export async function createEmptyAppVolume(volume: StorageVolumeMeta) {
  if (volume.backup !== false || volume.sharedGroup || volume.attachmentOnly) throw new Error('Expected an omitted app folder');
  await createVolume(volume.pool, { description: `YouEye ${volume.appId} storage`, appId: volume.appId, type: volume.type }, volume);
}
