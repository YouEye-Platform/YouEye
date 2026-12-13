/**
 * Notification Queries
 *
 * A person's notifications: listing (by app, read state and words), counting, making, and changing them one at a
 * time or in bulk (`lib/notifications/bulk.ts`). An app the person turned off (`notifications.off` in their
 * settings) has its own notifications hidden everywhere; YouEye's notices about it still show.
 */

import { db, ensureSchema } from "@/db";
import { appPermissions, apps, notifications } from "@/db/schema";
import { eq, and, desc, ilike, or, sql, inArray, isNull, notInArray, lt, type SQL } from "drizzle-orm";
import type { BulkConditions } from "@/lib/notifications/bulk";
import { groupAppIds, notificationGroup, type NotificationSender } from "@/lib/notifications/surface";
import { getNotificationsOff } from "./settings";

export interface NotificationFilters {
  limit?: number;
  offset?: number;
  type?: string;
  read?: boolean;
  search?: string;
  /** One group: an app's id without `ye-`, or `youeye`. */
  app?: string;
  /** The person's turned-off groups, when the caller has them already (else they are read). */
  off?: string[];
}

/** Rows of one group (an app's id with or without `ye-`; YouEye's: no app or `system`). */
function groupCondition(group: string): SQL {
  const { appIds, includeNull } = groupAppIds(group);
  const inGroup = inArray(notifications.appId, appIds);
  return includeNull ? or(isNull(notifications.appId), inGroup)! : inGroup;
}

/**
 * Hides the notifications of the apps the person turned off: the app's own and those from before senders were
 * recorded. YouEye's notices about them stay.
 */
function visibleCondition(off: readonly string[]): SQL | undefined {
  const appIds = off.flatMap((group) => groupAppIds(group).includeNull ? [] : groupAppIds(group).appIds);
  if (!appIds.length) return undefined;
  return or(
    eq(notifications.sender, "youeye"),
    isNull(notifications.appId),
    notInArray(notifications.appId, appIds),
  );
}

/** `%`, `_` and `\` in what the person typed match themselves. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

async function listConditions(userId: string, filters: NotificationFilters): Promise<SQL[]> {
  const off = filters.off ?? await getNotificationsOff(userId);
  const conditions: SQL[] = [eq(notifications.userId, userId)];
  const visible = visibleCondition(off);
  if (visible) conditions.push(visible);
  if (filters.type) conditions.push(eq(notifications.type, filters.type));
  if (filters.read !== undefined) conditions.push(eq(notifications.read, filters.read));
  if (filters.app) conditions.push(groupCondition(filters.app));
  if (filters.search) {
    const pattern = likePattern(filters.search);
    conditions.push(or(ilike(notifications.title, pattern), ilike(notifications.message, pattern))!);
  }
  return conditions;
}

export async function getUserNotifications(
  userId: string,
  filtersOrLimit: NotificationFilters | number = 20
) {
  await ensureSchema();

  const filters: NotificationFilters =
    typeof filtersOrLimit === "number"
      ? { limit: filtersOrLimit }
      : filtersOrLimit;

  return db
    .select()
    .from(notifications)
    .where(and(...await listConditions(userId, filters)))
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(filters.limit ?? 50)
    .offset(filters.offset ?? 0);
}

export async function getNotificationCount(
  userId: string,
  filters: Omit<NotificationFilters, "limit" | "offset"> = {}
): Promise<number> {
  await ensureSchema();
  const result = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(notifications)
    .where(and(...await listConditions(userId, filters)));
  return result[0]?.count ?? 0;
}

/** How many notifications of each group match the filters (the menu's "Clear N from …"). */
export async function getNotificationGroupCounts(
  userId: string,
  filters: Omit<NotificationFilters, "limit" | "offset"> = {}
): Promise<Record<string, number>> {
  await ensureSchema();
  const rows = await db
    .select({ appId: notifications.appId, count: sql<number>`count(*)::int` })
    .from(notifications)
    .where(and(...await listConditions(userId, filters)))
    .groupBy(notifications.appId);
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const group = notificationGroup(row.appId);
    counts[group] = (counts[group] ?? 0) + row.count;
  }
  return counts;
}

