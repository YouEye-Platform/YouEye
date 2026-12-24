/**
 * Household folders on this box (docs/market.md "Household folders"): the record of the folders the installed apps
 * declared, and what an install, an update or a restore does with an app's `shared:` and `folders:`.
 *
 * - The record (`config/household-folders.json`, `youeye.household-folders.v1`) holds each space and each folder kind
 *   the box has: a folder is recorded when the first installed app declares it. Its space, its place (or parts) and its
 *   space's `private` never change after that; names, icon, people and working follow the official Market's dictionary.
 *   Removing an app never forgets a folder; deleting a space in Settings does (`forgetSpace`). It is written under the
 *   app inventory lock, and rebuilt additively at the Control Panel's start from the install records.
 * - An app's kinds resolve through the record first, then through its market's dictionary (catalog.ts
 *   `householdDictionaryFor`). Each path folder becomes a mount of its space's volume at its place (`storageGroup` and
 *   `sourcePath` on the volume spec), read-only unless it writes; a folder with parts, one mount per part.
 * - The install record (`install.json` `householdFolders`) says, per container, which kinds the app uses and how, with
 *   the places they resolved to: a frozen manifest is resolved again from it (`resolveInstalledFolders`).
 *
 * Plain functions over the record (`planHouseholdFolders`, `resolveHouseholdFolders`) and the file around them.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  FOLDER_ID, folderProblemText, householdFolderUse, placeProblem, placesOverlap,
  type DictionaryFolder, type FolderAccess, type FolderNames, type FolderProblem, type HouseholdDictionary,
} from './household-dictionary';
import {
  addedFolders, folderView, hasFolderLines, plainNames, type HouseholdFolderView, type PlainFolderView, type RefusedPlaceView, type SpaceView,
} from './household-lines';
import type { AppManifest, StorageVolumeMeta, VolumeSpec } from './types';

export const HOUSEHOLD_FOLDERS_SCHEMA = 'youeye.household-folders.v1';

export interface RecordedSpace {
  names: FolderNames;
  private?: true;
  firstSeen: string;
}

export interface RecordedPart {
  id: string;
  names: FolderNames;
  at: string;
}

export interface RecordedFolder {
  space: string;
  at?: string;
  parts?: RecordedPart[];
  names: FolderNames;
  icon: string;
  people?: 'read' | 'edit';
  working?: true;
  firstSeen: string;
  /** The app that first declared it. */
  firstApp: string;
}

export interface HouseholdRecord {
  schema: typeof HOUSEHOLD_FOLDERS_SCHEMA;
  spaces: Record<string, RecordedSpace>;
  folders: Record<string, RecordedFolder>;
}

/** One `install.json` `householdFolders` entry: a kind a container uses, how, and the place it resolved to. */
export interface InstalledHouseholdFolder {
  kind: string;
  /** The manifest's container name (`main`, a sidecar's). */
  container: string;
  access: FolderAccess;
  space: string;
  at?: string;
  parts?: Array<{ id: string; at: string }>;
  /** Its space is private: the record made again from this entry says so too, whatever the Market can be asked then. */
  private?: true;
}

/** Where a kind is: its space and its place, or its parts. */
export interface FolderPlace {
  space: string;
  at?: string;
  parts?: Array<{ id: string; at: string }>;
}

export function emptyHouseholdRecord(): HouseholdRecord {
  return { schema: HOUSEHOLD_FOLDERS_SCHEMA, spaces: {}, folders: {} };
}

export function householdRecordPath(): string {
  return process.env.YOUEYE_HOUSEHOLD_FOLDERS_PATH ?? '/var/lib/youeye/config/household-folders.json';
}

/** The box's record; empty when there is none yet. A record that can't be read refuses (it is never overwritten). */
export async function readHouseholdRecord(): Promise<HouseholdRecord> {
  let text: string;
  try {
    text = await readFile(householdRecordPath(), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyHouseholdRecord();
    throw error;
  }
  const parsed = JSON.parse(text) as Partial<HouseholdRecord>;
  if (parsed?.schema !== HOUSEHOLD_FOLDERS_SCHEMA || typeof parsed.spaces !== 'object' || typeof parsed.folders !== 'object'
    || !parsed.spaces || !parsed.folders) {
    throw new Error('The household folders record of this box is not one this YouEye reads');
  }
  return { schema: HOUSEHOLD_FOLDERS_SCHEMA, spaces: parsed.spaces, folders: parsed.folders };
}

export async function writeHouseholdRecord(record: HouseholdRecord): Promise<void> {
  const file = householdRecordPath();
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/**
 * Change the record: `change` gets the record as it is now and returns the new one (null: nothing to write). Every
 * write goes through here, one at a time in this process (an install, an update, a shared folder's delete and the
 * start pass may meet), so none is lost.
 */
export async function updateHouseholdRecord(change: (current: HouseholdRecord) => HouseholdRecord | null): Promise<HouseholdRecord> {
  const store = globalThis as typeof globalThis & { __youeyeHouseholdRecordQueue?: Promise<unknown> };
  const previous = store.__youeyeHouseholdRecordQueue ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    const current = await readHouseholdRecord();
    const next = change(current);
    if (!next) return current;
    await writeHouseholdRecord(next);
    return next;
  });
  store.__youeyeHouseholdRecordQueue = run;
  return run;
}

