import {
  readRetainedInstallMetadata, saveRetainedInstallMetadata, removeRetainedInstallMetadata, saveInstallMetadata,
} from '@/lib/market/metadata';
import type { AppManifest, InstallConfig, InstallMetadata, RestoreOptions } from '@/lib/market/types';
import { getAdmissionPolicy, getAdmissionSnapshot } from './store';
import { isActiveRetainedOwner } from './retained-answer';
import { ensureIdentitySchema, identityRows as rows, identitySql as sql } from '@/lib/identity/store';
import { identityOperation } from '@/lib/identity/internal-api';
import {
  retainRuntime, verifyRetainedRuntime, deleteRetainedRuntime, runtimeRootPool, RetainedRuntimeMismatchError,
  isRetainedRuntimeMismatch,
  type RetainedRuntimeBinding,
} from './retained-runtime';
import { getContainerName } from '@/lib/market/engine-helpers';
import { isAppId, isUuid } from '../../../../shared/admission';
import { validateDatabaseNames } from '../market/removal-inventory';
import { keptVersionRefusal } from '../market/kept-source';
import { incompleteDataMessage, validMissingAppData } from '../market/missing-data';

async function runtimeOwnersHere(appId: string): Promise<Record<string, string>> {
  await ensureIdentitySchema();
  const resources = await rows<{ resource_id: string; owner_id: string }>(`
    SELECT r.resource_id, r.owner_id::text FROM admission_resources r
    JOIN admission_policies USING (installation_id) WHERE app_id = ${sql(appId)} AND resource_id LIKE 'runtime:%'`);
  return Object.fromEntries(resources.map(resource => [resource.resource_id, resource.owner_id]));
}
export function retainedBinding(
  metadata: InstallMetadata, root: NonNullable<InstallMetadata['retainedRoots']>['roots'][number],
): RetainedRuntimeBinding {
  if (!metadata.installationId || !isUuid(metadata.installationId)
    || !isUuid(root.ownerId) || !metadata.containers.some(c => c.containerName === root.sourceName)) {
    throw new RetainedRuntimeMismatchError('Invalid retained data declaration');
  }
  return { appId: metadata.appId, installationId: metadata.installationId, ...root };
}

export function validateRetainedMetadata(metadata: InstallMetadata) {
  const retained = metadata.retainedRoots;
  if (!isAppId(metadata.appId) || !isUuid(metadata.installationId)
    || !Array.isArray(metadata.containers) || !metadata.containers.length || metadata.containers.length > 100
    || retained?.schemaVersion !== 1 || retained.state !== (metadata.missingData ? 'incomplete' : 'ready') || !Array.isArray(retained.roots)
    || retained.roots.length !== metadata.containers.length
    || new Set(retained.roots.map(r => r.sourceName)).size !== retained.roots.length
    || new Set(retained.roots.map(r => r.retainedName)).size !== retained.roots.length) {
    throw new Error('Retained data metadata is incomplete or unsupported');
  }
  for (const [index, root] of retained.roots.entries()) {
    retainedBinding(metadata, root);
    if (root.retainedName !== `ye-retained-${metadata.installationId!.replaceAll('-', '')}-${index}`
      || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(root.pool)
      || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(root.sourceName)) {
      throw new Error('Retained root has an invalid logical binding');
    }
  }
  if (!Array.isArray(metadata.storageVolumes ?? []) || (metadata.storageVolumes?.length ?? 0) > 1000) {
    throw new Error('Invalid retained volume inventory');
  }
  for (const volume of metadata.storageVolumes ?? []) {
    if (volume.appId !== metadata.appId || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(volume.name)
      || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(volume.pool) || !isUuid(volume.dataOwnerId)
      || (!volume.sharedGroup && volume.installationId !== metadata.installationId)
      || (volume.sharedGroup && !isUuid(volume.shareId))) {
      throw new Error('Invalid retained volume ownership');
    }
  }
  const missing = metadata.missingData;
  if (missing !== undefined && (!validMissingAppData(missing)
    || ((missing.database || missing.credential) && metadata.databaseMode !== 'shared')
    || metadata.storageVolumes?.some(volume => missing.volumes.includes(volume.name)))) {
    throw new Error('Invalid missing app data inventory');
  }
  if (metadata.databaseMode === 'shared') validateDatabaseNames(metadata);
}

