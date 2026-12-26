import { validateStudioStyle } from "@/lib/studio-style";
/**
 * Apps, All apps and the drawer.
 *
 * Reads the person's apps (the registered apps they may use, plus Market and Settings) with their own name, icon
 * and place in All apps (`user_app_config`, `user_launcher_folders`), their drawer pins (`user_drawer_pins`) and,
 * for an empty drawer, Drive and the household's most opened apps (`user_app_opens`). The rules are in
 * `lib/apps/arrangement.ts`.
 */

import { db, ensureSchema } from "@/db";
import { apps, userAppConfig, userAppOpens, userDrawerPins, userLauncherFolders, users } from "@/db/schema";
import { eq, and, inArray, sql } from "drizzle-orm";
import {
  appsInGridOrder,
  livePins,
  manifestCategory,
  pinnableNow,
  placeNewApps,
  suggestPins,
  type Pin,
  type PinKind,
  type PlacementApp,
} from "@/lib/apps/arrangement";

import type { SiteNameStyle } from "@/lib/db/queries/branding";
import { DRIVE_APP_ICON, DRIVE_APP_ID } from "@/lib/apps/drive-app";

/** The names and icons one person gave their apps, by app id (only the apps they changed). */
export async function getOwnAppLooks(userId: string): Promise<Map<string, { customName: string | null; customIconUrl: string | null }>> {
  await ensureSchema();
  const rows = await db
    .select({ appId: userAppConfig.appId, customName: userAppConfig.customName, customIconUrl: userAppConfig.customIconUrl })
    .from(userAppConfig)
    .where(eq(userAppConfig.userId, userId));
  return new Map(rows.filter((row) => row.customName || row.customIconUrl).map(({ appId, ...look }) => [appId, look]));
}

export interface AppWithConfig {
  id: string;
  name: string;
  icon: string | null;
  /** The picture for the dark theme, `tile`, or null */
  iconDark: string | null;
  containerUrl: string | null;
  subdomain: string | null;
  ssoEntryUrl: string | null;
  status: string | null;
  version: string | null;
  enabled: boolean | null;
  manifest: Record<string, unknown> | null;
  customName: string | null;
  customIconUrl: string | null;
  launcherVisible: boolean;
  platform: boolean;
  /** The app's place in All apps */
  displayOrder: number;
  /** All apps folder this app is in (null = loose in the grid) */
  folderId: string | null;
  /** In the person's drawer */
  pinned: boolean;
  /** Its place in the drawer (0-based), or null */
  pinPosition: number | null;
  /** Placed after an install and not opened yet */
  isNew: boolean;
  /** The app's Market category (from its manifest) */
  category: string | null;
  /** When it was installed (registered), ISO */
  installedAt: string | null;
  /** The Market bundle that installed it */
  bundleId: string | null;
  /** Resolved branding WordArt (user override > admin default > null) */
  brandingWordart: SiteNameStyle | null;
  /** Resolved header display mode (user override > admin default > 'logo-text') */
  headerDisplayMode: string;
  /** Admin-set branding (for settings UI to show server default) */
  adminBrandingWordart: SiteNameStyle | null;
  adminHeaderDisplayMode: string;
}

export interface LauncherFolder {
  folderId: string;
  name: string;
  displayOrder: number;
  pinned: boolean;
  bundleId: string | null;
}

export interface UserApps {
  apps: AppWithConfig[];
  folders: LauncherFolder[];
  /** The drawer, in order (only pins that still point at an app or a folder the person has) */
  pins: Pin[];
  /** Up to four apps an empty drawer suggests (empty when something is pinned) */
  suggestions: string[];
}

export const PLATFORM_APPS = [
  { id: "platform-market", name: "Market", icon: "Store", containerUrl: "/market" },
  { id: "platform-settings", name: "Settings", icon: "Settings", containerUrl: "/settings" },
] as const;
const PLATFORM_ORDER = 1000;