/** `current` with the spaces and folders of `additions` it lacks (a recorded one is never changed). Null: none. */
export function withAdditions(current: HouseholdRecord, additions: HouseholdRecord): HouseholdRecord | null {
  const next = structuredClone(current);
  let changed = false;
  for (const [id, space] of Object.entries(additions.spaces)) {
    if (!next.spaces[id]) { next.spaces[id] = structuredClone(space); changed = true; }
  }
  for (const [kind, folder] of Object.entries(additions.folders)) {
    if (!next.folders[kind]) { next.folders[kind] = structuredClone(folder); changed = true; }
  }
  return changed ? next : null;
}

function placeOfRecorded(folder: RecordedFolder): FolderPlace {
  return { space: folder.space, ...(folder.at !== undefined ? { at: folder.at } : {}),
    ...(folder.parts ? { parts: folder.parts.map((part) => ({ id: part.id, at: part.at })) } : {}) };
}

function placesOf(place: FolderPlace): string[] {
  return place.parts ? place.parts.map((part) => part.at) : place.at !== undefined ? [place.at] : [];
}

/**
 * The dictionary an install checks against: its market's, with every recorded kind and space as the box has it
 * (place, parts and private never change once recorded). Grants stay the market's.
 */
function withRecord(dictionary: HouseholdDictionary, record: HouseholdRecord): HouseholdDictionary {
  const spaces = { ...dictionary.spaces };
  for (const [id, space] of Object.entries(record.spaces)) {
    const known = spaces[id];
    spaces[id] = { names: known?.names ?? space.names, ...(space.private ? { private: true } : {}),
      ...(!space.private && known?.whole ? { whole: known.whole } : {}) };
  }
  const folders = { ...dictionary.folders };
  for (const [kind, folder] of Object.entries(record.folders)) {
    const known = folders[kind];
    folders[kind] = {
      names: known?.names ?? folder.names, icon: known?.icon ?? folder.icon, space: folder.space,
      ...(folder.at !== undefined ? { at: folder.at } : {}),
      ...(folder.parts ? { parts: Object.fromEntries(folder.parts.map((part) => [part.id, { names: part.names, at: part.at }])) } : {}),
      ...(known?.people ?? folder.people ? { people: known?.people ?? folder.people } : {}),
      ...(known?.working ?? folder.working ? { working: true } : {}),
    };
  }
  return { spaces, folders };
}

/** A name for an id no dictionary at hand names (`tv-shows`: "Tv shows"); the official Market's names follow later. */
function fallbackNames(id: string): FolderNames {
  const name = id.charAt(0).toUpperCase() + id.slice(1).replace(/-/g, ' ');
  return { en: name, ru: name, es: name, de: name, fr: name };
}

/** The record's entry for the space of an installed (or backed-up) app's folder. */
function spaceFromInstalled(folder: InstalledHouseholdFolder, dictionary: HouseholdDictionary, at: string): RecordedSpace {
  const known = dictionary.spaces[folder.space];
  return { names: known?.names ?? fallbackNames(folder.space),
    ...(folder.private || known?.private ? { private: true as const } : {}), firstSeen: at };
}

/** The record's entry for an installed (or backed-up) app's folder, at the place it has. */
function folderFromInstalled(folder: InstalledHouseholdFolder, known: DictionaryFolder | undefined, appId: string, at: string): RecordedFolder {
  return {
    space: folder.space,
    ...(folder.at !== undefined ? { at: folder.at } : {}),
    ...(folder.parts ? { parts: folder.parts.map((part) => ({ id: part.id, at: part.at,
      names: known?.parts?.[part.id]?.names ?? fallbackNames(part.id) })) } : {}),
    names: known?.names ?? fallbackNames(folder.kind), icon: known?.icon ?? 'folder',
    ...(known?.people ? { people: known.people } : {}),
    ...(known?.working ? { working: true as const } : {}),
    firstSeen: at, firstApp: appId,
  };
}

export interface HouseholdPlan {
  /** The sentences that refuse the install (empty: it may go on), and the same with codes for a screen's words. */
  problems: string[];
  refusals: FolderProblem[];
  /** The record with the app's new spaces and folders (the same object's copy; unchanged when it adds nothing). */
  record: HouseholdRecord;
  /** Whether `record` has something the box's record lacks. */
  changed: boolean;
  /** For install.json. */
  installed: InstalledHouseholdFolder[];
  /** The spaces the app mounts whole. */
  whole: string[];
}

/**
 * What installing `manifest` does to the household folders: the refusals, the record with the app's new folders, and
 * the install record's entries. `dictionary` is the one the app's kinds resolve through; `at` dates new entries.
 * `keptWhole` are the spaces the app has whole already (an update, a restore, kept data): it keeps them whatever its
 * market grants now, or can be asked, but never a private one.
 */
