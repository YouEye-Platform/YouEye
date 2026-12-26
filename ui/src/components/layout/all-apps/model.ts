/**
 * All apps as plain data: one ordered grid of apps and folders, each folder with its apps in order.
 *
 * Every change is a pure function from one arrangement to the next, so a drag, a menu, a sort and its undo all
 * go through the same few rules, and `layoutBody` turns any arrangement into the complete layout the server saves.
 * Apps the page does not show (no address to open) keep their place in the data, so a save never drops them.
 */

import { gridEntries, sharedCategory } from "@/lib/apps/arrangement";

export interface LauncherApp {
  id: string;
  name: string;
  icon: string | null;
  /** Its picture for dark mode, or "tile": the light one on a light tile. */
  icon_dark?: string | null;
  custom_icon_url: string | null;
  status: string | null;
  url: string | null;
  connect?: { noWebPage: boolean } | null;
  /** The app's place in All apps (the drawer has its own order). */
  launcher_order: number;
  folder_id: string | null;
  platform?: boolean;
  /** Not opened yet since it was installed. */
  new?: boolean;
  category?: string | null;
  installed_at?: string | null;
  bundle_id?: string | null;
}

export interface LauncherFolder {
  id: string;
  name: string;
  order: number;
  pinned?: boolean;
  bundle_id?: string | null;
}

export interface Pin { kind: "app" | "folder"; id: string }

export interface DrawerData {
  apps: LauncherApp[];
  folders: LauncherFolder[];
  pins: Pin[];
}

export interface FolderState {
  id: string;
  name: string;
  bundleId: string | null;
  members: string[];
}

/** The grid holds entry keys: `a:<app id>` or `f:<folder id>`. */
export interface Arrangement {
  grid: string[];
  folders: Record<string, FolderState>;
}

export type Apps = Record<string, LauncherApp>;

export const appKey = (id: string) => `a:${id}`;
export const folderKey = (id: string) => `f:${id}`;
export const isFolderKey = (key: string) => key.startsWith("f:");
export const keyId = (key: string) => key.slice(2);

export const EMPTY: Arrangement = { grid: [], folders: {} };

/** Folder ids the server accepts (and new ones made here). */
export const FOLDER_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
export const FOLDER_NAME_MAX = 80;

