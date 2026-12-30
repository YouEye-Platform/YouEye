/**
 * Apps' notifications into YouEye (docs/app-notifications.md): what the Control Panel said about each app, who a token
 * belongs to, the messages that wait for "who may see this item", and storing a message for its people.
 */
import { createHash } from "node:crypto";
import { and, count, eq, gt, inArray, lt, notInArray, sql } from "drizzle-orm";
import { db, ensureSchema } from "@/db";
import { appNotify, appNotifyPerson, appNotifyWaiting, apps, notifications, systemSettings, users, userSettings } from "@/db/schema";
import { parseNotificationsOff } from "@/lib/notifications/prefs";
import { notificationGroup } from "@/lib/notifications/surface";
import type { NotifyLevel } from "@/lib/notify/shapes";
import {
  appNotifyDigest, notifyDirectoryDigest, parseNotifyDirectory,
  type AppNotifyPerson, type AppNotifyProjection, type NotifyAudience, type NotifyBridgeState, type NotifyDirectoryPerson, type WaitingNotice,
} from "../../../../../shared/app-notify";
import { ensureBridgeUser } from "./users";

const DIRECTORY = "notify_people";
/** Waiting messages of one app at most, and how long one waits: an app nobody can be asked about must not fill the table. */
const MAX_WAITING = 500;
const WAIT_MS = 24 * 60 * 60 * 1000;
/** An app's own messages in one person's list at most: an app that never stops must not fill the box. The oldest go. */
export const MAX_KEPT = 1000;

/** Stores a projection newer than the one it has; else says which revision that is. */
export async function applyAppNotify(projection: AppNotifyProjection): Promise<{ applied: true } | { applied: false; revision: number }> {
  await ensureSchema();
  return db.transaction(async (tx) => {
    const row = {
      appId: projection.appId, enabled: projection.enabled, audience: projection.audience, items: projection.items, revision: projection.revision,
      tokenHash: projection.tokenSha256, digest: appNotifyDigest(projection),
    };
    const written = await tx.insert(appNotify).values(row).onConflictDoUpdate({
      target: appNotify.appId,
      set: { ...row, tokenHash: projection.tokenSha256 ?? sql`${appNotify.tokenHash}` },
      setWhere: lt(appNotify.revision, projection.revision),
    }).returning({ appId: appNotify.appId });
    if (!written.length) {
      const [kept] = await tx.select({ revision: appNotify.revision }).from(appNotify).where(eq(appNotify.appId, projection.appId));
      return { applied: false, revision: kept?.revision ?? 0 };
    }
    await tx.delete(appNotifyPerson).where(eq(appNotifyPerson.appId, projection.appId));
    for (let at = 0; at < projection.people.length; at += 500) {
      await tx.insert(appNotifyPerson).values(projection.people.slice(at, at + 500).map((person) => ({
        appId: projection.appId, personId: person.id, tokenHash: person.tokenSha256, account: person.account,
      })));
    }
    if (!projection.enabled) await tx.delete(appNotifyWaiting).where(eq(appNotifyWaiting.appId, projection.appId));
    return { applied: true };
  });
}

/** The app is gone: its tokens name nobody any more. */
export async function removeAppNotify(appId: string): Promise<void> {
  await ensureSchema();
  await db.transaction(async (tx) => {
    await tx.delete(appNotify).where(eq(appNotify.appId, appId));
    await tx.delete(appNotifyPerson).where(eq(appNotifyPerson.appId, appId));
    await tx.delete(appNotifyWaiting).where(eq(appNotifyWaiting.appId, appId));
  });
}