export function planHouseholdFolders(manifest: AppManifest, dictionary: HouseholdDictionary, current: HouseholdRecord,
  at = new Date().toISOString(), keptWhole: string[] = []): HouseholdPlan {
  const record: HouseholdRecord = structuredClone(current);
  const effective = withRecord(dictionary, current);
  for (const id of keptWhole) {
    const space = effective.spaces[id];
    if (space && !space.private) effective.spaces[id] = { ...space, whole: [...(space.whole ?? []), manifest.metadata.id] };
  }
  const use = householdFolderUse({ id: manifest.metadata.id, containers: manifest.containers }, effective);
  const refusals = [...use.refusals];
  const installed: InstalledHouseholdFolder[] = [];
  let changed = false;
  const kinds = [...new Set(use.folders.map((folder) => folder.kind))];
  for (const kind of kinds) {
    const folder = effective.folders[kind];
    if (record.folders[kind]) continue;
    // A new folder may not sit on, inside or above a folder the box has in its space.
    const place: FolderPlace = { space: folder.space, at: folder.at,
      parts: folder.parts ? Object.entries(folder.parts).map(([id, part]) => ({ id, at: part.at })) : undefined };
    const clash = Object.entries(record.folders).find(([, other]) => other.space === folder.space
      && placesOf(placeOfRecorded(other)).some((otherAt) => placesOf(place).some((own) => placesOverlap(own, otherAt))));
    if (clash) {
      const [, other] = clash;
      refusals.push({ code: 'place-taken', folder: folder.names, at: placesOf(place).join(', '), other: other.names,
        otherAt: placesOf(placeOfRecorded(other)).join(', ') });
      continue;
    }
    const space = effective.spaces[folder.space];
    if (!record.spaces[folder.space]) {
      record.spaces[folder.space] = { names: space.names, ...(space.private ? { private: true as const } : {}), firstSeen: at };
    }
    record.folders[kind] = {
      space: folder.space,
      ...(folder.at !== undefined ? { at: folder.at } : {}),
      ...(folder.parts ? { parts: Object.entries(folder.parts).map(([id, part]) => ({ id, names: part.names, at: part.at })) } : {}),
      names: folder.names, icon: folder.icon,
      ...(folder.people ? { people: folder.people } : {}),
      ...(folder.working ? { working: true as const } : {}),
      firstSeen: at, firstApp: manifest.metadata.id,
    };
    changed = true;
  }
  // A space mounted whole is recorded too (it is the household's, named by the dictionary).
  for (const whole of use.whole) {
    if (record.spaces[whole.space]) continue;
    const space = effective.spaces[whole.space];
    record.spaces[whole.space] = { names: space.names, ...(space.private ? { private: true as const } : {}), firstSeen: at };
    changed = true;
  }
  if (refusals.length) {
    return { problems: refusals.map(folderProblemText), refusals, record: current, changed: false, installed: [], whole: [] };
  }
  for (const folder of use.folders) {
    const place = placeOfRecorded(record.folders[folder.kind]);
    installed.push({ kind: folder.kind, container: folder.container, access: folder.access, ...place,
      ...(record.spaces[folder.space]?.private ? { private: true as const } : {}) });
  }
  return { problems: [], refusals: [], record, changed, installed, whole: [...new Set(use.whole.map((entry) => entry.space))].sort() };
}

/**
 * Point each path folder of `manifest` at its place: the space's volume (`storageGroup`) at its place (`sourcePath`),
 * one mount per part for a folder with parts (`<path>/<part>`). `placeOf` gives a kind's place; a kind it does not
 * know is refused. Changes `manifest` and returns it; a manifest already resolved stays as it is.
 */
export function resolveHouseholdFolders(manifest: AppManifest, placeOf: (kind: string, container: string) => FolderPlace | undefined): AppManifest {
  for (const container of manifest.containers) {
    const volumes: VolumeSpec[] = [];
    for (const volume of container.volumes) {
      if (!volume.householdFolder || volume.storageGroup) { volumes.push(volume); continue; }
      const place = placeOf(volume.householdFolder, container.name);
      if (!place) throw new Error(`Uses a folder the Market doesn't know yet: ${volume.householdFolder}`);
      if (place.parts?.length) {
        for (const part of place.parts) {
          volumes.push({ ...volume, name: `${volume.name}-${part.id}`, container: `${volume.container.replace(/\/$/, '')}/${part.id}`,
            storageGroup: place.space, sourcePath: part.at, householdPart: part.id });
        }
        continue;
      }
      if (place.at === undefined) throw new Error(`Uses a folder the Market doesn't know yet: ${volume.householdFolder}`);
      volumes.push({ ...volume, storageGroup: place.space, sourcePath: place.at });
    }
    container.volumes = volumes;
  }
  return manifest;
}

/** Whether the manifest has a path folder that is not resolved yet. */
export function hasUnresolvedFolders(manifest: AppManifest): boolean {
  return manifest.containers.some((container) => container.volumes.some((volume) => volume.householdFolder && !volume.storageGroup));
}

/** An installed app's frozen manifest resolved with the places its install record keeps (then the box's record). */
export function resolveInstalledFolders(manifest: AppManifest, installed: InstalledHouseholdFolder[] | undefined,
  record?: HouseholdRecord): AppManifest {
  if (!hasUnresolvedFolders(manifest)) return manifest;
  return resolveHouseholdFolders(manifest, (kind, container) => {
    const entry = installed?.find((candidate) => candidate.kind === kind && candidate.container === container)
      ?? installed?.find((candidate) => candidate.kind === kind);
    if (entry) return { space: entry.space, ...(entry.at !== undefined ? { at: entry.at } : {}), ...(entry.parts ? { parts: entry.parts } : {}) };
    const recorded = record?.folders[kind];
    return recorded ? placeOfRecorded(recorded) : undefined;
  });
}

