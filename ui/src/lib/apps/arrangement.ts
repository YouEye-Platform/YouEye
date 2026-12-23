/**
 * How a person's apps are arranged: All apps (one ordered grid of apps and folders) and the drawer (only what the
 * person pinned, in their order). The two are separate: arranging one never moves the other.
 *
 * Plain data in, plain data out, so the rules can be tested on their own; `lib/db/queries/apps.ts` reads and writes.
 */

import { DRIVE_APP_ID } from "./drive-app";

export type PinKind = "app" | "folder";
export interface Pin { kind: PinKind; id: string }

/** An app as All apps places it: loose (`folderId` null) or in a folder; `order` sorts both. */
export interface PlacedApp { id: string; order: number; folderId: string | null }
export interface PlacedFolder { id: string; order: number }
export type GridEntry = { kind: "app"; id: string } | { kind: "folder"; id: string };

/**
 * All apps' grid: loose apps and folders by their order (an app before a folder on a tie, then by id), as the
 * grid has always sorted them. A folder with no app the person can see is left out.
 */
export function gridEntries(apps: PlacedApp[], folders: PlacedFolder[]): GridEntry[] {
  const withMembers = new Set(apps.filter((app) => app.folderId).map((app) => app.folderId as string));
  const items = [
    ...apps.filter((app) => !app.folderId || !folders.some((folder) => folder.id === app.folderId))
      .map((app) => ({ kind: "app" as const, id: app.id, order: app.order })),
    ...folders.filter((folder) => withMembers.has(folder.id))
      .map((folder) => ({ kind: "folder" as const, id: folder.id, order: folder.order })),
  ];
  items.sort((a, b) => (a.order - b.order) || (a.kind === b.kind ? 0 : a.kind === "app" ? -1 : 1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return items.map(({ kind, id }) => ({ kind, id }));
}

/** The apps of All apps in reading order: each loose app, and a folder's apps where the folder is. */
export function appsInGridOrder(apps: PlacedApp[], folders: PlacedFolder[]): string[] {
  const members = new Map<string, PlacedApp[]>();
  for (const app of apps) if (app.folderId) members.set(app.folderId, [...(members.get(app.folderId) ?? []), app]);
  const out: string[] = [];
  for (const entry of gridEntries(apps, folders)) {
    if (entry.kind === "app") out.push(entry.id);
    else out.push(...(members.get(entry.id) ?? []).sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1)).map((app) => app.id));
  }
  return out;
}

