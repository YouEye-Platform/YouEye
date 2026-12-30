/**
 * Per-app backup orchestrator.
 *
 * Backs up a single installed app:
 * 1. Read install metadata + frozen manifest
 * 2. Extract Caddy routes for the app's subdomain
 * 3. Dump databases (shared and/or own PostgreSQL)
 * 4. Stage all metadata, configs, and DB dumps
 * 5. Call Spine for live volume backup + archive + encrypt
 * 6. Poll Spine status and relay events via onEvent
 */

import { readFile, writeFile, mkdir, rm } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { spineClient } from '@/lib/spine/client';
import { readInstallMetadata } from '@/lib/market/metadata';
import { readFrozenUpdateManifest } from '@/lib/market/frozen-manifest';
import { getRoutes } from '@/lib/caddy/client';
import type {
  AppBackupConfig,
  BackupEncryption,
  BackupEvent,
  BackupEventCallback,
  ManifestBackupSection,
} from './types';
import { BACKUP_STAGING_ROOT, runningContainers, volumeMappings } from './workspace';
import { readCurrentBackupSourceIdentity } from './compatibility';
import { dumpAppOwnedPostgresDatabase, dumpPostgresDatabase, PLATFORM_POSTGRES_ADMIN, PLATFORM_POSTGRES_CONTAINER } from './postgres';
import { resolveOwnPostgres } from './manifest-values';
import { withAppLifecycle } from '@/lib/market/update-admission';
import { withSystemContainerLock } from '@/lib/infrastructure/system-container-lock';
import { appServiceCredentials } from '@/lib/apps/service-credential-store';
import { runWithBackupAdmission } from './admission';
import type { StorageVolumeMeta } from '@/lib/market/types';

const STAGING_BASE = path.join(BACKUP_STAGING_ROOT, 'create');
const YOUEYE_DATA_DIR = '/var/lib/youeye';

/**
 * The Incus volumes an app backup exports: the app's own, once each. Never an attachment (another app's volume), the
 * raw data of an app-owned PostgreSQL (its logical dump is the backup), or a shared folder: that belongs to the
 * household, not to this app (its own copy is the backup set's `youeye/shared/<group>/` entry, when the owner backs
 * up shared folders), so restoring one app never brings an old copy back for every app on it.
 */
export function appBackupVolumes(
  volumes: StorageVolumeMeta[],
  logicalDatabaseContainer: string | null,
): Array<{ pool: string; name: string }> {
  return [...new Map(volumes
    .filter((volume) => volume.backup !== false && !volume.attachmentOnly && !volume.sharedGroup && volume.containerName !== logicalDatabaseContainer)
    .map((volume) => [`${volume.pool}/${volume.name}`, { pool: volume.pool, name: volume.name }])).values()];
}

/**
 * Back up a single installed app.
 *
 * Uses live (freeze-based) backup via Spine so the app containers
 * are only briefly paused rather than fully stopped.
 */
export async function backupApp(
  config: AppBackupConfig,
  onEvent: BackupEventCallback
): Promise<BackupEncryption | undefined> {
  return runWithBackupAdmission(() => backupAppUnderLifecycle(config, onEvent),
    work => withAppLifecycle(config.appId, work));
}

