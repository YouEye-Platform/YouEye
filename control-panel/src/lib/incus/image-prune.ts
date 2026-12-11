/**
 * Unused app images: Incus keeps an image (its files and its storage) after the last container made from it is
 * gone, so every app update and removal left one behind, a few hundred MB each. This deletes an image once nothing
 * can need it:
 *
 * - it has no alias (the system base image `youeye-debian` and anything named on purpose stay);
 * - it is not the image of an installed app's job (`jobImages` of its record): a job's container exists only while
 *   it runs, and the next update would download its image again; nor the image of an app added from a file
 *   (file-apps.ts), which no registry has;
 * - no instance and no instance snapshot in any project names it in `volatile.base_image` (stopped apps, the copies
 *   a removal keeps with the app's data `ye-retained-*` and an app update's rollback copy `ye-rollback-*` included);
 * - it was uploaded and last used more than an hour ago (a restore imports an image before it creates the container,
 *   and an install downloads one before it creates the container);
 * - no app operation is running (no app lifecycle held, no unfinished app update record, no container maintenance,
 *   no tracked install), no app or System container update holds an image of the store (image-store-use.ts: from
 *   its image lookup through its rebuild and its way back) and no System update owns the platform (it runs inside
 *   the platform lifecycle).
 *
 * Each deletion runs alone: an app or System container update that starts meanwhile waits for it to end before it
 * looks up its images, so it never takes the image being deleted.
 *
 * A box set up before the base image was named by its role also has the old name `youeye-debian-12`: Spine keeps
 * it on the pinned image until this Control Panel runs (the one before it creates containers from that name), and the
 * first run here deletes that name once `youeye-debian` exists. Only the name goes; the image stays under its new one.
 *
 * It runs after an app update's cleanup and after an app removal (about a minute later, once the operation has let
 * go of the app), 15 minutes after the Control Panel starts and daily. Best effort: an error is logged and never
 * fails the update or removal; what is left is tried again next time.
 */
import { incusRequest } from './server';
import { loadedImageDigest, ociReference, storedOCIReference } from './snapshot';
import { setImagePruneRunner } from './image-prune-trigger';
import { LEGACY_SYSTEM_BASE_IMAGE_ALIAS, SYSTEM_BASE_IMAGE_ALIAS } from '../infrastructure/base-image';
import { deleteWhenStoreUnused, imageStoreUser } from './image-store-use';
import {
  anyAppHeld, appUpdateJournalStore, outsideOperation, withPlatformLifecycle,
} from '../market/update-admission';
import { updateNeedsRecovery } from '../market/update-journal';
import { anyContainerMaintenanceActive } from '../maintenance/container-maintenance';
import { getAllActiveInstalls } from '../market/install-tracker';

export const IMAGE_PRUNE_MIN_AGE_MS = 60 * 60 * 1000;
const AFTER_OPERATION_MS = 60 * 1000;
const AFTER_START_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BUSY_RETRY_MS = 5 * 60 * 1000;
const BUSY_RETRIES = 6;
const DELETE_WAIT_ROUNDS = 5;

interface IncusImage {
  fingerprint?: string;
  aliases?: { name?: string }[] | null;
  uploaded_at?: string;
  last_used_at?: string;
  size?: number;
  project?: string;
  properties?: Record<string, string> | null;
}

interface IncusInstance {
  name?: string;
  project?: string;
  config?: Record<string, string> | null;
  expanded_config?: Record<string, string> | null;
}

interface IncusAnswer<T> { type: string; metadata: T; operation?: string; error?: string }

export interface ImagePruneDeps {
  request: <T>(method: string, path: string) => Promise<IncusAnswer<T>>;
  waitFor: (operation: string) => Promise<void>;
  /** Why pruning must wait now, or null. Asked before the listing and before every deletion. */
  busy: () => string | null;
  now: () => number;
  /**
   * The installed apps' job images (`ociReference` form, and `sha256:…` for a digest-pinned one, which an image loaded
   * from a file is known by); null when the records cannot be read (nothing is pruned).
   */
  jobImages: () => Promise<Set<string> | null>;
}