/** The pins that still point at something the person has (an app they may use, a folder of theirs with apps). */
export function livePins(pins: Pin[], appIds: Set<string>, folderIds: Set<string>): Pin[] {
  const seen = new Set<string>();
  return pins.filter((pin) => {
    const key = `${pin.kind}:${pin.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return pin.kind === "app" ? appIds.has(pin.id) : folderIds.has(pin.id);
  });
}

/** What a person can pin now: the apps they may use and their folders with apps in them. */
export function pinnableNow(current: {
  apps: { id: string; folderId: string | null }[];
  folders: { folderId: string }[];
}): { apps: Set<string>; folders: Set<string> } {
  const withApps = new Set(current.apps.map((app) => app.folderId).filter((id): id is string => !!id));
  return {
    apps: new Set(current.apps.map((app) => app.id)),
    folders: new Set(current.folders.filter((folder) => withApps.has(folder.folderId)).map((folder) => folder.folderId)),
  };
}

export const SUGGESTION_COUNT = 4;

/**
 * An empty drawer leads with Drive when available, then the apps this household opened most (counts summed over
 * everyone), among the apps this person may use and has not pinned, ties by name; when fewer than four were ever
 * opened, the rest come from the start of the person's All apps order (so a box that just updated suggests its usual
 * first apps).
 */
export function suggestPins(input: {
  /** The apps this person may use, in their All apps order */
  usable: { id: string; name: string }[];
  pinned: Set<string>;
  /** Household opens per app */
  opens: Map<string, number>;
  count?: number;
}): string[] {
  const limit = input.count ?? SUGGESTION_COUNT;
  const candidates = input.usable.filter((app) => !input.pinned.has(app.id));
  const opened = candidates.filter((app) => (input.opens.get(app.id) ?? 0) > 0)
    .sort((a, b) => (input.opens.get(b.id) ?? 0) - (input.opens.get(a.id) ?? 0) || a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1))
    .map((app) => app.id);
  const first = candidates.some((app) => app.id === DRIVE_APP_ID) ? [DRIVE_APP_ID] : [];
  const out = [...new Set([...first, ...opened])].slice(0, limit);
  for (const app of candidates) {
    if (out.length >= limit) break;
    if (!out.includes(app.id)) out.push(app.id);
  }
  return out;
}

/** A person's app row as placement reads it. */
export interface PlacementApp {
  id: string;
  /** Its row for this person; null when the person has none yet */
  row: { order: number; folderId: string | null; isNew: boolean } | null;
  /** The order it shows at without a row (the app's own default order) */
  defaultOrder: number;
  /** A fresh install this person has not been given a place for yet */
  pending: boolean;
  bundleId: string | null;
  bundleName: string | null;
  /** When it was registered (ms): the newest of several new apps comes first */
  registeredAt: number;
}
export interface PlacementFolder { id: string; name: string; order: number; bundleId: string | null }

export interface PlacementResult {
  /** Every app's place, all rewritten so the person's order is stored in full */
  apps: { id: string; order: number; folderId: string | null; isNew: boolean }[];
  folders: PlacementFolder[];
  /** Folders made for a bundle */
  created: PlacementFolder[];
}

/**
 * Places freshly installed apps for one person, at the start of All apps with a New dot. A bundle's apps go into
 * one folder named after the bundle: the person's folder for that bundle when there is one, else a new folder as
 * soon as two of its apps are new for this person (an app of the bundle placed earlier, still new and loose, joins
 * it); a bundle app on its own stays loose. Everything already placed keeps its order behind the new items.
 * Returns null when nothing is pending.
 */
export function placeNewApps(apps: PlacementApp[], folders: PlacementFolder[], newFolderId: (bundleId: string) => string): PlacementResult | null {
  const pending = apps.filter((app) => app.pending && !app.row);
  if (pending.length === 0) return null;

  const current: PlacedApp[] = apps.filter((app) => !(app.pending && !app.row))
    .map((app) => ({ id: app.id, order: app.row?.order ?? app.defaultOrder, folderId: app.row?.folderId ?? null }));
  const folderList = folders.map((folder) => ({ ...folder }));
  const isNew = new Map(apps.map((app) => [app.id, app.row?.isNew ?? false]));
  const placed = new Map(current.map((app) => [app.id, { ...app }]));
  const front: GridEntry[] = [];
  const created: PlacementFolder[] = [];

  // Newest first; a bundle's apps stay together in their order of arrival.
  const ordered = [...pending].sort((a, b) => b.registeredAt - a.registeredAt || (a.id < b.id ? -1 : 1));
  const bundles = new Map<string, PlacementApp[]>();
  const sequence: ({ kind: "bundle"; id: string } | { kind: "app"; app: PlacementApp })[] = [];
  for (const app of ordered) {
    if (!app.bundleId) { sequence.push({ kind: "app", app }); continue; }
    if (!bundles.has(app.bundleId)) { bundles.set(app.bundleId, []); sequence.push({ kind: "bundle", id: app.bundleId }); }
    bundles.get(app.bundleId)!.push(app);
  }

  const appendToFolder = (folderId: string, ids: string[]) => {
    const inFolder = [...placed.values()].filter((app) => app.folderId === folderId);
    let next = inFolder.reduce((max, app) => Math.max(max, app.order), -1) + 1;
    for (const id of ids) placed.set(id, { id, order: next++, folderId });
  };

  for (const step of sequence) {
    if (step.kind === "app") {
      placed.set(step.app.id, { id: step.app.id, order: 0, folderId: null });
      front.push({ kind: "app", id: step.app.id });
      isNew.set(step.app.id, true);
      continue;
    }
    const members = [...bundles.get(step.id)!].sort((a, b) => a.registeredAt - b.registeredAt || (a.id < b.id ? -1 : 1));
    for (const member of members) isNew.set(member.id, true);
    const existing = folderList.find((folder) => folder.bundleId === step.id);
    if (existing) {
      appendToFolder(existing.id, members.map((member) => member.id));
      front.push({ kind: "folder", id: existing.id });
      continue;
    }
    // An app of this bundle placed earlier, still new and loose, makes the folder with these.
    const waiting = apps.filter((app) => app.bundleId === step.id && app.row && app.row.isNew && !app.row.folderId)
      .sort((a, b) => a.registeredAt - b.registeredAt || (a.id < b.id ? -1 : 1));
    const together = [...waiting, ...members];
    if (together.length < 2) {
      placed.set(members[0].id, { id: members[0].id, order: 0, folderId: null });
      front.push({ kind: "app", id: members[0].id });
      continue;
    }
    const folder: PlacementFolder = { id: newFolderId(step.id), name: members[0].bundleName || step.id, order: 0, bundleId: step.id };
    folderList.push(folder);
    created.push(folder);
    together.forEach((app, index) => placed.set(app.id, { id: app.id, order: index, folderId: folder.id }));
    front.push({ kind: "folder", id: folder.id });
  }

  // The grid: the new items first, then everything else in its order (minus apps that moved into a new folder).
  const movedIntoNew = new Set(front.filter((entry) => entry.kind === "app").map((entry) => entry.id));
  const rest = gridEntries(current.map((app) => placed.get(app.id) ?? app), folders)
    .filter((entry) => !(entry.kind === "app" && (movedIntoNew.has(entry.id) || placed.get(entry.id)?.folderId)));
  const grid = [...front, ...rest.filter((entry) => !front.some((f) => f.kind === entry.kind && f.id === entry.id))];

  const order = new Map(grid.map((entry, index) => [`${entry.kind}:${entry.id}`, index]));
  const outApps = [...placed.values()].map((app) => ({
    id: app.id,
    order: app.folderId ? app.order : (order.get(`app:${app.id}`) ?? app.order),
    folderId: app.folderId,
    isNew: isNew.get(app.id) ?? false,
  }));
  const outFolders = folderList.map((folder) => ({ ...folder, order: order.get(`folder:${folder.id}`) ?? folder.order }));
  return { apps: outApps, folders: outFolders, created };
}

/** A folder name from the apps' shared Market category, else null (the caller says "New folder"). */
export function sharedCategory(categories: (string | null | undefined)[]): string | null {
  const known = categories.filter((category): category is string => typeof category === "string" && category.length > 0);
  if (known.length !== categories.length || known.length === 0) return null;
  return known.every((category) => category === known[0]) ? known[0] : null;
}

/** The Market category of a registered app's manifest (`metadata.category`, or a top-level `category`). */
export function manifestCategory(manifest: Record<string, unknown> | null | undefined): string | null {
  if (!manifest) return null;
  const metadata = manifest.metadata as Record<string, unknown> | undefined;
  const value = (metadata && typeof metadata === "object" ? metadata.category : undefined) ?? manifest.category;
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,40}$/.test(value) ? value : null;
}
