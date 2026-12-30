/**
 * Restoring people's Homes from a recovery point, only when the owner picks them (or, in the setup wizard, every Home
 * the set holds). The copy is the set's own `youeye/home/<person>/` entry. Every picked Home's copy is decrypted and
 * checked before the restore changes anything; the swap comes after the apps and the core. Drive, the only instance
 * that mounts a Home, is held from its keeper and stopped while its Homes are swapped.
 */
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spineClient } from '@/lib/spine/client';
import { stagingFreeBytes } from '@/lib/spine/free-space';
import { DRIVE_CONTAINER, HOME_POOL, PERSON_UID_MAX, PERSON_UID_MIN } from '@/lib/drive/constants';
import type { BackupEventCallback, ExternalRecoveryPoint, HomeFolderNotRestored } from './types';
import { BACKUP_STAGING_ROOT, runningContainers } from './workspace';

const STAGING_BASE = path.join(BACKUP_STAGING_ROOT, 'restore');
const PERSON = /^[a-z0-9][a-z0-9-]{0,54}$/;

export interface RestorableHomeFolder {
  person: string;
  /** The person's name or username where the box knows it; null for a removed person it knows nothing of. */
  name: string | null;
  /** False when the box has no Home of this person now (the restore dialog picks it); absent when not known. */
  onBox?: boolean;
}

/** The Homes a recovery point can give back: those it lists (a point without the list holds none). */
export function restorableHomeFolders(point: Pick<ExternalRecoveryPoint, 'home_folders'>,
  names: ReadonlyMap<string, string>, liveHomes?: ReadonlySet<string>): RestorableHomeFolder[] {
  if (!Array.isArray(point.home_folders)) return [];
  return [...new Set(point.home_folders.filter(person => typeof person === 'string' && PERSON.test(person)))].sort()
    .map(person => ({ person, name: names.get(person) || null, ...(liveHomes ? { onBox: liveHomes.has(person) } : {}) }));
}

/** Who each person with a Home is, for the restore dialog: their name or username, else their Home's username. */
export async function homeFolderNames(): Promise<{ names: Map<string, string>; liveHomes?: Set<string> }> {
  const names = new Map<string, string>();
  let liveHomes: Set<string> | undefined;
  try {
    const { listHomes } = await import('@/lib/drive/homes');
    const homes = await listHomes();
    liveHomes = new Set(homes.map(home => home.person));
    for (const home of homes) if (home.username) names.set(home.person, home.username);
  } catch { /* Incus did not answer: nothing is picked, and the names come from the people alone. */ }
  try {
    const { listIdentityUsers } = await import('@/lib/identity/store');
    for (const person of await listIdentityUsers()) {
      const name = person.name?.trim() || person.username;
      if (name) names.set(person.id, name);
    }
  } catch { /* The people can't be read now: the Homes' own usernames stand. */ }
  return { names, liveHomes };
}

/** Checks a restore request's `homeFolders`: valid person ids, each once. */
export function parseHomeFolderSelection(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 1000 || value.some(person => typeof person !== 'string' || !PERSON.test(person))) return null;
  return new Set(value).size === value.length ? [...value as string[]] : null;
}

function newestArchive(directory: string): string | null {
  if (!existsSync(directory)) return null;
  const archives = readdirSync(directory).filter(file => file.endsWith('.tar.enc')).sort().reverse();
  return archives[0] ? path.join(directory, archives[0]) : null;
}

export interface PreparedHomeFolder {
  person: string;
  stagingDir: string;
  /** The owner uid the copy carries (home-meta.json); null when the backup does not say. */
  uid: number | null;
  /** The person's username the backup knew, for messages. */
  username: string;
}

async function readJson(file: string): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/** The decrypted archive's Home, when it is a copy of this person's Home; null when it is not. */
async function homeCopy(stagingDir: string, person: string): Promise<Omit<PreparedHomeFolder, 'stagingDir'> | null> {
  const recovery = await readJson(path.join(stagingDir, 'incus', 'recovery.json'));
  const volumes = Array.isArray(recovery?.volumes) ? recovery.volumes as Array<Record<string, unknown>> : [];
  if (!volumes.some(volume => volume?.name === `ye-home-${person}`)) return null;
  const meta = await readJson(path.join(stagingDir, 'home-meta.json'));
  if (meta?.schema !== 'youeye.backup.home-meta.v1' || meta.person !== person) return null;
  const uid = typeof meta.uid === 'number' && Number.isInteger(meta.uid) && meta.uid >= PERSON_UID_MIN && meta.uid <= PERSON_UID_MAX
    ? meta.uid : null;
  return { person, uid, username: typeof meta.username === 'string' ? meta.username : '' };
}

/** How a Home is named in messages. */
function label(copy: { username: string }): string {
  return `the Home of ${copy.username || 'a removed person'}`;
}

/** Why a Home's restore was refused before anything changed: no room on Data, no copy of it in the set, or the Home is
 * on storage that isn't connected. */