export interface PrunedImage { fingerprint: string; project: string; size: number; description: string }

export interface ImagePruneResult {
  deleted: PrunedImage[];
  bytes: number;
  /** Why nothing was looked at; `busy` when an operation was running. */
  skipped?: string;
  busy?: boolean;
  left: string[];
  /** The old name of the system base image was deleted in this run. */
  retiredAlias?: string;
}

/** Why an app operation may be under way now, or null. Anything it cannot read counts as one. */
export function appOperationRunning(): string | null {
  const user = imageStoreUser();
  if (user) return `${user} is running`;
  if (anyAppHeld()) return 'an app operation is running';
  try {
    if (appUpdateJournalStore().list().some(updateNeedsRecovery)) return 'an app update is unfinished';
  } catch {
    return 'the app update records cannot be read';
  }
  if (anyContainerMaintenanceActive()) return 'a container is under maintenance';
  try {
    if (getAllActiveInstalls().length > 0) return 'an app install is running';
  } catch {
    return 'the install records cannot be read';
  }
  return null;
}

/**
 * Until Incus says the deletion ended (updates wait for it meanwhile), at most about ten minutes: a deletion still
 * under way then is reported, never counted as done.
 */
async function waitForDeletion(operation: string): Promise<void> {
  for (let round = 0; round < DELETE_WAIT_ROUNDS; round++) {
    const answer = await incusRequest<{ status?: string; err?: string }>('GET', `${operation}/wait?timeout=120`,
      undefined, { timeout: 150_000 });
    if (answer.type === 'error') throw new Error(answer.error || 'Incus did not say how the deletion ended');
    const status = answer.metadata?.status;
    if (status === 'Success') return;
    if (status === 'Failure' || status === 'Cancelled') throw new Error(answer.metadata?.err || `deletion ${status?.toLowerCase()}`);
  }
  throw new Error('still being deleted after ten minutes');
}

/** The job images the installed apps' records name, in the form the store's images are matched by. */
async function installedJobImages(): Promise<Set<string> | null> {
  try {
    const { listInstalledApps } = await import('../market/metadata');
    const references = new Set<string>();
    for (const record of await listInstalledApps()) {
      for (const image of record.jobImages ?? []) {
        references.add(ociReference(image));
        // A job's image loaded from a file is known by its digest only.
        const at = image.lastIndexOf('@sha256:');
        if (at > 0) references.add(image.slice(at + 1));
      }
    }
    // The image of an app added from a file stays while the app is listed (installed or not yet): the file is
    // not kept, so the image store holds the only copy.
    const { fileAppImageDigests } = await import('../market/file-apps');
    for (const digest of await fileAppImageDigests()) references.add(digest);
    return references;
  } catch {
    return null;
  }
}

const defaultDeps: ImagePruneDeps = {
  request: <T>(method: string, path: string) => incusRequest<T>(method, path) as Promise<IncusAnswer<T>>,
  waitFor: waitForDeletion,
  busy: appOperationRunning,
  now: Date.now,
  jobImages: installedJobImages,
};

function projectQuery(project: string | undefined): string {
  return `project=${encodeURIComponent(project || 'default')}`;
}

function baseImages(into: Set<string>, item: { config?: Record<string, string> | null; expanded_config?: Record<string, string> | null }): void {
  for (const config of [item.config, item.expanded_config]) {
    const fingerprint = config?.['volatile.base_image'];
    if (fingerprint) into.add(fingerprint);
  }
}

/** Milliseconds since an Incus time; a time it cannot read is "now" (keeps the image). */
function age(now: number, value: string | undefined): number {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? now - time : 0;
}

