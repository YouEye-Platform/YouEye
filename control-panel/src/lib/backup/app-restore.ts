/**
 * Per-app restore orchestrator.
 *
 * Restores a single app from a backup archive:
 * 1. Refuse while the install's gate is closed (an open critical Health issue), before anything changes
 * 2. Call Spine to decrypt + extract archive to staging
 * 3. Read backup-meta.json, the frozen manifest and install.json; every check that needs nothing removed
 * 4. Rollback point, then uninstall the current app if it exists
 * 5. Restore volumes (secrets, data) and a shared database from its dump
 * 6. Reinstall app via engine (restore mode)
 * 7. Load an own-database dump, restart the app's clients
 * 8. Routes, then each container's own health check (its manifest timeout), then the app's probe
 * 9. sso.yaml after an own-database dump, the GPU setup file, connections
 *
 * A failure after step 4 puts the app back from the rollback point, tried twice; that rollback never removes an app
 * it reinstalled. When both attempts fail before the app is back, the rollback point stays on the box and a Health
 * issue (`app.<id>.restore-failed`) says how to restore the app. That copy goes with the app's next good restore or
 * its removal with data, or an admin removes it in Settings → Backup (leftovers.ts).
 */

import { readFile, mkdir, rm, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { spineClient, SpineAPIError } from '@/lib/spine/client';
import { containerState, startContainer, stopContainerOrForce, stopTimeoutSec } from '@/lib/incus/snapshot';
import { containerTargets, orderContainers, type ContainerRole } from '@/lib/apps/container-order';
import { readInstallMetadata, removeInstallMetadata, removeInstallMetadataRecord } from '@/lib/market/metadata';
import { uninstallApp } from '@/lib/market/uninstaller';
import { installApp } from '@/lib/market/engine';
import { getContainerName } from '@/lib/market/engine-helpers';
import type { AppManifest, InstallConfig } from '@/lib/market/types';
import { restoredReachOf } from '@/lib/market/app-reach';
import { assertHouseholdFoldersFit, keptHouseholdFolders, keptWholeSpaces } from '@/lib/market/household-folders';
import { keptRemoteAccessOf } from '@/lib/market/remote-access';
import type {
  AppRestoreConfig,
  BackupEvent,
  BackupEventCallback,
} from './types';
import { BACKUP_STAGING_ROOT, runningContainers } from './workspace';
import { assessBackupCompatibility, readCurrentBackupSourceIdentity } from './compatibility';
import { dropPlatformAppDatabase, readPostgresServerVersion, replacePlatformAppDatabase, restoreOwnPostgresDatabase } from './postgres';
import { backupApp } from './app-backup';
import { probeInstalledApp } from '@/lib/market/app-prober';
import { waitForHealthCheck } from '@/lib/market/health';
import { observeIssue } from '@/lib/health/issues';
import { restoreUnfinished } from '@/lib/apps/unfinished-removal';
import { archivedNativeRuntimes, assertManifestRestorable, assertRestoreGate } from './app-restore-preflight';
import { resolveOwnPostgres, resolveSharedDatabasePasswordFile } from './manifest-values';
import { finishTracking, startTracking, trackEvent } from '@/lib/market/install-tracker';
import { beginContainerMaintenance } from '@/lib/maintenance/container-maintenance';
import { deleteCreatedRecoveryStorage, listSharedFolderVolumes, listStorageLocations } from '@/lib/market/storage';
import { assertStorageConnected } from './storage-connected';
import { withAppInventory, withAppLifecycle } from '@/lib/market/update-admission';
import { withSystemContainerLocks } from '@/lib/infrastructure/system-container-lock';
import { SYSTEM_IMAGES } from '@/lib/infrastructure/system-images';
import { prepareRestoredAppCredential } from '@/lib/apps/service-credential-bridge';
import { operateAppCredential } from '@/lib/apps/service-credential-operations';
import { logOperationFailure, sanitiseInstallEvent } from '@/lib/market/install-tracker';
import { readAppRestoreIntent } from './app-restore-intent';
import { getAdmissionPolicy } from '@/lib/admission/store';
import { noteAIChoice, planRestoredAI, readNotedAIChoice, type RestoredAI } from './app-restore-ai';
import { ownPostgresBackupProblem, resolveOwnPostgresRestore } from './own-postgres-restore';
import { appSecretNameFromFile, isAppSecretName, readAppSecret, writeAppSecret } from '@/lib/infrastructure/secrets';

const STAGING_BASE = path.join(BACKUP_STAGING_ROOT, 'restore');
const RESTORE_CONTAINER_STATE_ATTEMPTS = 5;
const RESTORE_CONTAINER_STATE_DELAY_MS = 1500;
/** The app restore's rollback is a restore like any other and can run again from where it stopped. */
const APP_ROLLBACK_ATTEMPTS = 2;
/** After the containers' own health checks: the app's probe, a few times (it reads what the checks just saw). */
const RESTORE_PROBE_ATTEMPTS = 3;
const RESTORE_PROBE_DELAY_MS = 3000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The AI Settings the reinstall asks for: the connection it takes over. */
function restoredAISettings(ai: RestoredAI): Pick<InstallConfig, 'aiSettings'> {
  return ai.restored ? { aiSettings: { enabled: true, modelGroupId: ai.restored.modelGroupId, groupName: ai.restored.groupName,
    ownerUserId: ai.restored.ownerUserId, externalInstallationId: ai.restored.externalInstallationId } } : {};
}

/**
 * How a restore runs, decided by its caller and kept in memory only.
 * - `criticalIssuesChecked`: the caller checked the install's gate before changing anything (a server restore, a
 *   rollback): not asked again, and an issue that opens meanwhile refuses neither the reinstall nor its rollback.
 * - `keepReinstalled`: a rollback's restore. Once its reinstall finished, the app stays installed whatever fails after
 *   (`RestoredAppKeptError`): an app back from its earlier state, unchecked, is better than no app.
 */
export interface AppRestoreRun {
  criticalIssuesChecked?: boolean;
  keepReinstalled?: boolean;
  /**
   * A rollback's restore: the box's own connections the failed restore noted before it removed the app. They only
   * give their person to the pairs the rollback point has (its backup carries no person, and the box's records went
   * with the app); they add no pair.
   */
  connections?: import('./app-connections').RecordedConnection[];
}

/** A rollback's restore reinstalled the app, then `failedStep` failed: the app is installed and stays. */
export class RestoredAppKeptError extends Error {
  constructor(readonly appId: string, readonly failedStep: string, readonly reason: string) {
    super(`${appId} is installed again, but ${failedStep} failed: ${reason}`);
    this.name = 'RestoredAppKeptError';
  }
}

/**
 * A restore must go on: clean stop first (the container holds restored data), forced after the timeout, which is
 * the container's role's (a database gets longer).
 */
async function stopContainerForRestore(container: string, role?: ContainerRole): Promise<void> {
  await stopContainerOrForce(container, { timeoutSec: stopTimeoutSec(role) });
  if ((await runningContainers([container])).includes(container)) {
    throw new Error(`Restored container did not stop: ${container}`);
  }
}

async function startContainerAfterRestore(container: string): Promise<void> {
  for (let attempt = 1; attempt <= RESTORE_CONTAINER_STATE_ATTEMPTS; attempt++) {
    try {
      // The start repairs the default route (a home-network app's DHCP client takes it at the start; the restore
      // holds the app, so the route guard's own repair would wait for the hold to end, after the health checks).
      await startContainer(container, { reason: 'app restore start' });
      if ((await runningContainers([container])).includes(container)) return;
    } catch {
      // Incus can reject a start briefly while the old monitor cgroup drains.
    }
    if (attempt < RESTORE_CONTAINER_STATE_ATTEMPTS) {
      await new Promise(resolve => setTimeout(resolve, RESTORE_CONTAINER_STATE_DELAY_MS));
    }
  }
  throw new Error(`Restored container did not start: ${container}`);
}

async function validateOwnPostgresStorageContract(
  manifest: AppManifest,
  appId: string,
  databaseContainer: string,
): Promise<void> {
  const databaseSpec = manifest.containers.find(spec =>
    getContainerName(appId, spec.name, manifest.containers.length) === databaseContainer,
  );
  if (!databaseSpec) throw new Error('Backup own-database container is absent from the frozen manifest');
  const hasDatabaseVolume = databaseSpec.volumes
    .filter(volume => !volume.storageGroup)
    .some(volume => volume.container === '/var/lib/postgresql/data'
      || volume.container.startsWith('/var/lib/postgresql/data/')
      || volume.container === '/bitnami/postgresql'
      || volume.container.startsWith('/bitnami/postgresql/'));
  if (!hasDatabaseVolume) {
    throw new Error('Backup own-database manifest does not declare a supported PostgreSQL data volume');
  }
}

/**
 * Remove what a restore put on the box for an app whose reinstall then failed: the archive's copy of
 * `/var/lib/youeye/app-<id>` (secrets) and the shared database and role made from its dump.
 *
 * The app was removed, or absent, before they were put in place, so without an install they belong to nothing,
 * and they block the app from then on: an install refuses "retained data without an active install". The data is
 * not lost, it is in the archive. An install that could not roll back cleanly keeps its record as the map for
 * repair; then nothing is removed here.
 */
async function discardRestoredAppData(
  appId: string,
  placed: { volumes: boolean; database: { database: string; user: string } | null },
): Promise<void> {
  if (await readInstallMetadata(appId)) return;
  if (placed.database) await dropPlatformAppDatabase(placed.database);
  if (placed.volumes) await removeInstallMetadata(appId);
}

/**
 * The shared folders an app archive's install.json lists (`sharedGroup` set). Only well-formed names: anything else
 * is not a volume Spine could import either.
 */
export function sharedVolumesOfArchive(installMeta: Record<string, unknown> | null): Array<{ pool: string; name: string; group: string }> {
  const volumes = Array.isArray(installMeta?.storageVolumes) ? installMeta.storageVolumes : [];
  const found = new Map<string, { pool: string; name: string; group: string }>();
  const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
  for (const volume of volumes) {
    if (!volume || typeof volume !== 'object') continue;
    const { pool, name, sharedGroup } = volume as Record<string, unknown>;
    if (typeof sharedGroup !== 'string' || !sharedGroup || typeof pool !== 'string' || typeof name !== 'string'
      || !NAME.test(pool) || !NAME.test(name)) continue;
    found.set(`${pool}/${name}`, { pool, name, group: sharedGroup });
  }
  return [...found.values()];
}

/**
 * Restore a single app from a backup archive.
 */
export async function restoreApp(
  config: AppRestoreConfig,
  onEvent: BackupEventCallback,
  protectCurrentState = true,
  run: AppRestoreRun = {},
): Promise<void> {
  // Holding Caddy, Pi-hole and PostgreSQL, which the restore writes (its database, its routes and names): a System
  // update of one (the night's, or a click) finishes first and none starts meanwhile; inside a full restore, which
  // holds them already, at once (system-container-lock.ts).
  const parts = Object.values(SYSTEM_IMAGES).map(image => image.containerName);
  await withAppInventory(() => withAppLifecycle(config.appId,
    () => withSystemContainerLocks(parts, () => restoreAppOnce(config, onEvent, protectCurrentState, run))));
  // Links (`connects: - link: true`) of the restored app run their file again, and those it reaches are made.
  void import('@/lib/bridges/link-manager')
    .then(({ requestLinkReconcile }) => requestLinkReconcile(config.appId))
    .catch((error) => console.warn(`[links] Links could not be brought up to date: ${error instanceof Error ? error.message : String(error)}`));
  // Apps that serve AI models: their provider in YouEye AI follows (in the background; never waits for Pointer).
  void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile(config.appId)).catch(() => undefined);
}