export async function verifyRetainedAuthority(metadata: InstallMetadata, states = ['retained']) {
  validateRetainedMetadata(metadata);
  const policy = await getAdmissionPolicy(metadata.appId);
  if (!policy || policy.installationId !== metadata.installationId || !states.includes(policy.state)) {
    throw new Error('Retained data does not match current ownership');
  }
  const owners = await runtimeOwners(metadata.appId);
  for (const root of metadata.retainedRoots!.roots) {
    if (owners[`runtime:${root.sourceName}`] !== root.ownerId) throw new Error('Retained root data owner changed');
  }
  const resources = await retainedResources(metadata.installationId!);
  for (const volume of metadata.storageVolumes ?? []) {
    const resource = resources.find(resource => resource.resource_id === `volume:${volume.name}`);
    if (!resource || resource.owner_id !== volume.dataOwnerId
      || resource.declaration.installationId !== metadata.installationId
      || resource.declaration.appId !== metadata.appId
      || (volume.sharedGroup && (resource.declaration.shareId !== volume.shareId
        || !resource.declaration.consumerIds.includes(metadata.installationId!)))) {
      throw new Error('Retained volume is not declared for this installation');
    }
  }
  if (metadata.databaseMode === 'shared'
    && !resources.some(resource => resource.resource_id === `database:${metadata.databaseName}`)) {
    throw new Error('Retained database has no authoritative ownership declaration');
  }
}

async function verifyRecord(metadata: InstallMetadata, state: 'retained' | 'ready' | 'quarantined') {
  await verifyRetainedAuthority(metadata, [state]);
  for (const root of metadata.retainedRoots!.roots) {
    await verifyRetainedRuntime(retainedBinding(metadata, root));
  }
}

export async function verifyRetainedAppData(metadata: InstallMetadata, allowQuarantined = false) {
  const policy = await getAdmissionPolicy(metadata.appId);
  await verifyRecord(metadata, allowQuarantined && policy?.state === 'quarantined' ? 'quarantined' : 'retained');
  const { verifyAppStorageOwnership, inspectAppStorage } = await import('@/lib/market/storage');
  await verifyAppStorageOwnership(metadata.storageVolumes ?? []);
  if (!(await inspectAppStorage(metadata.storageVolumes ?? [])).available) {
    throw new Error('Retained app storage is unavailable');
  }
}

async function rootMap(metadata: InstallMetadata, missingRoots?: ReadonlyMap<string, string>) {
  const owners = await runtimeOwners(metadata.appId);
  const roots = [];
  for (const [index, container] of metadata.containers.entries()) {
    const ownerId = owners[`runtime:${container.containerName}`];
    if (!isUuid(ownerId) || !isUuid(metadata.installationId)) throw new Error('Root data owner is unresolved');
    roots.push({ sourceName: container.containerName, ownerId,
      retainedName: `ye-retained-${metadata.installationId!.replaceAll('-', '')}-${index}`,
      pool: await runtimeRootPool(missingRoots?.get(container.containerName) ?? container.containerName) });
  }
  return { schemaVersion: 1, state: 'preparing', roots } as const;
}