/**
 * The places an app's folders need in each space's volume: first those a container mounts alone (`pathFolder`: it can't
 * run without them), then those only a whole mount shows (made too, the folder is the household's, but the app runs
 * without them).
 */
export function placesToMake(installed: InstalledHouseholdFolder[], volumes: StorageVolumeMeta[]):
  Array<{ pool: string; volume: string; places: string[]; pathFolder: boolean }> {
  const bySpace = new Map<string, { path: Set<string>; whole: Set<string> }>();
  for (const folder of installed) {
    const entry = bySpace.get(folder.space) ?? { path: new Set<string>(), whole: new Set<string>() };
    for (const place of placesOf(folder)) (folder.access === 'whole' ? entry.whole : entry.path).add(place);
    bySpace.set(folder.space, entry);
  }
  const result: Array<{ pool: string; volume: string; places: string[]; pathFolder: boolean }> = [];
  for (const [space, entry] of bySpace) {
    const volume = volumes.find((candidate) => candidate.sharedGroup === space && !candidate.attachmentOnly);
    if (!volume) continue;
    const whole = [...entry.whole].filter((place) => !entry.path.has(place));
    if (entry.path.size) result.push({ pool: volume.pool, volume: volume.name, places: [...entry.path].sort(), pathFolder: true });
    if (whole.length) result.push({ pool: volume.pool, volume: volume.name, places: whole.sort(), pathFolder: false });
  }
  return result;
}

/** The most places Spine makes in one request (places.go maxPlaces). */
const PLACES_A_REQUEST = 64;

/** The sentence an install reads when Spine has no places route (a Control Panel newer than its Spine). */
export const NEEDS_NEWER_YOUEYE = 'This app needs a newer YouEye';

export class NeedsNewerYouEyeError extends Error {
  constructor() {
    super(NEEDS_NEWER_YOUEYE);
    this.name = 'NeedsNewerYouEyeError';
  }
}

/** Where a folder of an app should be and is not one: a link or a file is there. `kind` is absent when not known. */
export interface RefusedPlace { space: string; place: string; kind?: string }

/** A place an app mounts alone is a link or not a folder (Spine's 409): the app is not started on it. */
export class HouseholdPlaceRefusedError extends Error {
  constructor(message: string, readonly refused: RefusedPlace) {
    super(message);
    this.name = 'HouseholdPlaceRefusedError';
  }
}

/**
 * Spine's refusal ("movies in media/movies is a link, not a folder") with the asked place it names, up to the part that
 * is in the way: for "media in media/movies is …" that is `media`.
 */
function refusedPlace(message: string, volume: StorageVolumeMeta['name'], places: string[], installed: InstalledHouseholdFolder[],
  volumes: StorageVolumeMeta[]): HouseholdPlaceRefusedError {
  const place = places.find((candidate) => message.includes(` in ${candidate} is `)) ?? places[0];
  const space = volumes.find((candidate) => candidate.name === volume && candidate.sharedGroup)?.sharedGroup ?? '';
  const kind = installed.find((folder) => folder.space === space && placesOf(folder).includes(place))?.kind;
  const parts = place.split('/');
  const part = parts.findIndex((name) => ` ${message}`.includes(` ${name} in ${place} is `));
  return new HouseholdPlaceRefusedError(message, { space, place: part < 0 ? place : parts.slice(0, part + 1).join('/'), ...(kind ? { kind } : {}) });
}

/** What a screen says about a refused place: the folder's and the space's names (from their ids when the box has none). */
export function refusedPlaceView(refused: RefusedPlace, record: HouseholdRecord): RefusedPlaceView {
  return { place: refused.place, space: record.spaces[refused.space]?.names ?? fallbackNames(refused.space),
    folder: (refused.kind && record.folders[refused.kind]?.names) || fallbackNames(refused.kind ?? refused.place) };
}

/**
 * Make the places in their volumes (Spine `POST /api/appliance/shared-folders/places`): each part made 2775 with the
 * household group and its default ACL, never through a link. For a folder a container mounts alone, a place that is a
 * link or a file refuses (`HouseholdPlaceRefusedError`), and so does a Spine without the route ("This app needs a newer
 * YouEye"). A folder only a whole mount shows never refuses: that mount is the space's root, whatever is at the place.
 */
export async function makeHouseholdPlaces(installed: InstalledHouseholdFolder[], volumes: StorageVolumeMeta[]): Promise<void> {
  const { spineClient, SpineAPIError } = await import('@/lib/spine/client');
  for (const target of placesToMake(installed, volumes)) {
    // Spine makes none of a request's places when one is refused: those of a whole mount are asked for one at a time,
    // so a link at one keeps none of the others from being made.
    const size = target.pathFolder ? PLACES_A_REQUEST : 1;
    for (let index = 0; index < target.places.length; index += size) {
      const places = target.places.slice(index, index + size);
      try {
        await spineClient.makeSharedFolderPlaces(target.pool, target.volume, places);
      } catch (error) {
        const status = error instanceof SpineAPIError ? error.statusCode : 0;
        const noRoute = status === 404 && /not found|404/i.test((error as Error).message);
        if (!target.pathFolder) {
          if (!noRoute) console.warn(`[household-folders] ${places[0]} in ${target.volume} was not made:`, error);
          if (status === 409) continue;
          break;
        }
        if (noRoute) throw new NeedsNewerYouEyeError();
        if (status === 409) throw refusedPlace((error as Error).message, target.volume, places, installed, volumes);
        throw error;
      }
    }
  }
}