export function newFolderId(): string {
  return `f-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/** The arrangement the server sent: the grid by `launcher_order`, each folder's apps by their own order. */
export function fromData(data: DrawerData): Arrangement {
  const placed = data.apps.map((app) => ({ id: app.id, order: Number(app.launcher_order) || 0, folderId: app.folder_id }));
  const entries = gridEntries(placed, data.folders.map((folder) => ({ id: folder.id, order: Number(folder.order) || 0 })));
  const folders: Record<string, FolderState> = {};
  for (const entry of entries) {
    if (entry.kind !== "folder") continue;
    const folder = data.folders.find((each) => each.id === entry.id)!;
    folders[folder.id] = {
      id: folder.id,
      name: folder.name,
      bundleId: folder.bundle_id ?? null,
      members: data.apps.filter((app) => app.folder_id === folder.id)
        .sort((a, b) => (Number(a.launcher_order) || 0) - (Number(b.launcher_order) || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((app) => app.id),
    };
  }
  return { grid: entries.map((entry) => (entry.kind === "app" ? appKey(entry.id) : folderKey(entry.id))), folders };
}

/** The complete layout for `PUT /api/v1/apps/launcher/layout`: every app, every folder, orders by position. */
export function layoutBody(arr: Arrangement) {
  const folders: { id: string; name: string; order: number }[] = [];
  const layout: { id: string; folder_id: string | null; order: number }[] = [];
  arr.grid.forEach((key, order) => {
    if (!isFolderKey(key)) { layout.push({ id: keyId(key), folder_id: null, order }); return; }
    const folder = arr.folders[keyId(key)];
    if (!folder || !folder.members.length) return;
    folders.push({ id: folder.id, name: folder.name, order });
    folder.members.forEach((id, index) => layout.push({ id, folder_id: folder.id, order: index }));
  });
  return { folders, layout };
}

export const sameLayout = (a: Arrangement, b: Arrangement) => JSON.stringify(layoutBody(a)) === JSON.stringify(layoutBody(b));

/** The folder an app is in, or null when it is loose in the grid. */
export function folderOf(arr: Arrangement, appId: string): FolderState | null {
  for (const folder of Object.values(arr.folders)) if (folder.members.includes(appId)) return folder;
  return null;
}

/** Whether an entry is shown: an app with an address to open, a folder with at least one such app. */
export function isShown(arr: Arrangement, apps: Apps, key: string): boolean {
  if (!isFolderKey(key)) return Boolean(apps[keyId(key)]?.url);
  return (arr.folders[keyId(key)]?.members ?? []).some((id) => apps[id]?.url);
}

/** Moves `item` so it lands at `to` among the items `shown` keeps (the hidden ones keep their places). */
export function moveAmongShown<T>(list: readonly T[], item: T, to: number, shown: (item: T) => boolean): T[] {
  const rest = list.filter((each) => each !== item);
  const visible = rest.filter(shown);
  const out = [...rest];
  if (to >= visible.length) {
    const last = visible[visible.length - 1];
    out.splice(last === undefined ? out.length : out.indexOf(last) + 1, 0, item);
  } else {
    out.splice(out.indexOf(visible[Math.max(0, to)]), 0, item);
  }
  return out;
}

function cloneFolders(arr: Arrangement): Record<string, FolderState> {
  return Object.fromEntries(Object.entries(arr.folders).map(([id, folder]) => [id, { ...folder, members: [...folder.members] }]));
}

/** Folders left with no apps go (the server keeps no empty folder). */
export function dropEmpty(arr: Arrangement): Arrangement {
  const empty = Object.values(arr.folders).filter((folder) => !folder.members.length).map((folder) => folder.id);
  if (!empty.length) return arr;
  const folders = cloneFolders(arr);
  for (const id of empty) delete folders[id];
  return { grid: arr.grid.filter((key) => !(isFolderKey(key) && empty.includes(keyId(key)))), folders };
}

/** Takes an app out of wherever it is; returns the arrangement without it and where it was. */
function lift(arr: Arrangement, appId: string): { arr: Arrangement; from: { folderId: string | null; index: number } } {
  const folders = cloneFolders(arr);
  for (const folder of Object.values(folders)) {
    const index = folder.members.indexOf(appId);
    if (index >= 0) {
      folder.members.splice(index, 1);
      return { arr: { grid: [...arr.grid], folders }, from: { folderId: folder.id, index } };
    }
  }
  const index = arr.grid.indexOf(appKey(appId));
  return { arr: { grid: arr.grid.filter((key) => key !== appKey(appId)), folders }, from: { folderId: null, index } };
}

/** Reorders an entry of the grid to the `to`-th shown place. */
export function moveInGrid(arr: Arrangement, apps: Apps, key: string, to: number): Arrangement {
  return { ...arr, grid: moveAmongShown(arr.grid, key, to, (each) => isShown(arr, apps, each)) };
}

/** Reorders an app inside its folder to the `to`-th shown place. */
export function moveInFolder(arr: Arrangement, apps: Apps, folderId: string, appId: string, to: number): Arrangement {
  const folder = arr.folders[folderId];
  if (!folder) return arr;
  const members = moveAmongShown(folder.members, appId, to, (id) => Boolean(apps[id]?.url));
  return { ...arr, folders: { ...arr.folders, [folderId]: { ...folder, members } } };
}

/** Drops an app onto another loose app: a new folder takes the target's place and holds both. */
export function mergeIntoNewFolder(arr: Arrangement, targetId: string, appId: string, folder: { id: string; name: string }): Arrangement {
  const { arr: without } = lift(arr, appId);
  const at = without.grid.indexOf(appKey(targetId));
  if (at < 0 || targetId === appId) return arr;
  const grid = [...without.grid];
  grid.splice(at, 1, folderKey(folder.id));
  return dropEmpty({ grid, folders: { ...without.folders, [folder.id]: { id: folder.id, name: folder.name, bundleId: null, members: [targetId, appId] } } });
}

/** Puts an app at the end of a folder (from the grid or another folder). */
export function addToFolder(arr: Arrangement, appId: string, folderId: string): Arrangement {
  if (!arr.folders[folderId] || arr.folders[folderId].members.includes(appId)) return arr;
  const { arr: without } = lift(arr, appId);
  const folders = { ...without.folders, [folderId]: { ...without.folders[folderId], members: [...without.folders[folderId].members, appId] } };
  return dropEmpty({ grid: without.grid, folders });
}

/** Takes an app out of its folder; it goes into the grid right after the folder. */
export function takeOutOfFolder(arr: Arrangement, appId: string): Arrangement {
  const { arr: without, from } = lift(arr, appId);
  if (!from.folderId) return arr;
  const grid = [...without.grid];
  grid.splice(grid.indexOf(folderKey(from.folderId)) + 1, 0, appKey(appId));
  return dropEmpty({ grid, folders: without.folders });
}

/** A new folder with this one app, where the app was (or after the folder it came from). */
export function newFolderWith(arr: Arrangement, appId: string, folder: { id: string; name: string }): Arrangement {
  const { arr: without, from } = lift(arr, appId);
  const grid = [...without.grid];
  const at = from.folderId ? grid.indexOf(folderKey(from.folderId)) + 1 : Math.max(0, from.index);
  grid.splice(Math.min(at, grid.length), 0, folderKey(folder.id));
  return dropEmpty({ grid, folders: { ...without.folders, [folder.id]: { id: folder.id, name: folder.name, bundleId: null, members: [appId] } } });
}

/** Removes a folder; its apps take its place in the grid, in their order. */
export function removeFolder(arr: Arrangement, folderId: string): Arrangement {
  const folder = arr.folders[folderId];
  if (!folder) return arr;
  const grid = arr.grid.flatMap((key) => (key === folderKey(folderId) ? folder.members.map(appKey) : [key]));
  const folders = cloneFolders(arr);
  delete folders[folderId];
  return { grid, folders };
}

export function renameFolder(arr: Arrangement, folderId: string, name: string): Arrangement {
  const folder = arr.folders[folderId];
  const clean = name.trim().slice(0, FOLDER_NAME_MAX);
  if (!folder || !clean || clean === folder.name) return arr;
  return { ...arr, folders: { ...arr.folders, [folderId]: { ...folder, name: clean } } };
}

export type TidyHow = "az" | "newest" | "category";

const collator = () => new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/**
 * Sorts once. A to Z and Newest first put the folders first (A to Z), then the apps; By category gathers the loose
 * apps that share a Market category, three or more, into a folder named after it, where the first of them was.
 * Returns the new arrangement and how many folders were made.
 */
export function tidy(
  arr: Arrangement,
  apps: Apps,
  how: TidyHow,
  categoryName: (category: string) => string,
  makeId: () => string = newFolderId,
): { arr: Arrangement; made: number } {
  const compare = collator();
  const shown = (key: string) => isShown(arr, apps, key);
  if (how === "category") {
    const byCategory = new Map<string, string[]>();
    for (const key of arr.grid) {
      if (isFolderKey(key) || !shown(key)) continue;
      const category = apps[keyId(key)]?.category;
      if (category) byCategory.set(category, [...(byCategory.get(category) ?? []), keyId(key)]);
    }
    let grid = [...arr.grid];
    const folders = cloneFolders(arr);
    let made = 0;
    for (const [category, ids] of byCategory) {
      if (ids.length < 3) continue;
      const id = makeId();
      const at = Math.min(...ids.map((each) => grid.indexOf(appKey(each))));
      grid = grid.filter((key) => !ids.includes(keyId(key)) || isFolderKey(key));
      grid.splice(at, 0, folderKey(id));
      folders[id] = { id, name: categoryName(category).slice(0, FOLDER_NAME_MAX), bundleId: null, members: ids };
      made++;
    }
    return { arr: made ? { grid, folders } : arr, made };
  }
  const folderKeys = arr.grid.filter(isFolderKey)
    .sort((a, b) => compare.compare(arr.folders[keyId(a)]?.name ?? "", arr.folders[keyId(b)]?.name ?? ""));
  const appKeys = arr.grid.filter((key) => !isFolderKey(key));
  const name = (key: string) => apps[keyId(key)]?.name ?? "";
  const installed = (key: string) => {
    const at = Date.parse(apps[keyId(key)]?.installed_at ?? "");
    return Number.isFinite(at) ? at : -Infinity;
  };
  appKeys.sort(how === "az"
    ? (a, b) => compare.compare(name(a), name(b))
    : (a, b) => installed(b) - installed(a) || compare.compare(name(a), name(b)));
  // Apps the page does not show go last, so the sort is what the person sees.
  const sorted = [...folderKeys, ...appKeys];
  return { arr: { ...arr, grid: [...sorted.filter(shown), ...sorted.filter((key) => !shown(key))] }, made: 0 };
}

/** The name a folder made from these apps gets: their shared Market category, else null ("New folder"). */
export function folderNameFor(apps: (LauncherApp | undefined)[]): string | null {
  return sharedCategory(apps.map((app) => app?.category ?? null));
}