// Keep a verified, isolated copy through container and route deletion. This is
// part of the pending install record, never an offer of kept data for adoption.
// The same deterministic names and bindings become the retained map on keep.
export async function stageRemovalRoots(metadata: InstallMetadata, operationId: string, missingRoots?: ReadonlyMap<string, string>) {
  if (!metadata.removalRoots) {
    const previous = await readRetainedInstallMetadata(metadata.appId);
    if (previous) {
      if (previous.installationId !== metadata.installationId || previous.retainedRoots?.state !== 'adopted') {
        throw new Error('Refusing to replace kept data');
      }
      await cleanupAdoptedRoots(previous);
    }
    metadata.removalRoots = { operationId, map: await rootMap(metadata, missingRoots) };
    await saveInstallMetadata(metadata);
  }
  const { map } = metadata.removalRoots;
  if (metadata.removalRoots.operationId !== operationId) throw new Error('Removal operation changed');
  validateRetainedMetadata({ ...metadata, retainedRoots: { ...map, state: 'ready' } });
  for (const root of map.roots) {
    const binding = retainedBinding(metadata, root);
    if (map.state === 'ready') await verifyRetainedRuntime(binding);
    else await retainRuntime(binding, missingRoots?.get(root.sourceName));
  }
  map.state = 'ready';
  await saveInstallMetadata(metadata);
}

/** Called only after the journal proves deletion succeeded. Safe to repeat after a restart. */
export async function discardRemovalRoots(metadata: InstallMetadata, operationId: string) {
  const staged = metadata.removalRoots;
  if (!staged || staged.operationId !== operationId) throw new Error('Removal operation changed');
  validateRetainedMetadata({ ...metadata, retainedRoots: staged.map });
  for (const root of staged.map.roots) await deleteRetainedRuntime(retainedBinding(metadata, root));
}

/** Durable recovery map is written before any provider copy or source deletion. */
export async function retainAppRoots(metadata: InstallMetadata, missingRoots?: ReadonlyMap<string, string>) {
  const previous = await readRetainedInstallMetadata(metadata.appId);
  if (previous?.retainedRoots?.state === 'adopted') {
    await cleanupAdoptedRoots(previous);
  } else if (previous) {
    if (previous.installationId !== metadata.installationId) throw new Error('Foreign retained installation');
    metadata.retainedRoots = previous.retainedRoots;
    // The app's description may be readable no more by now (kept-source.ts).
    if (!metadata.keptSource && previous.keptSource) metadata.keptSource = previous.keptSource;
  }
  // A restart may see both the pending install record and a retained
  // record already published by the first keep. Never export the pending id.
  const staged = metadata.removalRoots;
  delete metadata.removalRoots;
  if (!metadata.retainedRoots) {
    metadata.retainedRoots = staged ? { ...staged.map, state: 'preparing' } : await rootMap(metadata, missingRoots);
    await saveRetainedInstallMetadata(metadata);
  }
  for (const root of metadata.retainedRoots.roots) {
    await retainRuntime(retainedBinding(metadata, root), missingRoots?.get(root.sourceName),
      metadata.retainedRoots.state === 'preparing' ? staged?.operationId : undefined);
  }
  metadata.retainedRoots.state = metadata.missingData ? 'incomplete' : 'ready';
  await verifyRecord(metadata, 'retained');
  await saveRetainedInstallMetadata(metadata);
}

/** Shape/version changes need an update or explicit recovery, not silent data adoption. */
export function validateRetainedManifest(metadata: InstallMetadata, manifest: AppManifest, config: InstallConfig) {
  // Another version or another form of it: by name, for the sentence people read (install-tracker.ts).
  const refusal = metadata.appId === manifest.metadata.id
    ? keptVersionRefusal(metadata, { version: manifest.version, digest: manifest.frozen?.digest ?? config.manifestDigest }) : null;
  if (refusal) throw refusal;
  if (metadata.appId !== manifest.metadata.id
    || metadata.integration !== manifest.integration
    || metadata.containers.length !== manifest.containers.length
    || !manifest.containers.every(container => metadata.containers.some(existing =>
      existing.containerName === getContainerName(metadata.appId, container.name, manifest.containers.length)
      && existing.type === container.type))
    || (metadata.databaseMode ?? 'none') !== (manifest.database?.mode ?? 'none')
    || (metadata.databaseMode === 'shared'
      && (metadata.databaseName !== manifest.database?.name || metadata.databaseUser !== manifest.database?.user))) {
    throw new Error('Retained data requires the original app manifest/version; adopt it before updating');
  }
}

