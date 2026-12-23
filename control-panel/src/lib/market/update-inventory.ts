import type { AppManifest, InstallMetadata, StorageVolumeMeta } from './types';
import { unprotectedConfigPath } from './app-format/oci';
import { updateResourceKey, type UpdateResource } from './update-journal';

/**
 * Provider observations are inputs, never inferred from a manifest declaration.
 * The caller must read them under lifecycle exclusion and revalidate before effects.
 */
export interface UpdateInventoryObservations {
  containers: Array<{
    name: string;
    ownerAppId: string;
    state: 'Running' | 'Stopped';
    rootPool: string;
    oldRuntimeAvailable: boolean;
    restoreSupported: boolean;
    /** Actual expanded disk attachments, excluding root. */
    volumes: Array<{ pool: string; name: string; readOnly: boolean; containerPath?: string; sourcePath?: string }>;
  }>;
  volumes: Array<{
    pool: string;
    name: string;
    ownerAppId?: string;
    sharedGroup?: string;
    contentType: string;
    snapshotSupported: boolean;
    /** Exact Incus used_by identities. Unknown/non-instance users fail closed. */
    users: string[];
  }>;
  databases: Array<{
    engine: string;
    name: string;
    ownerAppId: string;
    ownerRole: string;
    writers: string[];
    logicalRestoreSupported: boolean;
  }>;
  pools: Array<{ name: string; availableBytes: number; checkpointBytes: number; cleanupReserveBytes: number }>;
}

export interface AppUpdateInventory {
  resources: UpdateResource[];
  originalRunning: Record<string, boolean>;
  /** The app's own volumes. Shared folders are listed in sharedFolders instead: they are never rolled back. */
  volumes: Array<{ pool: string; name: string; readOnly: boolean }>;
  /** Shared-folder groups the app mounts (e.g. `media`): left out of checkpoints, restore, reservations and budget. */
  sharedFolders: string[];
  /** Databases in the shared platform PostgreSQL (logical checkpoint). An app's own database is its volumes. */
  databases: Array<{ engine: string; name: string; ownerRole: string; mode: 'shared' }>;
  /**
   * Shared folders the new release mounts in a container that did not mount them (`shared:` added on main or a
   * sidecar): the update attaches them (journaled, undone with the container) and records them when it publishes.
   */
  addedSharedFolders: AddedSharedFolder[];
  /**
   * Household folders (docs/market.md "Household folders") the release mounts or no longer mounts, per container: a
   * path folder added or dropped (or mounted another way: another path, read-only or not), and a whole mount of a space
   * replaced by path folders of that space inside it. Whether the admin allows it first is the updater's (step
   * `folders-widened`); here only what changes.
   */
  householdMounts: HouseholdMountChange[];
}

/** One container's household mounts that an update adds and drops. */
export interface HouseholdMountChange {
  /** The manifest's container name. */
  container: string;
  add: Array<{ kind: string; part?: string; logicalName: string; group: string; sourcePath: string; containerPath: string; readOnly: boolean }>;
  /** A mount the release no longer has: a path folder (with its place) or a whole space (no `sourcePath`). */
  drop: Array<{ group: string; sourcePath?: string; containerPath: string }>;
}

/** A shared folder an update adds to one container. */
export interface AddedSharedFolder {
  /** The manifest's container name (`main`, a sidecar's). */
  container: string;
  group: string;
  containerPath: string;
}

export class AppUpdatePreflightError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'AppUpdatePreflightError';
  }
}

function reject(code: string, message: string): never {
  throw new AppUpdatePreflightError(code, message);
}

function resolved(value: string | undefined, appId: string): string {
  const result = (value ?? '').replaceAll('${app.id}', appId).replaceAll('${app.name}', appId);
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(result)) {
    reject('unknown-resource-identity', 'Update resource identity is missing or unresolved.');
  }
  return result;
}

/** One path is the other, or inside it (`/data` and `/data/media`). */
function pathsOverlap(a: string, b: string): boolean {
  const clean = (path: string) => path.replace(/\/+$/, '') || '/';
  const [x, y] = [clean(a), clean(b)];
  return x === y || x.startsWith(`${y === '/' ? '' : y}/`) || y.startsWith(`${x === '/' ? '' : x}/`);
}