export class HomeFolderRestoreRefusedError extends Error {
  constructor(readonly code: 'no-space' | 'no-copy' | 'not-connected', message: string) { super(message); this.name = 'HomeFolderRestoreRefusedError'; }
}

/**
 * The storage location a Home's copy goes to: the Home's own, internal storage when the box has none of this person.
 * Refused while the Home's location isn't connected (a copy elsewhere would leave the person with two Homes), and when
 * the box can't tell where it is.
 */
async function homePool(person: string): Promise<string> {
  const { homeNotConnected, listHomes } = await import('@/lib/drive/homes');
  const home = (await listHomes()).find(entry => entry.person === person);
  if (home?.available === false) throw new HomeFolderRestoreRefusedError('not-connected', `${homeNotConnected(home)}; connect it first`);
  if (!home) await (await import('@/lib/storage-places')).readStoragePlaces();
  return home?.pool ?? HOME_POOL;
}

/**
 * Decrypts the copy of each picked Home and checks it, before the restore changes anything. Refuses when the set
 * holds no copy of one, or while one is on storage that isn't connected. The caller removes the returned staging
 * (discardHomeFolderCopies).
 */
export async function prepareHomeFolderCopies(
  config: { backupPath: string; passphrase: string; people: string[] },
  onEvent: BackupEventCallback,
  free: () => Promise<number> = restoreFreeBytes,
): Promise<PreparedHomeFolder[]> {
  const { readBackupEncryption } = await import('./full-restore');
  const prepared: PreparedHomeFolder[] = [];
  try {
    for (const person of config.people) {
      if (!PERSON.test(person)) throw new Error('Home folder person is invalid');
      const archive = newestArchive(path.join(config.backupPath, 'youeye', 'home', person));
      if (!archive) throw new HomeFolderRestoreRefusedError('no-copy', 'This recovery point holds no copy of a Home that was picked; nothing was restored');
      await homePool(person);
      onEvent({ step: 0, totalSteps: 1, status: 'progress', stage: 'home-folder', message: 'Decrypting the backup of a Home', progress: 2 });
      const shortfall = await restoreSpaceShortfall(archive, free);
      if (shortfall) throw new HomeFolderRestoreRefusedError('no-space', `${shortfall}; nothing was restored`);
      const stagingDir = path.join(STAGING_BASE, `home-${person}-${randomUUID()}`);
      await mkdir(stagingDir, { recursive: true, mode: 0o700 });
      let copy: Awaited<ReturnType<typeof homeCopy>> = null;
      try {
        await spineClient.restoreArchive({ archive_path: archive, passphrase: config.passphrase,
          staging_dir: stagingDir, encryption: readBackupEncryption(config.backupPath) });
        copy = await homeCopy(stagingDir, person);
      } catch (error) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
      if (!copy) {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
        throw new HomeFolderRestoreRefusedError('no-copy', 'This recovery point holds no readable copy of a Home that was picked; nothing was restored');
      }
      prepared.push({ ...copy, stagingDir });
    }
    return prepared;
  } catch (error) {
    await discardHomeFolderCopies(prepared);
    throw error;
  }
}

const GIB = 1024 ** 3;

/** Free space on Data outside the system reserve: the restore may not use the room kept for the running box. */
async function restoreFreeBytes(): Promise<number> {
  await mkdir(STAGING_BASE, { recursive: true, mode: 0o700 });
  return stagingFreeBytes(STAGING_BASE);
}

/** As for a shared folder: the decrypted copy, the import beside the live Home, and a margin. Null when it has room. */
async function restoreSpaceShortfall(archivePath: string, free: () => Promise<number>): Promise<string | null> {
  const needed = (await stat(archivePath)).size * 3 + GIB;
  const available = await free();
  if (available >= needed) return null;
  const gib = (bytes: number) => `${Math.max(0.1, bytes / GIB).toFixed(1)} GB`;
  return (await import('./leftovers')).withRestoreCopiesHint(
    `Not enough free space on Data to restore a Home (needs about ${gib(needed)}, ${gib(available)} free)`);
}

/** The people whose Home a set holds its own copy of: its record's `homeFolders` (none when absent). */
export async function setHomeFolders(backupPath: string): Promise<string[]> {
  const record = await readJson(path.join(backupPath, 'backup-set.json'));
  const listed = Array.isArray(record?.homeFolders) ? record.homeFolders : [];
  return [...new Set(listed.filter((person): person is string => typeof person === 'string' && PERSON.test(person)))].sort();
}

