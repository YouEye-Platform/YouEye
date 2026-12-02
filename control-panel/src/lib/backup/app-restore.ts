/**
 * Per-app restore orchestrator.
 *
 * Restores a single app from a backup archive:
 * 1. Call Spine to decrypt + extract archive to staging
 * 2. Read backup-meta.json — validate app ID
 * 3. Read frozen manifest + install.json from staging
 * 4. Uninstall current app if it exists
 * 5. Restore secrets to /var/lib/youeye/app-{appId}/secrets/
 * 6. Restore database from dump
 * 7. Reinstall app via engine (restoreMode)
 * 8. Call Spine to restore volume data
 * 9. Restart containers to pick up restored data
 * 10. Health check
 */

import { readFile, mkdir, rm, readdir } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { spineClient } from '@/lib/spine/client';
import { incusRequest } from '@/lib/incus/server';
import { containerState, stopContainerOrForce, stopTimeoutSec, waitForOperation } from '@/lib/incus/snapshot';
import { containerTargets, orderContainers, type ContainerRole } from '@/lib/apps/container-order';
import { readInstallMetadata, removeInstallMetadata, removeInstallMetadataRecord } from '@/lib/market/metadata';
import { uninstallApp } from '@/lib/market/uninstaller';
import { installApp } from '@/lib/market/engine';
import { getContainerName } from '@/lib/market/engine-helpers';
import type { AppManifest, InstallConfig } from '@/lib/market/types';
import { addRoute } from '@/lib/caddy/client';
import type {
  AppRestoreConfig,
  BackupEvent,
  BackupEventCallback,
} from './types';
import { BACKUP_STAGING_ROOT, runningContainers } from './workspace';
import { assessBackupCompatibility, readCurrentBackupSourceIdentity } from './compatibility';
import { dropPlatformAppDatabase, replacePlatformAppDatabase, restoreOwnPostgresDatabase } from './postgres';
import { backupApp } from './app-backup';
import { probeInstalledApps } from '@/lib/market/app-prober';
import { resolveOwnPostgres, resolveSharedDatabasePasswordFile } from './manifest-values';
import { finishTracking, startTracking, trackEvent } from '@/lib/market/install-tracker';
import { beginContainerMaintenance } from '@/lib/maintenance/container-maintenance';
import { deleteCreatedRecoveryStorage, listStorageLocations } from '@/lib/market/storage';
import { withAppInventory, withAppLifecycle } from '@/lib/market/update-admission';
import { prepareRestoredAppCredential } from '@/lib/apps/service-credential-bridge';
import { operateAppCredential } from '@/lib/apps/service-credential-operations';
import { logOperationFailure, sanitiseInstallEvent } from '@/lib/market/install-tracker';
import { readAppRestoreIntent } from './app-restore-intent';
import { getAdmissionPolicy } from '@/lib/admission/store';
import { readRestoredManagedAI } from '@/lib/market/restored-managed-ai';
import { resolveOwnPostgresRestore } from './own-postgres-restore';
import { appSecretNameFromFile, readAppSecret, writeAppSecret } from '@/lib/infrastructure/secrets';

const STAGING_BASE = path.join(BACKUP_STAGING_ROOT, 'restore');
const RESTORE_CONTAINER_STATE_ATTEMPTS = 5;
const RESTORE_CONTAINER_STATE_DELAY_MS = 1500;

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
      const response = await incusRequest('PUT', `/1.0/instances/${encodeURIComponent(container)}/state`, {
        action: 'start', timeout: 60,
      });
      if (response.type === 'async' && response.operation) await waitForOperation(response.operation, 60);
      if (response.type !== 'error' && (await runningContainers([container])).includes(container)) return;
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
 * Restore a single app from a backup archive.
 */
export async function restoreApp(
  config: AppRestoreConfig,
  onEvent: BackupEventCallback,
  protectCurrentState = true,
): Promise<void> {
  return withAppInventory(() => withAppLifecycle(config.appId, () => restoreAppOnce(config, onEvent, protectCurrentState)));
}