type ManifestVolume = AppManifest['containers'][number]['volumes'][number];

/** A household path folder's mount (resolved: its space's volume at its place). */
function isHouseholdMount(volume: ManifestVolume): boolean {
  return Boolean(volume.householdFolder && volume.storageGroup && volume.sourcePath);
}

/** The whole mounts of `old` that `target` replaces with path folders of the same space inside the old mount's path. */
function replacedWholeMounts(old: AppManifest['containers'][number], target: AppManifest['containers'][number]): ManifestVolume[] {
  const inside = (path: string, base: string) => {
    const clean = (value: string) => value.replace(/\/+$/, '') || '/';
    return clean(path).startsWith(`${clean(base) === '/' ? '' : clean(base)}/`);
  };
  return old.volumes.filter((volume) => volume.storageGroup && !volume.householdFolder && !volume.sourceVolume && !volume.sourcePath
    && !target.volumes.some((other) => other.storageGroup === volume.storageGroup && !other.householdFolder && other.container === volume.container)
    && target.volumes.some((other) => isHouseholdMount(other) && other.storageGroup === volume.storageGroup && inside(other.container, volume.container)));
}

/**
 * The household mounts an update changes, per container (planAppUpdateInventory checked the rest of the storage).
 * A path folder's place never changes (the box's record keeps it): one at another place is refused.
 */
export function householdMountChanges(oldManifest: AppManifest, targetManifest: AppManifest): HouseholdMountChange[] {
  const changes: HouseholdMountChange[] = [];
  const key = (volume: ManifestVolume) => `${volume.householdFolder}\u0000${volume.householdPart ?? ''}`;
  for (const target of [...targetManifest.containers].sort((a, b) => a.name.localeCompare(b.name))) {
    const old = oldManifest.containers.find((container) => container.name === target.name);
    if (!old) continue;
    const before = new Map(old.volumes.filter(isHouseholdMount).map((volume) => [key(volume), volume]));
    const after = new Map(target.volumes.filter(isHouseholdMount).map((volume) => [key(volume), volume]));
    const change: HouseholdMountChange = { container: target.name, add: [], drop: [] };
    for (const [id, volume] of after) {
      const was = before.get(id);
      if (was && (was.storageGroup !== volume.storageGroup || was.sourcePath !== volume.sourcePath)) {
        reject('unsupported-storage-topology-change', `This update moves the folder ${volume.householdFolder} to another place; a folder's place never changes.`);
      }
      if (was && was.container === volume.container && was.read_only === volume.read_only) continue;
      if (was) change.drop.push({ group: was.storageGroup!, sourcePath: was.sourcePath, containerPath: was.container });
      change.add.push({ kind: volume.householdFolder!, ...(volume.householdPart ? { part: volume.householdPart } : {}), logicalName: volume.name,
        group: volume.storageGroup!, sourcePath: volume.sourcePath!, containerPath: volume.container, readOnly: volume.read_only });
    }
    for (const [id, volume] of before) {
      if (!after.has(id)) change.drop.push({ group: volume.storageGroup!, sourcePath: volume.sourcePath, containerPath: volume.container });
    }
    for (const volume of replacedWholeMounts(old, target)) change.drop.push({ group: volume.storageGroup!, containerPath: volume.container });
    if (change.add.length || change.drop.length) changes.push(change);
  }
  return changes;
}

/**
 * The storage an update may change: none, except shared folders a container did not mount before (an app that starts
 * using the household's media folder). Every other volume of every container stays exactly as it was (app-owned
 * data, aliases, caches and shared folders already mounted): a change, a removal or a moved shared folder is refused.
 * An added folder's path must not be, contain or lie inside another mount of its container.
 */