async function restoreAppOnce(
  config: AppRestoreConfig,
  onEvent: BackupEventCallback,
  protectCurrentState: boolean,
  run: AppRestoreRun,
): Promise<void> {
  const { appId, archivePath, passphrase, encryption } = config;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const operationID = randomUUID();
  const stagingDir = path.join(STAGING_BASE, `app-${appId}-${timestamp}-${operationID}`);
  const rollbackRoot = path.join('/var/lib/youeye/backups/.rollback', `app-${appId}-${timestamp}-${operationID}`);
  let rollbackArchive = '';
  let rollbackEncryption: AppRestoreConfig['encryption'];
  let retainRollbackPoint = false;
  let installedDuringRestore = false;
  let ai: RestoredAI = { keep: [], archive: [], today: null };
  let createdRecoveryStorage: Array<{ pool: string; name: string }> = [];
  const placed: Parameters<typeof discardRestoredAppData>[1] = { volumes: false, database: null };
  // What the restore was doing after the reinstall, for a rollback that keeps the app (`RestoredAppKeptError`).
  let stepAfterInstall = 'the restore';
  // The connections noted before the app is removed, for a rollback (`AppRestoreRun.connections`).
  let notedConnections: NonNullable<AppRestoreRun['connections']> = [];

  // Refused here, nothing has changed: the reinstall would be refused the same way after the app was removed.
  if (!run.criticalIssuesChecked) await assertRestoreGate(appId);

  const totalSteps = 8;
  let step = 0;

  const emit = (stage: string, message: string, status: BackupEvent['status'] = 'progress') => {
    step++;
    onEvent({
      step,
      totalSteps,
      status,
      stage,
      message,
      progress: Math.round((step / totalSteps) * 100),
    });
  };

  try {
    await mkdir(stagingDir, { recursive: true });

    // ── Step 1: Decrypt + extract archive ──────────────────
    emit('decrypt', `Decrypting backup archive for ${appId}...`);
    await spineClient.restoreArchive({
      archive_path: archivePath,
      passphrase,
      staging_dir: stagingDir,
      encryption,
    });

    // ── Step 2: Read and validate backup metadata ──────────
    emit('validate', `Validating backup for ${appId}...`);

    const metaPath = path.join(stagingDir, 'backup-meta.json');
    if (!existsSync(metaPath)) {
      throw new Error('Invalid backup archive: missing backup-meta.json');
    }

    const backupMeta = JSON.parse(await readFile(metaPath, 'utf-8')) as Record<string, unknown>;
    if (backupMeta.schema !== 'youeye.backup.app-meta.v1') {
      throw new Error('App backup has an unsupported compatibility record.');
    }
    if (backupMeta.appId !== appId) {
      throw new Error(
        `Backup app ID mismatch: expected "${appId}", got "${backupMeta.appId}"`
      );
    }
    const compatibility = assessBackupCompatibility(backupMeta.source, await readCurrentBackupSourceIdentity());
    if (!compatibility.compatible) throw new Error(compatibility.summary);

    // Read install.json from backup
    const installJsonPath = path.join(stagingDir, 'install.json');
    let backedUpInstallMeta: Record<string, unknown> | null = null;
    if (existsSync(installJsonPath)) {
      backedUpInstallMeta = JSON.parse(await readFile(installJsonPath, 'utf-8'));
    }

    // Freeze and validate the manifest input before removing the current app.
    const { validateAppAdmissionRestore } = await import('@/lib/admission/backup');
    const admissionPath = path.join(stagingDir, 'admission.json');
    if (!existsSync(admissionPath)) throw new Error('Backup is missing versioned admission ownership metadata');
    const admissionBackup = await validateAppAdmissionRestore(JSON.parse(await readFile(admissionPath, 'utf8')), appId);
    // (A YouEye ID from before does not say: it accepted no other owner.)
    const takenOver = admissionBackup.takenOver ?? [];
    const restoredIntent = readAppRestoreIntent(backedUpInstallMeta, admissionBackup.policy, await getAdmissionPolicy(appId));
    // Database restore must use the exact secret filename that reinstall reads.
    // The backed-up registration carries the app's frozen source; the model is rebuilt from it.
    // A backup without it is refused: the live catalog may describe a different app version.
    const manifestPath = path.join(stagingDir, 'manifest.json');
    if (!existsSync(manifestPath)) {
      throw new Error('Backup has no installed app manifest (manifest.json); it cannot be restored');
    }
    const { appFromFrozenRegistration } = await import('@/lib/market/frozen-manifest');
    const manifest = appFromFrozenRegistration(JSON.parse(await readFile(manifestPath, 'utf-8')));
    if (manifest.metadata.id !== appId) throw new Error('Backup manifest names another app');
    const backedUpDigest = backedUpInstallMeta?.manifestDigest;
    if (typeof backedUpDigest === 'string' && manifest.frozen?.digest !== backedUpDigest) {
      throw new Error('Backup manifest does not match the backed-up install record');
    }

    const omitted = Array.isArray(backedUpInstallMeta?.storageVolumes)
      ? backedUpInstallMeta.storageVolumes.filter(v => v?.backup === false && !v.sharedGroup && !v.attachmentOnly) : [];
    const emptyOnRestore = new Set(omitted.map(v => v.name));
    if (emptyOnRestore.size || backupMeta.emptyOnRestore !== undefined) {
      if (!Array.isArray(backupMeta.emptyOnRestore)) throw new Error('Invalid list of folders left out of the backup');
      const listed = backupMeta.emptyOnRestore;
      if (listed.length !== omitted.length || omitted.some(v => typeof v.name !== 'string'
        || !listed.some(item => item?.name === v.name && item.pool === v.pool))) {
        throw new Error('The folders left out of the backup do not match the install record');
      }
    }
    const ownDumpPath = path.join(stagingDir, 'databases', `${appId}-own.sql`);
    const ownPostgresRestore = existsSync(ownDumpPath) ? resolveOwnPostgresRestore(manifest, appId) : null;
    if (existsSync(ownDumpPath)) {
      const backupSection = manifest.backup;
      if (!backupSection?.ownPostgres?.container || !backupSection.ownPostgres.database) {
        throw new Error('Backup is missing own-database restore metadata');
      }
      const ownPostgres = resolveOwnPostgres({
        container: backupSection.ownPostgres.container,
        database: backupSection.ownPostgres.database,
        user: backupSection.ownPostgres.user,
      }, appId);
      await validateOwnPostgresStorageContract(manifest, appId, ownPostgres.container);
    }

    // The connections to put back once the app is restored: the backup's, and the ones the box has now.
    const { approvedConnectionsOf, mergeConnections, readBackupConnections, restoreAppConnections, withoutDisconnected } = await import('./app-connections');
    const connectionsPath = path.join(stagingDir, 'connections.json');
    const onBox = await approvedConnectionsOf(appId);
    // A rollback's notes only give a person to a pair its own list has: a pair only the failed restore's backup had
    // (one the household removed since) never comes back with the rollback.
    const connections = mergeConnections(
      // Never a pair an admin disconnected since the backup.
      await withoutDisconnected(readBackupConnections(existsSync(connectionsPath) ? JSON.parse(await readFile(connectionsPath, 'utf8')) : undefined, appId), onBox),
      onBox,
    ).map((connection) => {
      if (connection.person) return connection;
      const noted = run.connections?.find((other) => other.from === connection.from && other.to === connection.to && other.person);
      return noted ? { ...connection, person: noted.person } : connection;
    });
    // For a rollback: the box's own records as they were before the app is removed, never the backup's list.
    notedConnections = onBox;

    // What the reinstall would refuse without needing the app gone is refused here, while the app is still installed.
    const availableStorage = new Set((await listStorageLocations()).map((location) => location.id));
    if (!availableStorage.has('default')) throw new Error('Internal app storage is unavailable for restore');
    await assertStorageConnected(appId, backedUpInstallMeta?.storageVolumes);
    await assertManifestRestorable(manifest);
    assertNativeRestorable(manifest, appId, await archivedNativeRuntimes(stagingDir));
    // Its household folders, with what it had of them, as the reinstall asks (household-folders.ts).
    await assertHouseholdFoldersFit(manifest,
      typeof backedUpInstallMeta?.sourceId === 'string' ? backedUpInstallMeta.sourceId : undefined, {
        folders: keptHouseholdFolders(backedUpInstallMeta?.householdFolders),
        whole: keptWholeSpaces(backedUpInstallMeta?.storageVolumes),
      });

    const currentMeta = await readInstallMetadata(appId);
    const cutBefore = await restoreUnfinished(currentMeta);
    ai = await planRestoredAI({ appId, backup: backedUpInstallMeta, current: currentMeta, unfinished: cutBefore,
      noted: protectCurrentState ? await readNotedAIChoice(appId) : null, wayBack: run.keepReinstalled });

    // ── Step 3: Uninstall current app if exists ────────────
    emit('uninstall', `Removing existing installation of ${appId}...`);
    // What an earlier restore left when it was cut while it replaced the app is no state to come back to, and may lack
    // containers a copy needs; the copy that restore made stays until this one ends well (leftovers.ts).
    if (currentMeta && protectCurrentState && !cutBefore) {
      onEvent({ step, totalSteps, status: 'progress', stage: 'rollback-point', message: `Protecting the current ${appId} state before restore`, progress: Math.round((step / totalSteps) * 100) });
      rollbackEncryption = await backupApp({ appId, targetPath: rollbackRoot, passphrase }, () => undefined);
      const rollbackDirectory = path.join(rollbackRoot, 'youeye', 'apps', appId);
      const rollbackFiles = (await readdir(rollbackDirectory)).filter(file => file.endsWith('.tar.enc')).sort().reverse();
      if (!rollbackFiles[0]) throw new Error(`Could not create a rollback point for ${appId}`);
      rollbackArchive = path.join(rollbackDirectory, rollbackFiles[0]);
      await noteAIChoice(rollbackRoot, ai.today);
    }
    if (currentMeta) {
      // The current installation owns the resources being removed (its install.json decides
      // which database and role delete-data drops).
      // People's app keys stay: they are not in an app backup, and the app comes back (docs/control-panel.md).
      const removal = await uninstallApp(appId, { keepData: false,
        preserveAdmission: true, preserveManagedAI: ai.keep, keepVault: true });
      if (!removal.success) {
        throw new Error(`Could not clear the current ${appId} installation before restore`);
      }
    }

    const sourcePools = Array.isArray(backedUpInstallMeta?.storageVolumes)
      ? backedUpInstallMeta.storageVolumes
        .map((volume) => volume && typeof volume === 'object' ? (volume as Record<string, unknown>).pool : undefined)
        .filter((pool): pool is string => typeof pool === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(pool))
      : [];
    const poolMap = Object.fromEntries(
      [...new Set(sourcePools)]
        .filter((pool) => !availableStorage.has(pool))
        .map((pool) => [pool, 'default']),
    );
    // A shared folder belongs to the household: an app archive written before shared folders left app backups
    // still holds a copy. When the box has the folder, that copy never comes back with the app (Spine imports only a
    // volume that is not there, and one on another storage location is left out by name), so one app's restore never
    // takes the other apps' files back in time. When the box has lost the folder, the app's copy is the only one, so
    // it comes back as it always did.
    const archiveShared = sharedVolumesOfArchive(backedUpInstallMeta);
    const liveShared = archiveShared.length ? await listSharedFolderVolumes({ sizes: false }) : [];
    const excludeVolumes: Array<{ pool: string; name: string }> = [];
    for (const volume of archiveShared) {
      const live = liveShared.filter((folder) => folder.group === volume.group);
      const targetPool = poolMap[volume.pool] ?? volume.pool;
      if (live.length && !live.some((folder) => folder.pool === targetPool && folder.name === volume.name)) {
        excludeVolumes.push({ pool: volume.pool, name: volume.name });
      }
      onEvent({ step, totalSteps, status: 'progress', stage: 'shared-folder',
        message: live.length
          ? `The shared folder ${volume.group} is not restored with ${appId}; pick it under Shared folders to restore it`
          : `The shared folder ${volume.group} is not on this box, so it comes back from the backup of ${appId}`,
        progress: Math.round((step / totalSteps) * 100) });
    }
    let incusRecovery: Awaited<ReturnType<typeof spineClient.prepareIncusRecovery>>;
    try {
      incusRecovery = await spineClient.prepareIncusRecovery(stagingDir, poolMap, excludeVolumes);
    } catch (error) {
      // A Spine from before refuses the field (it reads its requests strictly).
      if (excludeVolumes.length && error instanceof SpineAPIError && error.statusCode === 400) {
        throw new Error(`This system's backup service cannot leave the shared folder ${excludeVolumes.map((volume) => volume.name).join(', ')} out of the restore of ${appId}; restore refused`);
      }
      throw error;
    }
    if (incusRecovery.status !== 'prepared') {
      throw new Error('Backup does not contain the required self-contained app runtime');
    }
    createdRecoveryStorage = incusRecovery.volumes.filter((volume) => volume.created);
    // The normal installer creates missing volumes from the frozen manifest, with their original backup policy.
    if (incusRecovery.volumes.some(v => emptyOnRestore.has(v.name))) {
      throw new Error('The archive contains a folder marked for an empty restore');
    }
    // Spine must not have imported what was left out: stop before any volume is applied (what it created is deleted
    // on the way out).
    if (incusRecovery.volumes.some((volume) => excludeVolumes.some((shared) => shared.name === volume.name))) {
      throw new Error('This system\'s backup service would restore a shared folder with the app; restore refused');
    }
    const runtimeImages = Object.fromEntries(
      incusRecovery.runtimes
        .filter((runtime) => runtime.type === 'oci' && runtime.fingerprint)
        .map((runtime) => [runtime.name, runtime.fingerprint!]),
    );
    const runtimeInstances = Object.fromEntries(
      incusRecovery.runtimes
        .filter((runtime) => runtime.type === 'lxd' && runtime.archive_path)
        .map((runtime) => {
          const owner = takenOver.find((resource) => resource.resourceId === `runtime:${runtime.name}`)?.to;
          return [runtime.name, { archivePath: runtime.archive_path!, pool: 'default', ...(owner ? { dataOwnerId: owner } : {}) }];
        }),
    );
    // Somebody else installed the app after it was removed with its data: what comes back is theirs.
    for (const volume of createdRecoveryStorage) {
      const owner = takenOver.find((resource) => resource.resourceId === `volume:${volume.name}`);
      if (!owner) continue;
      const { takeOverRestoredVolume } = await import('@/lib/market/storage');
      await takeOverRestoredVolume(volume, { appId, installationId: admissionBackup.policy.installationId, from: owner.from, to: owner.to });
    }

    // ── Step 4: Restore volumes before reinstall ───────────
    // The installer reads restored secrets and configuration while creating
    // containers. Applying volumes after install would bind newly-generated
    // credentials into those containers and then overwrite them on disk.
    emit('restore-volumes', `Restoring volume data for ${appId}...`);
    placed.volumes = true;
    await spineClient.applyBackupVolumes(stagingDir);
    // App data, secrets, and install.json intentionally share the same owned
    // root. The frozen install.json above is an input to reinstall, not active
    // lifecycle state; leaving its restored copy live makes preflight reject
    // the app as already installed. Remove only that file, never the data root.
    await removeInstallMetadataRecord(appId);

    // ── Step 5: Restore database ───────────────────────────
    emit('restore-database', `Restoring database for ${appId}...`);

    // Check for shared database dump
    const sharedDumpPath = path.join(stagingDir, 'databases', `${appId}-shared.sql`);
    let restoredSharedDatabase = false;
    if (existsSync(sharedDumpPath)) {
      const database = typeof backedUpInstallMeta?.databaseName === 'string'
        ? backedUpInstallMeta.databaseName
        : appId;
      const user = typeof backedUpInstallMeta?.databaseUser === 'string'
        ? backedUpInstallMeta.databaseUser
        : appId;
      placed.database = { database, user };
      await restoreSharedDatabase(appId, database, user, sharedDumpPath, manifest, onEvent, step, totalSteps);
      restoredSharedDatabase = true;
    }

    // Check for own database dump
    if (existsSync(ownDumpPath)) {
      // Own database restore requires the app's own postgres container to be running.
      // This happens after reinstall — we defer it.
      onEvent({
        step,
        totalSteps,
        status: 'progress',
        stage: 'restore-database',
        message: 'Own database dump found — will restore after container deploy',
      });
    }

    // ── Step 6: Reinstall app ──────────────────────────────
    emit('reinstall', `Reinstalling ${appId} from manifest...`);
    // A native runtime the backup does not carry is installed again from the package its manifest pins. A manifest
    // from before 0.6.20 (installed from the channel) pins none, and the channel is no source any more. Checked from
    // the archive before the removal; again here with the runtimes Spine prepared.
    assertNativeRestorable(manifest, appId, runtimeInstances);
    // An own-database dump is loaded after the install: sso.yaml runs then (below), not against the empty database.
    const ssoSetupAfterDatabase = existsSync(ownDumpPath);

    // Build install config from backed-up metadata
    const subdomain = (backedUpInstallMeta?.subdomain as string) || appId;
    const domain = (backedUpInstallMeta?.domain as string) || '';
    const selectedIntegrations = Array.isArray(backedUpInstallMeta?.selectedIntegrations)
      ? backedUpInstallMeta.selectedIntegrations.filter((value): value is string => typeof value === 'string')
      : undefined;
    const backedUpGpu = backedUpInstallMeta?.gpu && typeof backedUpInstallMeta.gpu === 'object'
      ? backedUpInstallMeta.gpu as { on?: unknown; applied?: unknown; held?: unknown } : null;
    const backedUpLan = backedUpInstallMeta?.lan && typeof backedUpInstallMeta.lan === 'object'
      ? backedUpInstallMeta.lan as { enabled?: unknown; hwaddr?: unknown } : undefined;
    const installConfig: InstallConfig = {
      appId,
      subdomain,
      domain,
      ...(typeof backedUpInstallMeta?.catalogKey === 'string' ? { catalogKey: backedUpInstallMeta.catalogKey } : {}),
      ...(typeof backedUpInstallMeta?.sourceId === 'string' ? { sourceId: backedUpInstallMeta.sourceId } : {}),
      ...(typeof backedUpInstallMeta?.sourceName === 'string' ? { sourceName: backedUpInstallMeta.sourceName } : {}),
      ...(typeof backedUpInstallMeta?.sourceRepoUrl === 'string' ? { sourceRepoUrl: backedUpInstallMeta.sourceRepoUrl } : {}),
      ...(typeof backedUpInstallMeta?.manifestPath === 'string' ? { manifestPath: backedUpInstallMeta.manifestPath } : {}),
      ...(typeof backedUpInstallMeta?.manifestRepo === 'string' ? { manifestRepo: backedUpInstallMeta.manifestRepo } : {}),
      ...(typeof backedUpInstallMeta?.manifestBranch === 'string' ? { manifestBranch: backedUpInstallMeta.manifestBranch } : {}),
      ...(typeof backedUpInstallMeta?.manifestDigest === 'string' ? { manifestDigest: backedUpInstallMeta.manifestDigest } : {}),
      ...(selectedIntegrations ? { selectedIntegrations } : {}),
      // The Market bundle it was installed with stays on its record (a record from before has none); the engine keeps
      // only a well-formed one.
      ...(backedUpInstallMeta?.bundle ? { bundle: backedUpInstallMeta.bundle as InstallConfig['bundle'] } : {}),
      ...(typeof backedUpInstallMeta?.protectWithAccountLogin === 'boolean'
        ? { protectWithAccountLogin: backedUpInstallMeta.protectWithAccountLogin }
        : {}),
      // Only apps with their own YouEye ID login recorded the optional extra gate here; for the others the flag was
      // the gate itself, which the restored admission policy (or the manifest default) decides.
      ...(typeof backedUpInstallMeta?.forwardAuthEnabled === 'boolean' && backedUpInstallMeta?.enableSSO === true
        ? { forwardAuthGate: backedUpInstallMeta.forwardAuthEnabled }
        : {}),
      // The home network and USB devices come back as they were: the same `lan0` MAC address, so the
      // household router gives the app its address again; a USB device not plugged in here is a warning.
      ...(backedUpLan && typeof backedUpLan.enabled === 'boolean' ? { joinHomeNetwork: backedUpLan.enabled } : {}),
      ...(backedUpLan && typeof backedUpLan.hwaddr === 'string' ? { restoredLanHwaddr: backedUpLan.hwaddr } : {}),
      restoredUsbDevices: Array.isArray(backedUpInstallMeta?.usbDevices) ? backedUpInstallMeta.usbDevices : [],
      // The internet and home network choices come back as the record held them; a record from before they were
      // kept stays without them (the app keeps reaching what it reached).
      restoredReach: restoredReachOf(backedUpInstallMeta),
      // An away-from-home app's switches come back as they were.
      ...(keptRemoteAccessOf(backedUpInstallMeta) ? { restoredRemoteAccess: keptRemoteAccessOf(backedUpInstallMeta)! } : {}),
      // The app's own login comes back as the owner chose it (YouEye sign-in only stays the default).
      ...(backedUpInstallMeta?.youeyeSignIn === false ? { youeyeSignIn: false } : {}),
      // An app the owner kept out of automatic updates stays out.
      ...(backedUpInstallMeta?.autoUpdate === false ? { autoUpdate: false as const } : {}),
      // The GPU switch as it was; on a box without a GPU the app comes back using the processor.
      ...(typeof backedUpGpu?.on === 'boolean' ? { restoredGpu: backedUpGpu.on } : {}),
      // The host ports open when the backup was taken open again (none when it held none); one another app holds now
      // stays closed, with a warning.
      restoredPorts: Array.isArray(backedUpInstallMeta?.ports) ? backedUpInstallMeta.ports : [],
      ...restoredAISettings(ai),
    };

    // Run the install engine — it handles container creation, config files, etc.
    const installAbortController = startTracking(appId, manifest.metadata.name, { forRestore: true });
    try {
      // Old runtime exports can contain the source's env secret. Retire both
      // current authorities and prepare a fresh destination installation first.
      await prepareRestoredAppCredential(appId);
      await installApp(
        manifest,
        installConfig,
        (event) => {
          trackEvent(appId, event);
          // Relay install events as restore sub-events
          const safe = sanitiseInstallEvent(event);
          onEvent({
            step,
            totalSteps,
            status: event.status === 'error' ? 'error' : 'progress',
            stage: 'reinstall',
            message: safe.message,
            detail: safe.detail,
          });
        },
        installAbortController.signal,
        {
          skipSecrets: true,
          skipDatabase: true,
          skipConfigFiles: true,
          sharedDatabaseCreated: restoredSharedDatabase,
          deferServiceCredentialReadiness: true,
          restoredManagedAI: ai.restored,
          keptAIModels: backedUpInstallMeta?.aiModels,
          restoredIdentity: restoredIntent.admission,
          desiredState: restoredIntent.desiredState,
          runtimeImages,
          // The backed-up images are the ones chosen for the GPU the app used then.
          keptImageGpu: { applied: backedUpGpu?.applied, held: backedUpGpu?.held },
          // Household folders keep the places the backed-up box had, where this box has none of its own yet.
          keptHouseholdFolders: keptHouseholdFolders(backedUpInstallMeta?.householdFolders),
          keptWholeSpaces: keptWholeSpaces(backedUpInstallMeta?.storageVolumes),
          // A credential the backed-up box never set up (its secret came by an update) stays shown as not set up.
          lateSecrets: Array.isArray(backedUpInstallMeta?.lateSecrets)
            ? backedUpInstallMeta.lateSecrets.filter((name): name is string => typeof name === 'string' && isAppSecretName(name))
            : undefined,
          runtimeInstances,
          recoveredNativeArtifacts: backedUpInstallMeta?.nativeArtifacts,
          recoveryCreatedStorage: createdRecoveryStorage.map((volume) => `${volume.pool}/${volume.name}`),
          criticalIssuesChecked: true,
          ssoSetupAfterDatabase,
        },
      );
      finishTracking(appId);
    } catch (error) {
      finishTracking(appId, 'Restore reinstall failed');
      throw error;
    }
    installedDuringRestore = true;

    const containers = restoredBackupContainers(backupMeta.containers);

    let postInstallOwnDatabaseRestore = false;
    if (existsSync(ownDumpPath)) {
      stepAfterInstall = 'the database restore';
      const backupSection = manifest.backup;
      if (!backupSection?.ownPostgres?.container || !backupSection.ownPostgres.database) {
        throw new Error('Backup is missing own-database restore metadata');
      }
      if (!ownPostgresRestore) throw new Error('Application database restore identity is unavailable');
      const { container, database, user, adminUser, passwordFile } = ownPostgresRestore;
      const password = passwordFile ? await readAppSecret(appId, passwordFile) : undefined;
      if (passwordFile && !password) throw new Error('Restored application database owner credential is unavailable');
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(container) || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(database)) {
        throw new Error('Backup contains invalid own-database restore metadata');
      }
      const dependentContainers = containers.filter(containerName => containerName !== container);
      // The database remains running while its logical dump is replaced, but
      // it is still part of the maintenance boundary. Otherwise the watchdog
      // can race the brief database/client transition and restart the one
      // container whose exec channel is applying the recovery.
      const maintenance = beginContainerMaintenance(containers, { operation: `backup-restore-${appId}` });
      const stoppedContainers: string[] = [];
      try {
        // The app's clients first (stop order), each with its role's timeout, from the record the reinstall wrote.
        const installed = orderContainers(containerTargets((await readInstallMetadata(appId))?.containers), 'stop')
          .filter(target => dependentContainers.includes(target.name));
        for (const { name: containerName, role } of [
          ...installed,
          ...dependentContainers.filter(name => !installed.some(target => target.name === name)).map(name => ({ name, role: undefined })),
        ]) {
          await stopContainerForRestore(containerName, role);
          stoppedContainers.push(containerName);
        }
        // A restored disabled installation may have quiesced this database.
        // Only its exact declared runtime may open under the complete app fence.
        if (await containerState(container) === 'Stopped') {
          await startContainerAfterRestore(container);
        }
        if (await containerState(container) !== 'Running') throw new Error('Application database is not running for logical restore');
        const { waitForPostgresHealth } = await import('@/lib/market/health');
        if (!await waitForPostgresHealth(container, adminUser, 60_000)) throw new Error('Application database did not become ready for logical restore');
        // A dump from a newer PostgreSQL major does not load into an older one: say so instead of failing in psql.
        const engineProblem = ownPostgresBackupProblem(backupMeta.ownPostgresMajor,
          await readPostgresServerVersion(container, adminUser, 'postgres'));
        if (engineProblem) throw new Error(engineProblem);
        await restoreOwnPostgresDatabase({
          container,
          database,
          user,
          adminUser,
          password: password ?? undefined,
          dump: await readFile(ownDumpPath),
        });
      } finally {
        const startFailures: string[] = [];
        // Start order is the stop order reversed: the main container last.
        for (const containerName of [...stoppedContainers].reverse()) {
          try {
            await startContainerAfterRestore(containerName);
          } catch {
            startFailures.push(containerName);
          }
        }
        maintenance.release();
        if (startFailures.length > 0) {
          throw new Error(`Restored ${appId} containers did not start: ${startFailures.join(', ')}`);
        }
      }
      postInstallOwnDatabaseRestore = true;
      onEvent({
        step,
        totalSteps,
        status: 'progress',
        stage: 'restore-database',
        message: `Restored the encrypted database dump for ${appId}`,
      });
      // An app restored stopped runs now, once more, until its credential check stops it: its sso.yaml runs here,
      // against the restored database, once it answers its health checks (nothing runs it when the owner starts it).
      if (ssoSetupAfterDatabase && restoredIntent.desiredState === 'stopped') {
        stepAfterInstall = 'its setup after the restore';
        let ssoMessage: string | null;
        try {
          await waitForRestoredContainers(appId, manifest, (await readInstallMetadata(appId))?.containers);
          ssoMessage = await runSsoSetupAfterDatabase(appId, manifest);
        } catch (error) {
          ssoMessage = `setup/sso.yaml did not run: ${errorText(error)}. Start ${appId}, then turn YouEye ID sign-in for `
            + 'it off and on again';
        }
        if (ssoMessage) onEvent({ step, totalSteps, status: 'progress', stage: 'sso', message: ssoMessage,
          progress: Math.round((step / totalSteps) * 100) });
      }
    }

    // All archived data/runtime configuration has been applied. Rewrite only
    // credential-bearing mappings, prove runtime/verifier agreement, then ready.
    stepAfterInstall = 'the credential check';
    await operateAppCredential(appId, { action: 'reconcile' });

    // Before the health check: connecting its AI restarts the app.
    if (ai.connect) {
      stepAfterInstall = 'connecting its AI';
      const say = (message: string, aiOff = false) => onEvent({ step, totalSteps, status: 'progress', stage: 'restore-ai', message,
        progress: Math.round((step / totalSteps) * 100), ...(aiOff ? { aiOff: appId } : {}) });
      say(`Connecting ${appId} to YouEye AI again...`);
      const { connectRestoredManagedAI } = await import('@/lib/market/managed-ai');
      const failed = await connectRestoredManagedAI(appId, ai.connect, ai.archive);
      if (failed && ai.connect.on) say(`${appId} is back with AI off (${failed}). Turn AI on in its AI settings.`, true);
    }

    // ── Step 7: Restore routing ─────────────────────────────
    emit('restore-routing', `Restoring routes for ${appId}...`);
    stepAfterInstall = 'restoring its routes';

    // The install above wrote every route of the app from its manifest (its own and its other web addresses), each
    // behind the app's gate. The routes kept in the backup (`caddy/routes.json`) are a record only: written again
    // they would come back without the gate, to an old address.

    // ── Step 8: Verify the exact restored state ───────────────
    // Shared databases and volumes were restored before install. For an
    // app-owned database, dependants were stopped while the logical dump
    // replaced the freshly initialized database and then started exactly once.
    emit('restart', postInstallOwnDatabaseRestore
      ? `Verifying ${appId} after database restore...`
      : `Verifying restored ${appId}...`);
    stepAfterInstall = 'its health check';

    let healthy = false;
    if (restoredIntent.desiredState === 'stopped') {
      if (containers.length > 0) await new Promise(resolve => setTimeout(resolve, 3000));
      // Installer health and credential probes ran while access remained pending.
      // A deliberately stopped app is complete only after exact quiescence.
      const metadata = await readInstallMetadata(appId);
      healthy = containers.length > 0 && metadata?.enabled === false
        && metadata.desiredState === 'stopped' && metadata.serviceCredentialState === 'ready';
      for (const name of containers) {
        if (await containerState(name) !== 'Stopped') healthy = false;
      }
    }
    if (restoredIntent.desiredState === 'running') {
      // Each container's own check, with its manifest's timeout (Immich: 180 s): an app that loads a large database
      // after its restart is slow, not broken. Then the app's own probe, of this app only.
      const started = Date.now();
      await waitForRestoredContainers(appId, manifest, (await readInstallMetadata(appId))?.containers);
      for (let attempt = 1; attempt <= RESTORE_PROBE_ATTEMPTS; attempt++) {
        if ((await probeInstalledApp(appId)).state === 'running') {
          healthy = true;
          break;
        }
        if (attempt < RESTORE_PROBE_ATTEMPTS) await new Promise(resolve => setTimeout(resolve, RESTORE_PROBE_DELAY_MS));
      }
      onEvent({ step, totalSteps, status: 'progress', stage: 'restart',
        message: `${appId} answered its health checks after ${Math.round((Date.now() - started) / 1000)} s`,
        progress: Math.round((step / totalSteps) * 100) });
    }
    if (!healthy) throw new Error(`${appId} did not pass its post-restore health check`);
    stepAfterInstall = 'its setup after the restore';

    // sso.yaml after an own-database dump: the install left it (it would have written the YouEye ID client into the
    // empty database the dump then replaced). Its failure is a warning, as in an install with data that came back.
    if (ssoSetupAfterDatabase && postInstallOwnDatabaseRestore && restoredIntent.desiredState !== 'stopped') {
      const ssoMessage = await runSsoSetupAfterDatabase(appId, manifest);
      if (ssoMessage) onEvent({ step, totalSteps, status: 'progress', stage: 'sso', message: ssoMessage,
        progress: Math.round((step / totalSteps) * 100) });
    }

    // The restored database holds the app's own acceleration setting from the backup's box: the `gpu` setup file runs
    // again for this box's GPU (or none). Left for the GPU watch when it cannot run now; never fails the restore.
    if (postInstallOwnDatabaseRestore) {
      const { rerunGpuSetupAfterRestore } = await import('@/lib/market/app-gpu');
      await rerunGpuSetupAfterRestore(appId, manifest)
        .catch((error) => logOperationFailure(`setup/gpu.yaml of ${appId} after its restore`, error));
    }

    // Its connections come back approved and active, as they were. A failure does not undo the restore.
    stepAfterInstall = 'restoring its connections';
    for (const connection of await restoreAppConnections(appId, connections)) {
      if (connection.status === 'wired' || connection.status === 'left') continue;
      onEvent({ step, totalSteps, status: 'progress', stage: 'restore-connections',
        message: connection.status === 'waiting-start'
          ? `Connection ${connection.from} → ${connection.to} is approved; it is set up when ${connection.waitingFor} starts`
          : connection.status === 'setup-failed'
          ? `Connected ${connection.from} → ${connection.to}, but setup failed: ${connection.reason}`
          : connection.status === 'waiting'
          ? `Connection ${connection.from} → ${connection.to} waits for ${connection.to} to be installed`
          : `Connection ${connection.from} → ${connection.to} could not be restored; connect the two apps again`,
        progress: Math.round((step / totalSteps) * 100) });
    }

    // Final completion event
    onEvent({
      step: totalSteps,
      totalSteps,
      status: 'completed',
      stage: 'completed',
      message: `${appId} restored successfully`,
      progress: 100,
    });
  } catch (error) {
    if (!installedDuringRestore && createdRecoveryStorage.length > 0) {
      await deleteCreatedRecoveryStorage(appId, createdRecoveryStorage).catch(() => undefined);
    }
    if (!installedDuringRestore) {
      await discardRestoredAppData(appId, placed).catch(cleanupError =>
        logOperationFailure(`Cleanup after the failed restore of ${appId}`, cleanupError));
    }
    if (rollbackArchive && protectCurrentState) {
      onEvent({ step, totalSteps, status: 'progress', stage: 'rollback', message: `Restore failed; returning ${appId} to its previous state`, progress: Math.round((step / totalSteps) * 100) });
      const outcome = await rollBackAppRestore(appId, error, { archivePath: rollbackArchive, passphrase, encryption: rollbackEncryption },
        (message) => onEvent({ step, totalSteps, status: 'progress', stage: 'rollback', message,
          progress: Math.round((step / totalSteps) * 100) }), undefined, undefined, notedConnections);
      retainRollbackPoint = outcome.keepRollbackPoint;
      throw outcome.error;
    }
    // A rollback's restore keeps what it reinstalled: the app is back from its earlier state, only unchecked.
    if (installedDuringRestore && run.keepReinstalled) throw new RestoredAppKeptError(appId, stepAfterInstall, errorText(error));
    // The app was not installed before: what the restore installed goes, as the first removal above would take it. Its
    // access record stays (closed as deleted, the backup could not be restored again, also not after a cut restore)
    // and so does the backup's AI connection, whose key the next restore can go on with.
    if (installedDuringRestore) {
      const left = await removeFailedRestore(appId, ai.keep);
      if (left) throw new Error(`${errorText(error)}. ${left}`, { cause: error });
    }
    throw error;
  } finally {
    // Clean up staging directory
    try {
      if (existsSync(stagingDir)) {
        await rm(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // Best effort
    }
    if (protectCurrentState && !retainRollbackPoint) await rm(rollbackRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Remove what a failed restore installed of an app that was not there before, keeping what the next restore needs.
 * Answers a sentence when the app is still installed; the log has why.
 */
async function removeFailedRestore(appId: string, keptAI: string[]): Promise<string | null> {
  try {
    const removal = await uninstallApp(appId, { keepData: false, preserveAdmission: true, preserveManagedAI: keptAI, keepVault: true });
    if (removal.success) return null;
    throw new Error(removal.errors.join('; ') || 'it did not finish');
  } catch (error) {
    logOperationFailure(`Removing what the failed restore of ${appId} installed`, error);
    const still = await readInstallMetadata(appId).then(Boolean, () => true);
    return still ? `${appId} is still installed as the restore left it: restore it again, or remove it in Settings → Apps.` : null;
  }
}

/**
 * Put the app back from the rollback point a failed restore made, tried twice. Returns the error the failed restore
 * ends with, and whether the rollback point stays on the box.
 * - The rollback restored the app: the point goes.
 * - The rollback reinstalled the app, then a step failed (`RestoredAppKeptError`): the app stays installed, no second
 *   attempt (it would remove the app again); the point stays, in case the app's data is not all back.
 * - Both attempts failed before the app was back: the app is not installed. The point stays and a Health issue says
 *   so and how to restore the app. (When both failed before they removed what the failed restore installed, that app
 *   is still there and stays: no issue, the message says so.)
 */
async function rollBackAppRestore(
  appId: string,
  failure: unknown,
  point: Pick<AppRestoreConfig, 'archivePath' | 'passphrase' | 'encryption'>,
  progress: (message: string) => void,
  restore: (config: AppRestoreConfig, run: AppRestoreRun, onEvent: BackupEventCallback) => Promise<void>
    = (config, run, onEvent) => restoreAppOnce(config, onEvent, false, run),
  isInstalled: (appId: string) => Promise<boolean> = async (id) => Boolean(await readInstallMetadata(id)),
  connections: NonNullable<AppRestoreRun['connections']> = [],
): Promise<{ error: Error; keepRollbackPoint: boolean }> {
  const failed = errorText(failure);
  let aiOff = '';
  const attempts: string[] = [];
  for (let attempt = 1; attempt <= APP_ROLLBACK_ATTEMPTS; attempt++) {
    try {
      await restore({ appId, ...point }, { criticalIssuesChecked: true, keepReinstalled: true, ...(connections.length ? { connections } : {}) },
        (event) => { if (event.aiOff) aiOff = `. ${event.message}`; });
      return { error: new Error(`Restore failed and ${appId} was returned to its previous state: ${failed}${aiOff}`), keepRollbackPoint: false };
    } catch (rollbackError) {
      if (rollbackError instanceof RestoredAppKeptError) {
        return { keepRollbackPoint: true, error: new Error(`Restore failed (${failed}); ${appId} is back from its state `
          + `before the restore, but ${rollbackError.failedStep} failed: ${rollbackError.reason}. Its state from before `
          + `the restore is also kept in ${point.archivePath}.`) };
      }
      logOperationFailure(`Rollback of the restore of ${appId} (attempt ${attempt} of ${APP_ROLLBACK_ATTEMPTS})`, rollbackError);
      const message = errorText(rollbackError);
      if (!attempts.includes(message)) attempts.push(message);
      if (attempt < APP_ROLLBACK_ATTEMPTS) progress(`Returning ${appId} to its previous state failed (${message}); trying once more`);
    }
  }
  const rolledBack = `rollback also failed (${attempts.join('; then: ')})`;
  // Both attempts can fail before they removed what the failed restore had installed: then the app is still there,
  // as the restore left it, and stays.
  if (await isInstalled(appId).catch(() => false)) {
    return { keepRollbackPoint: true, error: new Error(`Restore failed (${failed}); ${rolledBack}. ${appId} is installed `
      + `as the restore left it; its state from before the restore is kept in ${point.archivePath}.`) };
  }
  await reportAppNotRestored(appId, `The restore of ${appId} failed (${failed}), and putting back ${appId} as it was `
    + `failed twice (${attempts.join('; then: ')}). Its state from before the restore was kept on the box in `
    + `${point.archivePath}, until it is removed in Settings → Backup.`);
  return { keepRollbackPoint: true, error: new Error(`Restore failed (${failed}); ${rolledBack}. `
    + `${appId} is not installed: its state from before the restore is kept in ${point.archivePath}. Restore it again `
    + 'from a recovery point in Settings → Backup.') };
}

/**
 * An app a restore removed and could not put back: an error in Health (`app.<id>.restore-failed`) that says where its
 * state from before the restore is and how to restore it. The next install or restore of the app resolves it.
 */
export async function reportAppNotRestored(appId: string, detail: string): Promise<void> {
  await observeIssue({
    id: `app.${appId}.restore-failed`,
    severity: 'error',
    source: 'backup',
    title: `${appId} is not installed: its restore and the way back both failed`,
    body: `${detail} ${appId} is not installed. Restore it again from a recovery point in Settings → Backup; this `
      + `issue closes once ${appId} is installed again.`,
    learnMore: '/settings/backup',
    debounce: 1,
  }).catch((issueError) => logOperationFailure(`Health issue for the failed restore of ${appId}`, issueError));
}

/**
 * After the restore restarted the app: each container with a web, TCP or command health check, in start order, waits for it
 * with its own manifest timeout. A database's `pg_isready` was already waited for before the dump was loaded.
 */
export async function waitForRestoredContainers(
  appId: string,
  manifest: Pick<AppManifest, 'containers'>,
  recorded: Parameters<typeof containerTargets>[0],
  wait: typeof waitForHealthCheck = waitForHealthCheck,
): Promise<void> {
  const specs = new Map(manifest.containers.map(spec =>
    [getContainerName(appId, spec.name, manifest.containers.length), spec]));
  const ordered = recorded?.length
    ? orderContainers(containerTargets(recorded), 'start').map(target => target.name)
    : [...specs.keys()];
  for (const name of ordered) {
    const spec = specs.get(name);
    const check = spec?.healthCheck;
    if (!spec || !check || check.type === 'postgres') continue;
    if (!await wait(name, check, spec.port)) {
      throw new Error(`${name} did not pass its health check within ${Math.round(check.timeout / 1000)} s`);
    }
  }
}

/**
 * The app's sso.yaml after its own database came back from the dump, with the installed variables and client (as the
 * sign-in switch runs it). Returns a warning to show, or null when it ran (or there is nothing to run).
 */
async function runSsoSetupAfterDatabase(appId: string, manifest: AppManifest): Promise<string | null> {
  const { runSetup, setupFor } = await import('@/lib/market/setup-runner');
  const file = setupFor(manifest, 'sso');
  const meta = await readInstallMetadata(appId);
  if (!file || !meta?.enableSSO) return null;
  try {
    const { installedSetupVariables, setupContainers } = await import('@/lib/market/setup-context');
    await runSetup(manifest, 'sso', { appId, containers: setupContainers(manifest, meta),
      variables: await installedSetupVariables(manifest, meta) });
    return `${file.name} ran after the database was restored`;
  } catch (error) {
    logOperationFailure(`${file.name} of ${appId} after its database was restored (the restore goes on)`, error);
    return `${file.name} failed: turn YouEye ID sign-in for ${manifest.metadata.name} off and on again in its settings`;
  }
}

/**
 * Restore a shared PostgreSQL database from a SQL dump.
 * Creates the user and database, then pipes the dump.
 */
async function restoreSharedDatabase(
  appId: string,
  database: string,
  user: string,
  dumpPath: string,
  manifest: Parameters<typeof resolveSharedDatabasePasswordFile>[0],
  onEvent: BackupEventCallback,
  step: number,
  totalSteps: number
): Promise<void> {
  // Read the password from restored secrets
  const secretName = appSecretNameFromFile(resolveSharedDatabasePasswordFile(manifest));
  let dbPassword = await readAppSecret(appId, secretName) ?? '';

  if (!dbPassword) {
    const { generatePassword } = await import('@/lib/infrastructure/secrets');
    dbPassword = generatePassword(32);
    await writeAppSecret(appId, secretName, dbPassword);
  }

  await replacePlatformAppDatabase({
    database,
    user,
    password: dbPassword,
    dump: await readFile(dumpPath),
  });
  onEvent({ step, totalSteps, status: 'progress', stage: 'restore-database', message: `Database restored for ${appId}` });
}

/** The container names `backupMetaContainers` wrote into `youeye.backup.app-meta.v1` (plain strings). */
export function restoredBackupContainers(value: unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .filter((name: unknown): name is string => typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(name));
}

/**
 * Refuse, before anything is reinstalled, a restore that would need a native app's package again (its runtime is not
 * in the backup) from a manifest that names none: a backup made before 0.6.20 of an app installed from the channel.
 */
export function assertNativeRestorable(
  manifest: Pick<AppManifest, 'containers' | 'version'>, appId: string, runtimeInstances: Record<string, unknown>,
): void {
  for (const container of manifest.containers) {
    if (container.type !== 'lxd') continue;
    const name = getContainerName(appId, container.name, manifest.containers.length);
    if (runtimeInstances[name] || container.source?.package) continue;
    throw new Error(`The backup of ${appId} ${manifest.version} has no app runtime, and its manifest names no package to install `
      + 'it from (it was installed from the release channel before YouEye 0.6.20). Update YouEye\'s Market first, then restore.');
  }
}
