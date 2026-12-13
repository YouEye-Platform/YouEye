/**
 * Who sent a notification, which group of the menu it belongs to, and whether it shows in its app's own style.
 *
 * An app's embed (its `kind: notification, placement: notification-center` surface) is given only to the app's own
 * notifications: YouEye's notices about an app (an update, its health, a backup) carry that app's id but are drawn
 * as YouEye's standard row. Pure functions, shared by the API and its tests.
 */

/** Who sent it: the app itself (its service credential or its own browser origin), or YouEye. */
export type NotificationSender = "app" | "youeye";

/** The group of YouEye's own notices (no app, or `system`). */
export const YOUEYE_GROUP = "youeye";

/**
 * The stored `surface_id` that means "the standard row" (an app sent `surface_id: null`). A missing value (SQL NULL)
 * means the app's first notification surface, its default.
 */
export const STANDARD_ROW_SURFACE = "";

/** The longest `surface_id` an app may send (a manifest id is far shorter). */
const MAX_SURFACE_ID = 120;

/**
 * The menu's group for an app id: the id without its `ye-` prefix (the rule the surface lookup uses), and `youeye`
 * for a notice with no app or `system`.
 */
export function notificationGroup(appId: string | null | undefined): string {
  if (!appId) return YOUEYE_GROUP;
  const group = appId.trim().replace(/^ye-/, "");
  return !group || group === "system" || group === YOUEYE_GROUP ? YOUEYE_GROUP : group;
}

/** The `app_id` values stored for a group: an app's id with and without `ye-`; YouEye's own: none or `system`. */
export function groupAppIds(group: string): { appIds: string[]; includeNull: boolean } {
  const g = notificationGroup(group);
  if (g === YOUEYE_GROUP) return { appIds: ["system", YOUEYE_GROUP], includeNull: true };
  return { appIds: [g, `ye-${g}`], includeNull: false };
}

/**
 * Who sends a POST, from how it authenticated: an app's service credential or a session acting for an app (its own
 * browser origin) is that app; the Control Panel's bridge token and a plain browser session are YouEye.
 */
export function notificationSender({
  bridge,
  serviceApp,
  actingApp,
}: {
  bridge: boolean;
  serviceApp?: string | null;
  actingApp?: string | null;
}): { sender: "app"; appId: string } | { sender: "youeye"; appId?: undefined } {
  if (!bridge && serviceApp) return { sender: "app", appId: serviceApp };
  if (!bridge && actingApp) return { sender: "app", appId: actingApp };
  return { sender: "youeye" };
}

/**
 * The `surface_id` to store from a POST body: absent → null (the app's default surface), `null` → the standard row,
 * a string → that surface (checked when it is shown). Anything else is treated as absent (tolerant reader).
 */
export function storedSurfaceId(body: Record<string, unknown>): string | null {
  if (!("surface_id" in body) || body.surface_id === undefined) return null;
  if (body.surface_id === null) return STANDARD_ROW_SURFACE;
  if (typeof body.surface_id !== "string") return null;
  const id = body.surface_id.trim().slice(0, MAX_SURFACE_ID);
  return id || null;
}

export interface SurfaceRow {
  appId: string | null;
  sender?: string | null;
  surfaceId?: string | null;
}

/**
 * The surface a notification shows in, or undefined for the standard row. Only an app's own notification
 * (`sender = app`) gets one, and only when its app declares a notification surface: the one it named, its first
 * (default) when it named none or one that does not exist (`onUnknown` is told), none when it sent `surface_id: null`.
 * Rows from before senders were recorded, and every notice from YouEye, get the standard row.
 */
export function chooseNotificationSurface<S extends { surface_id: string }>(
  row: SurfaceRow,
  surfacesByApp: Record<string, readonly S[] | undefined>,
  onUnknown?: (appId: string, surfaceId: string) => void,
): S | undefined {
  if (row.sender !== "app" || !row.appId) return undefined;
  const surfaces = surfacesByApp[row.appId] ?? surfacesByApp[row.appId.replace(/^ye-/, "")];
  if (!surfaces?.length) return undefined;
  if (row.surfaceId === STANDARD_ROW_SURFACE) return undefined;
  if (row.surfaceId == null) return surfaces[0];
  const named = surfaces.find((surface) => surface.surface_id === row.surfaceId);
  if (named) return named;
  onUnknown?.(row.appId, row.surfaceId);
  return surfaces[0];
}