export function addedSharedFolders(oldManifest: AppManifest, targetManifest: AppManifest): AddedSharedFolder[] {
  const changed: () => never = () => reject('unsupported-storage-topology-change',
    'This update changes storage attachments. Only adding a shared folder is allowed; anything else needs a compatible scoped recovery declaration.');
  const added: AddedSharedFolder[] = [];
  for (const target of [...targetManifest.containers].sort((a, b) => a.name.localeCompare(b.name))) {
    const old = oldManifest.containers.find(c => c.name === target.name);
    if (!old) changed();
    // Household path folders (and a whole mount the release replaces with them) are householdMountChanges' to check.
    const replaced = new Set(replacedWholeMounts(old, target));
    const oldVolumes = old.volumes.filter(v => !isHouseholdMount(v) && !replaced.has(v));
    const targetVolumes = target.volumes.filter(v => !isHouseholdMount(v));
    const oldGroups = new Set(oldVolumes.map(v => v.storageGroup).filter(Boolean));
    const isAdded = (volume: AppManifest['containers'][number]['volumes'][number]) =>
      !!volume.storageGroup && !volume.sourceVolume && !oldGroups.has(volume.storageGroup);
    // A backup policy change does not change the mount, kind or ownership.
    const topology = (v: typeof old.volumes[number]) => ({ ...v, backup: undefined });
    if (JSON.stringify(targetVolumes.filter(v => !isAdded(v)).map(topology)) !== JSON.stringify(oldVolumes.map(topology))) {
      // A group named like one of the container's own folders renames that folder (the compiler names shared folders
      // first): say so, rather than only that the storage changed.
      const named = target.volumes.filter(isAdded).find(v => old.volumes.some(o => !o.storageGroup && o.name === v.storageGroup));
      if (named) {
        reject('unsupported-storage-topology-change', `This update adds the shared folder ${named.storageGroup} to ${target.name}, `
          + `which keeps a folder of its own named ${named.storageGroup}; a release cannot add a shared folder named like one of `
          + 'the app\'s own folders.');
      }
      changed();
    }
    for (const volume of targetVolumes.filter(isAdded)) {
      // Exactly what `shared:` compiles to: a writable media volume named after its group.
      if (volume.name !== volume.storageGroup || volume.type !== 'media' || volume.read_only || volume.sourcePath
        || volume.sourceContainer) changed();
      const clash = target.volumes.find(other => other !== volume && pathsOverlap(other.container, volume.container));
      if (clash) {
        reject('shared-folder-path-in-use', `This update mounts the shared folder ${volume.storageGroup} at ${volume.container} `
          + `in ${target.name}, where it already mounts ${clash.container}.`);
      }
      added.push({ container: target.name, group: volume.storageGroup!, containerPath: volume.container });
    }
  }
  return added;
}

function volumeIdentity(volume: Pick<StorageVolumeMeta, 'pool' | 'name'>): string {
  return JSON.stringify([volume.pool, volume.name]);
}

function databaseDeclaration(manifest: AppManifest, metadata: InstallMetadata) {
  const appId = metadata.appId;
  const mode = manifest.database?.mode ?? 'none';
  if (mode === 'none') return undefined;
  if (mode === 'shared') {
    return {
      mode, engine: 'youeye-postgres',
      name: resolved(manifest.database?.name, appId),
      ownerRole: resolved(manifest.database?.user, appId),
    } as const;
  }
  // An app's own database: its engine is one of the app's containers, its files are the engine's volumes.
  const engine = metadata.containers.find(c => c.role === 'database' && c.name === manifest.database?.container);
  if (!engine) reject('foreign-database-engine', 'The database engine is not an app-owned database container.');
  return { mode, engine: engine.containerName, name: manifest.database?.name, ownerRole: manifest.database?.user } as const;
}

/**
 * All mutable resources must belong to this app, with every observed writer in its container closure. Shared folders
 * (`shared:` groups, e.g. the media library) are never rolled back, like YunoHost's big data, Cloudron volumes or Home
 * Assistant's /share: they are not checkpointed, restored, reserved or budgeted, and their definition must not change.
 * An update may add one (`addedSharedFolders`): nothing of it is checkpointed either; its mount goes with the container.
 */
