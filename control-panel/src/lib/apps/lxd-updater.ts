/**
 * YouEye AI's update (the one platform part the Control Panel updates; the dashboard updates with the System release).
 *
 * YouEye AI runs in its own OCI container from the image of its product release (pointer/runtime.ts). An update loads
 * the new release's image first (nothing changes before it is in Incus), then replaces the container: the old one waits
 * stopped as `youeye-pointer-previous` while the new one is configured (its migration runs at its start), answers ready,
 * and gets its release recorded; then the old one is removed. When any of that fails, the new one is removed and the
 * old one comes back as it was.
 */

import { appUpdateJournalStore, withAppLifecycle } from '@/lib/market/update-admission';
import { resolveNativeProduct } from '@/lib/market/native-artifact';
import { acceptProductSequence, installedYouEyeVersion, productReceipt, unmetYouEyeRequirement, youeyeRequirementRefusal } from '@/lib/releases/product-release';
import { compareReleases, displayRelease, releaseKey } from '@/lib/version';
import { compareToInstalledNative } from '@/lib/market/update-routing';
import { getCoreProvenance } from '@/lib/updates/provenance';
import { publishProductProjection, verifyProductProjection } from '@/lib/releases/product-projection';
import { pointerRelease, readPointerReleaseState, savePointerReleaseState, updateIdenticalPointerRelease } from '@/lib/pointer/release-metadata';
import {
  POINTER_CONTAINER, deployPointerContainer, pointerImageAssets, replacePointerRuntime, settlePointerReplacement, stagePointerImage,
} from '@/lib/pointer/runtime';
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
import { reconcileAppProvidersAfterLifecycle } from '@/lib/pointer/app-providers';
import { configurePointerService, waitForPointer } from '@/lib/pointer/lifecycle';

type EventEmitter = (event: UpdateEvent) => void;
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
  const containerName = POINTER_CONTAINER;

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
  // This YouEye runs YouEye AI only from an image: a release without one waits for a newer build.
  pointerImageAssets(selected);
  // An earlier update cut half-way (a restart) is settled before this one.
  const settled = await settlePointerReplacement();
  if (settled !== 'none') emit({ stage: 'starting', message: `An unfinished earlier update was settled (${settled})`, progress: 2 });
  if (await updateIdenticalPointerRelease(appUpdateJournalStore(), selected)) {
    markAppUpdated(appDef.id);
    void reconcileAppProvidersAfterLifecycle(appDef.id);
    emit({ stage: 'completed', message: `${appDef.displayName} release label updated to ${displayRelease(selected.release.version)}`, progress: 100 });
    return;
  }

  emit({ stage: 'starting', message: `Current version: ${installed ? displayRelease(installed.release.version) : 'unknown'}`, progress: 5 });
  emit({ stage: 'starting', message: `Installing ${selected.release.tag}`, progress: 10 });

  // The image is loaded and checked before the running container is touched.
  emit({ stage: 'rebuilding', message: `Loading the image of ${displayRelease(selected.release.version)}`, container: containerName, progress: 20 });
  const staged = await stagePointerImage(selected);
  emit({ stage: 'rebuilding', message: `Image ${staged.digest.slice(0, 19)} verified`, container: containerName, progress: 35 });

  const receipt = productReceipt(selected);
  const floors = acceptProductSequence(before.floors, selected, installed);
  emit({ stage: 'stopping', message: `Stopping ${containerName}; it is kept until the new one is ready`, container: containerName, progress: 40 });
  try {
    await replacePointerRuntime(
      async () => {
        emit({ stage: 'rebuilding', message: 'Creating the new container', container: containerName, progress: 50 });
        await deployPointerContainer(staged, false);
      },
      async () => {
        emit({ stage: 'starting-container', message: 'Configuring and starting (the database migration runs at start)', container: containerName, progress: 65 });
        await configurePointerService();
        emit({ stage: 'verifying', message: 'Verifying YouEye AI answers ready', container: containerName, progress: 80 });
        if (!await waitForPointer()) throw new Error('YouEye AI did not become ready after the update');
        const runtimeUUID = await publishProductProjection(containerName, receipt);
        await verifyProductProjection(containerName, receipt, runtimeUUID);
        await savePointerReleaseState({ schema: 'youeye.installed-pointer.v1', installed: { receipt, runtimeUUID, acceptedAt: new Date().toISOString() }, floors });
      },
    );
    markAppUpdated(appDef.id);
    void reconcileAppProvidersAfterLifecycle(appDef.id);
    emit({ stage: 'completed', message: `${appDef.displayName} updated to ${displayRelease(selected.release.version)}`, progress: 100 });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    emit({ stage: 'rolling-back', message: `Update failed; the previous YouEye AI is back: ${errMsg}`, container: containerName });
    try {
      const current = await readPointerReleaseState();
      await savePointerReleaseState({ ...before, floors: current.floors });
      if (before.installed) await verifyProductProjection(containerName, before.installed.receipt, before.installed.runtimeUUID);
      if (!await waitForPointer(60_000)) console.warn('[pointer-update] the previous YouEye AI is back but not ready yet');
    } catch (rollbackErr) {
      console.error(`[pointer-update] The previous release record could not be confirmed for ${containerName}:`, rollbackErr);
    }
    emit({ stage: 'failed', message: errMsg, error: errMsg, progress: 0 });
    throw error;
  }
}
