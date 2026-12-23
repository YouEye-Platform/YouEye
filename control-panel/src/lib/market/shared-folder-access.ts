/**
 * Household access to shared folders: every file in a shared folder can be changed by every app that uses it.
 *
 * Apps run as different users (File Browser as 1000, qBittorrent as root, the *arr apps as their own); each writes
 * its files with its own owner and mode, so one app could not rename or delete what another downloaded. Spine's pass
 * (`/api/appliance/shared-folders/access`) gives the household group (gid 1000) read and write on every file and
 * folder through POSIX ACLs, with a default ACL on each folder so that new files inherit it. The Control Panel asks
 * for it after an install, after a shared folder restore, at its start and every hour, and marks a folder done on its
 * volume (`user.youeye.household_access`), so the hourly pass skips it. Nothing here ever blocks or fails an install,
 * a restore or a start: a folder whose pass could not run is shown with why and tried again an hour later.
 */
import { SpineAPIError, spineClient, type SharedFolderAccessStatus } from '@/lib/spine/client';
import { listSharedFolderVolumes, setSharedFolderAccessMarker, sharedFolderAccessMarker } from './storage';
import { outsideOperation } from './update-admission';

export type HouseholdAccessState =
  /** Every file is open to the household (marked on the volume). */
  | 'ready'
  /** The pass runs now (files: looked at so far). */
  | 'running'
  /** No pass has been asked for on this volume yet: the next ask runs it (a minute after start, then hourly). */
  | 'pending'
  /** Its owner took household access off, and the pass that does it has not been asked for on this volume yet. */
  | 'remove-pending'
  /** No app that uses the folder runs, so it is not mounted: the pass runs when one does. */
  | 'waiting'
  | 'failed'
  /** Its owner took household access off (`--remove`), and the pass that does it runs now. */
  | 'removing'
  /** Its owner took household access off. */
  | 'off'
  /** This box's Spine has no household access yet (it answers 404 until it is updated). */
  | 'unavailable';

export interface HouseholdAccess {
  state: HouseholdAccessState;
  files?: number;
  error?: string;
}

const AFTER_START_MS = 60_000;
const HOURLY_MS = 60 * 60_000;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUnavailable(error: unknown): boolean {
  return error instanceof SpineAPIError && (error.statusCode === 404 || error.statusCode === 405);
}

/** What Spine's status means for the folder's owner. */
function shown(status: SharedFolderAccessStatus): HouseholdAccess {
  switch (status.state) {
    case 'running':
      return { state: status.remove ? 'removing' : 'running', files: status.files };
    case 'failed':
      return { state: 'failed', files: status.files, error: status.error || 'the pass did not finish' };
    case 'done':
      return { state: status.remove ? 'off' : 'ready', files: status.files };
    default:
      return { state: 'waiting' };
  }
}

/** Spine's status of the folder's pass; null on a Spine without household access. */
async function spineStatus(pool: string, volume: string): Promise<SharedFolderAccessStatus | null> {
  try {
    return await spineClient.sharedFolderAccess(pool, volume);
  } catch (error) {
    if (isUnavailable(error)) return null;
    throw error;
  }
}

async function startPass(pool: string, volume: string, remove: boolean): Promise<HouseholdAccess> {
  try {
    return shown(await spineClient.startSharedFolderAccess(pool, volume, remove));
  } catch (error) {
    if (isUnavailable(error)) return { state: 'unavailable' };
    throw error;
  }
}

// What is decided about one folder is decided one at a time in the Control Panel (an install's ask, the hourly pass,
// the owner's command): a marker read and the write or Spine call it leads to never interleave with another's. Next
// may load this module in several route bundles: the queue is kept on globalThis.
const queuesKey = Symbol.for('youeye.shared-folder-access');
const queueHolder = globalThis as typeof globalThis & { [queuesKey]?: Map<string, Promise<unknown>> };
const queues = queueHolder[queuesKey] ??= new Map<string, Promise<unknown>>();

function oneAtATime<T>(pool: string, volume: string, work: () => Promise<T>): Promise<T> {
  const key = `${pool}/${volume}`;
  const previous = queues.get(key) ?? Promise.resolve();
  const mine = previous.catch(() => undefined).then(work);
  const tail = mine.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return mine;
}

/** A pass Spine finished or runs counts only for the volume it was asked for (a folder made again has another). */
function forThisVolume(status: SharedFolderAccessStatus, created: string): boolean {
  return (status.volume_created_at ?? '') === created;
}

/** The folder's household access as it stands, without starting anything (Settings and `youeye shared-folders`). */
export async function householdAccessStatus(pool: string, volume: string): Promise<HouseholdAccess> {
  try {
    const current = await sharedFolderAccessMarker(pool, volume);
    if (!current) return { state: 'failed', error: `${volume} is not a YouEye shared folder` };
    if (current.marker === '1') return { state: 'ready' };
    const status = await spineStatus(pool, volume);
    if (!status) return { state: 'unavailable' };
    if (current.marker === 'removed') {
      // Off once the remove pass finished on this volume; until then it runs, waits for an app, or failed.
      if (status.remove && forThisVolume(status, current.created)) return shown(status);
      return { state: 'remove-pending' };
    }
    if (status.state === 'none' || status.remove || !forThisVolume(status, current.created)) return { state: 'pending' };
    return shown(status);
  } catch (error) {
    return { state: 'failed', error: message(error) };
  }
}

/** A folder its owner took household access off: the remove pass runs until it has finished on this volume. */
async function ensureRemoved(pool: string, volume: string, created: string): Promise<HouseholdAccess> {
  const status = await spineStatus(pool, volume);
  if (!status) return { state: 'unavailable' };
  if (status.remove && forThisVolume(status, created) && (status.state === 'done' || status.state === 'running')) return shown(status);
  return startPass(pool, volume, true);
}