/** The dashboard's own apps this person can use: only an admin gets the Market. */
export function platformAppsFor(isAdmin: boolean) {
  return PLATFORM_APPS.filter((platform) => isAdmin || platform.id !== "platform-market");
}

export function isPlatformApp(appId: string): boolean {
  return appId === DRIVE_APP_ID || PLATFORM_APPS.some((platform) => platform.id === appId);
}

/** Drive's address for this person (YouEye ID), or null while Drive's pages are not set up or not theirs. */
async function driveFor(identityId: string | null | undefined): Promise<string | null> {
  const [{ getDrivePages }, { driveUrlFor }] = await Promise.all([import("./drive-pages"), import("@/lib/drive-pages")]);
  return driveUrlFor(await getDrivePages().catch(() => null), identityId);
}

type DbOrTx = Pick<typeof db, "select" | "insert" | "update" | "delete" | "execute">;

/** One writer of a person's arrangement at a time (placement, pins, a layout save). */
async function lockArrangement(tx: DbOrTx, userId: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`youeye-apps:${userId}`}))`);
}

/** The registered apps this person may use (enabled and admitted), when the person was created and whether an admin. */
async function usableApps(userId: string): Promise<{ usable: AppRow[]; userCreatedAt: Date | null; drive: string | null; isAdmin: boolean }> {
  const [person] = await db.select({ identityId: users.identityId, createdAt: users.createdAt, isAdmin: users.isAdmin }).from(users).where(eq(users.id, userId)).limit(1);
  const [usable, drive] = await Promise.all([usableAppsForIdentity(person?.identityId ?? ""), driveFor(person?.identityId)]);
  return { usable, userCreatedAt: person?.createdAt ?? null, drive, isAdmin: person?.isAdmin === true };
}

/**
 * The registered apps a person (by YouEye ID) may use: enabled and admitted. Reads only, so it also serves a person
 * who has never opened the dashboard (the agent bridge).
 */
export async function usableAppsForIdentity(identityId: string): Promise<AppRow[]> {
  await ensureSchema();
  const allApps = await db.select().from(apps).where(eq(apps.enabled, true));
  const { evaluateLocalAdmission } = await import("@/lib/admission/store");
  return allApps.filter((app) => evaluateLocalAdmission(app.id, identityId).allowed);
}

export type AppRow = typeof apps.$inferSelect;
type ConfigRow = typeof userAppConfig.$inferSelect;

/** A fresh install this person has no place for yet; only people who existed when it was installed get one. */
function isPending(app: AppRow, config: ConfigRow | undefined, userCreatedAt: Date | null): boolean {
  if (!app.placeAsNew || config) return false;
  if (!userCreatedAt || !app.createdAt) return false;
  return userCreatedAt.getTime() <= app.createdAt.getTime();
}

/**
 * Gives freshly installed apps their place for this person (at the start of All apps, a bundle's apps in one folder,
 * with a New dot), in one transaction under the person's arrangement lock. Admission is the person's now, so an app
 * someone is admitted to later arrives the same way.
 */
async function placePendingApps(userId: string, usable: AppRow[], userCreatedAt: Date | null, drive: boolean): Promise<void> {
  await db.transaction(async (tx) => {
    await lockArrangement(tx, userId);
    const [rows, folders] = await Promise.all([
      tx.select().from(userAppConfig).where(eq(userAppConfig.userId, userId)),
      tx.select().from(userLauncherFolders).where(eq(userLauncherFolders.userId, userId)),
    ]);
    const byApp = new Map(rows.map((row) => [row.appId, row]));
    const folderIds = new Set(folders.map((folder) => folder.folderId));
    const inFolder = (folderId: string | null) => (folderId && folderIds.has(folderId) ? folderId : null);
    const placementApps: PlacementApp[] = [
      ...usable.map((app) => {
        const row = byApp.get(app.id);
        return {
          id: app.id,
          row: row ? { order: row.displayOrder ?? 0, folderId: inFolder(row.folderId), isNew: row.isNew ?? false } : null,
          defaultOrder: app.displayOrder ?? 0,
          pending: isPending(app, row, userCreatedAt),
          bundleId: app.bundleId ?? null,
          bundleName: app.bundleName ?? null,
          registeredAt: app.createdAt?.getTime() ?? 0,
        };
      }),
      ...[...(drive ? [{ id: DRIVE_APP_ID, order: PLATFORM_ORDER - 1 }] : []),
        ...PLATFORM_APPS.map((platform) => ({ id: platform.id, order: PLATFORM_ORDER }))].map((platform) => {
        const row = byApp.get(platform.id);
        return {
          id: platform.id,
          row: row ? { order: row.displayOrder ?? platform.order, folderId: inFolder(row.folderId), isNew: false } : null,
          defaultOrder: platform.order,
          pending: false,
          bundleId: null,
          bundleName: null,
          registeredAt: 0,
        };
      }),
    ];
    const taken = new Set(folders.map((folder) => folder.folderId));
    const result = placeNewApps(
      placementApps,
      folders.map((folder) => ({ id: folder.folderId, name: folder.name, order: folder.displayOrder ?? 0, bundleId: folder.bundleId ?? null })),
      (bundleId) => {
        let id = `bundle-${bundleId}`.slice(0, 100);
        while (taken.has(id)) id = `bundle-${bundleId}-${Math.random().toString(36).slice(2, 7)}`.slice(0, 120);
        taken.add(id);
        return id;
      },
    );
    if (!result) return;
    for (const folder of result.created) {
      await tx.insert(userLauncherFolders).values({ userId, folderId: folder.id, name: folder.name, displayOrder: folder.order, bundleId: folder.bundleId });
    }
    for (const folder of result.folders) {
      if (result.created.some((made) => made.id === folder.id)) continue;
      await tx.update(userLauncherFolders).set({ displayOrder: folder.order })
        .where(and(eq(userLauncherFolders.userId, userId), eq(userLauncherFolders.folderId, folder.id)));
    }
    for (const app of result.apps) {
      await tx.insert(userAppConfig)
        .values({ userId, appId: app.id, displayOrder: app.order, folderId: app.folderId, isNew: app.isNew, launcherVisible: true })
        .onConflictDoUpdate({
          target: [userAppConfig.userId, userAppConfig.appId],
          set: { displayOrder: app.order, folderId: app.folderId, isNew: app.isNew },
        });
    }
  });
}

/** The person's apps, All apps folders, drawer pins and (for an empty drawer) suggestions. */
export async function getUserAppsWithConfig(userId: string): Promise<UserApps> {
  await ensureSchema();

  const { usable, userCreatedAt, drive, isAdmin } = await usableApps(userId);

  let configs = await db.select().from(userAppConfig).where(eq(userAppConfig.userId, userId));
  if (usable.some((app) => isPending(app, configs.find((row) => row.appId === app.id), userCreatedAt))) {
    await placePendingApps(userId, usable, userCreatedAt, drive !== null);
    configs = await db.select().from(userAppConfig).where(eq(userAppConfig.userId, userId));
  }

  const [userFolders, pinRows] = await Promise.all([
    db.select().from(userLauncherFolders).where(eq(userLauncherFolders.userId, userId)),
    db.select().from(userDrawerPins).where(eq(userDrawerPins.userId, userId)),
  ]);

  // An app whose folder is gone shows loose, everywhere.
  const folderIds = new Set(userFolders.map((folder) => folder.folderId));
  const configMap = new Map(configs.map((c) => [c.appId, c.folderId && !folderIds.has(c.folderId) ? { ...c, folderId: null } : c]));
  const mergedApps: AppWithConfig[] = usable.map((app) => {
    const config = configMap.get(app.id);
    const adminWordart = (app.brandingWordart as unknown as SiteNameStyle) ?? null;
    const adminMode = app.headerDisplayMode ?? "logo-text";
    return {
      id: app.id,
      name: app.name,
      icon: app.icon,
      iconDark: app.iconDark ?? null,
      containerUrl: app.containerUrl,
      subdomain: app.subdomain,
      ssoEntryUrl: app.ssoEntryUrl ?? null,
      status: app.status,
      version: app.version ?? null,
      enabled: app.enabled,
      manifest: app.manifest ?? null,
      customName: config?.customName ?? null,
      customIconUrl: config?.customIconUrl ?? null,
      launcherVisible: config?.launcherVisible ?? true,
      platform: false,
      displayOrder: config?.displayOrder ?? app.displayOrder ?? 0,
      folderId: config?.folderId ?? null,
      pinned: false,
      pinPosition: null,
      isNew: config?.isNew ?? false,
      category: manifestCategory(app.manifest ?? null),
      installedAt: app.createdAt ? app.createdAt.toISOString() : null,
      bundleId: app.bundleId ?? null,
      brandingWordart: (config?.brandingWordart as unknown as SiteNameStyle) ?? adminWordart,
      headerDisplayMode: config?.headerDisplayMode ?? adminMode,
      adminBrandingWordart: adminWordart,
      adminHeaderDisplayMode: adminMode,
    };
  });

  // Drive, while its pages are set up and this person may use them: in All apps from the start (just before Market
  // and Settings), pinnable, found by search; an old pin is left out while it is gone. Market the same way: only an
  // admin has it, and what a member had saved for it (a pin, a place) stays stored.
  const platforms: Array<{ id: string; name: string; icon: string; containerUrl: string; shown: boolean; order: number }> = [
    ...(drive ? [{ id: DRIVE_APP_ID, name: "Drive", icon: DRIVE_APP_ICON, containerUrl: drive, shown: true, order: PLATFORM_ORDER - 1 }] : []),
    ...platformAppsFor(isAdmin).map((platform) => ({ ...platform, shown: false, order: PLATFORM_ORDER })),
  ];
  for (const { shown, order, ...platform } of platforms) {
    const config = configMap.get(platform.id);
    mergedApps.push({
      ...platform,
      iconDark: null,
      subdomain: null,
      ssoEntryUrl: null,
      status: "running",
      version: null,
      enabled: true,
      manifest: null,
      customName: config?.customName ?? null,
      customIconUrl: config?.customIconUrl ?? null,
      launcherVisible: config?.launcherVisible ?? shown,
      platform: true,
      displayOrder: config?.displayOrder ?? order,
      folderId: config?.folderId ?? null,
      pinned: false,
      pinPosition: null,
      isNew: false,
      category: null,
      installedAt: null,
      bundleId: null,
      brandingWordart: null,
      headerDisplayMode: "logo-text",
      adminBrandingWordart: null,
      adminHeaderDisplayMode: "logo-text",
    });
  }

  mergedApps.sort((a, b) => a.displayOrder - b.displayOrder);

  const folderIdsWithApps = new Set(mergedApps.map((app) => app.folderId).filter((id): id is string => !!id));
  const pins = livePins(
    pinRows.sort((a, b) => a.position - b.position).map((row) => ({ kind: row.kind as PinKind, id: row.itemId })),
    new Set(mergedApps.map((app) => app.id)),
    new Set(userFolders.filter((folder) => folderIdsWithApps.has(folder.folderId)).map((folder) => folder.folderId)),
  );
  pins.forEach((pin, index) => {
    if (pin.kind !== "app") return;
    const app = mergedApps.find((candidate) => candidate.id === pin.id);
    if (app) { app.pinned = true; app.pinPosition = index; }
  });

  const folders: LauncherFolder[] = userFolders
    .map((f) => ({
      folderId: f.folderId,
      name: f.name,
      displayOrder: f.displayOrder ?? 0,
      pinned: pins.some((pin) => pin.kind === "folder" && pin.id === f.folderId),
      bundleId: f.bundleId ?? null,
    }))
    .sort((a, b) => a.displayOrder - b.displayOrder);

  let suggestions: string[] = [];
  if (pins.length === 0) {
    const opens = await householdOpens();
    const placed = mergedApps.map((app) => ({ id: app.id, order: app.displayOrder, folderId: app.folderId }));
    const inOrder = appsInGridOrder(placed, folders.map((folder) => ({ id: folder.folderId, order: folder.displayOrder })));
    const byId = new Map(mergedApps.map((app) => [app.id, app]));
    suggestions = suggestPins({
      usable: inOrder.map((id) => byId.get(id)!).filter((app) => app && (!app.platform || app.id === DRIVE_APP_ID))
        .map((app) => ({ id: app.id, name: app.customName ?? app.name })),
      pinned: new Set(),
      opens,
    });
  }

  return { apps: mergedApps, folders, pins, suggestions };
}

/** Opens per app, summed over everyone on the box. */
export async function householdOpens(): Promise<Map<string, number>> {
  const rows = await db
    .select({ appId: userAppOpens.appId, total: sql<number>`COALESCE(SUM(${userAppOpens.count}), 0)::int` })
    .from(userAppOpens)
    .groupBy(userAppOpens.appId);
  return new Map(rows.map((row) => [row.appId, Number(row.total)]));
}

/** The person opened an app: count it, and its New dot goes. */
export async function recordAppOpen(userId: string, appId: string): Promise<number> {
  await ensureSchema();
  const [row] = await db.insert(userAppOpens)
    .values({ userId, appId, count: 1, lastOpenedAt: new Date() })
    .onConflictDoUpdate({
      target: [userAppOpens.userId, userAppOpens.appId],
      set: { count: sql`${userAppOpens.count} + 1`, lastOpenedAt: new Date() },
    })
    .returning({ count: userAppOpens.count });
  await db.update(userAppConfig).set({ isNew: false })
    .where(and(eq(userAppConfig.userId, userId), eq(userAppConfig.appId, appId), eq(userAppConfig.isNew, true)));
  return row?.count ?? 1;
}

/**
 * Replace the person's drawer (an Edit reorder, a take-out) with `pins`, which the caller checked against `current`.
 * Pins of what the person does not have right now (an app removed with its data kept, or one they lost access to)
 * are not in any list they see, so they stay, after the others: the app comes back pinned.
 */
export async function setDrawerPins(userId: string, pins: Pin[], current: UserApps): Promise<Pin[]> {
  await ensureSchema();
  const unique = livePins(pins, new Set(pins.filter((p) => p.kind === "app").map((p) => p.id)), new Set(pins.filter((p) => p.kind === "folder").map((p) => p.id)));
  const now = pinnableNow(current);
  return db.transaction(async (tx) => {
    await lockArrangement(tx, userId);
    const stored = await tx.select().from(userDrawerPins).where(eq(userDrawerPins.userId, userId));
    const dormant = stored
      .filter((row) => !(row.kind === "app" ? now.apps : now.folders).has(row.itemId))
      .filter((row) => !unique.some((pin) => pin.kind === row.kind && pin.id === row.itemId))
      .sort((a, b) => a.position - b.position)
      .map((row) => ({ kind: row.kind as PinKind, id: row.itemId }));
    await tx.delete(userDrawerPins).where(eq(userDrawerPins.userId, userId));
    const all = [...unique, ...dormant];
    if (all.length > 0) {
      await tx.insert(userDrawerPins).values(all.map((pin, position) => ({ userId, kind: pin.kind, itemId: pin.id, position })));
    }
    return unique;
  });
}

/** Pin one app or folder at the end of the person's drawer (nothing changes when it is pinned already). */
export async function addDrawerPin(userId: string, pin: Pin): Promise<void> {
  await ensureSchema();
  await db.transaction(async (tx) => {
    await lockArrangement(tx, userId);
    const rows = await tx.select().from(userDrawerPins).where(eq(userDrawerPins.userId, userId));
    if (rows.some((row) => row.kind === pin.kind && row.itemId === pin.id)) return;
    const position = rows.reduce((max, row) => Math.max(max, row.position), -1) + 1;
    await tx.insert(userDrawerPins).values({ userId, kind: pin.kind, itemId: pin.id, position });
  });
}

/** Take one app or folder out of the person's drawer (it stays in All apps). */
export async function removeDrawerPin(userId: string, pin: Pin): Promise<void> {
  await ensureSchema();
  await db.delete(userDrawerPins).where(and(
    eq(userDrawerPins.userId, userId), eq(userDrawerPins.kind, pin.kind), eq(userDrawerPins.itemId, pin.id)));
}

export async function updateAppConfig(
  userId: string,
  appId: string,
  data: {
    customName?: string | null;
    customIconUrl?: string | null;
    launcherVisible?: boolean;
    /** The app's place in All apps */
    displayOrder?: number;
    folderId?: string | null;
  }
) {
  await ensureSchema();

  const [existing] = await db
    .select()
    .from(userAppConfig)
    .where(
      and(eq(userAppConfig.userId, userId), eq(userAppConfig.appId, appId))
    );

  if (existing) {
    const [updated] = await db
      .update(userAppConfig)
      .set({
        customName: data.customName !== undefined ? data.customName : existing.customName,
        customIconUrl: data.customIconUrl !== undefined ? data.customIconUrl : existing.customIconUrl,
        launcherVisible: data.launcherVisible !== undefined ? data.launcherVisible : existing.launcherVisible,
        displayOrder: data.displayOrder !== undefined ? data.displayOrder : existing.displayOrder,
        folderId: data.folderId !== undefined ? data.folderId : existing.folderId,
      })
      .where(eq(userAppConfig.id, existing.id))
      .returning();
    return updated;
  }

  const [created] = await db
    .insert(userAppConfig)
    .values({
      userId,
      appId,
      customName: data.customName ?? null,
      customIconUrl: data.customIconUrl ?? null,
      launcherVisible: data.launcherVisible ?? !appId.startsWith("platform-"),
      displayOrder: data.displayOrder ?? 0,
      folderId: data.folderId ?? null,
    })
    .returning();
  return created;
}

/**
 * Persist the complete All apps layout in one database transaction.
 * Folder rows and app membership/order must never be observed half-updated: a
 * failed request leaves the previous layout intact and the client can refetch it.
 * The drawer is not touched, except that a folder that is gone leaves it too.
 */
export async function updateLauncherLayout(
  userId: string,
  folders: { id: string; name: string; order: number }[],
  layout: { id: string; folderId: string | null; order: number }[],
) {
  await ensureSchema();

  return db.transaction(async (tx) => {
    await lockArrangement(tx, userId);
    const before = await tx.select().from(userLauncherFolders).where(eq(userLauncherFolders.userId, userId));
    const bundleOf = new Map(before.map((folder) => [folder.folderId, folder.bundleId ?? null]));
    // A folder that still holds apps the person does not see now (removed with their data kept, or no access for
    // now) is not in the layout they sent; it stays for when those apps come back.
    const sentApps = new Set(layout.map((item) => item.id));
    const sentFolders = new Set(folders.map((folder) => folder.id));
    const configRows = await tx.select().from(userAppConfig).where(eq(userAppConfig.userId, userId));
    const holding = new Set(configRows.filter((row) => row.folderId && !sentApps.has(row.appId)).map((row) => row.folderId!));
    const kept = before.filter((folder) => holding.has(folder.folderId) && !sentFolders.has(folder.folderId));
    await tx
      .delete(userLauncherFolders)
      .where(eq(userLauncherFolders.userId, userId));

    if (folders.length > 0 || kept.length > 0) {
      await tx.insert(userLauncherFolders).values([
        ...folders.map((folder) => ({
          userId,
          folderId: folder.id,
          name: folder.name,
          displayOrder: folder.order,
          bundleId: bundleOf.get(folder.id) ?? null,
        })),
        ...kept.map((folder) => ({
          userId, folderId: folder.folderId, name: folder.name, displayOrder: folder.displayOrder, bundleId: folder.bundleId,
        })),
      ]);
    }
    const gone = before.map((folder) => folder.folderId)
      .filter((id) => !sentFolders.has(id) && !kept.some((folder) => folder.folderId === id));
    if (gone.length > 0) {
      await tx.delete(userDrawerPins).where(and(
        eq(userDrawerPins.userId, userId), eq(userDrawerPins.kind, "folder"), inArray(userDrawerPins.itemId, gone)));
    }

    const existingByApp = new Map(configRows.map((row) => [row.appId, row]));

    for (const item of layout) {
      const existing = existingByApp.get(item.id);
      if (existing) {
        await tx
          .update(userAppConfig)
          .set({ folderId: item.folderId, displayOrder: item.order })
          .where(eq(userAppConfig.id, existing.id));
        continue;
      }

      await tx.insert(userAppConfig).values({
        userId,
        appId: item.id,
        // All apps always shows every app and does not read this flag; it stays true for API clients that read it.
        launcherVisible: true,
        displayOrder: item.order,
        folderId: item.folderId,
      });
    }

    return { folders, layout };
  });
}

/** Admin: update the server-default branding for an app */
export async function updateAppBranding(
  appId: string,
  data: {
    brandingWordart?: SiteNameStyle | null;
    headerDisplayMode?: string;
  }
) {
  await ensureSchema();
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (data.brandingWordart !== undefined) {
    updates.brandingWordart = data.brandingWordart
      ? (validateStudioStyle(data.brandingWordart) as unknown as Record<string, unknown>)
      : null;
  }
  if (data.headerDisplayMode !== undefined) {
    updates.headerDisplayMode = data.headerDisplayMode;
  }
  const [row] = await db
    .update(apps)
    .set(updates)
    .where(eq(apps.id, appId))
    .returning();
  return row;
}

/** User: update per-user branding override for an app */
export async function updateUserAppBranding(
  userId: string,
  appId: string,
  data: {
    brandingWordart?: SiteNameStyle | null;
    headerDisplayMode?: string | null;
    customName?: string | null;
    customIconUrl?: string | null;
  }
) {
  await ensureSchema();

  const [existing] = await db
    .select()
    .from(userAppConfig)
    .where(
      and(eq(userAppConfig.userId, userId), eq(userAppConfig.appId, appId))
    );

  const updates: Record<string, unknown> = {};
  if (data.brandingWordart !== undefined) {
    updates.brandingWordart = data.brandingWordart
      ? (validateStudioStyle(data.brandingWordart) as unknown as Record<string, unknown>)
      : null;
  }
  if (data.headerDisplayMode !== undefined) {
    updates.headerDisplayMode = data.headerDisplayMode;
  }
  if (data.customName !== undefined) {
    updates.customName = data.customName;
  }
  if (data.customIconUrl !== undefined) {
    updates.customIconUrl = data.customIconUrl;
  }

  if (existing) {
    const [row] = await db
      .update(userAppConfig)
      .set(updates)
      .where(eq(userAppConfig.id, existing.id))
      .returning();
    return row;
  }

  const [row] = await db
    .insert(userAppConfig)
    .values({
      userId,
      appId,
      ...updates,
    })
    .returning();
  return row;
}

export async function getAllApps() {
  await ensureSchema();
  return db.select().from(apps);
}
