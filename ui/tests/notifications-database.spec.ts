// Run against an isolated PostgreSQL database whose name starts with notifications_ and ends with _test:
//   NOTIFICATIONS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/notifications_test node --import tsx --test tests/notifications-database.spec.ts
// Clearing and reading in bulk (by ids, an app's group or all, each with `before`), the badge's count, and an app
// the person turned off: its own notifications (and its rows from before senders) hidden and kept, YouEye's notices
// about it shown.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";

const databaseUrl = process.env.NOTIFICATIONS_TEST_DATABASE_URL;
const root = path.join(import.meta.dirname, "..");

test("notifications on a real database", { skip: !databaseUrl }, async () => {
  if (!databaseUrl || !/^notifications_[a-z0-9_]*test$|^notifications_test$/.test(new URL(databaseUrl).pathname.slice(1))) {
    throw new Error("The notifications database test needs an isolated database (notifications_…_test)");
  }
  process.env.DATABASE_URL = databaseUrl;
  const { db, ensureSchema } = await import("../src/db");
  const sql = db.$client;
  try {
    const { users, notifications } = await import("../src/db/schema");
    const { eq, sql: dsql } = await import("drizzle-orm");
    const q = await import("../src/lib/db/queries/notifications");
    const settings = await import("../src/lib/db/queries/settings");
    const { bulkConditions, parseBulkBody } = await import("../src/lib/notifications/bulk");

    await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await ensureSchema();
    const [ana] = await db.insert(users).values({ username: "ana", identityId: randomUUID() }).returning();
    const [ben] = await db.insert(users).values({ username: "ben", identityId: randomUUID() }).returning();

    // A box from before: the table without the two new columns, and a row on it. The next start adds them.
    await sql.unsafe("ALTER TABLE notifications DROP COLUMN sender, DROP COLUMN surface_id");
    const [{ id: oldId }] = await sql`INSERT INTO notifications (user_id, title, app_id, created_at)
      VALUES (${ana.id}, 'old row', 'ye-notes', ${new Date(Date.now() - 3_600_000).toISOString()}) RETURNING id`;
    execFileSync(process.execPath, ["--import", "tsx", "-e",
      "const { ensureSchema, db } = await import('./src/db/index.ts'); await ensureSchema(); await db.$client.end();"],
    { cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: "pipe" });
    const columns = await sql.unsafe(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'notifications' AND column_name IN ('sender', 'surface_id') ORDER BY 1");
    assert.deepEqual(columns.map((c) => c.column_name), ["sender", "surface_id"]);
    const old = (await q.getUserNotifications(ana.id, 50)).find((n) => n.id === oldId)!;
    assert.equal(old.sender, null);
    assert.equal(old.surfaceId, null);

    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    const add = async (user: string, values: { appId?: string | null; sender?: string | null; title?: string; read?: boolean; minutesAgo: number }) => {
      const [row] = await db.insert(notifications).values({
        userId: user, title: values.title ?? "t", appId: values.appId ?? null, sender: values.sender ?? null,
        read: values.read ?? false, createdAt: at(values.minutesAgo),
      }).returning();
      return row;
    };
    const bulk = (user: string, body: unknown) => {
      const parsed = parseBulkBody(body);
      assert.ok(parsed.ok);
      return bulkConditions(user, parsed.request);
    };

    const reminder = await add(ana.id, { appId: "notes", sender: "app", minutesAgo: 30, title: "Reminder" });
    const update = await add(ana.id, { appId: "ye-notes", sender: "youeye", minutesAgo: 20, title: "Notes was updated" });
    const disk = await add(ana.id, { appId: "system", sender: "youeye", minutesAgo: 10, title: "Disk almost full" });
    let featured = await add(ana.id, { appId: "wiki", sender: "app", minutesAgo: 5, title: "Featured_article 100%" });
    // The database's own default keeps microseconds; the browser has milliseconds.
    [featured] = await db.update(notifications).set({ createdAt: dsql`created_at + interval '0.000654 seconds'` as never })
      .where(eq(notifications.id, featured.id)).returning();
    await add(ben.id, { appId: "notes", sender: "app", minutesAgo: 5 });

    assert.equal(await q.getUnreadCount(ana.id), 5);
    assert.deepEqual(await q.getNotificationGroupCounts(ana.id), { notes: 3, youeye: 1, wiki: 1 });
    assert.deepEqual((await q.getUserNotifications(ana.id, { app: "notes" })).map((n) => n.id), [update.id, reminder.id, old.id]);
    assert.deepEqual((await q.getUserNotifications(ana.id, { search: "100%" })).map((n) => n.id), [featured.id], "% matches itself");
    assert.deepEqual((await q.getUserNotifications(ana.id, { search: "d_a" })).map((n) => n.id), [featured.id], "_ matches itself");
    assert.deepEqual(await q.getUserNotifications(ana.id, { search: "Notes_was" }), [], "_ is no wildcard");

    // Opening reads up to the newest shown (its own time, to the millisecond the browser has); one that arrives
    // later still counts.
    const newestShown = new Date((await q.getUserNotifications(ana.id, 50))[0].createdAt!.toISOString());
    const later = await add(ana.id, { appId: "wiki", sender: "app", minutesAgo: -1, title: "came later" });
    assert.equal(await q.readNotifications(bulk(ana.id, { all: true, before: newestShown.toISOString() })), 5);
    assert.equal(await q.getUnreadCount(ana.id), 1);
    assert.equal((await q.getUserNotifications(ana.id, { read: false })).map((n) => n.id)[0], later.id);
    assert.equal(await q.getUnreadCount(ben.id), 1, "another person's are not touched");

    // Clear an app's group with before: the later one stays.
    assert.equal(await q.clearNotifications(bulk(ana.id, { app: "wiki", before: featured.createdAt!.toISOString() })), 1);
    assert.deepEqual((await q.getUserNotifications(ana.id, { app: "wiki" })).map((n) => n.id), [later.id]);
    // By ids: only the person's own.
    assert.equal(await q.clearNotifications(bulk(ben.id, { ids: [disk.id] })), 0);
    assert.equal(await q.clearNotifications(bulk(ana.id, { ids: [disk.id] })), 1);
    // YouEye's group: no app or system.
    await add(ana.id, { appId: null, sender: "youeye", minutesAgo: 2 });
    assert.equal(await q.clearNotifications(bulk(ana.id, { app: "youeye" })), 1);

    // Turning Notes off hides its own notifications (kept), not YouEye's notice about it; on again, they are back.
    assert.deepEqual(await settings.setNotificationGroupOff(ana.id, "ye-notes", true), ["notes"]);
    await settings.setNotificationGroupOff(ana.id, "wiki", true);
    assert.deepEqual(await settings.getNotificationsOff(ana.id), ["notes", "wiki"]);
    const visible = (await q.getUserNotifications(ana.id, 50)).map((n) => n.title);
    assert.deepEqual(visible, ["Notes was updated"], "Notes's and Wiki's own, and Notes's row from before senders, are hidden; YouEye's notice shows");
    assert.equal(await q.getUnreadCount(ana.id), 0, "the hidden later Wiki one does not count");
    // Clear all leaves the hidden ones for when the app is turned on again.
    assert.equal(await q.clearNotifications(bulk(ana.id, { all: true })), 1);
    await Promise.all([
      settings.setNotificationGroupOff(ana.id, "notes", false),
      settings.setNotificationGroupOff(ana.id, "cinema", true),
    ]);
    assert.deepEqual(await settings.getNotificationsOff(ana.id), ["cinema", "wiki"], "two switches at once both count");
    assert.deepEqual((await q.getUserNotifications(ana.id, 50)).map((n) => n.title), ["Reminder", "old row"]);

    // The off list is one field under notifications: other preferences stay.
    await sql.unsafe(`UPDATE user_settings SET settings = settings || '{"themeMode":"dark"}'::jsonb WHERE user_id = '${ana.id}'`);
    await settings.saveNotificationsOff(ana.id, ["wiki"]);
    const row = await sql.unsafe(`SELECT settings FROM user_settings WHERE user_id = '${ana.id}'`);
    assert.equal(row[0].settings.themeMode, "dark");
    assert.deepEqual(row[0].settings.notifications, { off: ["wiki"] });

    // The switch list's sources.
    const sources = await q.getNotifyingAppSources(ana.id);
    assert.deepEqual(sources.groups.sort(), ["notes", "wiki"]);
  } finally {
    await db.$client.end();
  }
});
