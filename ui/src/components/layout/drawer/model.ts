/**
 * The app drawer's data: what `/api/v1/apps/drawer` sends, and the plain rules the drawer shows it by. The drawer
 * shows only the person's pins (apps and folders) in their order; search covers every app they may open; an empty
 * drawer offers a few suggestions. No React and no DOM here, so the rules are tested on their own.
 */

import type { Pin } from "@/lib/apps/arrangement";
import { DRIVE_APP_ID } from "@/lib/apps/drive-app";

export type { Pin };

export interface DrawerApp {
  id: string;
  name: string;
  original_name?: string;
  icon: string | null;
  /** Its picture for dark mode, or "tile": the light one on a light tile. */
  icon_dark?: string | null;
  custom_icon_url: string | null;
  pinned?: boolean;
  order?: number;
  /** Its place in All apps (a folder's apps are shown in this order). */
  launcher_order?: number;
  launcher_visible?: boolean;
  /** Market and Settings. */
  platform?: boolean;
  /** Its All apps folder. */
  folder_id: string | null;
  /** Installed lately and not opened yet: a small dot until it is. */
  new?: boolean;
  category?: string | null;
  status: string | null;
  /** Apps without one are not shown. */
  url: string | null;
}

export interface DrawerFolder {
  id: string;
  name: string;
  order: number;
  pinned?: boolean;
  bundle_id?: string | null;
}

export interface DrawerData {
  apps: DrawerApp[];
  folders: DrawerFolder[];
  pins: Pin[];
  /** App ids an empty drawer suggests (none once anything is pinned). */
  suggestions: string[];
}

export interface DrawerPrefs {
  columns: number;
  iconScale: number;
  maxHeight: number;
}

export const DEFAULT_PREFS: DrawerPrefs = { columns: 4, iconScale: 1, maxHeight: 400 };

