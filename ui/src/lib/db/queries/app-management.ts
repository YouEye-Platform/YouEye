/**
 * App Management Queries
 *
 * Handles app registration, unregistration, manifest caching,
 * health monitoring, and info card provider discovery.
 */

import { db, ensureSchema } from "@/db";
import {
  apps,
  widgets,
  appPermissions,
  permissionAudit,
  webhookSubscriptions,
  interAppLog,
  userAppConfig,
  userAppOpens,
  userDrawerPins,
  userLauncherFolders,
} from "@/db/schema";
import { and, eq, or, sql } from "drizzle-orm";
import { normalizeAppSurfaces, type AppSurface } from "@/lib/surfaces/normalize";
import { isIconPicture } from "@youeye/branding/app-icon-face";
import { manifestCategory } from "@/lib/apps/arrangement";
import { caddyAppUpstreams } from "@/lib/caddy-upstreams";

export interface AppManifest {
  id: string;
  name: string;
  version: string;
  description?: string;
  icon?: string;
  /** Accent color for timeline cards, badges, etc. (hex, e.g. "#a855f7") */
  accent_color?: string;
  permissions?: string[];
  surfaceSchemaVersion?: number;
  surfaces?: AppSurfaceDeclaration[];
  timeline_embeds?: TimelineEmbedDeclaration[];
  settings?: { schema: SettingField[] };
  inter_app?: {
    provides?: { type: string; description: string }[];
    consumes?: { app: string; types: string[] }[];
  };
}

export interface AppSurfaceDeclaration {
  id: string;
  kind: "widget" | "info-card" | "timeline-card" | "notification" | "settings-panel";
  placement: "dashboard" | "timeline" | "notification-center" | "app-settings" | "app-detail";
  name?: string;
  description?: string;
  embedPath: string;
  permissions?: string[];
  defaultSize?: { width: number; height: number };
  minSize?: { width: number; height: number };
  maxSize?: { width: number; height: number };
  refreshInterval?: number;
  settingsSchema?: SettingField[];
  triggers?: string[];
}

export interface TimelineEmbedDeclaration {
  entry_type: string;
  embed_path: string;
  description?: string;
  /** Lucide icon name for this entry type (e.g. "Eye", "Play") */
  icon?: string;
}

interface SettingField {
  key: string;
  type: string;
  label: string;
  required?: boolean;
  default?: unknown;
}

/** A picture nobody has checked for the dark theme stands on a light tile there; a symbol needs nothing. */
const unknownDarkIcon = (icon: string | null | undefined) => (isIconPicture(icon) ? "tile" : null);

/** Register a new app in the database */
export async function registerApp(data: {
  id: string;
  name: string;
  version?: string;
  containerUrl: string;
  subdomain?: string;
  icon?: string;
  manifest?: Record<string, unknown>;
  ssoEntryUrl?: string;
  /** The Market bundle that installed it: its apps share one folder in All apps */
  bundle?: { id: string; name: string } | null;
  /**
   * A fresh install (not a restore, a re-registration or an update): each person who may use it finds it at the start
   * of All apps with a New dot. Only a first registration counts: an app registered already keeps its places.
   */
  newInstall?: boolean;
}): Promise<void> {
  await ensureSchema();

  const existing = await db
    .select()
    .from(apps)
    .where(eq(apps.id, data.id))
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(apps)
      .set({
        name: data.name,
        version: data.version ?? existing[0].version,
        containerUrl: data.containerUrl,
        subdomain: data.subdomain,
        icon: data.icon,
        // Another icon: nobody has said yet how it looks in the dark (the Control Panel does, right after).
        iconDark: data.icon === undefined || data.icon === existing[0].icon ? existing[0].iconDark : unknownDarkIcon(data.icon),
        manifest: data.manifest ?? existing[0].manifest,
        // Display/manifest refresh cannot change credential authority.
        // Current installation verifiers are published through the lifecycle bridge.
        ssoEntryUrl: data.ssoEntryUrl ?? existing[0].ssoEntryUrl,
        bundleId: data.bundle ? data.bundle.id : existing[0].bundleId,
        bundleName: data.bundle ? data.bundle.name : existing[0].bundleName,
        updatedAt: new Date(),
      })
      .where(eq(apps.id, data.id));
  } else {
    await db.insert(apps).values({
      id: data.id,
      name: data.name,
      version: data.version,
      containerUrl: data.containerUrl,
      subdomain: data.subdomain,
      icon: data.icon,
      iconDark: unknownDarkIcon(data.icon),
      manifest: data.manifest ?? {},
      ssoEntryUrl: data.ssoEntryUrl,
      bundleId: data.bundle?.id ?? null,
      bundleName: data.bundle?.name ?? null,
      placeAsNew: data.newInstall === true,
    });
  }
  invalidateAppSurfaceCache();
}

