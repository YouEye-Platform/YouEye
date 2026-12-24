/**
 * What an admin reads about an app's household folders (docs/market.md "Household folders"): "Jellyfin will see
 * Movies and TV shows (can't change them)", "Radarr can change Movies", "qBittorrent can change everything in Media",
 * and, for a folder of a private space when the app may reach the internet, "Immich can see Photos and can reach the
 * internet". The install dialog, setup's app picker, the app's page in Settings and an update's result use the same
 * lines. Before an install a shared folder no dictionary names (`shared: {papers: …}`) is said by its own name.
 *
 * Plain data, safe in the browser: the server sends a `HouseholdFolderView` (the app's folders with their names from
 * the box's record), and each screen words its lines with its own messages (`householdFolders` in messages/*.json).
 * The English here is for the server's own sentences (an update held for the admin, the CLI).
 */
import type { FolderAccess, FolderNames } from './household-dictionary';

/** One folder an app uses, with its names. */
export interface FolderView {
  kind: string;
  /** The strongest use across the app's containers. */
  access: FolderAccess;
  space: string;
  names: FolderNames;
  /** Its space is private (Personal): no app mounts it whole, and an app that reaches the internet is said so. */
  private?: boolean;
}

/** A space an app mounts whole. */
export interface SpaceView {
  space: string;
  names: FolderNames;
}

/** A shared folder of the app's own naming (`shared: {papers: …}`), other apps may keep the household's files in. */
export interface PlainFolderView extends SpaceView {
  /** Every container mounts it to look at only. */
  readOnly: boolean;
}

export interface HouseholdFolderView {
  folders: FolderView[];
  whole: SpaceView[];
  /** In a view read before an install (or an agent's request) only: the app's page names them on a line of its own. */
  plain?: PlainFolderView[];
}

/** A household folder whose place is a link or a file, so the app that mounts it is off: what Settings says about it. */
export interface RefusedPlaceView {
  folder: FolderNames;
  space: FolderNames;
  /** Where in the space: `media/movies`. */
  place: string;
}

export type FolderLine =
  | { kind: 'sees'; names: FolderNames[] }
  | { kind: 'changes'; names: FolderNames[] }
  | { kind: 'whole'; names: FolderNames[] }
  | { kind: 'internet'; names: FolderNames[] };

const RANK: Record<FolderAccess, number> = { read: 0, write: 1, whole: 2 };

/** The view of folder uses (`install.json` `householdFolders` or an install's plan): one entry per kind, its strongest use. */
export function folderView(
  uses: Array<{ kind: string; access: FolderAccess; space: string }>,
  wholeSpaces: string[],
  names: { folders: Record<string, { names: FolderNames } | undefined>; spaces: Record<string, { names: FolderNames; private?: boolean } | undefined> },
): HouseholdFolderView {
  const byKind = new Map<string, FolderView>();
  for (const use of uses) {
    const known = byKind.get(use.kind);
    if (known && RANK[known.access] >= RANK[use.access]) continue;
    const fallback = use.kind.charAt(0).toUpperCase() + use.kind.slice(1).replace(/-/g, ' ');
    byKind.set(use.kind, { kind: use.kind, access: use.access, space: use.space,
      names: names.folders[use.kind]?.names ?? { en: fallback, ru: fallback, es: fallback, de: fallback, fr: fallback },
      ...(names.spaces[use.space]?.private ? { private: true } : {}) });
  }
  const whole = [...new Set(wholeSpaces)].filter((space) => names.spaces[space]).map((space) => ({ space, names: names.spaces[space]!.names }));
  return { folders: [...byKind.values()], whole };
}

/**
 * The lines for a view: what it sees (read-only), what it changes, the spaces it changes whole, and the internet
 * warning for the folders of a private space when the app may reach the internet. A folder inside a whole space is
 * said by that space's line. A plain shared folder is on the line of what the app may do in it.
 */