/** The record without a space and its folders (Settings → Apps → Shared folders deleted it). */
export function forgetSpace(record: HouseholdRecord, space: string): HouseholdRecord {
  const next = structuredClone(record);
  delete next.spaces[space];
  for (const [kind, folder] of Object.entries(next.folders)) if (folder.space === space) delete next.folders[kind];
  return next;
}

/**
 * The record with names, icon, people and working of each recorded folder and space as the official Market says them
 * now (translation fixes reach boxes); never their place. Returns null when nothing changes.
 */
export function refreshRecordedNames(record: HouseholdRecord, official: HouseholdDictionary): HouseholdRecord | null {
  const next = structuredClone(record);
  let changed = false;
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const [id, space] of Object.entries(next.spaces)) {
    const known = official.spaces[id];
    if (known && !same(known.names, space.names)) { space.names = { ...known.names }; changed = true; }
  }
  for (const [kind, folder] of Object.entries(next.folders)) {
    const known = official.folders[kind];
    if (!known || known.space !== folder.space) continue;
    if (!same(known.names, folder.names)) { folder.names = { ...known.names }; changed = true; }
    if (known.icon !== folder.icon) { folder.icon = known.icon; changed = true; }
    if ((known.people ?? undefined) !== (folder.people ?? undefined)) {
      if (known.people) folder.people = known.people; else delete folder.people;
      changed = true;
    }
    if (Boolean(known.working) !== Boolean(folder.working)) {
      if (known.working) folder.working = true; else delete folder.working;
      changed = true;
    }
    for (const part of folder.parts ?? []) {
      const names = known.parts?.[part.id]?.names;
      if (names && !same(names, part.names)) { part.names = { ...names }; changed = true; }
    }
  }
  return changed ? next : null;
}

/**
 * The record rebuilt additively from the install records (`install.json` `householdFolders`): every folder an app
 * uses that the record lacks is added, with names from `dictionary` (its id when it has none). Nothing is removed.
 * Returns null when nothing changes.
 */
export function rebuildHouseholdRecord(record: HouseholdRecord,
  apps: Array<{ appId: string; installedAt?: string; householdFolders?: InstalledHouseholdFolder[]; storageVolumes?: StorageVolumeMeta[] }>,
  dictionary: HouseholdDictionary, at = new Date().toISOString()): HouseholdRecord | null {
  const next = structuredClone(record);
  let changed = false;
  for (const app of apps) {
    // A space an app mounts whole that the dictionary names (an app installed before the dictionary had it).
    for (const space of wholeSpacesOf(app.storageVolumes)) {
      const known = dictionary.spaces[space];
      if (next.spaces[space] || !known || known.private) continue;
      next.spaces[space] = { names: known.names, firstSeen: app.installedAt ?? at };
      changed = true;
    }
    for (const folder of app.householdFolders ?? []) {
      const since = app.installedAt ?? at;
      if (!next.spaces[folder.space]) { next.spaces[folder.space] = spaceFromInstalled(folder, dictionary, since); changed = true; }
      if (next.folders[folder.kind]) continue;
      next.folders[folder.kind] = folderFromInstalled(folder, dictionary.folders[folder.kind], app.appId, since);
      changed = true;
    }
  }
  return changed ? next : null;
}

/** Every folder place of a recorded kind (its place, or its parts' places), for Drive and the admin's lines. */
export function recordedPlaces(folder: RecordedFolder): string[] {
  return placesOf(placeOfRecorded(folder));
}

/** The spaces a backed-up install record mounted whole (its `storageVolumes`), read strictly. */
export function keptWholeSpaces(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const spaces = new Set<string>();
  for (const raw of value.slice(0, 512)) {
    if (!raw || typeof raw !== 'object') continue;
    const volume = raw as Record<string, unknown>;
    if (typeof volume.sharedGroup === 'string' && FOLDER_ID.test(volume.sharedGroup) && volume.sourcePath === undefined && !volume.attachmentOnly) {
      spaces.add(volume.sharedGroup);
    }
  }
  return spaces.size ? [...spaces].sort() : undefined;
}

const ACCESS: readonly FolderAccess[] = ['read', 'write', 'whole'];

/**
 * The `householdFolders` of a backed-up install record (a restore): only well-formed entries, the rest left out (the
 * kind then takes the place its market's dictionary gives).
 */
export function keptHouseholdFolders(value: unknown): InstalledHouseholdFolder[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept: InstalledHouseholdFolder[] = [];
  for (const raw of value.slice(0, 256)) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.kind !== 'string' || !FOLDER_ID.test(entry.kind) || typeof entry.space !== 'string' || !FOLDER_ID.test(entry.space)
      || typeof entry.container !== 'string' || !ACCESS.includes(entry.access as FolderAccess)) continue;
    const at = typeof entry.at === 'string' && placeProblem(entry.at) === null ? entry.at : undefined;
    const parts = Array.isArray(entry.parts)
      ? entry.parts.filter((part): part is { id: string; at: string } => Boolean(part) && typeof part === 'object'
        && typeof (part as { id?: unknown }).id === 'string' && FOLDER_ID.test((part as { id: string }).id)
        && typeof (part as { at?: unknown }).at === 'string' && placeProblem((part as { at: string }).at) === null)
        .map((part) => ({ id: part.id, at: part.at }))
      : undefined;
    if ((at === undefined) === !parts?.length) continue;
    kept.push({ kind: entry.kind, container: entry.container, access: entry.access as FolderAccess, space: entry.space,
      ...(at !== undefined ? { at } : { parts }), ...(entry.private === true ? { private: true as const } : {}) });
  }
  return kept.length ? kept : undefined;
}