export function planAppUpdateInventory(
  metadata: InstallMetadata,
  oldManifest: AppManifest,
  targetManifest: AppManifest,
  observed: UpdateInventoryObservations,
): AppUpdateInventory {
  const appId = metadata.appId;
  if (oldManifest.metadata.id !== appId || targetManifest.metadata.id !== appId) {
    reject('manifest-app-mismatch', 'Installed and target manifests must identify the same app.');
  }
  if (metadata.lifecycleState === 'installing') {
    reject('install-incomplete', 'Finish or recover the current installation before updating.');
  }
  const expectedNames = new Set(metadata.containers.map(c => c.containerName));
  if (expectedNames.size !== metadata.containers.length || expectedNames.size === 0) {
    reject('unknown-container-identity', 'Installed container identities are incomplete or duplicated.');
  }
  // The one type change an update makes: a native app's system container (`source:`) becomes the same app's OCI
  // container (`platform: native` with `image:`) under the same name, with the same storage (checked below). The
  // rollback puts the runtime copy of the system container back, as for any update. Never the other way round: the
  // system container path updates a package inside the container the app already has.
  const nativeToImage = oldManifest.integration === 'native' && targetManifest.integration === 'native';
  const sameRuntime = (manifest: AppManifest, c: AppManifest['containers'][number], m: InstallMetadata['containers'][number]) =>
    m.type === c.type || (nativeToImage && manifest === targetManifest && m.type === 'lxd' && c.type === 'oci');
  for (const manifest of [oldManifest, targetManifest]) {
    if (manifest.containers.length !== metadata.containers.length
      || manifest.containers.some(c => !metadata.containers.some(
        m => m.name === c.name && sameRuntime(manifest, c, m),
      ))) {
      reject('unsupported-runtime-topology-change',
        'This update changes the app container topology. A compatible recovery declaration is required.');
    }
  }
  // Containers are matched by name; their deploy order is not storage topology. Only shared folders may be added.
  const added = addedSharedFolders(oldManifest, targetManifest);
  const householdMounts = householdMountChanges(oldManifest, targetManifest);
  const resources: UpdateResource[] = [
    { kind: 'app', scope: 'market', name: appId, ownerAppId: appId, mutable: false },
    // One scoped checkpoint contains install/provenance/manifest/route references
    // and current security revision references, never global accounts or policy.
    { kind: 'metadata', scope: 'market', name: appId, ownerAppId: appId, mutable: true },
  ];
  const originalRunning: Record<string, boolean> = {};
  const actualContainers = new Map(observed.containers.map(c => [c.name, c]));
  if (actualContainers.size !== observed.containers.length) {
    reject('ambiguous-container-identity', 'Container observations contain duplicate identities.');
  }
  for (const name of [...expectedNames].sort()) {
    const actual = actualContainers.get(name);
    if (!actual || actual.ownerAppId !== appId) {
      reject('foreign-or-missing-container', 'An update container is missing or its ownership cannot be proven.');
    }
    if (!['Running', 'Stopped'].includes(actual.state)) {
      reject('unknown-container-state', 'An update container has an unsupported runtime state.');
    }
    if (!actual.oldRuntimeAvailable || !actual.restoreSupported) {
      reject('old-runtime-unavailable', 'The installed runtime cannot be restored. No update hooks were run.');
    }
    originalRunning[name] = actual.state === 'Running';
    resources.push({ kind: 'container', scope: 'incus', name, ownerAppId: appId, mutable: true });
  }

  const declaredVolumes = metadata.storageVolumes ?? [];
  for (const container of oldManifest.containers) {
    const runtime = metadata.containers.find(c => c.name === container.name)!;
    for (const volume of container.volumes) {
      if (volume.type === 'cache' && !volume.sourceVolume) continue;
      const declarations = declaredVolumes.filter(v => v.containerName === runtime.containerName
        && v.logicalName === volume.name);
      const sourceContainer = volume.sourceContainer
        ? oldManifest.containers.find(c => c.name === volume.sourceContainer) : container;
      const sharedGroup = volume.storageGroup ?? (volume.sourceVolume
        ? sourceContainer?.volumes.find(v => v.name === volume.sourceVolume)?.storageGroup : undefined);
      if (declarations.length !== 1
        || declarations[0].containerPath !== volume.container
        || declarations[0].readOnly !== volume.read_only
        || declarations[0].sharedGroup !== sharedGroup
        || declarations[0].sourcePath !== volume.sourcePath) {
        reject('missing-declared-storage', 'Frozen manifest storage does not match the recorded install attachments.');
      }
    }
  }
  const volumes = new Map<string, { pool: string; name: string; readOnly: boolean }>();
  for (const declared of declaredVolumes) {
    if (declared.appId !== appId || !expectedNames.has(declared.containerName)) {
      reject('foreign-volume-declaration', 'A recorded storage attachment belongs to another app or container.');
    }
    const key = volumeIdentity(declared);
    const existing = volumes.get(key);
    volumes.set(key, { pool: declared.pool, name: declared.name,
      readOnly: declared.readOnly && (existing?.readOnly ?? true) });
  }
  // Do not discard subpath aliases: a read-only base with a writable alias is
  // mutable, and the complete backing volume needs one recovery point.
  for (const name of expectedNames) {
    for (const attachment of actualContainers.get(name)!.volumes) {
      const declarations = declaredVolumes.filter(v => v.containerName === name
        && volumeIdentity(v) === volumeIdentity(attachment));
      if (declarations.length === 0
        || (attachment.containerPath !== undefined
          ? !declarations.some(v => v.containerPath === attachment.containerPath
            && v.sourcePath === attachment.sourcePath && v.readOnly === attachment.readOnly)
          : attachment.readOnly !== declarations.every(v => v.readOnly))) {
        reject('unknown-mutable-volume', 'An actual storage attachment is absent from the frozen install inventory.');
      }
    }
    for (const declared of declaredVolumes.filter(v => v.containerName === name)) {
      if (!actualContainers.get(name)!.volumes.some(v => volumeIdentity(v) === volumeIdentity(declared)
        && (v.containerPath === undefined || (v.containerPath === declared.containerPath
          && v.sourcePath === declared.sourcePath && v.readOnly === declared.readOnly)))) {
        reject('missing-volume-attachment', 'A recorded storage volume is no longer attached to its container.');
      }
    }
  }

  const sharedFolders = new Set<string>();
  for (const volume of [...volumes.values()]) {
    const matches = observed.volumes.filter(v => volumeIdentity(v) === volumeIdentity(volume));
    if (matches.length !== 1 || matches[0].contentType !== 'filesystem') {
      reject('missing-or-ambiguous-volume', 'A recovery volume is missing or its identity is ambiguous.');
    }
    const actual = matches[0];
    const declarations = declaredVolumes.filter(v => volumeIdentity(v) === volumeIdentity(volume));
    const sharedGroups = new Set(declarations.map(v => v.sharedGroup ?? ''));
    if (sharedGroups.size !== 1) reject('ambiguous-volume-owner', 'Storage declarations disagree on volume ownership.');
    const sharedGroup = declarations[0].sharedGroup;
    if (sharedGroup ? actual.sharedGroup !== sharedGroup : actual.ownerAppId !== appId) {
      reject('foreign-volume', 'Incus ownership does not match the recorded storage volume.');
    }
    if (sharedGroup) {
      // Its definition can't change: the storage-topology check above compares every volume it already had, shared
      // ones included.
      sharedFolders.add(sharedGroup);
      volumes.delete(volumeIdentity(volume));
      continue;
    }
    if (!volume.readOnly && actual.users.some(user => !expectedNames.has(user))) {
      reject('unsupported-shared-resource', 'This app storage has writers outside the app.');
    }
    if (declarations.some(v => !v.attachmentOnly && v.backup === false)) {
      // Even an update turning backups back on has no checkpoint for this folder yet.
      for (const file of targetManifest.configFiles ?? []) {
        const runtime = metadata.containers.find(c => c.name === file.container);
        const mounts = declaredVolumes.filter(v => v.containerName === runtime?.containerName)
          .map(v => ({ path: v.containerPath, excluded: volumeIdentity(v) === volumeIdentity(volume) }));
        if (unprotectedConfigPath(file.path, appId, mounts)) {
          reject('unprotected-config', 'Back up this folder in a separate update before adding generated files to it.');
        }
      }
      volumes.delete(volumeIdentity(volume));
      continue;
    }
    if (!volume.readOnly && !actual.snapshotSupported) {
      reject('volume-recovery-unavailable', 'The app storage location does not support a verified restore point.');
    }
    resources.push({ kind: 'volume', scope: volume.pool, name: volume.name,
      ownerAppId: appId, mutable: !volume.readOnly });
  }
  const beforeDb = databaseDeclaration(oldManifest, metadata);
  const afterDb = databaseDeclaration(targetManifest, metadata);
  if (JSON.stringify(beforeDb) !== JSON.stringify(afterDb)
    || (metadata.databaseMode ?? 'none') !== (oldManifest.database?.mode ?? 'none')) {
    reject('unsupported-database-topology-change', 'The database ownership or recovery mode changes during this update.');
  }
  const databases: AppUpdateInventory['databases'] = [];
  if (beforeDb?.mode === 'shared') {
    if (['postgres', 'template0', 'template1', 'youeye', 'youeye_ui', 'youeye_id', 'pointer'].includes(beforeDb.name)) {
      reject('platform-database-excluded', 'An application update cannot restore a platform or maintenance database.');
    }
    const matches = observed.databases.filter(d => d.engine === beforeDb.engine && d.name === beforeDb.name);
    if (matches.length !== 1 || matches[0].ownerAppId !== appId
      || matches[0].ownerRole !== beforeDb.ownerRole) {
      reject('foreign-or-unknown-database', 'Dedicated PostgreSQL ownership cannot be verified for this app.');
    }
    const actual = matches[0];
    if (metadata.databaseName !== beforeDb.name || metadata.databaseUser !== beforeDb.ownerRole) {
      reject('unknown-database-identity', 'Installed database identity disagrees with the frozen manifest.');
    }
    if (!actual.logicalRestoreSupported) {
      reject('database-recovery-unavailable', 'A verified scoped logical PostgreSQL restore is required before update.');
    }
    if (actual.writers.some(writer => !expectedNames.has(writer))) {
      reject('unsupported-shared-resource', 'The app database has writers outside the app recovery boundary.');
    }
    databases.push(beforeDb);
    resources.push({ kind: 'database', scope: beforeDb.engine, name: beforeDb.name,
      ownerAppId: appId, mutable: true });
  }
  if (beforeDb?.mode === 'own') {
    // The restore point of an app's own database is a snapshot of the engine's volumes, taken with the whole app
    // cleanly stopped, plus the engine's runtime copy. No database resource, no logical dump.
    const engineVolumes = declaredVolumes.filter(v => v.containerName === beforeDb.engine);
    if (!engineVolumes.some(v => !v.readOnly && !v.sharedGroup)) reject('own-database-storage-undeclared',
      'The app\'s own database engine must keep its files in a writable declared volume of its own.');
    if (engineVolumes.filter(v => !v.sharedGroup).some(v => declaredVolumes.some(other => other.pool === v.pool && other.name === v.name
      && other.containerName !== beforeDb.engine))) {
      reject('unsupported-shared-resource', 'The app\'s own database storage cannot also be mounted by another container.');
    }
  }
  const affectedPools = new Set([
    ...[...expectedNames].map(name => actualContainers.get(name)!.rootPool),
    ...[...volumes.values()].filter(v => !v.readOnly).map(v => v.pool),
  ]);
  for (const pool of affectedPools) {
    const matches = observed.pools.filter(p => p.name === pool);
    const capacity = matches[0];
    if (matches.length !== 1 || !capacity
      || ![capacity.availableBytes, capacity.checkpointBytes, capacity.cleanupReserveBytes]
        .every(n => Number.isSafeInteger(n) && n >= 0)
      || capacity.cleanupReserveBytes === 0
      || capacity.availableBytes < capacity.checkpointBytes + capacity.cleanupReserveBytes) {
      reject('insufficient-recovery-capacity', 'App storage lacks a verified checkpoint and cleanup reserve.');
    }
  }
  // No reservation is shared with another app's update (capacity, shared folders): a stuck update of one app must
  // never block another's. Free space is re-checked when the recovery plan is initialized.
  return { resources: resources.sort((a, b) => updateResourceKey(a).localeCompare(updateResourceKey(b))),
    originalRunning, volumes: [...volumes.values()], sharedFolders: [...sharedFolders].sort(), databases,
    addedSharedFolders: added, householdMounts };
}