/** Returns how Spine encrypted the archive (undefined from a Spine that does not say: the parameters before 0.6.15). */
async function backupAppUnderLifecycle(
  config: AppBackupConfig,
  onEvent: BackupEventCallback,
): Promise<BackupEncryption | undefined> {
  const { appId } = config;
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const stagingDir = path.join(STAGING_BASE, `app-${appId}-${timestamp}`);

  // Estimate total steps
  const totalSteps = 6; // metadata, manifest, caddy, db dump, spine backup, completion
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
    // Create staging directory
    await mkdir(path.join(stagingDir, 'databases'), { recursive: true });
    await mkdir(path.join(stagingDir, 'secrets'), { recursive: true });
    await mkdir(path.join(stagingDir, 'caddy'), { recursive: true });

    // ── Step 1: Read install metadata ──────────────────────
    emit('read-metadata', `Reading install metadata for ${appId}...`);
    const installMeta = await readInstallMetadata(appId);
    if (!installMeta) {
      throw new Error(`No install metadata found for app: ${appId}`);
    }
    const { exportAppAdmission } = await import('@/lib/admission/backup');
    await writeFile(path.join(stagingDir, 'admission.json'), JSON.stringify(await exportAppAdmission(appId), null, 2));
    // Its approved connections, which a restore puts back.
    const { exportAppConnections } = await import('./app-connections');
    await writeFile(path.join(stagingDir, 'connections.json'), JSON.stringify(await exportAppConnections(appId), null, 2));
    await writeFile(
      path.join(stagingDir, 'install.json'),
      JSON.stringify(installMeta, null, 2)
    );

    // ── Step 2: Fetch and freeze manifest ──────────────────
    emit('fetch-manifest', `Fetching manifest for ${appId}...`);
    let backupSection: ManifestBackupSection | undefined;
    let manifestVersion = installMeta.installedVersion || 'unknown';
    let frozenManifest: Awaited<ReturnType<typeof readFrozenUpdateManifest>> | null = null;
    try {
      const manifest = await readFrozenUpdateManifest(appId, installMeta.installedVersion);
      frozenManifest = manifest;
      // Save a frozen copy of the manifest
      await writeFile(
        path.join(stagingDir, 'manifest.json'),
        JSON.stringify(manifest, null, 2)
      );
      manifestVersion = manifest.version || manifestVersion;

      // Extract backup section
      if (manifest.backup) backupSection = manifest.backup as ManifestBackupSection;
    } catch (error) {
      throw new Error(`Could not freeze the installed manifest for ${appId}: ${error}`);
    }

    // ── Step 3: Extract Caddy routes ───────────────────────
    emit('caddy-routes', `Extracting Caddy routes for ${appId}...`);
    try {
      const allRoutes = await getRoutes();
      const hostname = installMeta.subdomain && installMeta.domain
        ? `${installMeta.subdomain}.${installMeta.domain}`
        : undefined;

      const containerNames = installMeta.containers.map((c) => c.containerName);
      // The app's other web addresses (`routes:`) too: a record of what it had (restore writes them from the manifest).
      const { routeHosts } = await import('@/lib/market/app-routes');
      const hostnames = new Set([...(hostname ? [hostname] : []), ...routeHosts(installMeta)]);

      const appRoutes = allRoutes.filter(route => {
        if (route.hostname && hostnames.has(route.hostname)) return true;
        // Also match by upstream container name
        return containerNames.some((c: string) => route.upstream === c);
      });

      if (appRoutes.length > 0) {
        await writeFile(
          path.join(stagingDir, 'caddy', 'routes.json'),
          JSON.stringify(appRoutes, null, 2)
        );
      }
    } catch (err) {
      onEvent({
        step,
        totalSteps,
        status: 'progress',
        stage: 'caddy-routes',
        message: `Warning: Could not extract Caddy routes: ${err}`,
      });
    }

    // ── Step 4: Dump databases ─────────────────────────────
    emit('dump-databases', `Dumping databases for ${appId}...`);

    // Shared PostgreSQL dump
    const manifest = frozenManifest;

    if (typeof installMeta.databaseName === 'string') {
      try {
        const database = installMeta.databaseName;
        // Once no System update rebuilds PostgreSQL (system-container-lock.ts), and none starts during the dump.
        const dump = await withSystemContainerLock(PLATFORM_POSTGRES_CONTAINER, () => dumpPostgresDatabase({
          container: PLATFORM_POSTGRES_CONTAINER,
          database,
          user: PLATFORM_POSTGRES_ADMIN,
        }));
        await writeFile(path.join(stagingDir, 'databases', `${appId}-shared.sql`), dump);
      } catch (err) {
		throw new Error(`Required shared database dump failed for ${appId}: ${err}`);
      }
    }

    // Own PostgreSQL dump (from manifest backup section)
    let ownPostgresMajor: number | undefined;
    if (backupSection?.ownPostgres) {
      const { container, database, user } = resolveOwnPostgres(backupSection.ownPostgres, appId);
      try {
        const { dump, serverVersion } = await dumpAppOwnedPostgresDatabase({ container, database, user,
          ownedContainers: installMeta.containers.map((c: any) => c.containerName),
        });
        ownPostgresMajor = serverVersion ? Math.floor(serverVersion / 10000) : undefined;
        await writeFile(path.join(stagingDir, 'databases', `${appId}-own.sql`), dump);
      } catch (err) {
		throw new Error(`Required application database dump failed for ${appId}: ${err}`);
      }
    }

    // Write backup-meta.json
    const sourceIdentity = config.sourceIdentity ?? await readCurrentBackupSourceIdentity();

    await writeFile(
      path.join(stagingDir, 'backup-meta.json'),
      JSON.stringify({
        schema: 'youeye.backup.app-meta.v1',
        appId,
        appVersion: manifestVersion,
        serviceCredential: await appServiceCredentials.projection(appId),
        source: sourceIdentity,
        timestamp: new Date().toISOString(),
        emptyOnRestore: emptyOnRestore(installMeta.storageVolumes ?? []),
        containers: backupMetaContainers(installMeta.containers),
        subdomain: installMeta.subdomain,
        domain: installMeta.domain,
        // The PostgreSQL major the app's own database dump was made with (since 0.6.22; older readers ignore it): a
        // restore refuses to load it into an older engine.
        ...(ownPostgresMajor ? { ownPostgresMajor } : {}),
      }, null, 2)
    );

    // ── Step 5: Call Spine for live volume backup ───────────
    emit('spine-backup', `Starting live volume backup for ${appId}...`);

    // Host paths now contain only protected YouEye metadata/secrets. App
    // persistence is exported from Incus custom volumes below.
    const volumePaths: string[] = [];

    // Secrets directory
    const secretsPath = path.join(YOUEYE_DATA_DIR, `app-${appId}`);
    if (existsSync(secretsPath)) {
      volumePaths.push(secretsPath);
    }

    // Get container names for runtime quiescing (object and historical string
    // metadata both normalize to the exact Incus instance name here).
    const volumeContainerNames = installMeta.containers.map((c: any) =>
      c.containerName
    );

    // An app-owned PostgreSQL container is recovered from the required logical
    // dump above. Exporting its crash-consistent raw data volume as well would
    // replay an old database runtime before importing that dump.
    const logicalDatabaseContainer = backupSection?.ownPostgres
      ? resolveOwnPostgres(backupSection.ownPostgres, appId).container
      : null;

    // Start backup on Spine with live mode (freeze instead of stop)
    const spineResult = await spineClient.startBackup({
      target_path: config.targetPath,
      passphrase: config.passphrase,
      use_stored_passphrase: config.useStoredPassphrase,
      containers: await runningContainers(volumeContainerNames),
      volume_mappings: volumeMappings(volumePaths),
      incus_runtimes: installMeta.containers.map((container) => ({
        name: container.containerName,
        type: container.type,
      })),
      incus_volumes: appBackupVolumes(installMeta.storageVolumes ?? [], logicalDatabaseContainer),
      staging_dir: stagingDir,
      hostname: `app-${appId}`,
      backup_type: 'app',
      app_id: appId,
    });

    // Poll Spine status until complete
    const backupId = spineResult.backup_id;
    let completed = false;
    let terminalError = '';
    let encryption: BackupEncryption | undefined;
    const pollInterval = 2000;
    const maxPollTime = 30 * 60 * 1000;
    const startTime = Date.now();

    while (!completed && Date.now() - startTime < maxPollTime) {
      await new Promise(resolve => setTimeout(resolve, pollInterval));

      try {
        const status = await spineClient.getBackupStatus();
        if (status.backup_id !== backupId) continue;

        onEvent({
          step,
          totalSteps,
          status: 'progress',
          stage: status.stage || 'spine-backup',
          message: status.message,
          progress: status.progress,
        });

        if (status.status === 'completed') {
          completed = true;
          encryption = status.encryption;
          emit('completed', `Backup of ${appId} completed successfully`, 'completed');
          onEvent({
            step: totalSteps,
            totalSteps,
            status: 'completed',
            stage: 'completed',
            message: `Backup of ${appId} completed successfully`,
            archivePath: status.archive_path,
            archiveSize: status.archive_size,
            progress: 100,
          });
        } else if (status.status === 'failed') {
          completed = true;
          terminalError = status.error || `Backup of ${appId} failed`;
          onEvent({
            step,
            totalSteps,
            status: 'error',
            stage: 'spine-backup',
            message: `Backup of ${appId} failed`,
            detail: status.error,
          });
        }
      } catch (err) {
        onEvent({
          step,
          totalSteps,
          status: 'progress',
          stage: 'spine-backup',
          message: `Polling Spine status... (${err})`,
        });
      }
    }

    if (terminalError) throw new Error(await (await import('./leftovers')).withRestoreCopiesHint(terminalError));

    if (!completed) {
      onEvent({
        step,
        totalSteps,
        status: 'error',
        stage: 'timeout',
        message: `App backup for ${appId} timed out after 30 minutes`,
      });
      throw new Error(`App backup for ${appId} timed out after 30 minutes`);
    }
    return encryption;
  } finally {
    // Clean up staging directory
    try {
      if (existsSync(stagingDir)) {
        await rm(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // Best effort
    }
  }
}

/** `containers` in `youeye.backup.app-meta.v1`: the installed containers' names, as plain strings. */
export function backupMetaContainers(containers: ReadonlyArray<{ containerName: string }>): string[] {
  return containers.map((container) => container.containerName);
}

export function emptyOnRestore(volumes: StorageVolumeMeta[]) {
  return volumes.filter(v => v.backup === false && !v.attachmentOnly && !v.sharedGroup)
    .map(({ pool, name, containerPath }) => ({ pool, name, containerPath }));
}