/** What an app already has of the household folders: an installed app's record, a backup's, or kept data's. */
export interface KeptFolders { folders?: InstalledHouseholdFolder[]; whole?: string[] }

/** What a record that keeps an app's data says it had (a reinstall over it keeps the same). */
export function keptFoldersOf(meta: { householdFolders?: InstalledHouseholdFolder[]; storageVolumes?: StorageVolumeMeta[] } | null): KeptFolders {
  return meta ? { folders: meta.householdFolders, whole: wholeSpacesOf(meta.storageVolumes) } : {};
}

/**
 * The record with the places `kept` had, for kinds this box has no record of: so an app comes back where it was, also
 * while its market can't be read or no longer has the kind. Never one on, inside or above a folder the box has, or
 * whose space the dictionary now says is another: that kind takes the Market's place, or is refused like an install.
 */
function withKept(current: HouseholdRecord, dictionary: HouseholdDictionary, kept: InstalledHouseholdFolder[] | undefined,
  appId: string, at: string): HouseholdRecord {
  const base = structuredClone(current);
  for (const entry of kept ?? []) {
    const known = dictionary.folders[entry.kind];
    if (base.folders[entry.kind] || (known && known.space !== entry.space)) continue;
    const own = placesOf(entry);
    if (own.length === 0 || Object.values(base.folders).some((other) => other.space === entry.space
      && recordedPlaces(other).some((otherAt) => own.some((place) => placesOverlap(place, otherAt))))) continue;
    base.spaces[entry.space] ??= spaceFromInstalled(entry, dictionary, at);
    base.folders[entry.kind] = folderFromInstalled(entry, known, appId, at);
  }
  return base;
}

/**
 * An app's plan against its market's dictionary and the box's record (or `record`, the box's with what apps installed
 * before it will add), with what it has already. Writes nothing.
 */
async function planAgainstBox(manifest: AppManifest, sourceId: string | null, kept: KeptFolders, record?: HouseholdRecord) {
  const { householdDictionaryFor } = await import('./catalog');
  const dictionary = await householdDictionaryFor(sourceId);
  const current = record ?? await readHouseholdRecord();
  const at = new Date().toISOString();
  const plan = planHouseholdFolders(manifest, dictionary, withKept(current, dictionary, kept.folders, manifest.metadata.id, at), at, kept.whole);
  return { dictionary, current, plan };
}

/** Whether an app names shared or household folders at all. */
function usesFolders(manifest: AppManifest): boolean {
  return manifest.containers.some((container) => container.folders?.length
    || container.volumes.some((volume) => volume.storageGroup || volume.householdFolder));
}

/**
 * Writes the spaces and folders of `plan` the box's record lacks, and returns the way back for an operation that fails
 * after it: what it added goes again, unless an installed app uses it by then (`installing`, the app of a failed
 * install, is none; an updated app is, with its record from before). What Drive lets people do with a folder goes with
 * it, but only what was set since: a limit that was there before (the box's record had lost the folder) stays, or the
 * folder would be open to everyone.
 */
async function recordPlan(plan: HouseholdPlan, installing?: string): Promise<() => Promise<void>> {
  const added = { spaces: [] as string[], folders: [] as string[] };
  const limited = await limitedFolders();
  await updateHouseholdRecord((now) => {
    added.spaces = Object.keys(plan.record.spaces).filter((id) => !now.spaces[id]);
    added.folders = Object.keys(plan.record.folders).filter((kind) => !now.folders[kind]);
    return withAdditions(now, plan.record);
  });
  if (!added.spaces.length && !added.folders.length) return async () => {};
  return async () => {
    const { listInstalledApps } = await import('./metadata');
    const others = (await listInstalledApps()).filter((app) => app.appId !== installing);
    const usedKinds = new Set(others.flatMap((app) => (app.householdFolders ?? []).map((folder) => folder.kind)));
    const usedSpaces = new Set(others.flatMap((app) => [...(app.householdFolders ?? []).map((folder) => folder.space), ...wholeSpacesOf(app.storageVolumes)]));
    const unused = added.folders.filter((kind) => !usedKinds.has(kind));
    const { forgetLibraryFolders } = await import('../drive/service');
    await forgetLibraryFolders(limited ? unused.filter((kind) => !limited.has(kind)) : []);
    await updateHouseholdRecord((now) => {
      const next = structuredClone(now);
      for (const kind of unused) delete next.folders[kind];
      for (const id of added.spaces) {
        if (!usedSpaces.has(id) && !Object.values(next.folders).some((folder) => folder.space === id)) delete next.spaces[id];
      }
      return next;
    });
  };
}