export async function prepareRetainedAdoption(
  manifest: AppManifest, config: InstallConfig,
): Promise<RestoreOptions | undefined> {
  const metadata = await readRetainedInstallMetadata(manifest.metadata.id);
  if (!metadata) {
    if (config.adoptRetainedData) throw new Error('No retained app data is available to adopt');
    return undefined;
  }
  if (metadata.missingData) throw new Error(incompleteDataMessage(metadata.appId, metadata.missingData));
  const snapshot = await getAdmissionSnapshot(metadata.appId);
  // Both by name, for the sentence people read (install-tracker.ts sensitivitySafeInstallError).
  if (snapshot && config.admissionActorId && snapshot.policy.ownerId !== config.admissionActorId) {
    throw Object.assign(new Error('Only the active app owner may adopt retained data'), { name: 'KeptDataOwnerError' });
  }
  if (config.adoptRetainedData !== true || !config.admissionActorId) {
    throw Object.assign(new Error('Retained data requires an explicit authenticated owner adoption'), { name: 'KeptDataChoiceError' });
  }
  if (!snapshot || !isActiveRetainedOwner(snapshot.policy, snapshot.principals, config.admissionActorId)) {
    throw new Error('Only the active app owner may adopt retained data');
  }
  validateRetainedManifest(metadata, manifest, config);
  await verifyRecord(metadata, 'retained');
  // Preserve exact pool placement and logical custom-volume identities.
  const placements: Record<string, string> = {};
  for (const volume of metadata.storageVolumes ?? []) {
    if (volume.sharedGroup || volume.attachmentOnly) continue;
    if (placements[volume.type] && placements[volume.type] !== volume.pool) {
      throw new Error('Retained storage placement needs explicit recovery');
    }
    placements[volume.type] = volume.pool;
  }
  config.storage = { placements };
  await verifyRetainedAppData(metadata);
  if (metadata.databaseMode === 'shared') {
    // The ordinary restore installer skips creation, so verify presence first.
    const { execCommand } = await import('@/lib/incus/server');
    const result = await execCommand('youeye-postgres', ['psql', '-U', 'youeye', '-v', 'ON_ERROR_STOP=1', '-tAc',
      `SELECT (EXISTS(SELECT 1 FROM pg_database WHERE datname=${sql(metadata.databaseName || metadata.appId)})
        AND EXISTS(SELECT 1 FROM pg_roles WHERE rolname=${sql(metadata.databaseUser || metadata.appId)}))::text`]);
    if (result.exitCode !== 0 || result.stdout.trim() !== 'true') throw new Error('Retained shared database is missing');
  }
  return { skipSecrets: true, skipDatabase: true, skipConfigFiles: true,
    keptInstallationId: metadata.installationId,
    sharedDatabaseCreated: metadata.databaseMode === 'shared' && metadata.sharedDatabaseCreated === true,
    retainedRuntimes: Object.fromEntries(metadata.retainedRoots!.roots.map(root =>
      [root.sourceName, { name: root.retainedName, ownerId: root.ownerId, pool: root.pool }])),
    // The kept copies run the images chosen for the GPU the app used when it was removed.
    keptImageGpu: { applied: metadata.gpu?.applied, held: metadata.gpu?.held },
    // The kept data never ran the install setup with a secret an update generated late.
    lateSecrets: metadata.lateSecrets,
    keptAIModels: metadata.aiModels,
    recoveredNativeArtifacts: metadata.nativeArtifacts };
}

async function cleanupAdoptedRoots(metadata: InstallMetadata) {
  for (const root of metadata.retainedRoots!.roots) await deleteRetainedRuntime(retainedBinding(metadata, root));
  await removeRetainedInstallMetadata(metadata.appId);
}