/**
 * Update ONLY the SSO entry URL for an already-registered app.
 *
 * Used by the Control Panel when SSO is wired by a post-install integration
 * (Jellyfin, Nextcloud, Immich, …): the app was first registered without an
 * entry_url, and this sets the SSO login path so the drawer/header link to it.
 * Touches nothing else — token, icon, name and container URL are preserved.
 */
export async function setAppSsoEntryUrl(appId: string, ssoEntryUrl: string | null): Promise<void> {
  await ensureSchema();
  await db
    .update(apps)
    .set({ ssoEntryUrl, updatedAt: new Date() })
    .where(eq(apps.id, appId));
  invalidateAppSurfaceCache();
}

/** An installed app's icons as the Control Panel sends them; a key left out keeps what is stored. */
export interface AppIconsUpdate {
  id: string;
  icon?: string;
  /** A picture, "tile", or null for the icon as it is. */
  iconDark?: string | null;
}

/** Store the icons that differ from what is there. The ids of the apps written. */
export async function updateAppIcons(updates: AppIconsUpdate[]): Promise<string[]> {
  await ensureSchema();
  const changed: string[] = [];
  for (const { id, icon, iconDark } of updates) {
    const differs = [
      ...(icon === undefined ? [] : [sql`${apps.icon} IS DISTINCT FROM ${icon}`]),
      ...(iconDark === undefined ? [] : [sql`${apps.iconDark} IS DISTINCT FROM ${iconDark}`]),
    ];
    if (differs.length === 0) continue;
    const written = await db
      .update(apps)
      .set({ ...(icon === undefined ? {} : { icon }), ...(iconDark === undefined ? {} : { iconDark }), updatedAt: new Date() })
      .where(and(eq(apps.id, id), or(...differs)))
      .returning({ id: apps.id });
    changed.push(...written.map((row) => row.id));
  }
  if (changed.length > 0) invalidateAppSurfaceCache();
  return changed;
}

