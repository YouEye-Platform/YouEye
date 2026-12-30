/**
 * A person's notification preferences, kept in `user_settings.settings.notifications`: `off` lists the groups (an
 * app's id without `ye-`) whose own notifications they turned off. YouEye's own notices cannot be turned off, and
 * YouEye still tells them about a turned-off app (its updates, its health). Pure, for the queries and the routes.
 */

import { notificationGroup, YOUEYE_GROUP } from "./surface";

const MAX_OFF = 200;

/** The turned-off groups from stored settings (tolerant: anything that is not a list of app groups is dropped). */
export function parseNotificationsOff(settings: Record<string, unknown> | null | undefined): string[] {
  const notifications = settings?.notifications;
  if (!notifications || typeof notifications !== "object" || Array.isArray(notifications)) return [];
  const off = (notifications as Record<string, unknown>).off;
  if (!Array.isArray(off)) return [];
  return normalizeOff(off);
}

/** A clean off list: groups, no YouEye, no duplicates, sorted (what is not an app group is dropped). */
export function normalizeOff(value: unknown[]): string[] {
  const groups = value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0 && item.length <= 100)
    .map((item) => notificationGroup(item))
    .filter((group) => group !== YOUEYE_GROUP);
  return [...new Set(groups)].sort().slice(0, MAX_OFF);
}

/** The off list with one group turned off or on. */
export function withGroupOff(off: readonly string[], group: string, turnedOff: boolean): string[] {
  const g = notificationGroup(group);
  if (g === YOUEYE_GROUP) return normalizeOff([...off]);
  return normalizeOff(turnedOff ? [...off, g] : off.filter((item) => notificationGroup(item) !== g));
}

export interface NotifyingAppInput {
  id: string;
  name: string;
  icon: string | null;
  manifest: Record<string, unknown> | null;
}

export interface NotifyingApp {
  /** The group (the app's id without `ye-`). */
  app: string;
  name: string;
  icon: string | null;
  accent_color: string | null;
  /** The person turned its notifications off. */
  off: boolean;
}

/** Whether an app's manifest asks for `notifications:send` (at the top or on any of its surfaces). */
export function manifestAsksToNotify(manifest: Record<string, unknown> | null | undefined): boolean {
  if (!manifest) return false;
  const asks = (permissions: unknown) => Array.isArray(permissions) && permissions.includes("notifications:send");
  if (asks(manifest.permissions)) return true;
  const surfaces = Array.isArray(manifest.surfaces) ? manifest.surfaces : [];
  return surfaces.some((surface) => !!surface && typeof surface === "object" && asks((surface as Record<string, unknown>).permissions));
}

/**
 * The "Which apps may notify you" list: every enabled app that asks for `notifications:send` or that the person let
 * send, any app the person has notifications from, and any app they turned off (so they can turn it back on). Never
 * YouEye. Sorted by name.
 */
export function notifyingApps({
  apps,
  granted,
  groups,
  off,
}: {
  apps: readonly NotifyingAppInput[];
  /** Apps this person granted `notifications:send`, and those an admin turned notifications on for. */
  granted: readonly string[];
  /** Groups this person has notifications from. */
  groups: readonly string[];
  off: readonly string[];
}): NotifyingApp[] {
  const byGroup = new Map<string, NotifyingAppInput>();
  for (const app of apps) {
    const group = notificationGroup(app.id);
    if (!byGroup.has(group) || app.id === group) byGroup.set(group, app);
  }
  const wanted = new Set<string>();
  for (const app of apps) if (manifestAsksToNotify(app.manifest)) wanted.add(notificationGroup(app.id));
  for (const id of [...granted, ...groups, ...off]) wanted.add(notificationGroup(id));
  wanted.delete(YOUEYE_GROUP);
  const offSet = new Set(off.map((group) => notificationGroup(group)));
  return [...wanted]
    .map((group) => {
      const app = byGroup.get(group);
      const accent = app?.manifest?.accent_color;
      return {
        app: group,
        name: app?.name ?? group.charAt(0).toUpperCase() + group.slice(1),
        icon: app?.icon ?? null,
        accent_color: typeof accent === "string" ? accent : null,
        off: offSet.has(group),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