/**
 * A delete-data removal finishes the copy cleanup an adoption left unfinished: an
 * `adopted` retained.json means its data lives in the installed app, so its ye-retained copies are stale; removing the
 * app directory would otherwise orphan them (a keep-data removal does the same in retainAppRoots). Only an `adopted`
 * record; a preparing or ready one is kept data and is refused before this (keptDataRefusal). True when it cleaned.
 * A copy that does not match its record (started, or an extra profile, device or tag: RetainedRuntimeMismatchError)
 * never blocks the removal: it is left on disk, named in a warning for manual deletion and in `left`.
 * Any other failure (Incus unreachable, a delete that failed) is thrown after the other copies are tried, and
 * the record stays, so a later removal or reconcile pass tries again.
 */
export async function cleanupAdoptedRetainedCopies(appId: string, options: { left?: string[] } = {}): Promise<boolean> {
  const retained = await readRetainedInstallMetadata(appId);
  if (retained?.retainedRoots?.state !== 'adopted') return false;
  let transient: unknown;
  for (const root of retained.retainedRoots.roots) {
    try {
      await deleteRetainedRuntime(retainedBinding(retained, root));
    } catch (error) {
      if (!isRetainedRuntimeMismatch(error)) {
        transient ??= error;
        continue;
      }
      const name = String(root.retainedName);
      options.left?.push(name);
      console.warn(`[Market] ${appId}: the stale kept-data copy ${name} could not be removed and is left on disk; `
        + `check it and delete it by hand (incus delete ${name}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // A transient failure keeps the record, so the next removal or reconcile pass tries those copies again.
  if (transient !== undefined) throw transient;
  await removeRetainedInstallMetadata(appId);
  return true;
}

/** Persist consumption before cleanup; a failed write must not report success. */
export async function consumeRetainedRecovery(
  metadata: InstallMetadata,
  persist: (metadata: InstallMetadata) => Promise<void>,
  cleanup: (metadata: InstallMetadata) => Promise<void>,
): Promise<boolean> {
  const consumed = structuredClone(metadata);
  consumed.retainedRoots!.state = 'adopted';
  await persist(consumed);
  try {
    await cleanup(consumed);
    return true;
  } catch {
    return false;
  }
}

export async function finishRetainedAdoption(appId: string): Promise<boolean> {
  const metadata = await readRetainedInstallMetadata(appId);
  if (!metadata) throw new Error('Retained adoption lost its durable record');
  await verifyRecord(metadata, 'ready');
  // Mark consumed before cleanup: a interrupted cleanup cannot reuse an old root
  // on a later uninstall after users have written fresh data.
  return consumeRetainedRecovery(metadata, saveRetainedInstallMetadata, cleanupAdoptedRoots);
}

export async function verifyPreviouslyRetainedRoot(metadata: InstallMetadata, sourceName: string) {
  const retained = await readRetainedInstallMetadata(metadata.appId);
  if (!retained) throw new Error('Missing retained root recovery map');
  await verifyRecord(retained, 'retained');
  const root = retained.retainedRoots!.roots.find(r => r.sourceName === sourceName);
  if (!root || retained.installationId !== metadata.installationId) throw new Error('Missing retained root');
}

interface RetainedResource {
  resource_id: string; owner_id: string;
  declaration: { installationId: string; appId: string; shareId: string | null; consumerIds: string[] };
}
async function retainedResourcesHere(installationId: string): Promise<RetainedResource[]> {
  if (!isUuid(installationId)) throw new Error('Invalid installation');
  await ensureIdentitySchema();
  return rows<RetainedResource>(`SELECT resource_id, owner_id::text, declaration FROM admission_resources
    WHERE installation_id = ${sql(installationId)}::uuid`);
}

// ─── YouEye ID's rows (lib/identity/internal-api.ts); the kept copies and their records stay the Control Panel's.
const runtimeOwners = identityOperation('admission.runtimeOwners', runtimeOwnersHere);
const retainedResources = identityOperation('admission.retainedResources', retainedResourcesHere);
