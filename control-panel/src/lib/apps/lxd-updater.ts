/**
 * LXD Container Updater (managed Pointer)
 *
 * Updates LXD containers (full Debian OS with Node.js apps) that are registered
 * in the AppDefinition system (definitions.ts). Uses snapshot → update → verify
 * → rollback pattern, operating on systemd services inside containers.
 *
 * NOTE: Market-installed native apps go through market/updater.ts which
 * provides migration support, variable context, and DB version tracking.
 * This file handles infrastructure LXD apps (UI) and the other AppDefinition entries.
 *
 * Includes apt upgrade to keep base OS current inside LXD containers.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appUpdateJournalStore, withAppLifecycle } from '@/lib/market/update-admission';
import { resolveNativeProduct, stageVerifiedProductArtifact } from '@/lib/market/native-artifact';
import { acceptProductSequence, installedYouEyeVersion, productReceipt, unmetYouEyeRequirement, youeyeRequirementRefusal } from '@/lib/releases/product-release';
import { compareReleases, displayRelease, releaseKey } from '@/lib/version';
import { compareToInstalledNative } from '@/lib/market/update-routing';
import { getCoreProvenance } from '@/lib/updates/provenance';
import { publishProductProjection, verifyProductProjection } from '@/lib/releases/product-projection';
import { pointerRelease, readPointerReleaseState, savePointerReleaseState, updateIdenticalPointerRelease } from '@/lib/pointer/release-metadata';
import { execShell, incusUploadLocalFile } from '@/lib/incus/server';
import {
  containerState,
  createSnapshot,
  restoreSnapshot,
  startContainer,
  deleteSnapshot,
  waitForContainerExec,
  getServiceWorkingDir,
  upgradeContainerOS,
  healthCheckViaExec,
} from '@/lib/incus/snapshot';
import { type AppDefinition } from './definitions';
import { markAppUpdated } from './update-cache';
export type UpdateStage =
  | 'starting'
  | 'snapshot'
  | 'stopping'
  | 'rebuilding'
  | 'starting-container'
  | 'verifying'
  | 'rolling-back'
  | 'completed'
  | 'failed';

export interface UpdateEvent {
  stage: UpdateStage;
  message: string;
  container?: string;
  progress?: number; // 0-100
  error?: string;
}
import { injectCaddyRootCA } from '@/lib/market/caddy-ca';
import { configurePointerService, waitForPointer } from '@/lib/pointer/lifecycle';

type EventEmitter = (event: UpdateEvent) => void;

const SNAPSHOT_NAME = 'pre-update';
// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Update a Control-Panel-managed LXD app to the release its product has on
 * the box's channel. Only Pointer qualifies: the UI is a member of the
 * System release and updates with it.
 */
export async function updateLXDApp(appDef: AppDefinition, emit: EventEmitter): Promise<void> {
  if (appDef.id !== 'pointer') {
    throw new Error(`${appDef.displayName} updates with the System release.`);
  }
  return withAppLifecycle(appDef.id, () => updateLXDAppUnderLifecycle(appDef, emit));
}

