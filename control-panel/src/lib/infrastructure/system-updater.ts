import { execCommand, incusRequest } from '@/lib/incus/server';
import { withImageStoreUse } from '@/lib/incus/image-store-use';
import {
  fetchImage,
  findLocalImage,
  type LocalImage,
  rebuildContainer,
  restartContainer,
  startContainer,
  stopContainer,
  stopContainerOrForce,
  stopTimeoutSec,
  waitForRunning,
} from '@/lib/incus/snapshot';
import { applyResourcePolicy } from './resource-policy';
import { readOCIImageConfig } from '@/lib/market/update-oci';
import { generatePassword, getOrCreateSecret, readSecret } from './secrets';
import { waitForCaddy, waitForPiHole, waitForPostgres } from './health-checks';
import { copyPiholeQueryDatabase, dropPiholeQueryDatabaseCopy, restorePiholeQueryDatabase } from './pihole-query-db';
import { withSystemContainerLock } from './system-container-lock';
import {
  NEWEST_POSTGRES,
  RECORDED_IMAGE_KEY,
  RECORDED_VERSION_KEY,
  recordSystemContainerImage,
  SYSTEM_IMAGE_IDS,
  SYSTEM_IMAGES,
  type SystemImageId,
} from './system-images';
import { postgresPinForData, postgresPinFor, readPostgresDataMajor } from './postgres-major';

type SystemId = SystemImageId;

type TrackingStatus = 'tracked' | 'untracked' | 'missing';

interface IncusInstanceMetadata {
  config?: Record<string, string>;
}

/** What PostgreSQL's plan knows about its files: the major they were made by, and the newest this release pins. */
export interface PostgresMajors {
  /** null: no files yet. */
  dataMajor: number | null;
  newestMajor: number;
  /** Why no image can be offered (files of a major this release has no image for, or a move that is open). */
  refusal?: string;
}

export interface SystemUpdatePlan {
  id: SystemId;
  containerName: string;
  desiredImage: string;
  desiredVersion: string;
  exists: boolean;
  running: boolean;
  trackingStatus: TrackingStatus;
  currentImage?: string;
  currentVersion?: string;
  recordedImage?: string;
  recordedVersion?: string;
  updateAvailable: boolean;
  recreateRecommended: boolean;
  reason: string;
  /** PostgreSQL only: the files' major and the newest pin. A newer major is never offered here: it moves with the
   * next System update (`move-postgres`). */
  dataMajor?: number | null;
  newestMajor?: number;
  /** The files are on an older major than the newest pin: the next System update moves them. */
  moveDue?: boolean;
}

export interface SystemUpdateOptions {
  systemId: SystemId;
  hostIP: string;
  adoptUntracked?: boolean;
  allowDatabaseUpdate?: boolean;
  confirmMaintenanceWindow?: boolean;
  confirmContainerName?: string;
  dryRun?: boolean;
  /** false: throw SystemContainerBusyError instead of waiting while a backup, a restore or another update holds the
   * container (the night's update, which asks again on its next tick, after its window and backup checks). */
  waitForContainer?: boolean;
}

export interface SystemUpdateResult {
  success: boolean;
  systemId: SystemId;
  previousVersion?: string;
  newVersion?: string;
  message: string;
  plan: SystemUpdatePlan;
  error?: string;
  /** A failed update had stopped the container (it changed something): `rolledBack` says whether it runs its previous image again. */
  changed?: boolean;
  rolledBack?: boolean;
}

type EventCallback = (event: {
  step: number;
  totalSteps: number;
  status: 'running' | 'success' | 'error' | 'skipped';
  message: string;
  detail?: string;
}) => void;

function emit(
  cb: EventCallback,
  step: number,
  totalSteps: number,
  status: 'running' | 'success' | 'error' | 'skipped',
  message: string,
  detail?: string,
) {
  cb({ step, totalSteps, status, message, detail });
}

async function getInstanceMetadata(containerName: string): Promise<IncusInstanceMetadata | null> {
  try {
    const response = await incusRequest<IncusInstanceMetadata>(
      'GET',
      `/1.0/instances/${containerName}`,
      undefined,
      { timeout: 30_000 },
    );
    if (response.error) return null;
    return response.metadata ?? null;
  } catch {
    return null;
  }
}