function gigabytes(bytes: number): string {
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

/** Deletes the images nothing uses (see the file's comment). Never throws. */
export async function pruneUnusedImages(deps: ImagePruneDeps = defaultDeps): Promise<ImagePruneResult> {
  const result: ImagePruneResult = { deleted: [], bytes: 0, left: [] };
  const busy = deps.busy();
  if (busy) return { ...result, skipped: busy, busy: true };
  try {
    const images = await deps.request<IncusImage[]>('GET', '/1.0/images?recursion=1&all-projects=true');
    const instances = await deps.request<IncusInstance[]>('GET', '/1.0/instances?recursion=1&all-projects=true');
    if (images.type === 'error' || !Array.isArray(images.metadata)) return { ...result, skipped: 'the images cannot be listed' };
    if (instances.type === 'error' || !Array.isArray(instances.metadata)) return { ...result, skipped: 'the containers cannot be listed' };
    const named = (alias: string) => images.metadata.some((image) => (image?.project || 'default') === 'default'
      && (image?.aliases ?? []).some((entry) => entry?.name === alias));
    if (named(SYSTEM_BASE_IMAGE_ALIAS) && named(LEGACY_SYSTEM_BASE_IMAGE_ALIAS)) {
      const answer = await deps.request<unknown>('DELETE', `/1.0/images/aliases/${LEGACY_SYSTEM_BASE_IMAGE_ALIAS}?project=default`);
      if (answer.type === 'error') result.left.push(`the old name ${LEGACY_SYSTEM_BASE_IMAGE_ALIAS} (${answer.error || 'Incus refused'})`);
      else result.retiredAlias = LEGACY_SYSTEM_BASE_IMAGE_ALIAS;
    }
    const used = new Set<string>();
    for (const instance of instances.metadata) {
      if (!instance?.name) return { ...result, skipped: 'a container cannot be read' };
      baseImages(used, instance);
      const snapshots = await deps.request<IncusInstance[]>('GET',
        `/1.0/instances/${encodeURIComponent(instance.name)}/snapshots?recursion=1&${projectQuery(instance.project)}`);
      if (snapshots.type === 'error' || !Array.isArray(snapshots.metadata)) {
        return { ...result, skipped: `the snapshots of ${instance.name} cannot be listed` };
      }
      for (const snapshot of snapshots.metadata) baseImages(used, snapshot ?? {});
    }
    const jobImages = await deps.jobImages();
    if (!jobImages) return { ...result, skipped: 'the app records cannot be read' };
    const now = deps.now();
    const unused = images.metadata.filter((image) => typeof image?.fingerprint === 'string'
      && /^[0-9a-f]{64}$/.test(image.fingerprint)
      && (image.aliases ?? []).length === 0
      && !used.has(image.fingerprint)
      && !jobImages.has(storedOCIReference(image.properties) ?? '')
      && !jobImages.has(loadedImageDigest(image.properties) ?? '')
      && age(now, image.uploaded_at) > IMAGE_PRUNE_MIN_AGE_MS
      && age(now, image.last_used_at) > IMAGE_PRUNE_MIN_AGE_MS);
    for (const image of unused) {
      const fingerprint = image.fingerprint!;
      const project = image.project || 'default';
      // The busy check and the start of the deletion happen with no await in between: an update that starts after
      // the check waits for the deletion to end (image-store-use.ts).
      const why = deps.busy();
      const outcome = why ? { ran: false as const, user: why } : await deleteWhenStoreUnused(async () => {
        try {
          const answer = await deps.request<unknown>('DELETE', `/1.0/images/${fingerprint}?${projectQuery(project)}`);
          if (answer.type === 'error') throw new Error(answer.error || 'Incus refused');
          if (answer.operation) await deps.waitFor(answer.operation);
          return null;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      });
      if (!outcome.ran) {
        result.left.push(`the rest (${why ?? `${outcome.user} is running`})`);
        result.busy = true;
        break;
      }
      if (outcome.value !== null) {
        result.left.push(`${fingerprint.slice(0, 12)} (${outcome.value})`);
        continue;
      }
      const size = typeof image.size === 'number' && image.size > 0 ? image.size : 0;
      result.deleted.push({ fingerprint, project, size, description: image.properties?.description ?? '' });
      result.bytes += size;
    }
  } catch (error) {
    return { ...result, skipped: `Incus did not answer (${error instanceof Error ? error.message : String(error)})` };
  }
  return result;
}

/** The one log line of a run, or null when there is nothing to say. */
export function describeImagePrune(result: ImagePruneResult): string | null {
  if (result.skipped && !result.busy) return `[image-prune] nothing deleted: ${result.skipped}`;
  const retired = result.retiredAlias ? `; the old base image name ${result.retiredAlias} deleted` : '';
  if (result.deleted.length === 0 && result.left.length === 0) return retired ? `[image-prune] nothing deleted${retired}` : null;
  const names = result.deleted.map((image) => `${image.fingerprint.slice(0, 12)}${image.description ? ` (${image.description})` : ''}`);
  let line = `[image-prune] deleted ${result.deleted.length} unused app image(s), ${gigabytes(result.bytes)}`;
  if (names.length > 0) line += `: ${names.join(', ')}`;
  if (result.left.length > 0) line += `; left for the next time: ${result.left.join('; ')}`;
  return line + retired;
}

// ─── When it runs ────────────────────────────────────────────────────────────

interface PruneSchedule { timer?: ReturnType<typeof setTimeout>; due?: number; running: boolean; started: boolean }
const scheduleKey = Symbol.for('youeye.image-prune-schedule');
const scheduleGlobal = globalThis as typeof globalThis & { [scheduleKey]?: PruneSchedule };
const schedule = scheduleGlobal[scheduleKey] ??= { running: false, started: false };

async function runImagePrune(reason: string, retriesLeft: number): Promise<void> {
  if (schedule.running) {
    scheduleImagePrune(reason, BUSY_RETRY_MS, retriesLeft);
    return;
  }
  schedule.running = true;
  let result: ImagePruneResult;
  try {
    result = await withPlatformLifecycle(() => pruneUnusedImages());
  } catch (error) {
    // The platform is owned by a System update, or its admission is busy: like any running operation.
    result = { deleted: [], bytes: 0, left: [], busy: true, skipped: error instanceof Error ? error.message : String(error) };
  } finally {
    schedule.running = false;
  }
  const line = describeImagePrune(result);
  if (line) console.log(`${line} (after ${reason})`);
  if (result.busy && retriesLeft > 0) scheduleImagePrune(reason, BUSY_RETRY_MS, retriesLeft - 1);
}

/** Prune in delayMs; a run already due by then covers this request. Busy runs are tried again a few times. */
export function scheduleImagePrune(reason: string, delayMs = AFTER_OPERATION_MS, retriesLeft = BUSY_RETRIES): void {
  const due = Date.now() + delayMs;
  if (schedule.timer && schedule.due !== undefined && schedule.due <= due) return;
  if (schedule.timer) clearTimeout(schedule.timer);
  schedule.due = due;
  // Not inside the operation that asked: a timer would carry its locks and its wait budget.
  outsideOperation(() => {
    schedule.timer = setTimeout(() => {
      schedule.timer = undefined;
      schedule.due = undefined;
      void runImagePrune(reason, retriesLeft).catch((error) => {
        console.error(`[image-prune] failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, delayMs);
    schedule.timer.unref?.();
  });
}

/** At Control Panel start: after app updates and removals, 15 minutes from now and daily. */
export function startImagePruning(): void {
  if (schedule.started) return;
  schedule.started = true;
  setImagePruneRunner((reason) => scheduleImagePrune(reason));
  scheduleImagePrune('the Control Panel started', AFTER_START_MS);
  setInterval(() => scheduleImagePrune('the daily check', 0), DAY_MS).unref?.();
}