async function updateLXDAppUnderLifecycle(appDef: AppDefinition, emit: EventEmitter): Promise<void> {
  if (!appDef.lxdConfig) throw new Error(`App ${appDef.id} has no lxdConfig`);
  const containerName = appDef.containers[0].name;
  const { appDir: configuredAppDir, serviceName, healthEndpoint, migrationCommand } = appDef.lxdConfig;

  emit({ stage: 'starting', message: `Starting update for ${appDef.displayName}`, progress: 0 });

  // Resolve before any container mutation.
  const selected = await resolveNativeProduct('pointer');
  const before = await readPointerReleaseState();
  const installed = pointerRelease(before);
  if (installed?.manifestSHA256 === selected.manifestSHA256) {
    emit({ stage: 'completed', message: `${appDef.displayName} is already up to date (${displayRelease(selected.release.version)})`, progress: 100 });
    return;
  }
  acceptProductSequence(before.floors, selected, installed);
  // Only a newer build is an update (as pointerUpdateState offers it): the installed build under another
  // release name keeps its name. acceptProductSequence above refused an older build and other contents under its key.
  if (installed && compareReleases(selected.release, installed.release) === 0) {
    emit({ stage: 'completed', message: `${appDef.displayName} is already up to date (${displayRelease(installed.release.version)})`, progress: 100 });
    return;
  }
  // Without a recorded release (an older provenance record), the build is ordered as pointerUpdateState orders it
  // (compareToInstalledNative): the same package is the same build, nothing to install, and the name it was installed
  // with stays; an older build, or one the box can't order, is refused.
  if (!installed) {
    const legacy = await getCoreProvenance('app:pointer');
    if (legacy) {
      const order = compareToInstalledNative({
        key: legacy.key, artifactSHA256: legacy.artifact_sha256 ? [legacy.artifact_sha256] : null,
        version: legacy.version, installedAt: legacy.updated_at || null,
      }, {
        key: releaseKey(selected.release),
        artifactSHA256: selected.build.assets.find((asset) => asset.name === 'standalone.tar')?.sha256,
      });
      if (order === 0) {
        emit({ stage: 'completed', message: `${appDef.displayName} is already up to date (${displayRelease(legacy.version)})`, progress: 100 });
        return;
      }
      if (order === null || order < 0) {
        throw new Error(order === null
          ? `The channel offers ${appDef.displayName} ${displayRelease(selected.release.version)}; this box has ${displayRelease(legacy.version)}, installed without a recorded release, and can't tell that it is newer; waiting for a newer build`
          : `The channel offers ${appDef.displayName} ${displayRelease(selected.release.version)}; this box has ${displayRelease(legacy.version)}; waiting for the channel to catch up`);
      }
    }
  }
  // A release that needs a newer YouEye waits for the System update (pointerUpdateState doesn't offer it either).
  const system = installedYouEyeVersion();
  const needsYouEye = unmetYouEyeRequirement(selected.build, system);
  if (needsYouEye) throw new Error(youeyeRequirementRefusal(appDef.displayName, selected.release.version, needsYouEye, system));
  // The update runs inside the container: a stopped Pointer is started first, and ends running and verified.
  if (await containerState(containerName) !== 'Running') {
    emit({ stage: 'starting', message: `Starting the stopped ${containerName} container`, container: containerName, progress: 2 });
    await startContainer(containerName);
    await waitForContainerExec(containerName, 60);
    await waitForPointer(60_000);
  }
  if (await updateIdenticalPointerRelease(appUpdateJournalStore(), selected)) {
    markAppUpdated(appDef.id);
    emit({ stage: 'completed', message: `${appDef.displayName} release label updated to ${displayRelease(selected.release.version)}`, progress: 100 });
    return;
  }

  const appDir = await getServiceWorkingDir(containerName, serviceName, configuredAppDir);
  emit({ stage: 'starting', message: `Current version: ${installed ? displayRelease(installed.release.version) : 'unknown'}`, progress: 5 });
  emit({ stage: 'starting', message: `Installing ${selected.release.tag}`, progress: 10 });

  emit({ stage: 'snapshot', message: `Creating snapshot of ${containerName}`, container: containerName, progress: 15 });
  await createSnapshot(containerName, SNAPSHOT_NAME);
  let stagedDirectory: string | undefined;

  try {
    try {
      await injectCaddyRootCA(containerName);
      emit({ stage: 'starting', message: `Caddy root CA trusted in ${containerName}`, progress: 18 });
    } catch (err) {
      emit({ stage: 'starting', message: `Caddy root CA trust repair skipped: ${err instanceof Error ? err.message : String(err)}`, progress: 18 });
    }

    // Download and verify the complete archive before stopping services or replacing files.
    emit({ stage: 'rebuilding', message: `Downloading ${displayRelease(selected.release.version)}`, container: containerName, progress: 20 });
    stagedDirectory = await mkdtemp(join(tmpdir(), 'youeye-pointer-release-'));
    const staged = await stageVerifiedProductArtifact(stagedDirectory, containerName, selected);
    await incusUploadLocalFile(containerName, '/tmp/update.tar', staged.path, { mode: '0600' });
    const digest = await execShell(containerName, 'sha256sum /tmp/update.tar', { timeout: 30_000 });
    if (digest.exitCode !== 0 || digest.stdout.split(/\s+/)[0] !== staged.artifactSHA256) throw new Error('Pointer upload differs from verified artifact');
    emit({ stage: 'rebuilding', message: 'Release artifact digest verified', container: containerName, progress: 30 });

    emit({ stage: 'rebuilding', message: 'Upgrading system packages...', container: containerName, progress: 35 });
    try {
      await upgradeContainerOS(containerName);
    } catch (err) {
      emit({ stage: 'rebuilding', message: `System upgrade skipped: ${err instanceof Error ? err.message : String(err)}`, progress: 38 });
    }

    emit({ stage: 'stopping', message: `Stopping ${serviceName} service`, container: containerName, progress: 40 });
    await execShell(containerName, `systemctl stop ${serviceName}`, { timeout: 30_000 });
    await execShell(containerName, `rm -rf ${appDir}`, { timeout: 30_000 });
    await execShell(containerName, `mkdir -p ${appDir}`, { timeout: 10_000 });

    emit({ stage: 'rebuilding', message: 'Extracting files', container: containerName, progress: 55 });
    const extractResult = await execShell(containerName, `tar -xf /tmp/update.tar -C ${appDir} --no-same-owner`, { timeout: 60_000 });
    if (extractResult.exitCode !== 0) throw new Error(`Extraction failed: ${extractResult.stderr}`);
    await execShell(containerName, 'rm -f /tmp/update.tar', { timeout: 10_000 });

    if (migrationCommand) {
      emit({ stage: 'rebuilding', message: 'Applying database migrations', container: containerName, progress: 65 });
      const migration = await execShell(containerName, migrationCommand, { timeout: 120_000 });
      if (migration.exitCode !== 0) throw new Error('Database migration failed');
    }

    await configurePointerService();
    emit({ stage: 'starting-container', message: `Starting ${serviceName} service`, container: containerName, progress: 70 });
    await execShell(containerName, `systemctl start ${serviceName}`, { timeout: 30_000 });

    emit({ stage: 'verifying', message: 'Verifying app is running', container: containerName, progress: 80 });
    await healthCheckViaExec(containerName, appDef.webPort ?? 3000, healthEndpoint || '/api/health', 15);

    const receipt = productReceipt(selected);
    const runtimeUUID = await publishProductProjection(containerName, receipt);
    await verifyProductProjection(containerName, receipt, runtimeUUID);
    await savePointerReleaseState({ schema: 'youeye.installed-pointer.v1', installed: { receipt, runtimeUUID, acceptedAt: new Date().toISOString() }, floors: acceptProductSequence(before.floors, selected, installed) });

    await deleteSnapshot(containerName, SNAPSHOT_NAME);
    markAppUpdated(appDef.id);
    emit({ stage: 'completed', message: `${appDef.displayName} updated to ${displayRelease(selected.release.version)}`, progress: 100 });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    emit({ stage: 'rolling-back', message: `Update failed, rolling back: ${errMsg}`, container: containerName });
    try {
      await restoreSnapshot(containerName, SNAPSHOT_NAME);
      await waitForContainerExec(containerName, 30);
      const current = await readPointerReleaseState();
      await savePointerReleaseState({ ...before, floors: current.floors });
      if (before.installed) await verifyProductProjection(containerName, before.installed.receipt, before.installed.runtimeUUID);
      await deleteSnapshot(containerName, SNAPSHOT_NAME);
    } catch (rollbackErr) {
      console.error(`[lxd-updater] Rollback failed for ${containerName}:`, rollbackErr);
    }
    emit({ stage: 'failed', message: errMsg, error: errMsg, progress: 0 });
    throw error;
  } finally {
    if (stagedDirectory) await rm(stagedDirectory, { recursive: true, force: true });
  }
}
