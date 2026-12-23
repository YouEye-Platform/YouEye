/**
 * Household folders: the kinds dictionary (docs/market-format.md "Household folders").
 *
 * A market's `catalog.yaml` names the household's spaces (`spaces:`, each a shared folder group such as `media`) and
 * the folder kinds inside them (`folders:`, such as `movies` at `media/movies`), with their names in the five languages
 * YouEye speaks. Apps declare the kinds they use (`folders:` in youeye-app.yaml); the box resolves each kind through the
 * dictionary of the app's own market, where the official Market's definition of an id always wins.
 *
 * Plain data and checks only: the generator, the box's index reader and the install use the same rules.
 */

/** The languages every name is given in. */
export const FOLDER_LANGUAGES = ['en', 'ru', 'es', 'de', 'fr'] as const;
export type FolderLanguage = (typeof FOLDER_LANGUAGES)[number];
export type FolderNames = Record<FolderLanguage, string>;

/** A folder kind's or a space's id: like a shared folder group. */
export const FOLDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** A lucide icon name (`film`, `tv-minimal`). */
export const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface DictionarySpace {
  names: FolderNames;
  /** No app ever mounts it whole. */
  private?: boolean;
  /** The apps of this market that may mount it whole (`shared:`). */
  whole?: string[];
}

export interface DictionaryPart {
  names: FolderNames;
  at: string;
}

export interface DictionaryFolder {
  names: FolderNames;
  icon: string;
  space: string;
  /** Its place in its space; or `parts`, one place per part. */
  at?: string;
  parts?: Record<string, DictionaryPart>;
  /** People's default access (default `edit`). */
  people?: 'read' | 'edit';
  /** Files come and go (downloads): no older versions, left out of Recent. */
  working?: boolean;
}

export interface HouseholdDictionary {
  spaces: Record<string, DictionarySpace>;
  folders: Record<string, DictionaryFolder>;
}

export const EMPTY_DICTIONARY: HouseholdDictionary = Object.freeze({ spaces: {}, folders: {} }) as HouseholdDictionary;