/**
 * Makes sure the household can change every file in the shared folder: a folder marked done is left as it is, one
 * whose pass Spine finished is marked done, and any other gets its pass started (one running goes on). A folder its
 * owner took access off gets the remove pass instead, until that has finished. Never throws.
 */
export function ensureSharedFolderAccess(pool: string, volume: string): Promise<HouseholdAccess> {
  return oneAtATime(pool, volume, () => ensure(pool, volume));
}

async function ensure(pool: string, volume: string): Promise<HouseholdAccess> {
  try {
    const current = await sharedFolderAccessMarker(pool, volume);
    if (!current) return { state: 'failed', error: `${volume} is not a YouEye shared folder` };
    if (current.marker === '1') return { state: 'ready' };
    if (current.marker === 'removed') return await ensureRemoved(pool, volume, current.created);
    const status = await spineStatus(pool, volume);
    if (!status) return { state: 'unavailable' };
    if (!status.remove && forThisVolume(status, current.created)) {
      if (status.state === 'done') {
        // Marked done only if the owner did not take access off meanwhile.
        if (await setSharedFolderAccessMarker(pool, volume, '1', current.marker)) return { state: 'ready', files: status.files };
        return await ensure(pool, volume);
      }
      if (status.state === 'running') return shown(status);
    }
    const access = await startPass(pool, volume, false);
    // The owner took access off while this pass was asked for: it would have stopped their remove pass.
    if ((await sharedFolderAccessMarker(pool, volume))?.marker === 'removed') return await ensureRemoved(pool, volume, current.created);
    return access;
  } catch (error) {
    return { state: 'failed', error: message(error) };
  }
}

/**
 * The owner gives household access again now (remove false: a new pass over every file, for files an app set its
 * own permissions on since) or takes it off (`youeye shared-folders access <name> --remove`): taken off, the folder
 * is marked so that no later pass gives it again, and Spine puts back each file's own permissions from before. The
 * marker is put back when Spine can't be asked. Throws when it can't be asked for.
 */
export function setSharedFolderHouseholdAccess(pool: string, volume: string, remove: boolean): Promise<HouseholdAccess> {
  return oneAtATime(pool, volume, () => setAccess(pool, volume, remove));
}

async function setAccess(pool: string, volume: string, remove: boolean): Promise<HouseholdAccess> {
  const current = await sharedFolderAccessMarker(pool, volume);
  if (!current) throw new Error(`${volume} is not a YouEye shared folder`);
  const marker = remove ? 'removed' : '';
  await setSharedFolderAccessMarker(pool, volume, marker);
  const putBack = async () => {
    await setSharedFolderAccessMarker(pool, volume, current.marker as '' | '1' | 'removed', marker).catch(() => false);
  };
  let access: HouseholdAccess;
  try {
    access = await startPass(pool, volume, remove);
  } catch (error) {
    await putBack();
    throw error;
  }
  if (access.state === 'unavailable') {
    await putBack();
    throw new Error("This box's Spine can't change household access yet; update the box first");
  }
  return access;
}

/**
 * A shared folder was restored: its volume is another one now, so its access is given again (Spine keeps the
 * "removed" marker of a folder its owner took access off, and that one gets the remove pass). Never throws.
 */
export function sharedFolderRestored(pool: string, volume: string): Promise<HouseholdAccess> {
  return oneAtATime(pool, volume, async () => {
    try {
      await setSharedFolderAccessMarker(pool, volume, '', '1');
    } catch (error) {
      return { state: 'failed', error: message(error) };
    }
    return ensure(pool, volume);
  });
}

/**
 * After an install: the shared folders of its volumes get their pass, in the background (the install does not wait
 * for it, nor hold anything for it).
 */
export function requestSharedFolderAccess(volumes: ReadonlyArray<{ pool?: string; name: string; sharedGroup?: string }>): void {
  const folders = [...new Map(volumes.filter(volume => volume.sharedGroup)
    .map(volume => [`${volume.pool ?? 'default'}/${volume.name}`, { pool: volume.pool ?? 'default', name: volume.name }])).values()];
  if (!folders.length) return;
  outsideOperation(() => {
    void (async () => {
      for (const folder of folders) {
        const access = await ensureSharedFolderAccess(folder.pool, folder.name);
        if (access.state === 'failed') {
          console.warn(`[shared-folders] Household access for ${folder.name} is not set up yet: ${access.error}`);
        }
      }
    })();
  });
}

let passRunning = false;

/**
 * One pass over every shared folder not marked done (at Control Panel start and every hour); a folder taken off gets
 * its remove pass until that has finished. Never throws.
 */
export async function ensureAllSharedFolderAccess(): Promise<void> {
  if (passRunning) return;
  passRunning = true;
  try {
    for (const folder of await listSharedFolderVolumes({ sizes: false })) {
      // One on storage that isn't connected waits for it.
      if (folder.householdAccess === '1' || folder.available === false) continue;
      const access = await ensureSharedFolderAccess(folder.pool, folder.name);
      if (access.state === 'failed') {
        console.warn(`[shared-folders] Household access for ${folder.name} is not set up yet: ${access.error}`);
      }
    }
  } catch (error) {
    console.warn(`[shared-folders] The household access pass could not list the shared folders: ${message(error)}`);
  } finally {
    passRunning = false;
  }
}

let started = false;

/** At Control Panel start: a pass a minute from now, then every hour. */
export function startSharedFolderAccessPass(): void {
  if (started) return;
  started = true;
  setTimeout(() => { void ensureAllSharedFolderAccess(); }, AFTER_START_MS).unref?.();
  setInterval(() => { void ensureAllSharedFolderAccess(); }, HOURLY_MS).unref?.();
}