/** Unread notifications the person sees (the bell's badge). */
export async function getUnreadCount(userId: string, off?: string[]): Promise<number> {
  return getNotificationCount(userId, { read: false, off });
}

export async function createNotification(data: {
  userId: string;
  type?: string;
  title: string;
  message?: string;
  appId?: string;
  action?: Record<string, unknown>;
  sender?: NotificationSender;
  surfaceId?: string | null;
}) {
  await ensureSchema();
  const [notif] = await db
    .insert(notifications)
    .values({
      userId: data.userId,
      type: data.type ?? "info",
      title: data.title,
      message: data.message ?? null,
      appId: data.appId ?? null,
      action: data.action ?? null,
      sender: data.sender ?? null,
      surfaceId: data.surfaceId ?? null,
    })
    .returning();
  return notif;
}

export async function markNotificationRead(notifId: string, userId: string) {
  await ensureSchema();
  const [updated] = await db
    .update(notifications)
    .set({ read: true })
    .where(and(eq(notifications.id, notifId), eq(notifications.userId, userId)))
    .returning();
  return updated;
}

export async function markAllNotificationsRead(userId: string) {
  await ensureSchema();
  await db
    .update(notifications)
    .set({ read: true })
    .where(and(eq(notifications.userId, userId), eq(notifications.read, false)));
}

export async function deleteNotification(notifId: string, userId: string) {
  await ensureSchema();
  await db
    .delete(notifications)
    .where(and(eq(notifications.id, notifId), eq(notifications.userId, userId)));
}

/** The SQL of a bulk change's conditions (`bulkConditions` in lib/notifications/bulk.ts). */
async function bulkWhere(conditions: BulkConditions): Promise<SQL> {
  const parts: SQL[] = [eq(notifications.userId, conditions.userId)];
  if (conditions.ids) parts.push(inArray(notifications.id, conditions.ids));
  if (conditions.appIds) {
    const inGroup = inArray(notifications.appId, conditions.appIds);
    parts.push(conditions.includeNull ? or(isNull(notifications.appId), inGroup)! : inGroup);
  }
  if (conditions.createdBefore) parts.push(lt(notifications.createdAt, conditions.createdBefore));
  if (conditions.visibleOnly) {
    const visible = visibleCondition(await getNotificationsOff(conditions.userId));
    if (visible) parts.push(visible);
  }
  return and(...parts)!;
}

/** Deletes the notifications a bulk clear names; returns how many went. */
export async function clearNotifications(conditions: BulkConditions): Promise<number> {
  await ensureSchema();
  const gone = await db.delete(notifications).where(await bulkWhere(conditions)).returning({ id: notifications.id });
  return gone.length;
}

/** Marks the notifications a bulk read names as read; returns how many were unread. */
export async function readNotifications(conditions: BulkConditions): Promise<number> {
  await ensureSchema();
  const read = await db
    .update(notifications)
    .set({ read: true })
    .where(and(await bulkWhere(conditions), eq(notifications.read, false)))
    .returning({ id: notifications.id });
  return read.length;
}

/** The groups this person has notifications from (part of the "Which apps may notify you" list). */
export async function getNotificationGroups(userId: string): Promise<string[]> {
  await ensureSchema();
  const rows = await db
    .selectDistinct({ appId: notifications.appId })
    .from(notifications)
    .where(eq(notifications.userId, userId));
  return [...new Set(rows.map((row) => notificationGroup(row.appId)))];
}

/** The apps the "Which apps may notify you" list draws from: enabled apps, and the ones this person let send. */
export async function getNotifyingAppSources(userId: string) {
  await ensureSchema();
  const [enabled, grants, groups] = await Promise.all([
    db.select({ id: apps.id, name: apps.name, icon: apps.icon, manifest: apps.manifest }).from(apps).where(eq(apps.enabled, true)),
    db.select({ appId: appPermissions.appId }).from(appPermissions).where(and(
      eq(appPermissions.userId, userId),
      eq(appPermissions.permission, "notifications:send"),
      eq(appPermissions.granted, true),
    )),
    getNotificationGroups(userId),
  ]);
  return {
    apps: enabled.map((app) => ({ ...app, manifest: (app.manifest as Record<string, unknown> | null) ?? null })),
    granted: grants.map((grant) => grant.appId),
    groups,
  };
}
