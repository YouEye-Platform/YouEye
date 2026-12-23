/**
 * Where each Home, each shared folder and each Time Machine disk is (docs/control-panel.md "Backups"): `config/storage-places.json`, the name
 * of each one's volume and the storage location (Incus pool) that holds it.
 *
 * Without it a folder on a drive that was unplugged looks like a folder that never was: a person would get a new,
 * empty Home, a backup would count their old copies as nobody's, a restore would put them on internal storage beside
 * the real ones. With it, such a folder is known and away ("its storage isn't connected").
 *
 * An entry is written when its volume is made or first found, and follows the volume when it is found on another
 * location. It leaves only when YouEye deletes the volume. A volume found on a readable location always counts before
 * the record; the record only speaks for the locations that can't be read. The record is this box's: a restore of the
 * box's settings keeps the one that is there (backup/full-restore.ts).
 */
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

import { PERSON_UID_MAX, PERSON_UID_MIN } from './drive/constants';

export const STORAGE_PLACES_SCHEMA = 'youeye.storage-places.v1';
export const STORAGE_PLACES_FILE = '/var/lib/youeye/config/storage-places.json';

export interface SpacePlace { volume: string; pool: string }
/** A Home's place also keeps its person's uid (never given to someone else while the Home is away) and username. */
export interface HomePlace extends SpacePlace { uid: number; username: string }

export interface StoragePlaces {
  schema: typeof STORAGE_PLACES_SCHEMA;
  /** By person (YouEye ID). */
  homes: Record<string, HomePlace>;
  /** By shared folder group. */
  spaces: Record<string, SpacePlace>;
  /** Time Machine disks, by person; missing in a record from before them. */
  time_machine: Record<string, HomePlace>;
}

/** What a look at every readable location found: a key's volumes, wherever they are. */
export interface FoundPlaces {
  homes?: Record<string, HomePlace[]>;
  spaces?: Record<string, SpacePlace[]>;
  time_machine?: Record<string, HomePlace[]>;
}

/** The record can't be used: it is not JSON, or not one this YouEye reads. */
export class StoragePlacesUnreadableError extends Error {
  constructor() {
    super('The record of where Homes and shared folders are stored could not be read');
    this.name = 'StoragePlacesUnreadableError';
  }
}

const KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function emptyStoragePlaces(): StoragePlaces {
  return { schema: STORAGE_PLACES_SCHEMA, homes: {}, spaces: {}, time_machine: {} };
}

export function storagePlacesPath(): string {
  return process.env.YOUEYE_STORAGE_PLACES_PATH ?? STORAGE_PLACES_FILE;
}

function placeOf(value: unknown): SpacePlace | null {
  const place = value as Partial<SpacePlace> | null;
  return place && typeof place === 'object' && typeof place.volume === 'string' && KEY.test(place.volume)
    && typeof place.pool === 'string' && KEY.test(place.pool) ? { volume: place.volume, pool: place.pool } : null;
}

export function parseStoragePlaces(text: string): StoragePlaces {
  let parsed: Partial<StoragePlaces> | null;
  try { parsed = JSON.parse(text) as Partial<StoragePlaces> | null; } catch { throw new StoragePlacesUnreadableError(); }
  const entries = (value: unknown): Array<[string, unknown]> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new StoragePlacesUnreadableError();
    return Object.entries(value);
  };
  if (parsed?.schema !== STORAGE_PLACES_SCHEMA) throw new StoragePlacesUnreadableError();
  const places = emptyStoragePlaces();
  for (const kind of ['homes', 'time_machine'] as const) {
    for (const [person, value] of entries(kind === 'homes' ? parsed.homes : parsed.time_machine ?? {})) {
      const place = placeOf(value);
      const { uid, username } = (value ?? {}) as Partial<HomePlace>;
      // An entry that says nothing usable is not skipped: skipped, its volume would be made again.
      if (!KEY.test(person) || !place || !Number.isInteger(uid) || uid! < PERSON_UID_MIN || uid! > PERSON_UID_MAX) {
        throw new StoragePlacesUnreadableError();
      }
      places[kind][person] = { ...place, uid: uid!, username: typeof username === 'string' ? username : '' };
    }
  }
  for (const [group, value] of entries(parsed.spaces)) {
    const place = placeOf(value);
    if (!KEY.test(group) || !place) throw new StoragePlacesUnreadableError();
    places.spaces[group] = place;
  }
  return places;
}