async function isRunning(containerName: string): Promise<boolean> {
  try {
    const response = await incusRequest<Record<string, unknown>>(
      'GET',
      `/1.0/instances/${containerName}/state`,
      undefined,
      { timeout: 10_000 },
    );
    return (response.metadata?.status as string | undefined) === 'Running';
  } catch {
    return false;
  }
}

/** Dotted versions compared part by part as numbers ("2.11.4" > "2.9", "2026.05.0" > "2025.12.1"). */
export function compareSystemVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[^0-9]+/).filter(Boolean).map(Number);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The major of a PostgreSQL pin's version ("17.10" → 17). */
function postgresMajorOf(version: string | undefined): number | undefined {
  const match = /^(\d+)/.exec(version ?? '');
  return match ? Number(match[1]) : undefined;
}

/** PostgreSQL's target is the pin of its files' major, never another major's (postgres-major.ts). */
function desiredFor(systemId: SystemId, majors?: PostgresMajors): { image: string; version: string; containerName: string } {
  const pinned = SYSTEM_IMAGES[systemId];
  if (systemId !== 'postgresql' || !majors || majors.refusal) return pinned;
  const pin = postgresPinFor(majors.dataMajor);
  return { image: pin.image, version: pin.version, containerName: pinned.containerName };
}

export function describePlan(
  systemId: SystemId,
  metadata: IncusInstanceMetadata | null,
  running: boolean,
  majors?: PostgresMajors,
): SystemUpdatePlan {
  const plan = describeImagePlan(systemId, metadata, running, majors);
  if (systemId !== 'postgresql' || !majors) return plan;
  const withMajors: SystemUpdatePlan = { ...plan, dataMajor: majors.dataMajor, newestMajor: majors.newestMajor,
    moveDue: majors.dataMajor !== null && majors.dataMajor < majors.newestMajor && !majors.refusal };
  if (majors.refusal && plan.exists) {
    return { ...withMajors, updateAvailable: false, recreateRecommended: false, reason: majors.refusal };
  }
  return withMajors;
}

function describeImagePlan(
  systemId: SystemId,
  metadata: IncusInstanceMetadata | null,
  running: boolean,
  majors?: PostgresMajors,
): SystemUpdatePlan {
  const desired = desiredFor(systemId, majors);
  const containerName = desired.containerName;
  const config = metadata?.config ?? {};
  const recordedImage = config[RECORDED_IMAGE_KEY];
  const recordedVersion = config[RECORDED_VERSION_KEY];

  if (!metadata) {
    return {
      id: systemId,
      containerName,
      desiredImage: desired.image,
      desiredVersion: desired.version,
      exists: false,
      running: false,
      trackingStatus: 'missing',
      updateAvailable: false,
      recreateRecommended: false,
      reason: 'Container is missing; run infrastructure reconcile to create it from the pinned image.',
    };
  }

  if (recordedImage) {
    // Never offered: an older version than the one recorded (a box that went back to an older System keeps what it
    // runs). For PostgreSQL the target is already its files' major.
    const lower = !!recordedVersion && compareSystemVersions(desired.version, recordedVersion) < 0
      && (systemId !== 'postgresql' || postgresMajorOf(recordedVersion) === postgresMajorOf(desired.version));
    const updateAvailable = (recordedImage !== desired.image || recordedVersion !== desired.version) && !lower;
    return {
      id: systemId,
      containerName,
      desiredImage: desired.image,
      desiredVersion: desired.version,
      exists: true,
      running,
      trackingStatus: 'tracked',
      currentImage: recordedImage,
      currentVersion: recordedVersion,
      recordedImage,
      recordedVersion,
      updateAvailable,
      recreateRecommended: updateAvailable,
      reason: updateAvailable
        ? 'Container image differs from the image pinned by this YouEye release.'
        : lower
          ? `Container runs ${recordedVersion}, newer than the ${desired.version} pinned by this YouEye release; it is kept.`
          : 'Container matches the image pinned by this YouEye release.',
    };
  }

  return {
    id: systemId,
    containerName,
    desiredImage: desired.image,
    desiredVersion: desired.version,
    exists: true,
    running,
    trackingStatus: 'untracked',
    updateAvailable: false,
    recreateRecommended: true,
    reason: 'Container has no recorded image; adopt it with a recreate only during a maintenance window.',
  };
}