/** Unregister an app and clean up all related data */
export async function unregisterApp(appId: string, keepData = false): Promise<void> {
  await ensureSchema();

  // Remove app-provided widgets from all users
  if (!keepData) await db.delete(widgets).where(eq(widgets.appId, appId));

  // Remove all permissions for this app
  if (!keepData) await db.delete(appPermissions).where(eq(appPermissions.appId, appId));

  // Remove audit log entries
  // Durable permission history survives removal. It is not an admission grant.

  // Remove webhook subscriptions
  await db
    .delete(webhookSubscriptions)
    .where(eq(webhookSubscriptions.subscriberAppId, appId));

  // Remove inter-app logs
  await db
    .delete(interAppLog)
    .where(
      or(eq(interAppLog.fromAppId, appId), eq(interAppLog.toAppId, appId))
    );

  // Remove user app configs, the app's drawer pins and opens, and All apps folders it leaves empty (with their pins).
  // With keepData they stay, so a reinstall comes back where it was, pinned as before.
  if (!keepData) {
    await db.transaction(async (tx) => {
      const left = await tx.delete(userAppConfig).where(eq(userAppConfig.appId, appId))
        .returning({ userId: userAppConfig.userId, folderId: userAppConfig.folderId });
      await tx.delete(userDrawerPins).where(and(eq(userDrawerPins.kind, "app"), eq(userDrawerPins.itemId, appId)));
      await tx.delete(userAppOpens).where(eq(userAppOpens.appId, appId));
      const emptied: { userId: string; folderId: string }[] = [];
      for (const { userId, folderId } of left) {
        if (!folderId) continue;
        const gone = await tx.delete(userLauncherFolders)
          .where(and(eq(userLauncherFolders.userId, userId), eq(userLauncherFolders.folderId, folderId),
            sql`NOT EXISTS (SELECT 1 FROM user_app_config c WHERE c.user_id = ${userId} AND c.folder_id = ${folderId})`))
          .returning({ userId: userLauncherFolders.userId, folderId: userLauncherFolders.folderId });
        emptied.push(...gone);
      }
      for (const folder of emptied) {
        await tx.delete(userDrawerPins).where(and(eq(userDrawerPins.userId, folder.userId),
          eq(userDrawerPins.kind, "folder"), eq(userDrawerPins.itemId, folder.folderId)));
      }
    });
  }

  // Remove the app itself
  await db.delete(apps).where(eq(apps.id, appId));

  invalidateAppSurfaceCache();
}

/** Update global app properties (admin only — affects all users' defaults) */
export async function updateGlobalApp(
  appId: string,
  data: {
    name?: string;
    icon?: string | null;
    subdomain?: string;
    displayOrder?: number;
  }
): Promise<typeof apps.$inferSelect | null> {
  await ensureSchema();

  const updateData: Record<string, unknown> = { updatedAt: new Date() };
  if (data.name !== undefined) updateData.name = data.name;
  if (data.icon !== undefined) updateData.icon = data.icon;
  if (data.subdomain !== undefined) updateData.subdomain = data.subdomain;
  if (data.displayOrder !== undefined) updateData.displayOrder = data.displayOrder;

  const [updated] = await db
    .update(apps)
    .set(updateData)
    .where(eq(apps.id, appId))
    .returning();

  invalidateAppSurfaceCache();
  return updated ?? null;
}

/** Update an app's cached manifest */
export async function updateAppManifest(
  appId: string,
  manifest: Record<string, unknown>
): Promise<void> {
  await ensureSchema();

  const [existing] = await db.select({ manifest: apps.manifest }).from(apps).where(eq(apps.id, appId)).limit(1);
  if (existing?.manifest?.integration === 'native') manifest = { ...manifest, integration: 'native' };
  // The installed app's frozen copy (set by the Control Panel's registration) survives refreshes
  // from the app's live /api/manifest, which never carries one.
  if (existing?.manifest?.frozen && !manifest.frozen) manifest = { ...manifest, frozen: existing.manifest.frozen };
  const version = typeof manifest.version === "string" ? manifest.version : undefined;

  await db
    .update(apps)
    .set({
      manifest,
      ...(version ? { version } : {}),
      updatedAt: new Date(),
    })
    .where(eq(apps.id, appId));

  invalidateAppSurfaceCache();
}

/** Update an app's health status */
export async function updateAppStatus(
  appId: string,
  status: "healthy" | "unhealthy" | "unknown" | "stopped"
): Promise<void> {
  await ensureSchema();

  await db
    .update(apps)
    .set({ status, updatedAt: new Date() })
    .where(eq(apps.id, appId));
}

/** Get a single app by ID */
export async function getApp(appId: string) {
  await ensureSchema();

  const [app] = await db
    .select()
    .from(apps)
    .where(eq(apps.id, appId))
    .limit(1);

  return app ?? null;
}