/** The box's record; empty when there is none yet. */
export async function readStoragePlaces(): Promise<StoragePlaces> {
  try {
    return parseStoragePlaces(await readFile(storagePlacesPath(), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyStoragePlaces();
    throw error;
  }
}

async function writeStoragePlaces(places: StoragePlaces): Promise<void> {
  const file = storagePlacesPath();
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  const sorted = <T>(entries: Record<string, T>) => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
  try {
    await writeFile(temporary, `${JSON.stringify({ ...places, homes: sorted(places.homes), spaces: sorted(places.spaces),
      // Only once there is one: a box without Time Machine keeps the record it had.
      time_machine: Object.keys(places.time_machine).length ? sorted(places.time_machine) : undefined }, null, 2)}\n`,
      { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

interface PlacesState {
  queue: Promise<unknown>;
  /** Counts what was made and deleted: what a look found before one of them says nothing of it. */
  changes: number;
  lastProblem: string;
}

/** One state for the process (Next may bundle this module more than once). */
function state(): PlacesState {
  const holder = globalThis as typeof globalThis & { __youeyeStoragePlaces?: PlacesState };
  return holder.__youeyeStoragePlaces ??= { queue: Promise.resolve(), changes: 0, lastProblem: '' };
}

function inOrder<T>(work: () => Promise<T>): Promise<T> {
  const run = state().queue.then(work, work);
  state().queue = run.catch(() => undefined);
  return run;
}

/** The record is a note beside the volumes: one that can't be written now is written at the next look. */
function report(error: unknown): void {
  // No config folder: not a box (or one being set up).
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
  const problem = error instanceof Error ? error.message : String(error);
  if (problem !== state().lastProblem) console.warn(`[storage] ${problem}`);
  state().lastProblem = problem;
}

/**
 * `current` with what was found: an entry for each volume that has none; one whose volume is found only elsewhere
 * follows it, when its own location can be read (and so is known to lack it). Nothing is ever dropped. Null: no change.
 */
export function mergeStoragePlaces(current: StoragePlaces, found: FoundPlaces, readable: ReadonlySet<string>): StoragePlaces | null {
  const next = structuredClone(current);
  let changed = false;
  const merge = <P extends SpacePlace>(entries: Record<string, P>, seen: Record<string, P[]> | undefined) => {
    for (const [key, places] of Object.entries(seen ?? {})) {
      const recorded = entries[key] as P | undefined;
      const place = chosenPlace(places, recorded);
      if (!place || (recorded && place.pool !== recorded.pool && !readable.has(recorded.pool))) continue;
      if (recorded && JSON.stringify(recorded) === JSON.stringify(place)) continue;
      entries[key] = place;
      changed = true;
    }
  };
  merge(next.homes, found.homes);
  merge(next.spaces, found.spaces);
  merge(next.time_machine, found.time_machine);
  return changed ? next : null;
}

/** Of a key's volumes, the one on its recorded location, else on internal storage, else the first. */
export function chosenPlace<P extends { pool: string }>(places: readonly P[], recorded: { pool: string } | undefined): P | undefined {
  return places.find(place => place.pool === recorded?.pool) ?? places.find(place => place.pool === 'default') ?? places[0];
}

/** The recorded entries that were not found and whose location can't be read: away, not gone. */
export function awayPlaces<P extends SpacePlace>(recorded: Record<string, P>, found: ReadonlySet<string>, readable: ReadonlySet<string>): Record<string, P> {
  return Object.fromEntries(Object.entries(recorded).filter(([key, place]) => !found.has(key) && !readable.has(place.pool)));
}

/** Read before a look at the volumes, and given back with what it found (`noteFoundPlaces`). */
export function storagePlacesChanges(): number {
  return state().changes;
}

/**
 * After a look at every readable location: the record brought up to what was found, and answered as it is now. A record
 * that can't be read is made again from the volumes when every location set up for apps could be read (`complete`), else
 * null: what is away is then not known. Never throws.
 */
export async function noteFoundPlaces(found: FoundPlaces, look: {
  readable: ReadonlySet<string>; changes: number; complete: () => Promise<boolean>;
}): Promise<StoragePlaces | null> {
  return inOrder(async () => {
    let current: StoragePlaces;
    try {
      current = await readStoragePlaces();
    } catch (error) {
      report(error);
      if (!(error instanceof StoragePlacesUnreadableError) || !(await look.complete().catch(() => false))) return null;
      current = emptyStoragePlaces();
    }
    // Something was made or deleted meanwhile: what was found is from before it. The next look notes it.
    if (look.changes !== state().changes) return current;
    const next = mergeStoragePlaces(current, found, look.readable);
    if (!next) return current;
    await writeStoragePlaces(next).then(() => { state().lastProblem = ''; }, report);
    return next;
  });
}

/** Whether the record can be read, so that what is away is known. */
export async function storagePlacesKnown(): Promise<boolean> {
  return readStoragePlaces().then(() => true, () => false);
}

function change(edit: (places: StoragePlaces) => boolean): Promise<void> {
  state().changes += 1;
  return inOrder(async () => {
    try {
      const places = await readStoragePlaces();
      if (edit(places)) await writeStoragePlaces(places);
    } catch (error) { report(error); }
  });
}

/** A Home's volume was made (or restored) on `pool`. Never throws: the next look at the volumes notes it too. */
export function rememberHome(person: string, place: HomePlace): Promise<void> {
  return change(places => { places.homes[person] = place; return true; });
}

/** A shared folder's volume was made (or restored) on `pool`. Never throws. */
export function rememberSpace(group: string, place: SpacePlace): Promise<void> {
  return change(places => { places.spaces[group] = place; return true; });
}

/** A Home's volume on `pool` was deleted. Never throws. */
export function forgetHome(person: string, pool: string): Promise<void> {
  return change(places => places.homes[person]?.pool === pool && delete places.homes[person]);
}

/** A shared folder's volume on `pool` was deleted. Never throws. */
export function forgetSpacePlace(group: string, pool: string): Promise<void> {
  return change(places => places.spaces[group]?.pool === pool && delete places.spaces[group]);
}

/** A person's Time Machine disk was made on `pool`. Never throws. */
export function rememberBackupDisk(person: string, place: HomePlace): Promise<void> {
  return change(places => { places.time_machine[person] = place; return true; });
}

/** A Time Machine disk on `pool` was deleted. Never throws. */
export function forgetBackupDisk(person: string, pool: string): Promise<void> {
  return change(places => places.time_machine[person]?.pool === pool && delete places.time_machine[person]);
}

/** At the Control Panel's start: the record made again from the volumes on every location that can be read. */
export async function noteStoragePlacesAtStart(): Promise<void> {
  const [{ listHomes }, { listSharedFolderVolumes }] = await Promise.all([import('./drive/homes'), import('./market/storage')]);
  await listHomes();
  await listSharedFolderVolumes({ sizes: false });
}