export async function planSystemUpdates(): Promise<SystemUpdatePlan[]> {
  const plans: SystemUpdatePlan[] = [];

  for (const id of SYSTEM_IMAGE_IDS) {
    const { containerName } = SYSTEM_IMAGES[id];
    const metadata = await getInstanceMetadata(containerName);
    plans.push(describePlan(id, metadata, await isRunning(containerName),
      id === 'postgresql' ? await readPostgresMajors() : undefined));
  }

  return plans;
}

/** The files' major and what refuses an image for them (an unknown major, an open move). */
export async function readPostgresMajors(): Promise<PostgresMajors> {
  const majors: PostgresMajors = { dataMajor: null, newestMajor: NEWEST_POSTGRES.major };
  try {
    majors.dataMajor = await readPostgresDataMajor();
    await postgresPinForData();
  } catch (error) {
    majors.refusal = error instanceof Error ? error.message : String(error);
  }
  return majors;
}

async function verifySystemHealth(systemId: SystemId): Promise<boolean> {
  if (systemId === 'postgresql') {
    const password = await readSecret('postgres', '.pg_password');
    return password ? waitForPostgres(password) : false;
  }
  if (systemId === 'caddy') return waitForCaddy();
  return waitForPiHole();
}

async function postUpdateRepair(systemId: SystemId): Promise<void> {
  const { containerName } = SYSTEM_IMAGES[systemId];
  await applyResourcePolicy(containerName, 'critical');

  if (systemId === 'pihole') {
    const webPassword = await getOrCreateSecret('pihole', '.web_password', () => generatePassword(24));
    const result = await execCommand(containerName, [
      '/bin/sh', '-c', 'pihole setpassword "$YOUEYE_PIHOLE_PASSWORD"',
    ], {
      environment: { YOUEYE_PIHOLE_PASSWORD: webPassword },
      timeout: 30_000,
    });
    if (result.exitCode !== 0) {
      throw new Error(`pihole setpassword failed after update: ${result.stderr || result.stdout}`);
    }
  }
}

/** Room to download an image: the compressed layers, their unpacked copy and the image Incus makes (four times the size). */
const SYSTEM_IMAGE_ROOM_FACTOR = 4;