/** The folders Drive's settings say something of; null when they can't be read. */
async function limitedFolders(): Promise<Set<string> | null> {
  try {
    const { readDriveSettings } = await import('../drive/settings');
    return new Set(Object.keys((await readDriveSettings()).folders));
  } catch (error) {
    console.warn('[household-folders] Drive settings could not be read; what they say of a folder is left as it is:', error);
    return null;
  }
}

function pointAtPlaces(manifest: AppManifest, record: HouseholdRecord): void {
  resolveHouseholdFolders(manifest, (kind) => {
    const folder = record.folders[kind];
    return folder ? placeOfRecorded(folder) : undefined;
  });
}

/** An app's household folders this box or its market refuses, in fixed sentences: the install's answer shows them. */
export class HouseholdFoldersRefusedError extends Error {
  constructor(problems: string[]) {
    super(problems.join('. '));
    this.name = 'HouseholdFoldersRefusedError';
  }
}

export interface InstallHouseholdFolders {
  /** The install record's entries (none for an app without household folders). */
  installed: InstalledHouseholdFolder[];
  /** Writes the app's new folders to the box's record, once nothing refuses the install any more; returns its undo. */
  record(): Promise<() => Promise<void>>;
}

/**
 * Before an install (under the app inventory lock): check the app's `shared:` and `folders:` against its market's
 * dictionary and the box's record, and point its path folders at their places. Throws the refusal's sentences.
 * `kept` (a restore, a reinstall over kept data) is what the app had.
 */
export async function prepareHouseholdFolders(manifest: AppManifest, sourceId: string | null, kept: KeptFolders = {}): Promise<InstallHouseholdFolders> {
  if (!usesFolders(manifest)) return { installed: [], record: async () => async () => {} };
  const { plan } = await planAgainstBox(manifest, sourceId, kept);
  if (plan.problems.length) throw new HouseholdFoldersRefusedError(plan.problems);
  pointAtPlaces(manifest, plan.record);
  return { installed: plan.installed, record: () => recordPlan(plan, manifest.metadata.id) };
}

/** The same check with nothing changed: a restore asks it while the app is still installed. */
export async function assertHouseholdFoldersFit(manifest: AppManifest, sourceId: string | undefined, kept: KeptFolders): Promise<void> {
  if (!usesFolders(manifest)) return;
  const { plan } = await planAgainstBox(manifest, sourceId ?? (await import('./source')).OFFICIAL_MARKET_SOURCE_ID, kept);
  if (plan.problems.length) throw new HouseholdFoldersRefusedError(plan.problems);
}

/** The names a view takes: the record's (what the box shows), else the dictionary's. */
function viewNames(record: HouseholdRecord, dictionary: HouseholdDictionary) {
  const folders: Record<string, { names: FolderNames }> = {};
  const spaces: Record<string, { names: FolderNames; private?: boolean }> = {};
  for (const [id, space] of Object.entries(dictionary.spaces)) spaces[id] = { names: space.names, ...(space.private ? { private: true } : {}) };
  for (const [id, space] of Object.entries(record.spaces)) spaces[id] = { names: space.names, ...(space.private ? { private: true } : {}) };
  for (const [kind, folder] of Object.entries(dictionary.folders)) folders[kind] = { names: folder.names };
  for (const [kind, folder] of Object.entries(record.folders)) folders[kind] = { names: folder.names };
  return { folders, spaces };
}

/** The spaces an installed app mounts whole (its whole shared-folder mounts of a space the box's record or dictionary names). */
export function wholeSpacesOf(volumes: StorageVolumeMeta[] | undefined): string[] {
  return [...new Set((volumes ?? []).filter((volume) => volume.sharedGroup && !volume.sourcePath && !volume.attachmentOnly)
    .map((volume) => volume.sharedGroup!))].sort();
}

/** An installed app's view (Settings → Apps, an update's before). */
export function installedFolderView(meta: { householdFolders?: InstalledHouseholdFolder[]; storageVolumes?: StorageVolumeMeta[] },
  record: HouseholdRecord, dictionary: HouseholdDictionary = { spaces: {}, folders: {} }): HouseholdFolderView {
  return folderView(meta.householdFolders ?? [], wholeSpacesOf(meta.storageVolumes), viewNames(record, dictionary));
}

/** An install's or an update's view from its plan. */
export function plannedFolderView(plan: Pick<HouseholdPlan, 'installed' | 'whole' | 'record'>, dictionary: HouseholdDictionary): HouseholdFolderView {
  return folderView(plan.installed, plan.whole, viewNames(plan.record, dictionary));
}

/**
 * The shared folders of an app no dictionary names (`shared: {papers: …}`): of no kind and in no space of the
 * household's, but other apps may keep its files in them. `whole`: the spaces the app's view names already.
 */
function plainFolders(manifest: AppManifest, whole: SpaceView[]): PlainFolderView[] {
  const named = new Set(whole.map((space) => space.space));
  const plain = new Map<string, boolean>();
  for (const volume of manifest.containers.flatMap((container) => container.volumes ?? [])) {
    if (!volume.storageGroup || volume.householdFolder || named.has(volume.storageGroup)) continue;
    plain.set(volume.storageGroup, (plain.get(volume.storageGroup) ?? true) && volume.read_only === true);
  }
  return [...plain].map(([space, readOnly]) => ({ space, readOnly, names: plainNames(space) }));
}