/** App metadata for timeline rendering (icon, color, per-entry-type icons) */
export interface AppMeta {
  /** The app's display name. */
  name: string;
  icon: string | null;
  icon_dark: string | null;
  category: string | null;
  accent_color: string | null;
  /** Map of entry_type -> lucide icon name from timeline declarations in manifest */
  entry_icons: Record<string, string>;
  /** Map of entry_type -> timeline-card surface metadata */
  timeline_cards: Record<string, { embed_path: string; name: string | null; description: string | null }>;
}

/** Get app metadata map for all enabled apps (used by timeline feed) */
export async function getAppMetaMap(): Promise<Record<string, AppMeta>> {
  await ensureSchema();

  const allApps = await db
    .select({
      id: apps.id,
      name: apps.name,
      icon: apps.icon,
      iconDark: apps.iconDark,
      manifest: apps.manifest,
    })
    .from(apps)
    .where(eq(apps.enabled, true));

  const result: Record<string, AppMeta> = {};
  for (const app of allApps) {
    const manifest = app.manifest as Record<string, unknown> | null;
    const accentColor = (manifest?.accent_color as string) ?? null;
    const timelineEmbeds = (manifest?.timeline_embeds as Array<{ entry_type: string; icon?: string }>) ?? [];
    const timelineSurfaces = normalizeAppSurfaces(manifest)
      .filter((surface) => surface.kind === "timeline-card" && surface.placement === "timeline");

    const entryIcons: Record<string, string> = {};
    for (const embed of timelineEmbeds) {
      if (embed.icon) {
        entryIcons[embed.entry_type] = embed.icon;
      }
    }

    const timelineCards: Record<string, { embed_path: string; name: string | null; description: string | null }> = {};
    for (const surface of timelineSurfaces) {
      for (const trigger of surface.triggers?.length ? surface.triggers : [surface.id]) {
        timelineCards[trigger] = {
          embed_path: surface.embedPath,
          name: surface.name ?? null,
          description: surface.description ?? null,
        };
      }
    }

    result[app.id] = {
      name: app.name,
      icon: app.icon ?? null,
      icon_dark: app.iconDark ?? null,
      category: manifestCategory(manifest),
      accent_color: accentColor,
      entry_icons: entryIcons,
      timeline_cards: timelineCards,
    };
  }
  return result;
}

/** An app's notification surface (`kind: notification, placement: notification-center`). */
export type NotificationSurfaceEntry = {
  surface_id: string;
  embed_path: string;
  name: string | null;
  description: string | null;
  /** The app's subdomain (its public address is built from it by the route). */
  subdomain: string | null;
};

/** Every notification surface of each app, keyed by app id, in manifest order: the first is the app's default. */
export async function getNotificationSurfaceMap(): Promise<Record<string, NotificationSurfaceEntry[]>> {
  const declarations = await getAppSurfaceDeclarations();
  const result: Record<string, NotificationSurfaceEntry[]> = {};

  for (const declaration of declarations) {
    const surfaces = declaration.surfaces.filter(
      (item) => item.kind === "notification" && item.placement === "notification-center"
    );
    if (!surfaces.length) continue;

    result[declaration.appId] = surfaces.map((surface) => ({
      surface_id: surface.id,
      embed_path: surface.embedPath,
      name: surface.name ?? null,
      description: surface.description ?? null,
      subdomain: declaration.subdomain,
    }));
  }

  return result;
}

/** Get all unified app surface declarations from live manifests with cached fallback */
/**
 * Cache for getAppSurfaceDeclarations(). The uncached path does a LIVE
 * fetchAppManifest() to every installed app's container (5s timeout each), which
 * made GET /api/v1/notifications take ~5s warm / ~18s cold — and that surfaced
 * badly once /embed/notifications made the fetch the first thing a native app's
 * bell shows. Surfaces only change on app install/update, so a short TTL is safe;
 * mutations call invalidateAppSurfaceCache() for immediacy.
 */