/** The pool of the container's root has room to download `image`, else the update ends before anything stops. */
async function assertSystemImageRoom(containerName: string, image: string): Promise<void> {
  const { compressedBytes } = await readOCIImageConfig(image);
  const instance = await incusRequest<{ expanded_devices?: Record<string, Record<string, string>> }>(
    'GET', `/1.0/instances/${containerName}`, undefined, { timeout: 30_000 });
  const pool = Object.values(instance.metadata?.expanded_devices ?? {}).find(d => d.type === 'disk' && d.path === '/')?.pool;
  if (!pool) throw new Error(`the storage pool of ${containerName} could not be read`);
  const resources = await incusRequest<{ space?: { total: number; used: number } }>(
    'GET', `/1.0/storage-pools/${encodeURIComponent(pool)}/resources`, undefined, { timeout: 30_000 });
  const space = resources.metadata?.space;
  if (!space) throw new Error(`the free space of the storage pool ${pool} could not be read`);
  const needed = SYSTEM_IMAGE_ROOM_FACTOR * compressedBytes;
  if (space.total - space.used < needed) {
    const size = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(Math.ceil(n / 1e6), 0)} MB`;
    throw new Error(`it needs about ${size(needed)} free and ${size(space.total - space.used)} is free`);
  }
}

/**
 * Why this rebuild may not happen: PostgreSQL onto another major than its files' (a major moves only with a System
 * update), or any container onto a lower version than the one recorded.
 */
async function rebuildRefusal(plan: SystemUpdatePlan): Promise<string | null> {
  if (plan.id === 'postgresql') {
    const majors = await readPostgresMajors();
    if (majors.refusal) return majors.refusal;
    const target = postgresMajorOf(plan.desiredVersion);
    if (majors.dataMajor !== null && target !== majors.dataMajor) {
      return `PostgreSQL ${majors.dataMajor}'s files can't run on PostgreSQL ${target}: the database moves to a newer `
        + 'PostgreSQL only with a System update.';
    }
    if (plan.recordedVersion && postgresMajorOf(plan.recordedVersion) !== target) return null; // back onto its files' major
  }
  if (plan.recordedVersion && compareSystemVersions(plan.desiredVersion, plan.recordedVersion) < 0) {
    return `${plan.containerName} runs ${plan.recordedVersion}; it is never rebuilt onto the older ${plan.desiredVersion}.`;
  }
  return null;
}

/**
 * The image the container runs now, in the image store before anything stops: the one it was built from
 * (`volatile.base_image`) when Incus still has it, else its recorded pin, downloaded again. Null when neither can be
 * had (no recorded pin, or the download failed): the update goes on as before, with no way back but a repair.
 */
async function previousImage(plan: SystemUpdatePlan): Promise<LocalImage | null> {
  const metadata = await getInstanceMetadata(plan.containerName);
  const base = metadata?.config?.['volatile.base_image'];
  const reference = plan.recordedImage ?? base ?? plan.containerName;
  if (base && /^[a-f0-9]{64}$/.test(base)) {
    const image = await incusRequest<Record<string, unknown>>('GET', `/1.0/images/${base}`, undefined, { timeout: 30_000 })
      .catch(() => null);
    if (image && !image.error && image.type !== 'error' && (image.status_code ?? 200) < 400) return { fingerprint: base, reference };
  }
  if (plan.recordedImage && /@sha256:[a-f0-9]{64}$/.test(plan.recordedImage)) {
    try {
      return (await findLocalImage(plan.recordedImage)) ?? await fetchImage(plan.recordedImage);
    } catch (error) {
      console.warn(`[SystemUpdater] the previous image of ${plan.containerName} could not be downloaded:`, error);
    }
  }
  return null;
}

/** What a new root file system needs before its first start. */
async function afterRebuild(plan: SystemUpdatePlan): Promise<void> {
  // A new root file system brings Pi-hole's own update check back; it goes off before the first start. The edit
  // never stops the update: Pi-hole is the LAN's DNS, so it starts whatever the edit did.
  if (plan.id === 'pihole') {
    await import('./pihole-update-check').then(m => m.turnOffPiholeUpdateCheck(plan.containerName))
      .catch(error => console.warn('[SystemUpdater] Pi-hole update check left as it is:', error));
    // A first start the update came upon before it ended (or never had) works with no internet here too.
    await import('./pihole-first-gravity').then(m => m.prepareFirstGravity(plan.containerName))
      .catch(error => console.warn('[SystemUpdater] Pi-hole first blocklist run left as it is:', error));
    // Lists that still wait for the internet (a box installed offline) keep their hourly download in the new crontab.
    await import('./pihole-first-gravity').then(m => m.prepareHourlyGravity(plan.containerName))
      .catch(error => console.warn('[SystemUpdater] Pi-hole hourly blocklist line left out:', error));
    // The rebuild keeps the old config (New York on boxes made before Pi-hole followed the box's zone): the box's zone
    // goes in before the first start, so no restart is owed for it. A failed write never stops the update either; the
    // update window moves it (pihole-timezone.ts).
    await import('./pihole-timezone').then(m => m.setPiholeTimezoneBeforeStart(plan.containerName))
      .then(zone => console.log(`[SystemUpdater] Pi-hole starts on ${zone}`))
      .catch(error => console.warn('[SystemUpdater] Pi-hole keeps its time zone until the update window:', error));
  }
}

/**
 * A rebuild that failed, or whose start or health check failed: back on the previous image, started and checked.
 * Pi-hole gets back the query database copied before the update (pihole-query-db.ts), then restarts to open it.
 */
async function rebuildBack(plan: SystemUpdatePlan, previous: LocalImage, queryDatabaseCopied = false): Promise<void> {
  await stopContainerOrForce(plan.containerName, { timeoutSec: 60 });
  await rebuildContainer(plan.containerName, previous);
  await afterRebuild(plan);
  await startContainer(plan.containerName);
  await waitForRunning(plan.containerName, 60);
  if (plan.id === 'pihole' && queryDatabaseCopied) {
    const restored = await restorePiholeQueryDatabase(plan.containerName).catch((error) => {
      console.warn('[SystemUpdater] Pi-hole\'s query database was not put back:', error);
      return false;
    });
    if (restored) {
      await restartContainer(plan.containerName, { timeoutSec: 60, reason: 'system update rollback' });
      await waitForRunning(plan.containerName, 60);
    }
  }
  if (!await verifySystemHealth(plan.id)) throw new Error(`${plan.containerName} did not pass its health check on its previous image`);
  await postUpdateRepair(plan.id);
}

/**
 * Rebuild a system container onto its pinned image. It holds the image store from its image lookup through the
 * rebuild and the way back, so the unused image pruning never deletes the image it runs now (its way back) or the
 * one it downloaded (image-store-use.ts); and the container itself (system-container-lock.ts), so Pi-hole's time zone
 * move never restarts it meanwhile.
 */
export function updateSystemContainer(
  options: SystemUpdateOptions,
  onEvent: EventCallback,
): Promise<SystemUpdateResult> {
  const update = () => withImageStoreUse(`the update of ${options.systemId}`, () => updateSystemContainerHoldingImages(options, onEvent));
  // A dry run only plans: it changes nothing, so it neither waits for nor blocks a move.
  if (options.dryRun) return update();
  const containerName = SYSTEM_IMAGES[options.systemId]?.containerName ?? String(options.systemId);
  return withSystemContainerLock(containerName, update, { wait: options.waitForContainer !== false });
}

async function updateSystemContainerHoldingImages(
  options: SystemUpdateOptions,
  onEvent: EventCallback,
): Promise<SystemUpdateResult> {
  const plans = await planSystemUpdates();
  const plan = plans.find((item) => item.id === options.systemId);
  if (!plan) {
    throw new Error(`Unknown system app "${options.systemId}"`);
  }

  const totalSteps = options.dryRun ? 1 : 7;
  emit(onEvent, 1, totalSteps, 'running', `Planning ${plan.id} system update`, JSON.stringify(plan));

  if (!plan.exists) {
    return {
      success: false,
      systemId: plan.id,
      message: plan.reason,
      plan,
      error: plan.reason,
    };
  }

  if (!options.dryRun) {
    if (!options.confirmMaintenanceWindow) {
      const message = 'System rebuilds require confirmMaintenanceWindow because they stop and recreate critical infrastructure containers.';
      emit(onEvent, 1, totalSteps, 'error', message);
      return { success: false, systemId: plan.id, message, plan, error: message };
    }

    if (options.confirmContainerName !== plan.containerName) {
      const message = `System rebuild confirmation must match ${plan.containerName}.`;
      emit(onEvent, 1, totalSteps, 'error', message);
      return { success: false, systemId: plan.id, message, plan, error: message };
    }
  }

  if (plan.id === 'postgresql' && !options.allowDatabaseUpdate) {
    const message = 'PostgreSQL system updates require allowDatabaseUpdate because database image replacement needs an explicit maintenance decision.';
    emit(onEvent, 1, totalSteps, 'error', message);
    return { success: false, systemId: plan.id, message, plan, error: message };
  }

  if (plan.trackingStatus !== 'tracked' && !options.adoptUntracked) {
    const message = `${plan.containerName} is ${plan.trackingStatus}; pass adoptUntracked to adopt it during a maintenance window.`;
    emit(onEvent, 1, totalSteps, 'error', message);
    return { success: false, systemId: plan.id, message, plan, error: message };
  }

  const refusal = await rebuildRefusal(plan);
  if (refusal) {
    emit(onEvent, 1, totalSteps, 'error', refusal);
    return { success: false, systemId: plan.id, message: refusal, plan, error: refusal };
  }

  if (!plan.updateAvailable && plan.trackingStatus === 'tracked') {
    const message = `${plan.containerName} already runs its pinned image.`;
    emit(onEvent, 1, totalSteps, 'skipped', message);
    return {
      success: true,
      systemId: plan.id,
      previousVersion: plan.currentVersion,
      newVersion: plan.desiredVersion,
      message,
      plan,
    };
  }

  if (options.dryRun) {
    const message = `Dry run: ${plan.containerName} would rebuild to ${plan.desiredImage}.`;
    emit(onEvent, 1, totalSteps, 'success', message);
    return {
      success: true,
      systemId: plan.id,
      previousVersion: plan.currentVersion,
      newVersion: plan.desiredVersion,
      message,
      plan,
    };
  }

  // Once the container is stopped, a failure rebuilds it back on the image it ran (made ready before the stop).
  let previous: LocalImage | null = null;
  let stopped = false;
  let queryDatabaseCopied = false;
  try {
    // The new image is downloaded while the container still runs (Pi-hole is the LAN's DNS): the rebuild takes it from
    // the image store. A download that fails changes nothing.
    emit(onEvent, 2, totalSteps, 'running', `Downloading the new image of ${plan.containerName}`, plan.desiredImage);
    let local;
    try {
      previous = await previousImage(plan);
      local = await findLocalImage(plan.desiredImage);
      if (!local) {
        await assertSystemImageRoom(plan.containerName, plan.desiredImage);
        local = await fetchImage(plan.desiredImage, {
          onProgress: text => emit(onEvent, 2, totalSteps, 'running', `Downloading the new image of ${plan.containerName}: ${text}`),
        });
      }
    } catch (error) {
      throw new Error(`The new image of ${plan.containerName} could not be downloaded: `
        + `${error instanceof Error ? error.message : String(error)}. Nothing was changed; ${plan.containerName} kept running.`,
      { cause: error });
    }

    if (plan.id === 'pihole' && plan.running) {
      // A newer FTL migrates the query database at its first start, and the older one refuses it: a way back needs
      // the copy (pihole-query-db.ts). A copy that fails costs only the query log on a way back.
      queryDatabaseCopied = await copyPiholeQueryDatabase(plan.containerName).catch((error) => {
        console.warn('[SystemUpdater] Pi-hole\'s query database was not copied before the update:', error);
        return false;
      });
    }

    emit(onEvent, 3, totalSteps, 'running', `Stopping ${plan.containerName}`);
    // Clean stop; a timeout fails the update here, before the rebuild.
    stopped = true;
    await stopContainer(plan.containerName, { timeoutSec: stopTimeoutSec(plan.id === 'postgresql' ? 'database' : undefined) });

    emit(onEvent, 4, totalSteps, 'running', `Rebuilding ${plan.containerName}`, plan.desiredImage);
    await rebuildContainer(plan.containerName, local);
    await afterRebuild(plan);

    emit(onEvent, 5, totalSteps, 'running', `Starting ${plan.containerName}`);
    await startContainer(plan.containerName);
    await waitForRunning(plan.containerName, 60);

    emit(onEvent, 6, totalSteps, 'running', `Verifying ${plan.containerName}`);
    const healthy = await verifySystemHealth(plan.id);
    if (!healthy) {
      throw new Error(`${plan.containerName} did not pass its post-update health check`);
    }
    await postUpdateRepair(plan.id);

    // PostgreSQL records the pin of its files' major (desiredFor), the others their one pin.
    await recordSystemContainerImage(plan.id, { image: plan.desiredImage, version: plan.desiredVersion });

    // Last: any failure above still goes back, and the way back needs the copy.
    if (queryDatabaseCopied) {
      await dropPiholeQueryDatabaseCopy(plan.containerName)
        .catch(error => console.warn('[SystemUpdater] the copy of Pi-hole\'s query database stays:', error));
    }

    emit(onEvent, 7, totalSteps, 'success', `${plan.containerName} now tracks ${plan.desiredImage}`);
    return {
      success: true,
      systemId: plan.id,
      previousVersion: plan.currentVersion,
      newVersion: plan.desiredVersion,
      message: `${plan.containerName} updated to its pinned image`,
      plan,
    };
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    let rolledBack = false;
    if (stopped && previous) {
      emit(onEvent, 0, totalSteps, 'running', `Rebuilding ${plan.containerName} on its previous image`, previous.reference);
      try {
        await rebuildBack(plan, previous, queryDatabaseCopied);
        rolledBack = true;
        message += `. ${plan.containerName} was rebuilt on its previous image${plan.currentVersion ? ` (${plan.currentVersion})` : ''} `
          + 'and runs again.';
      } catch (backError) {
        message += `. Rebuilding ${plan.containerName} on its previous image failed too: `
          + `${backError instanceof Error ? backError.message : String(backError)}`;
      }
    } else if (stopped) {
      message += `. ${plan.containerName} had no previous image to go back to.`;
    }
    emit(onEvent, 0, totalSteps, 'error', `System update failed: ${message}`);
    return {
      success: false,
      systemId: plan.id,
      previousVersion: plan.currentVersion,
      newVersion: plan.desiredVersion,
      message,
      plan,
      error: message,
      changed: stopped,
      rolledBack,
    };
  }
}