/** The view an admin reads before an install: the plan's, with the shared folders no dictionary names. */
function askedFolderView(manifest: AppManifest, plan: HouseholdPlan, dictionary: HouseholdDictionary): HouseholdFolderView {
  const view = plannedFolderView(plan, dictionary);
  const plain = plan.problems.length ? [] : plainFolders(manifest, view.whole);
  return plain.length ? { ...view, plain } : view;
}

export interface UpdateHouseholdFolders {
  /** The refusals (a kind no dictionary knows, a whole space not granted, a clash on the box), and with codes. */
  problems: string[];
  refusals: FolderProblem[];
  /** What the release adds (for the result: "Jellyfin now sees Music"). */
  added: HouseholdFolderView;
  /** What the admin allows first ("folders-widened"); empty when nothing widens. */
  widening: HouseholdFolderView;
  widens: boolean;
  installed: InstalledHouseholdFolder[];
  /** Writes the release's new folders to the record (before its changes); returns its undo, for a failed update. */
  record(): Promise<() => Promise<void>>;
}

/**
 * An app update's household folders: checked against the app's market's dictionary and the box's record as an install
 * is, what it adds compared with the installed app (`meta`), and the target's path folders pointed at their places.
 * What the app has already stays its own (a space it mounts whole, a kind its market no longer names): an update that
 * keeps it is no wider. Null for an app with no household or shared folders before or after.
 */
export async function planUpdateHouseholdFolders(manifest: AppManifest, sourceId: string | null,
  meta: { householdFolders?: InstalledHouseholdFolder[]; storageVolumes?: StorageVolumeMeta[] }): Promise<UpdateHouseholdFolders | null> {
  if (!usesFolders(manifest) && !meta.householdFolders?.length) return null;
  const { dictionary, current, plan } = await planAgainstBox(manifest, sourceId, keptFoldersOf(meta));
  const empty: HouseholdFolderView = { folders: [], whole: [] };
  if (plan.problems.length) {
    return { problems: plan.problems, refusals: plan.refusals, added: empty, widening: empty, widens: false, installed: [],
      record: async () => async () => {} };
  }
  const change = addedFolders(installedFolderView(meta, current, dictionary), plannedFolderView(plan, dictionary));
  pointAtPlaces(manifest, plan.record);
  return { problems: [], refusals: [], added: change.view, widening: change.widening, widens: change.widens, installed: plan.installed,
    record: () => recordPlan(plan) };
}

/**
 * What installing `manifest` would give it of the household folders, for the install dialog: its view, or why it
 * would be refused. An app whose kept data is on the box is looked at with what it had. Nothing is written. Null for
 * an app with no household or shared folders. `installed` (an AI agent's request to update an app) is the installed
 * app's record: the version is then looked at with what the app has, as its update is (`planUpdateHouseholdFolders`).
 */
export async function previewHouseholdFolders(manifest: AppManifest, sourceId: string | null,
  installed?: { householdFolders?: InstalledHouseholdFolder[]; storageVolumes?: StorageVolumeMeta[] }):
  Promise<{ view: HouseholdFolderView; problems: string[]; refusals: FolderProblem[] } | null> {
  if (!usesFolders(manifest)) return null;
  const kept = installed
    ?? await import('./metadata').then((metadata) => metadata.readRetainedInstallMetadata(manifest.metadata.id)).catch(() => null);
  const { dictionary, plan } = await planAgainstBox(manifest, sourceId, keptFoldersOf(kept));
  return { view: askedFolderView(manifest, plan, dictionary), problems: plan.problems, refusals: plan.refusals };
}

/** What a bundle's member would get of the household folders, or why it can't have them. */
export interface BundleMemberFolders {
  appId: string;
  name: string;
  view: HouseholdFolderView;
  /** It may reach the internet: with a folder of a private space, the screen says so. */
  internet: boolean;
  /** Why it would be refused, as sentences and with codes; empty: it may be installed. */
  problems: string[];
  refusals: FolderProblem[];
}

/**
 * `previewHouseholdFolders` for the members a bundle installs, in their order: each is looked at with the folders the
 * ones before it add. Only the members with household or shared folders, or a refusal, are in the answer. Nothing is written.
 */
export async function previewBundleFolders(members: Array<{ manifest: AppManifest; sourceId: string | null }>): Promise<BundleMemberFolders[]> {
  const answer: BundleMemberFolders[] = [];
  const using = members.filter(({ manifest }) => usesFolders(manifest));
  if (!using.length) return answer;
  let record = await readHouseholdRecord();
  const { readRetainedInstallMetadata } = await import('./metadata');
  for (const { manifest, sourceId } of using) {
    const kept = await readRetainedInstallMetadata(manifest.metadata.id).catch(() => null);
    const { dictionary, plan } = await planAgainstBox(manifest, sourceId, keptFoldersOf(kept), record);
    if (!plan.problems.length) record = plan.record;
    const view = askedFolderView(manifest, plan, dictionary);
    if (!plan.problems.length && !hasFolderLines(view)) continue;
    answer.push({ appId: manifest.metadata.id, name: manifest.metadata.name || manifest.metadata.id, view,
      internet: manifest.containers.some((container) => container.network === 'internet'),
      problems: plan.problems, refusals: plan.refusals });
  }
  return answer;
}