export function folderLines(view: HouseholdFolderView, options: { internet: boolean }): FolderLine[] {
  const wholeSpaces = new Set(view.whole.map((space) => space.space));
  const shown = view.folders.filter((folder) => folder.access !== 'whole' && !wholeSpaces.has(folder.space));
  const lines: FolderLine[] = [];
  const plain = view.plain ?? [];
  const sees = [...shown.filter((folder) => folder.access === 'read'), ...plain.filter((folder) => folder.readOnly)].map((folder) => folder.names);
  const changes = shown.filter((folder) => folder.access === 'write').map((folder) => folder.names);
  if (sees.length) lines.push({ kind: 'sees', names: sees });
  if (changes.length) lines.push({ kind: 'changes', names: changes });
  const whole = [...view.whole, ...plain.filter((folder) => !folder.readOnly)].map((space) => space.names);
  if (whole.length) lines.push({ kind: 'whole', names: whole });
  const exposed = view.folders.filter((folder) => folder.private).map((folder) => folder.names);
  if (options.internet && exposed.length) lines.push({ kind: 'internet', names: exposed });
  return lines;
}

/** The names of a shared folder no dictionary names: its own, in every language. */
export function plainNames(space: string): FolderNames {
  return { en: space, ru: space, es: space, de: space, fr: space };
}

/** Whether there is anything to say of a view. */
export function hasFolderLines(view: HouseholdFolderView): boolean {
  return folderLines(view, { internet: false }).length > 0;
}

/**
 * What an update adds to a view: folders it newly uses, a read-only folder it now changes, spaces it newly mounts
 * whole (`view`, for the update's result line). `widening` is the part the admin allows first: a folder of a private
 * space added, a read-only folder becoming changeable, a whole mount added. A folder of another space added (read-only
 * or not), a folder dropped, and a whole mount replaced by folders inside it go through.
 */
export function addedFolders(before: HouseholdFolderView, after: HouseholdFolderView):
  { view: HouseholdFolderView; widening: HouseholdFolderView; widens: boolean } {
  const old = new Map(before.folders.map((folder) => [folder.kind, folder]));
  const oldWhole = new Set(before.whole.map((space) => space.space));
  const folders: FolderView[] = [];
  const widening: FolderView[] = [];
  for (const folder of after.folders) {
    // A folder of a space the app had whole is no wider now.
    if (oldWhole.has(folder.space)) continue;
    const previous = old.get(folder.kind);
    if (previous && RANK[previous.access] >= RANK[folder.access]) continue;
    folders.push(folder);
    if (previous ? previous.access === 'read' : folder.private) widening.push(folder);
  }
  const whole = after.whole.filter((space) => !oldWhole.has(space.space));
  return { view: { folders, whole }, widening: { folders: widening, whole }, widens: widening.length > 0 || whole.length > 0 };
}

/** A name in a language, English when that one is missing. */
export function nameIn(names: Partial<FolderNames>, language: string): string {
  return (names as Record<string, string | undefined>)[language] || names.en || '';
}

/** A list of names in a language ("Movies and TV shows"). */
export function namesIn(names: Array<Partial<FolderNames>>, language: string): string {
  const words = names.map((entry) => nameIn(entry, language));
  try {
    return new Intl.ListFormat(language, { type: 'conjunction' }).format(words);
  } catch {
    return words.join(', ');
  }
}

/** A line in English, for the server's own sentences. `tense`: before an install, on the app's page, or after an update. */
export function englishFolderLine(line: FolderLine, app: string, tense: 'install' | 'installed' | 'update'): string {
  const list = namesIn(line.names, 'en');
  const them = line.names.length === 1 ? 'it' : 'them';
  switch (line.kind) {
    case 'sees':
      return tense === 'install' ? `${app} will see ${list} (can't change ${them})`
        : tense === 'update' ? `${app} now sees ${list} (can't change ${them})` : `${app} sees ${list} (can't change ${them})`;
    case 'changes':
      return tense === 'update' ? `${app} can now change ${list}` : `${app} can change ${list}`;
    case 'whole':
      return tense === 'update' ? `${app} can now change everything in ${list}` : `${app} can change everything in ${list}`;
    case 'internet':
      return `${app} can see ${list} and can reach the internet`;
  }
}

/** The values of `householdFolders.placeOff` and `placeRefused`, in the reader's language. */
export function refusedPlaceValues(app: string, refused: RefusedPlaceView, locale: string): { app: string; folder: string; space: string; place: string } {
  return { app, folder: nameIn(refused.folder, locale), space: nameIn(refused.space, locale), place: refused.place };
}