async function restoreAppOnce(
  config: AppRestoreConfig,
  onEvent: BackupEventCallback,
  protectCurrentState: boolean,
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
  let createdRecoveryStorage: Array<{ pool: string; name: string }> = [];
  const placed: Parameters<typeof discardRestoredAppData>[1] = { volumes: false, database: null };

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
    const backedUpAI = readRestoredManagedAI(appId, backedUpInstallMeta?.aiConnection);

    // Freeze and validate the manifest input before removing the current app.
    const { validateAppAdmissionRestore } = await import('@/lib/admission/backup');
    const admissionPath = path.join(stagingDir, 'admission.json');
    if (!existsSync(admissionPath)) throw new Error('Backup is missing versioned admission ownership metadata');
    const admissionBackup = await validateAppAdmissionRestore(JSON.parse(await readFile(admissionPath, 'utf8')), appId);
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
    const { approvedConnectionsOf, mergeConnections, readBackupConnections, restoreAppConnections } = await import('./app-connections');
    const connectionsPath = path.join(stagingDir, 'connections.json');
    const connections = mergeConnections(
      readBackupConnections(existsSync(connectionsPath) ? JSON.parse(await readFile(connectionsPath, 'utf8')) : undefined, appId),
      await approvedConnectionsOf(appId),
    );

    // ── Step 3: Uninstall current app if exists ────────────
    emit('uninstall', `Removing existing installation of ${appId}...`);
    const currentMeta = await readInstallMetadata(appId);
    if (currentMeta && protectCurrentState) {
      onEvent({ step, totalSteps, status: 'progress', stage: 'rollback-point', message: `Protecting the current ${appId} state before restore`, progress: Math.round((step / totalSteps) * 100) });
      rollbackEncryption = await backupApp({ appId, targetPath: rollbackRoot, passphrase }, () => undefined);
      const rollbackDirectory = path.join(rollbackRoot, 'youeye', 'apps', appId);
      const rollbackFiles = (await readdir(rollbackDirectory)).filter(file => file.endsWith('.tar.enc')).sort().reverse();
      if (!rollbackFiles[0]) throw new Error(`Could not create a rollback point for ${appId}`);
      rollbackArchive = path.join(rollbackDirectory, rollbackFiles[0]);
    }
    if (currentMeta) {
      // The current installation owns the resources being removed (its install.json decides
      // which database and role delete-data drops).
      const removal = await uninstallApp(appId, { keepData: false,
        preserveAdmission: true, preserveManagedAI: backedUpAI });
      if (!removal.success) {
        throw new Error(`Could not clear the current ${appId} installation before restore`);
      }
    }

    const availableStorage = new Set((await listStorageLocations()).map((location) => location.id));
    if (!availableStorage.has('default')) throw new Error('Internal app storage is unavailable for restore');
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
    const incusRecovery = await spineClient.prepareIncusRecovery(stagingDir, poolMap);
    if (incusRecovery.status !== 'prepared') {
      throw new Error('Backup does not contain the required self-contained app runtime');
    }
    createdRecoveryStorage = incusRecovery.volumes.filter((volume) => volume.created);
    const runtimeImages = Object.fromEntries(
      incusRecovery.runtimes
        .filter((runtime) => runtime.type === 'oci' && runtime.fingerprint)
        .map((runtime) => [runtime.name, runtime.fingerprint!]),
    );
    const runtimeInstances = Object.fromEntries(
      incusRecovery.runtimes
        .filter((runtime) => runtime.type === 'lxd' && runtime.archive_path)
        .map((runtime) => [runtime.name, { archivePath: runtime.archive_path!, pool: 'default' }]),
    );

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
    // from before 0.6.20 (installed from the channel) pins none, and the channel is no source any more.
    assertNativeRestorable(manifest, appId, runtimeInstances);

    // Build install config from backed-up metadata
    const subdomain = (backedUpInstallMeta?.subdomain as string) || appId;
    const domain = (backedUpInstallMeta?.domain as string) || '';
    const selectedIntegrations = Array.isArray(backedUpInstallMeta?.selectedIntegrations)
      ? backedUpInstallMeta.selectedIntegrations.filter((value): value is string => typeof value === 'string')
      : undefined;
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
      // The host ports open when the backup was taken open again (none when it held none); one another app holds now
      // stays closed, with a warning.
      restoredPorts: Array.isArray(backedUpInstallMeta?.ports) ? backedUpInstallMeta.ports : [],
      ...(typeof backedUpAI?.modelGroupId === 'string'
        ? { aiSettings: { enabled: true, modelGroupId: backedUpAI.modelGroupId,
          ownerUserId: backedUpAI.ownerUserId, externalInstallationId: backedUpAI.externalInstallationId } }
        : {}),
    };

    // Run the install engine — it handles container creation, config files, etc.
    const installAbortController = startTracking(appId, manifest.metadata.name);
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
          restoredManagedAI: backedUpAI,
          restoredIdentity: restoredIntent.admission,
          desiredState: restoredIntent.desiredState,
          runtimeImages,
          runtimeInstances,
          recoveredNativeArtifacts: backedUpInstallMeta?.nativeArtifacts,
          recoveryCreatedStorage: createdRecoveryStorage.map((volume) => `${volume.pool}/${volume.name}`),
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
        if (await containerState(container) === 'Stopped') await startContainerAfterRestore(container);
        if (await containerState(container) !== 'Running') throw new Error('Application database is not running for logical restore');
        const { waitForPostgresHealth } = await import('@/lib/market/health');
        if (!await waitForPostgresHealth(container, adminUser, 60_000)) throw new Error('Application database did not become ready for logical restore');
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
    }

    // All archived data/runtime configuration has been applied. Rewrite only
    // credential-bearing mappings, prove runtime/verifier agreement, then ready.
    await operateAppCredential(appId, { action: 'reconcile' });

    // ── Step 7: Restore routing ─────────────────────────────
    emit('restore-routing', `Restoring routes for ${appId}...`);

    // Restore any additional routes captured with the app. The installer has
    // already recreated the primary manifest route.
    const routesPath = path.join(stagingDir, 'caddy', 'routes.json');
    if (existsSync(routesPath)) {
      const routes = JSON.parse(await readFile(routesPath, 'utf-8')) as unknown;
      if (!Array.isArray(routes)) throw new Error(`Backup routes for ${appId} are invalid`);
      for (const route of routes) {
        if (!route || typeof route !== 'object') throw new Error(`Backup routes for ${appId} are invalid`);
        const candidate = route as { hostname?: unknown; path?: unknown; upstream?: unknown; port?: unknown };
        try {
          await addRoute({
            hostname: String(candidate.hostname ?? ''),
            path: String(candidate.path ?? ''),
            upstream: String(candidate.upstream ?? ''),
            port: Number(candidate.port),
            appId,
          });
        } catch (err) {
          if (!(err instanceof Error && err.message.includes('already exists'))) throw err;
        }
      }
    }

    // ── Step 8: Verify the exact restored state ───────────────
    // Shared databases and volumes were restored before install. For an
    // app-owned database, dependants were stopped while the logical dump
    // replaced the freshly initialized database and then started exactly once.
    emit('restart', postInstallOwnDatabaseRestore
      ? `Verifying ${appId} after database restore...`
      : `Verifying restored ${appId}...`);

    if (containers.length > 0) await new Promise(resolve => setTimeout(resolve, 3000));

    let healthy = false;
    if (restoredIntent.desiredState === 'stopped') {
      // Installer health and credential probes ran while access remained pending.
      // A deliberately stopped app is complete only after exact quiescence.
      const metadata = await readInstallMetadata(appId);
      healthy = containers.length > 0 && metadata?.enabled === false
        && metadata.desiredState === 'stopped' && metadata.serviceCredentialState === 'ready';
      for (const name of containers) {
        if (await containerState(name) !== 'Stopped') healthy = false;
      }
    }
    for (let attempt = 0; restoredIntent.desiredState === 'running' && attempt < 3; attempt++) {
      const result = (await probeInstalledApps()).find(item => item.appId === appId);
      if (result?.state === 'running') {
        healthy = true;
        break;
      }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 3000));
    }
    if (!healthy) throw new Error(`${appId} did not pass its post-restore health check`);

    // Its connections come back approved and active, as they were. A failure does not undo the restore.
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
      try {
        await restoreAppOnce({ appId, archivePath: rollbackArchive, passphrase, encryption: rollbackEncryption }, () => undefined, false);
      } catch (rollbackError) {
        retainRollbackPoint = true;
        throw new Error(`Restore failed (${error}); rollback also failed (${rollbackError})`);
      }
      throw new Error(`Restore failed and ${appId} was returned to its previous state: ${error}`);
    }
    if (installedDuringRestore) {
      await uninstallApp(appId, { keepData: false }).catch(() => undefined);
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