export async function discardHomeFolderCopies(prepared: PreparedHomeFolder[]): Promise<void> {
  for (const copy of prepared) await rm(copy.stagingDir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Keeps Drive's keeper and the watchdog off youeye-drive until the returned release: the setup wizard's restore holds
 * it from the identity restore on, so the keeper makes no empty Home (with an owner uid of its own) before the
 * people's Homes are back.
 */
export async function holdDriveForSetup(): Promise<() => void> {
  const { holdContainersForOperation } = await import('@/lib/maintenance/container-maintenance');
  return holdContainersForOperation([DRIVE_CONTAINER]);
}

/**
 * Gives back every Home a set holds, after its apps (the setup wizard's restore onto a new box). Each Home on its own,
 * and one that can't be restored never fails the rest: it is returned with its reason, and the owner can restore it
 * later from Settings → Backup.
 */
export async function restoreSetHomeFolders(config: { backupPath: string; passphrase: string },
  onEvent: BackupEventCallback,
  free?: () => Promise<number>): Promise<{ restored: string[]; notRestored: HomeFolderNotRestored[] }> {
  const people = await setHomeFolders(config.backupPath);
  const restored: string[] = [];
  const notRestored: HomeFolderNotRestored[] = [];
  for (const person of people) {
    let copies: PreparedHomeFolder[] = [];
    try {
      copies = await prepareHomeFolderCopies({ ...config, people: [person] }, onEvent, free);
      await restoreHomeFolders(copies, onEvent);
      restored.push(person);
    } catch (error) {
      const reason = error instanceof HomeFolderRestoreRefusedError ? error.code : 'failed';
      notRestored.push({ person, reason });
      console.warn(`[restore] a Home was not restored (${reason})`);
      onEvent({ step: 0, totalSteps: 1, status: 'progress', stage: 'home-folder',
        message: 'A Home was not restored; restore it later from Settings → Backup' });
    } finally {
      await discardHomeFolderCopies(copies);
    }
  }
  return { restored, notRestored };
}

/**
 * Puts each prepared copy in place of the person's live Home: Drive is held from its keeper and stopped, Spine swaps
 * the copy in (RestoreHomeFolder: the live Home is deleted only once the copy reads back, any failure before that
 * puts it back), and Drive starts again, also after a failure; then the keeper mounts the Homes as the people are.
 * Each Home on its own; fails at the end naming every Home that was not restored.
 */
export async function restoreHomeFolders(prepared: PreparedHomeFolder[], onEvent: BackupEventCallback): Promise<void> {
  const failures: string[] = [];
  try {
    for (const copy of prepared) {
      try {
        if (!await restoreOneHomeFolder(copy, onEvent)) failures.push(`${label(copy)} was restored, but Drive did not start again`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        failures.push(error instanceof Error && error.message.includes('could not be put back yet')
          ? `${label(copy)} was not restored; its files are kept whole and are put back at the next restore of the Home or the next start of the system service (${message})`
          : `${label(copy)} was not restored and is as it was (${message})`);
      }
    }
  } finally {
    const { requestDriveReconcile } = await import('@/lib/drive/keeper');
    requestDriveReconcile();
  }
  if (failures.length) throw new Error(failures.join('; '));
}

/** Restores one Home; returns false when Drive did not start again after it. */
async function restoreOneHomeFolder(copy: PreparedHomeFolder, onEvent: BackupEventCallback): Promise<boolean> {
  const { listHomes, listHomesAside, restoredHomeUid } = await import('@/lib/drive/homes');
  const { withContainerMaintenance } = await import('@/lib/maintenance/container-maintenance');
  const { startContainer, stopContainer } = await import('@/lib/incus/snapshot');
  const { withDriveSettled } = await import('@/lib/drive/keeper');
  const emit = (message: string) => onEvent({ step: 0, totalSteps: 1, status: 'progress', stage: 'home-folder', message, progress: 95 });

  // The lease keeps every later keeper pass off Drive; this waits for one that runs now (and its container work).
  return withContainerMaintenance([DRIVE_CONTAINER], () => withDriveSettled(async () => {
    const homes = await listHomes();
    // A person's uid is never shared: the copy keeps its uid only when it is still free (restoredHomeUid), and Drive
    // gives its files to the one it gets.
    const uid = restoredHomeUid(copy, homes, await listHomesAside());
    const pool = await homePool(copy.person);
    const running = await runningContainers([DRIVE_CONTAINER]);
    if (running.length) emit(`Stopping Drive while ${label(copy)} is restored`);
    let failure: unknown = null;
    try {
      for (const name of running) await stopContainer(name);
      emit(`Restoring ${label(copy)}`);
      const result = await spineClient.restoreHomeFolder({ staging_dir: copy.stagingDir, pool, person: copy.person,
        drive_uid: String(uid) });
      if (result.leftover) {
        console.warn(`[restore] A Home was restored; its replaced copy ${result.leftover} could not be deleted yet (Spine deletes it at its next start)`);
      }
    } catch (error) {
      failure = error;
    }
    let started = true;
    for (const name of running) {
      try { await startContainer(name); } catch { started = false; }
    }
    if (failure) throw failure;
    emit(`${label(copy)[0].toUpperCase()}${label(copy).slice(1)} was restored`);
    return started;
  }), { operation: `home-folder-restore:${copy.person}` });
}