export async function appNotifyState(): Promise<NotifyBridgeState> {
  await ensureSchema();
  await db.delete(appNotifyWaiting).where(lt(appNotifyWaiting.createdAt, new Date(Date.now() - WAIT_MS)));
  const rows = await db.select({ appId: appNotify.appId, revision: appNotify.revision, digest: appNotify.digest }).from(appNotify);
  const waiting = await db.select({ appId: appNotifyWaiting.appId, waiting: count() }).from(appNotifyWaiting).groupBy(appNotifyWaiting.appId);
  const people = await notifyDirectory();
  return {
    apps: rows.map((row) => ({ ...row, waiting: waiting.find((item) => item.appId === row.appId)?.waiting ?? 0 })),
    people: people ? notifyDirectoryDigest(people) : null,
  };
}

export async function saveNotifyDirectory(people: NotifyDirectoryPerson[]): Promise<void> {
  await ensureSchema();
  const value = { people };
  await db.insert(systemSettings).values({ key: DIRECTORY, value })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value, updatedAt: new Date() } });
}

/** The box's people as the Control Panel last told them; null: never told. */
export async function notifyDirectory(): Promise<NotifyDirectoryPerson[] | null> {
  await ensureSchema();
  const [row] = await db.select({ value: systemSettings.value }).from(systemSettings).where(eq(systemSettings.key, DIRECTORY));
  return parseNotifyDirectory(row?.value);
}

export interface NotifySender {
  appId: string;
  enabled: boolean;
  audience: NotifyAudience;
  /** The app can be asked who may see an item. */
  items: boolean;
  /** Whose own token it is; null: the app's. */
  person: string | null;
}

export async function findNotifySender(tokenHash: string): Promise<NotifySender | null> {
  await ensureSchema();
  const fields = { appId: appNotify.appId, enabled: appNotify.enabled, audience: appNotify.audience, items: appNotify.items };
  const [app] = await db.select(fields).from(appNotify).where(eq(appNotify.tokenHash, tokenHash)).limit(1);
  const [own] = app ? [] : await db.select({ ...fields, person: appNotifyPerson.personId }).from(appNotifyPerson)
    .innerJoin(appNotify, eq(appNotify.appId, appNotifyPerson.appId)).where(eq(appNotifyPerson.tokenHash, tokenHash)).limit(1);
  const found = app ? { ...app, person: null } : own;
  return found ? { ...found, audience: found.audience === "everyone" ? "everyone" : "admins" } : null;
}

export async function appNotifyEnabled(appId: string): Promise<boolean> {
  await ensureSchema();
  const [row] = await db.select({ enabled: appNotify.enabled }).from(appNotify).where(eq(appNotify.appId, appId));
  return row?.enabled === true;
}

/** The apps whose notifications an admin turned on. */
export async function notifySenders(): Promise<string[]> {
  await ensureSchema();
  return (await db.select({ appId: appNotify.appId }).from(appNotify).where(eq(appNotify.enabled, true))).map((row) => row.appId);
}

export async function notifyAccounts(appId: string): Promise<Array<Pick<AppNotifyPerson, "id" | "account">>> {
  await ensureSchema();
  return db.select({ id: appNotifyPerson.personId, account: appNotifyPerson.account }).from(appNotifyPerson).where(eq(appNotifyPerson.appId, appId));
}

/** The app's name and subdomain, for a message without a title and for its link. */
export async function notifyApp(appId: string): Promise<{ name: string; subdomain: string | null } | null> {
  await ensureSchema();
  const [app] = await db.select({ name: apps.name, subdomain: apps.subdomain }).from(apps).where(eq(apps.id, appId));
  return app ?? null;
}

export async function holdNotice(appId: string, notice: Omit<WaitingNotice, "id" | "createdAt">): Promise<void> {
  await ensureSchema();
  await db.insert(appNotifyWaiting).values({ appId, ...notice });
  const newest = db.select({ id: appNotifyWaiting.id }).from(appNotifyWaiting).where(eq(appNotifyWaiting.appId, appId))
    .orderBy(sql`${appNotifyWaiting.createdAt} DESC`, appNotifyWaiting.id).limit(MAX_WAITING);
  await db.delete(appNotifyWaiting).where(and(eq(appNotifyWaiting.appId, appId), notInArray(appNotifyWaiting.id, newest)));
}