const FORBIDDEN_NAME_CHARACTERS = /[/\\:*?"<>|]/;
// Control characters, line and paragraph separators, and the bidi controls: never in a name people see.
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** Why `name` can't be a folder's or a space's name (null when it can): it becomes a folder name in Drive and SMB. */
export function folderNameProblem(name: string): string | null {
  const length = [...name].length;
  if (length < 1 || length > 40) return 'a name is 1 to 40 characters';
  if (UNPRINTABLE.test(name)) return 'a name has only printable characters';
  if (FORBIDDEN_NAME_CHARACTERS.test(name)) return 'a name has none of / \\ : * ? " < > |';
  if (/^[. ]|[. ]$/.test(name)) return 'a name does not start or end with a dot or a space';
  return null;
}

/** Why `at` can't be a place in a space (null when it can): relative, not empty, no `.`/`..`/dot-named parts. */
export function placeProblem(at: string): string | null {
  if (typeof at !== 'string' || at.length === 0) return 'a place is not empty';
  // Bytes, as Spine counts them (places.go).
  if (new TextEncoder().encode(at).length > 200) return 'a place is at most 200 bytes';
  if (at.startsWith('/')) return 'a place is relative to its space (no leading /)';
  const parts = at.split('/');
  for (const part of parts) {
    if (part === '') return 'a place has no empty parts (no // and no trailing /)';
    if (part === '.' || part === '..') return 'a place has no . or .. parts';
    if (part.startsWith('.')) return 'a place has no dot-named parts';
    if (part === '.youeye-drive') return 'a place is never .youeye-drive';
    if (UNPRINTABLE.test(part) || part.includes('\\')) return 'a place has only printable characters and no \\';
    if (new TextEncoder().encode(part).length > 255) return 'each part of a place is at most 255 bytes';
  }
  return null;
}

/** Two places of one space are the same, or one is inside the other. */
export function placesOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** Every place of a folder (one, or one per part), with the part's id. */
export function folderPlaces(folder: Pick<DictionaryFolder, 'at' | 'parts'>): Array<{ part?: string; at: string }> {
  if (folder.parts) return Object.entries(folder.parts).map(([part, value]) => ({ part, at: value.at }));
  return folder.at === undefined ? [] : [{ at: folder.at }];
}

/**
 * The places of one dictionary that are the same as or inside each other within one space, as lines
 * ("movies (media/movies) and films (media/movies/films)").
 */
export function overlappingPlaces(folders: Record<string, Pick<DictionaryFolder, 'space' | 'at' | 'parts'>>): string[] {
  const problems: string[] = [];
  const seen: Array<{ space: string; label: string; at: string }> = [];
  for (const [id, folder] of Object.entries(folders)) {
    for (const place of folderPlaces(folder)) {
      const label = place.part ? `${id}.${place.part}` : id;
      for (const other of seen) {
        if (other.space === folder.space && placesOverlap(other.at, place.at)) {
          problems.push(`${other.label} (${other.at}) and ${label} (${place.at}) of space ${folder.space} are the same place or one is inside the other`);
        }
      }
      seen.push({ space: folder.space, label, at: place.at });
    }
  }
  return problems;
}

/**
 * The dictionary an app's kinds resolve through: the official Market's, plus its own market's ids the official one
 * lacks (the official Market's definition of an id always wins). Whole-space grants come only from the app's own
 * market, and never for a space the merged dictionary marks private. An app added by URL or from a file has no own
 * market (`own` null): the official dictionary only, and no grant.
 */
export function mergedDictionary(official: HouseholdDictionary, own: HouseholdDictionary | null,
  options: { ownIsOfficial: boolean }): HouseholdDictionary {
  const spaces: Record<string, DictionarySpace> = {};
  const folders: Record<string, DictionaryFolder> = {};
  for (const [id, space] of Object.entries(official.spaces)) {
    spaces[id] = { names: { ...space.names }, ...(space.private ? { private: true } : {}),
      ...(options.ownIsOfficial && space.whole?.length && !space.private ? { whole: [...space.whole] } : {}) };
  }
  for (const [id, folder] of Object.entries(official.folders)) folders[id] = structuredClone(folder);
  if (own && !options.ownIsOfficial) {
    for (const [id, space] of Object.entries(own.spaces)) {
      const known = spaces[id];
      if (known) {
        // The official definition stands; the own market may still let its own apps mount it whole.
        if (!known.private && space.whole?.length) known.whole = [...space.whole];
        continue;
      }
      spaces[id] = { names: { ...space.names }, ...(space.private ? { private: true } : {}),
        ...(space.whole?.length && !space.private ? { whole: [...space.whole] } : {}) };
    }
    const officialPlaces = Object.values(folders).flatMap((folder) => folderPlaces(folder).map((place) => ({ space: folder.space, at: place.at })));
    for (const [id, folder] of Object.entries(own.folders)) {
      if (folders[id] || !spaces[folder.space]) continue;
      // A kind of the own market inside a space the official Market defines is fine; its place may not clash with an
      // official one (that would be two kinds in one place): such a kind is left out.
      if (folderPlaces(folder).some((place) => officialPlaces.some((other) => other.space === folder.space && placesOverlap(other.at, place.at)))) continue;
      folders[id] = structuredClone(folder);
    }
  }
  return { spaces, folders };
}

/** A kind's names in `language`, English when that one is missing. */
export function folderName(names: Partial<FolderNames> | undefined, language: string, fallback: string): string {
  const lang = (FOLDER_LANGUAGES as readonly string[]).includes(language) ? language as FolderLanguage : 'en';
  return names?.[lang] || names?.en || fallback;
}

/** How a container uses a folder: reads it, writes it (alone), or has its whole space (`shared:`). */
export type FolderAccess = 'read' | 'write' | 'whole';

/** One folder a container uses: the kind, its space, how, and where (its own path, or inside a whole mount). */
export interface FolderUse {
  container: string;
  kind: string;
  space: string;
  access: FolderAccess;
  /** The container path: the declared path, or `<whole mount>/<at>` (the first part's parent for parts). */
  path: string;
}

/** A space a container mounts whole. */
export interface WholeUse {
  container: string;
  space: string;
  path: string;
}

/** What the dictionary check needs of a compiled container (types.ts ContainerSpec). */
interface FolderContainer {
  name: string;
  volumes: Array<{ container: string; storageGroup?: string; householdFolder?: string; read_only: boolean }>;
  folders?: Array<{ kind: string; path?: string; write: boolean }>;
}

/**
 * Why an app's folders can't be given, with the names a screen words it with (`householdFolders.problems` in
 * messages/*.json); `folderProblemText` is the English for the generator, the CLI and the log.
 */
export type FolderProblem =
  | { code: 'unknown-folder'; kind: string }
  | { code: 'private-whole' | 'whole-not-granted'; space: Partial<FolderNames> }
  | { code: 'path-in-whole'; kind: string; space: Partial<FolderNames>; path: string }
  | { code: 'path-missing'; kind: string; space: Partial<FolderNames> }
  | { code: 'place-taken'; folder: Partial<FolderNames>; at: string; other: Partial<FolderNames>; otherAt: string };

export function folderProblemText(problem: FolderProblem): string {
  const name = (names: Partial<FolderNames>) => names.en ?? '';
  switch (problem.code) {
    case 'unknown-folder': return `Uses a folder the Market doesn't know yet: ${problem.kind}`;
    case 'private-whole': return `No app may change all of ${name(problem.space)}`;
    case 'whole-not-granted': return `Only apps the Market lets change all of ${name(problem.space)} may use it whole`;
    case 'path-in-whole':
      return `${problem.kind}: ${name(problem.space)} is mounted whole at ${problem.path}, so the folder is already there; give it no path`;
    case 'path-missing':
      return `${problem.kind}: give the folder its path (the container doesn't mount all of ${name(problem.space)})`;
    case 'place-taken':
      return `${name(problem.folder)} would be ${problem.at} on this box, where ${name(problem.other)} is ${problem.otherAt}`;
  }
}

/**
 * Check an app's `shared:` and `folders:` against the dictionary its kinds resolve through, and list what each
 * container uses. `problems` are the sentences an admin reads when the install is refused (the generator refuses
 * the same app with the same sentences). A shared group no dictionary names stays a plain shared folder: no use, no
 * problem.
 */
export function householdFolderUse(app: { id: string; containers: FolderContainer[] }, dictionary: HouseholdDictionary):
  { problems: string[]; refusals: FolderProblem[]; folders: FolderUse[]; whole: WholeUse[] } {
  const refusals: FolderProblem[] = [];
  const folders: FolderUse[] = [];
  const whole: WholeUse[] = [];
  const spaceNames = (id: string): Partial<FolderNames> => dictionary.spaces[id]?.names ?? { en: id };
  const once = (problem: FolderProblem) => {
    if (!refusals.some((known) => folderProblemText(known) === folderProblemText(problem))) refusals.push(problem);
  };
  for (const container of app.containers) {
    const wholeHere = new Map<string, string>();
    for (const volume of container.volumes) {
      if (!volume.storageGroup || volume.householdFolder) continue;
      const space = dictionary.spaces[volume.storageGroup];
      if (!space) continue;
      if (space.private) { once({ code: 'private-whole', space: space.names }); continue; }
      if (!space.whole?.includes(app.id)) {
        once({ code: 'whole-not-granted', space: space.names });
        continue;
      }
      wholeHere.set(volume.storageGroup, volume.container);
      whole.push({ container: container.name, space: volume.storageGroup, path: volume.container });
    }
    for (const declaration of container.folders ?? []) {
      const folder = dictionary.folders[declaration.kind];
      if (!folder) { once({ code: 'unknown-folder', kind: declaration.kind }); continue; }
      const mount = wholeHere.get(folder.space);
      if (mount !== undefined) {
        if (declaration.path !== undefined) {
          once({ code: 'path-in-whole', kind: declaration.kind, space: spaceNames(folder.space), path: mount });
          continue;
        }
        const at = folder.at ?? '';
        folders.push({ container: container.name, kind: declaration.kind, space: folder.space, access: 'whole',
          path: at ? `${mount.replace(/\/$/, '')}/${at}` : mount });
        continue;
      }
      if (dictionary.spaces[folder.space] && !dictionary.spaces[folder.space].private
        && container.volumes.some((volume) => volume.storageGroup === folder.space && !volume.householdFolder)) {
        // Mounted whole without the grant: refused above already.
        continue;
      }
      if (declaration.path === undefined) {
        once({ code: 'path-missing', kind: declaration.kind, space: spaceNames(folder.space) });
        continue;
      }
      folders.push({ container: container.name, kind: declaration.kind, space: folder.space,
        access: declaration.write ? 'write' : 'read', path: declaration.path });
    }
  }
  return { problems: refusals.map(folderProblemText), refusals, folders, whole };
}
