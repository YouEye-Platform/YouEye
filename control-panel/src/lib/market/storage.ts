import { incusRequest } from '../incus/server';
import type { AppManifest, InstallConfig, StorageVolumeMeta } from './types';
import { withAppLifecycle } from './update-admission';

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

async function waitForOperation(operation: string, seconds = 60): Promise<void> {
  const result = await incusRequest<Record<string, unknown>>(
    'GET',
    `${operation}/wait?timeout=${seconds}`,
    undefined,
    { timeout: (seconds + 10) * 1000 },
  );
  const metadata = result.metadata as Record<string, unknown> | undefined;
  if (result.type === 'error' || metadata?.status === 'Failure') {
    throw new Error('Incus storage operation failed');
  }
}

async function complete(result: Awaited<ReturnType<typeof incusRequest>>): Promise<void> {
  if (result.type === 'error') throw new Error('Incus storage operation failed');
  if (result.type === 'async' && result.operation) await waitForOperation(result.operation);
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
  if (response.type === 'error') throw new Error('Could not inspect app storage');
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

function selectedPool(config: InstallConfig, type: StorageVolumeMeta['type']): string {
  return config.storage?.placements?.[type] || config.storage?.pool || DEFAULT_POOL;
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
        backup: true,
      };
      const existing = await findCustomVolume(name, locations);
      if (existing) {
        assertOwnedVolume(existing.volume, expected);
        planned.push({ ...expected, pool: existing.pool, created: false });
        continue;
      }
      const pool = selectedPool(config, volume.type);
      if (!locationIds.has(pool)) throw new Error('Selected storage location is unavailable');
      const create = await incusRequest(
        'POST',
        `/1.0/storage-pools/${encode(pool)}/volumes/custom`,
        {
          name,
          type: 'custom',
          content_type: 'filesystem',
          description: volume.storageGroup
            ? `YouEye shared ${volume.storageGroup} storage`
            : `YouEye ${manifest.metadata.name} ${volume.name} storage`,
          config: {
            'initial.mode': '0777',
            'security.shifted': 'true',
            'user.youeye.kind': volume.storageGroup ? 'shared' : 'app',
            'user.youeye.app_id': volume.storageGroup ? '' : manifest.metadata.id,
            'user.youeye.logical_name': volume.name,
            'user.youeye.volume_type': volume.type,
            'user.youeye.storage_group': volume.storageGroup ?? '',
            'user.youeye.backup': 'true',
            ...(expected.installationId ? { 'user.youeye.installation_id': expected.installationId } : {}),
            ...(expected.dataOwnerId ? { 'user.youeye.data_owner_id': expected.dataOwnerId } : {}),
          },
        },
      );
      await complete(create);
      const readBack = await customVolume(pool, name);
      if (!readBack) throw new Error('Created app storage did not read back');
      assertOwnedVolume(readBack, expected);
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
        backup: true,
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
}

function sharedFolderVolume(pool: string, volume: IncusCustomVolume): Omit<SharedFolderVolume, 'sizeBytes'> | null {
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

/** Every shared folder on the box's reachable storage locations, with its size. */
export async function listSharedFolderVolumes(): Promise<SharedFolderVolume[]> {
  const found: SharedFolderVolume[] = [];
  for (const location of await listStorageLocations()) {
    const response = await incusRequest<IncusCustomVolume[]>(
      'GET', `/1.0/storage-pools/${encode(location.id)}/volumes/custom?recursion=1`);
    if (response.type === 'error' || !Array.isArray(response.metadata)) throw new Error('Could not list shared folders');
    for (const volume of response.metadata) {
      const folder = sharedFolderVolume(location.id, volume);
      if (folder) found.push({ ...folder, sizeBytes: await volumeUsage(location.id, volume.name) });
    }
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
  await complete(await incusRequest('DELETE', `/1.0/storage-pools/${encode(pool)}/volumes/custom/${encode(name)}`));
  if (await customVolume(pool, name)) throw new Error(`Shared folder ${group} remained after deletion`);
}

export async function deleteAppStorage(
  volumes: StorageVolumeMeta[],
  options: { onlyCreated?: Set<string> } = {},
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
  options: { onlyCreated?: Set<string> },
): Promise<void> {
  // A shared folder belongs to the household, not to the app: removing an app (the last one on it included), a
  // restore's removal or an install rollback never deletes it. Deleting an unused one is an explicit choice
  // (`deleteUnusedSharedFolder`).
  const unique = new Map(volumes.filter(v => !v.attachmentOnly && !v.sharedGroup)
    .map((volume) => [`${volume.pool}/${volume.name}`, volume]));
  for (const [key, volume] of unique) {
    if (options.onlyCreated && !options.onlyCreated.has(key)) continue;
    const current = await customVolume(volume.pool, volume.name);
    if (!current) continue;
    if (!volume.dataOwnerId || !volume.installationId) {
      throw new Error('Storage cleanup requires resolved installation and data ownership');
    }
    assertOwnedVolume(current, volume);
    if ((current.used_by?.length ?? 0) > 0) throw new Error('App storage is still attached to a container');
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
 * Verify that every durable volume recorded for an app is still reachable.
 * This is intentionally read-only: an unplugged drive must never cause YouEye
 * to recreate an empty replacement volume on another pool.
 */
export async function inspectAppStorage(volumes: StorageVolumeMeta[] = []): Promise<AppStorageStatus> {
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
      const pool = await incusRequest<IncusPool>('GET', `/1.0/storage-pools/${encode(volume.pool)}`);
      poolAvailable = pool.type !== 'error' && pool.metadata?.status === 'Created';
      if (poolAvailable) {
        const resources = await incusRequest<IncusPoolResources>(
          'GET',
          `/1.0/storage-pools/${encode(volume.pool)}/resources`,
        );
        poolAvailable = resources.type !== 'error';
      }
      poolState.set(volume.pool, poolAvailable);
    }
    if (!poolAvailable) {
      unavailable.push({ pool: volume.pool, volume: volume.name, reason: 'pool-disconnected' });
      continue;
    }
    if (!await customVolume(volume.pool, volume.name)) {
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