export async function waitingNotices(appId: string, limit = 200): Promise<WaitingNotice[]> {
  await ensureSchema();
  const rows = await db.select().from(appNotifyWaiting).where(eq(appNotifyWaiting.appId, appId))
    .orderBy(appNotifyWaiting.createdAt, appNotifyWaiting.id).limit(limit);
  return rows.map(({ id, item, group, title, message, link, createdAt }) => ({ id, item, group, title, message, link, createdAt: createdAt.toISOString() }));
}

export async function dropWaiting(appId: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await ensureSchema();
  await db.delete(appNotifyWaiting).where(and(eq(appNotifyWaiting.appId, appId), inArray(appNotifyWaiting.id, ids)));
}

export interface AppNotice {
  title: string;
  message: string | null;
  level: NotifyLevel;
  link: string | null;
  /** The same key for the same person is stored once. */
  key?: string;
}

/** A row id made from the app, the person and the key, so a message sent again finds its row. */
export function noticeId(appId: string, person: string, key: string): string {
  const hash = createHash("sha256").update(JSON.stringify([appId, person, key]), "utf8").digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/**
 * Puts a message into the list of each of these people (YouEye ID subjects), in one write. A person who turned the
 * app's notifications off gets nothing; one the dashboard has not met yet gets their profile first.
 */
export async function storeAppNotice(appId: string, people: string[], notice: AppNotice): Promise<number> {
  if (!people.length) return 0;
  await ensureSchema();
  const known = new Map<string, string>();
  for (let at = 0; at < people.length; at += 1000) {
    const rows = await db.select({ id: users.id, identityId: users.identityId }).from(users).where(inArray(users.identityId, people.slice(at, at + 1000)));
    for (const row of rows) known.set(row.identityId!, row.id);
  }
  const strangers = people.filter((person) => !known.has(person));
  if (strangers.length) {
    const directory = await notifyDirectory() ?? [];
    for (const person of strangers) {
      const username = directory.find((item) => item.id === person)?.username;
      if (!username) continue;
      // A name another profile still has, or a person being deleted: they miss this one message, nobody else does.
      const made = await ensureBridgeUser(username, person).catch(() => null);
      if (made) known.set(person, made.id);
    }
  }
  const group = notificationGroup(appId);
  const muted = new Set<string>();
  const ids = [...known.values()];
  for (let at = 0; at < ids.length; at += 1000) {
    const rows = await db.select({ userId: userSettings.userId, settings: userSettings.settings }).from(userSettings).where(inArray(userSettings.userId, ids.slice(at, at + 1000)));
    for (const row of rows) if (parseNotificationsOff(row.settings).includes(group)) muted.add(row.userId);
  }
  const rows = [...known].filter(([, userId]) => !muted.has(userId)).map(([person, userId]) => ({
    ...(notice.key ? { id: noticeId(appId, person, notice.key) } : {}),
    userId, appId, sender: "app", type: notice.level, title: notice.title, message: notice.message,
    action: notice.link ? { type: "link", url: notice.link } : null,
  }));
  if (!rows.length) return 0;
  return db.transaction(async (tx) => {
    let stored = 0;
    for (let at = 0; at < rows.length; at += 500) {
      stored += (await tx.insert(notifications).values(rows.slice(at, at + 500)).onConflictDoNothing().returning({ id: notifications.id })).length;
    }
    if (stored) {
      const listed = db.select({
        id: notifications.id,
        place: sql<number>`row_number() OVER (PARTITION BY ${notifications.userId} ORDER BY ${notifications.createdAt} DESC, ${notifications.id})`.as("place"),
      }).from(notifications).where(and(
        inArray(notifications.userId, rows.map((row) => row.userId)), eq(notifications.appId, appId), eq(notifications.sender, "app"),
      )).as("listed");
      await tx.delete(notifications).where(inArray(notifications.id, tx.select({ id: listed.id }).from(listed).where(gt(listed.place, MAX_KEPT))));
    }
    return stored;
  });
}