type SurfaceDeclarations = Array<{
  appId: string;
  appName: string;
  containerUrl: string | null;
  subdomain: string | null;
  icon: string | null;
  iconDark: string | null;
  category: string | null;
  surfaces: AppSurface[];
}>;
const SURFACE_CACHE_TTL_MS = 60_000;
let surfaceCache: { at: number; value: SurfaceDeclarations } | null = null;
let surfaceInflight: Promise<SurfaceDeclarations> | null = null;

/** Clear the app-surface declarations cache (call on app install/update/remove). */
export function invalidateAppSurfaceCache(): void {
  surfaceCache = null;
}

export async function getAppSurfaceDeclarations(): Promise<SurfaceDeclarations> {
  const now = Date.now();
  if (surfaceCache && now - surfaceCache.at < SURFACE_CACHE_TTL_MS) return surfaceCache.value;
  // Coalesce concurrent misses so a burst of requests triggers ONE manifest sweep.
  if (surfaceInflight) return surfaceInflight;
  surfaceInflight = getAppSurfaceDeclarationsUncached()
    .then((value) => {
      surfaceCache = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      surfaceInflight = null;
    });
  return surfaceInflight;
}

async function getAppSurfaceDeclarationsUncached(): Promise<SurfaceDeclarations> {
  await ensureSchema();

  const allApps = await db
    .select()
    .from(apps)
    .where(eq(apps.enabled, true));

  const upstreamMap = await discoverAppUpstreams();

  const results = await Promise.allSettled(
    allApps
      .filter((app) => app.containerUrl || app.subdomain || app.manifest)
      .map(async (app) => {
        const upstream = (app.subdomain && upstreamMap.get(app.subdomain))
          || app.containerUrl;
        const liveManifest = upstream ? await fetchAppManifest(upstream) : null;
        const manifest = (liveManifest as unknown as Record<string, unknown> | null)
          ?? (app.manifest as Record<string, unknown> | null)
          ?? null;
        const surfaces = normalizeAppSurfaces(manifest);
        if (surfaces.length === 0) return null;
        return {
          appId: app.id,
          appName: app.name,
          containerUrl: app.containerUrl ?? upstream ?? null,
          subdomain: app.subdomain ?? null,
          icon: app.icon ?? (manifest?.icon as string | undefined) ?? null,
          iconDark: app.iconDark ?? null,
          category: manifestCategory(app.manifest ?? null),
          surfaces,
        };
      })
  );

  const out: SurfaceDeclarations = [];
  for (const r of results) {
    if (r.status === "fulfilled" && r.value) out.push(r.value);
  }
  return out;
}

/** Fetch manifest from an app's container */
export async function fetchAppManifest(
  containerUrl: string
): Promise<AppManifest | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const response = await fetch(`${containerUrl}/api/manifest`, {
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) return null;

    const manifest = await response.json();
    // An app cannot supply its own frozen copy; only the Control Panel's registration does.
    if (manifest && typeof manifest === "object" && !Array.isArray(manifest)) delete manifest.frozen;
    return manifest;
  } catch {
    return null;
  }
}

/** Where the box reaches an app's own server: its Caddy upstream, else the URL it registered. */
export async function appServerUrl(app: { subdomain: string | null; containerUrl: string | null }): Promise<string | null> {
  const upstream = app.subdomain ? (await discoverAppUpstreams()).get(app.subdomain) : undefined;
  return upstream || app.containerUrl || null;
}

/** Where each app's own server is, from Caddy's admin API (Caddy is on the same Incus bridge as the dashboard). */
function discoverAppUpstreams(): Promise<Map<string, string>> {
  return caddyAppUpstreams();
}

/** Check app health */
export async function checkAppHealth(
  containerUrl: string
): Promise<{ healthy: boolean; version?: string }> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);

    const response = await fetch(`${containerUrl}/api/health`, {
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) return { healthy: false };

    const data = await response.json();
    return {
      healthy: data.status === "healthy" || data.status === "ok",
      version: data.version,
    };
  } catch {
    return { healthy: false };
  }
}