const clamp = (value: unknown, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

/** The saved drawer preferences, kept within what the settings allow. */
export function readPrefs(json: unknown): DrawerPrefs {
  const value = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  return {
    columns: Math.round(clamp(value.columns, 2, 6, DEFAULT_PREFS.columns)),
    iconScale: clamp(value.iconScale, 0.5, 2, DEFAULT_PREFS.iconScale),
    maxHeight: clamp(value.maxHeight, 200, 800, DEFAULT_PREFS.maxHeight),
  };
}

/** The answer of GET (and PUT pins) as the drawer uses it; anything missing counts as empty. */
export function readDrawer(json: unknown): DrawerData {
  const value = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const list = (field: unknown) => (Array.isArray(field) ? field : []);
  return {
    apps: list(value.apps).filter((app): app is DrawerApp => !!app && typeof app.id === "string" && typeof app.name === "string"),
    folders: list(value.folders).filter((folder): folder is DrawerFolder => !!folder && typeof folder.id === "string"),
    pins: list(value.pins)
      .filter((pin): pin is Pin => !!pin && (pin.kind === "app" || pin.kind === "folder") && typeof pin.id === "string")
      .map((pin) => ({ kind: pin.kind, id: pin.id })),
    suggestions: list(value.suggestions).filter((id): id is string => typeof id === "string"),
  };
}

export const pinKey = (pin: Pin) => `${pin.kind}:${pin.id}`;

const byName = (a: DrawerApp, b: DrawerApp) => a.name.localeCompare(b.name);

/** A folder's apps (the ones that open), in All apps order. */
export function folderMembers(apps: readonly DrawerApp[], folderId: string): DrawerApp[] {
  return apps
    .filter((app) => app.folder_id === folderId && app.url)
    .sort((a, b) => (a.launcher_order ?? 0) - (b.launcher_order ?? 0) || byName(a, b));
}

export type DrawerItem =
  | { kind: "app"; key: string; pin: Pin; app: DrawerApp }
  | { kind: "folder"; key: string; pin: Pin; folder: DrawerFolder; members: DrawerApp[] };

/**
 * What the drawer shows, in the person's order: each pinned app that opens, and each pinned folder with at least one
 * app. A pin that points at nothing (an app removed meanwhile) is left out but stays in `pins` until the next save.
 */
export function drawerItems(data: Pick<DrawerData, "apps" | "folders">, pins: readonly Pin[]): DrawerItem[] {
  const apps = new Map(data.apps.map((app) => [app.id, app]));
  const folders = new Map(data.folders.map((folder) => [folder.id, folder]));
  const seen = new Set<string>();
  const items: DrawerItem[] = [];
  for (const pin of pins) {
    const key = pinKey(pin);
    if (seen.has(key)) continue;
    seen.add(key);
    if (pin.kind === "app") {
      const app = apps.get(pin.id);
      if (app?.url) items.push({ kind: "app", key, pin, app });
    } else {
      const folder = folders.get(pin.id);
      const members = folder ? folderMembers(data.apps, folder.id) : [];
      if (folder && members.length) items.push({ kind: "folder", key, pin, folder, members });
    }
  }
  return items;
}

/** Every app the person may open whose name (or original name) holds the query, A to Z. Empty query: none. */
export function searchApps(apps: readonly DrawerApp[], query: string): DrawerApp[] {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return [];
  return apps
    .filter((app) => app.url && (app.name.toLocaleLowerCase().includes(q) || (app.original_name ?? "").toLocaleLowerCase().includes(q)))
    .sort((a, b) => {
      // Names that start with the query come first ("no" lists Notes before Photo notes).
      const sa = a.name.toLocaleLowerCase().startsWith(q) ? 0 : 1;
      const sb = b.name.toLocaleLowerCase().startsWith(q) ? 0 : 1;
      return sa - sb || byName(a, b);
    });
}

/** The apps All apps counts: every app that opens, Drive included, but not Market and Settings. */
export function allAppsCount(apps: readonly DrawerApp[]): number {
  return apps.filter((app) => app.url && (!app.platform || app.id === DRIVE_APP_ID)).length;
}

export function isPinned(pins: readonly Pin[], pin: Pin): boolean {
  return pins.some((each) => each.kind === pin.kind && each.id === pin.id);
}

/** Pin adds at the end; taking out removes it (the app stays in All apps). */
export function togglePin(pins: readonly Pin[], pin: Pin): Pin[] {
  return isPinned(pins, pin) ? pins.filter((each) => !(each.kind === pin.kind && each.id === pin.id)) : [...pins, { kind: pin.kind, id: pin.id }];
}

/** The suggestions still to offer: the apps of the first suggestion list that open and are not pinned yet. */
export function openSuggestions(suggested: readonly string[], apps: readonly DrawerApp[], pins: readonly Pin[]): DrawerApp[] {
  const byId = new Map(apps.map((app) => [app.id, app]));
  return suggested
    .map((id) => byId.get(id))
    .filter((app): app is DrawerApp => !!app?.url && !isPinned(pins, { kind: "app", id: app.id }));
}

/**
 * Where an arrow key moves an item in a grid of `columns` (left and right by one, up and down by a row; Home and End
 * to the ends). Null when it does not move.
 */
export function keyboardMove(key: string, index: number, length: number, columns: number): number | null {
  let to: number;
  switch (key) {
    case "ArrowLeft": to = index - 1; break;
    case "ArrowRight": to = index + 1; break;
    case "ArrowUp": to = index - columns; break;
    case "ArrowDown": to = index + columns; break;
    case "Home": to = 0; break;
    case "End": to = length - 1; break;
    default: return null;
  }
  to = Math.max(0, Math.min(length - 1, to));
  return to === index ? null : to;
}

/** The pins in the order of `keys` (the drawer's item keys after a reorder); pins not shown keep their place at the end. */
export function pinsInOrder(pins: readonly Pin[], keys: readonly string[]): Pin[] {
  const byKey = new Map(pins.map((pin) => [pinKey(pin), pin]));
  const ordered = keys.map((key) => byKey.get(key)).filter((pin): pin is Pin => !!pin);
  const rest = pins.filter((pin) => !keys.includes(pinKey(pin)));
  return [...ordered, ...rest];
}

/** A stable small delay per id, so wiggling icons do not move in step. */
export function wiggleDelay(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return `-${((hash % 9) * 0.03).toFixed(2)}s`;
}
