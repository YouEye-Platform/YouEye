// Run against an isolated PostgreSQL database whose name starts with notifications_ and ends with _test:
//   NOTIFICATIONS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/notifications_test node --import tsx --test tests/app-notify-database.spec.ts
// The projection's revisions, whose token it is, off and removed, one write per message, a mute, a person the
// dashboard has not met, and a message sent twice.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";

const databaseUrl = process.env.NOTIFICATIONS_TEST_DATABASE_URL;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

test("apps' notifications on a real database", { skip: !databaseUrl }, async () => {
  if (!databaseUrl || !/^notifications_[a-z0-9_]*test$|^notifications_test$/.test(new URL(databaseUrl).pathname.slice(1))) {
    throw new Error("The notifications database test needs an isolated database (notifications_…_test)");
  }
  process.env.DATABASE_URL = databaseUrl;
  const { db, ensureSchema } = await import("../src/db");
  const sql = db.$client;
  try {
    const { users, notifications } = await import("../src/db/schema");
    const q = await import("../src/lib/db/queries/app-notify");
    const { setNotificationGroupOff } = await import("../src/lib/db/queries/settings");
    await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    await ensureSchema();
    const [ana, ben, cleo, dan] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const [anaRow] = await db.insert(users).values({ username: "ana", identityId: ana }).returning();
    const [benRow] = await db.insert(users).values({ username: "ben", identityId: ben }).returning();

    const projection = { appId: "seerr", revision: 3, enabled: true, audience: "admins" as const, items: true, tokenSha256: hash("app"),
      people: [{ id: ana, tokenSha256: hash("ana"), account: null }, { id: ben, tokenSha256: null, account: "7" }] };
    assert.deepEqual(await q.applyAppNotify(projection), { applied: true });
    assert.deepEqual(await q.applyAppNotify({ ...projection, revision: 3, audience: "everyone" }), { applied: false, revision: 3 });
    assert.deepEqual(await q.applyAppNotify({ ...projection, revision: 2 }), { applied: false, revision: 3 });
    assert.deepEqual(await q.findNotifySender(hash("app")), { appId: "seerr", enabled: true, audience: "admins", items: true, person: null });
    assert.deepEqual(await q.findNotifySender(hash("ana")), { appId: "seerr", enabled: true, audience: "admins", items: true, person: ana });
    assert.equal(await q.findNotifySender(hash("other")), null);
    assert.deepEqual((await q.notifyAccounts("seerr")).find((item) => item.id === ben), { id: ben, account: "7" });
    assert.equal((await q.appNotifyState()).people, null);

    await q.saveNotifyDirectory([{ id: cleo, username: "cleo", email: "", admin: false }, { id: dan, username: "ana", email: "", admin: false }]);
    assert.match((await q.appNotifyState()).people!, /^[0-9a-f]{64}$/);
    await setNotificationGroupOff(benRow.id, "seerr", true);
    const notice = { title: "Dune", message: "Ready", level: "success" as const, link: "https://seerr.box.example/1" };
    // Ben turned the app off; the dashboard has not met Cleo; Dan's name is another profile's: only he misses it.
    assert.equal(await q.storeAppNotice("seerr", [ana, ben, cleo, dan], notice), 2);
    const rows = await db.select().from(notifications);
    assert.equal(rows.length, 2);
    for (const row of rows) assert.deepEqual([row.appId, row.sender, row.type, row.title, row.message, row.action], ["seerr", "app", "success", "Dune", "Ready", { type: "link", url: notice.link }]);
    assert.ok(rows.some((row) => row.userId === anaRow.id));
    assert.equal(await q.storeAppNotice("seerr", [ana], { ...notice, key: "item-1" }), 1);
    assert.equal(await q.storeAppNotice("seerr", [ana, cleo], { ...notice, key: "item-1" }), 1, "Ana has it already");
    // An entry of a person's own list in the app: each life of the list has its own keys, a resend is stored once.
    const [before, after] = [randomUUID(), randomUUID()];
    assert.equal(await q.storeAppNotice("seerr", [ana], { ...notice, title: "Ben shared Photos", key: `inbox:${before}:1` }), 1);
    assert.equal(await q.storeAppNotice("seerr", [ana], { ...notice, title: "Ben shared Photos", key: `inbox:${before}:1` }), 0);
    assert.equal(await q.storeAppNotice("seerr", [ana], { ...notice, title: "Cleo shared Holiday", key: `inbox:${after}:1` }), 1, "the app counts from 1 again");

    // Only an app's oldest messages go from a full list, and only from that person's.
    await sql`INSERT INTO notifications (user_id, app_id, sender, title, created_at)
      SELECT ${anaRow.id}, 'seerr', 'app', 'old ' || n, NOW() - INTERVAL '1 day' - n * INTERVAL '1 minute' FROM generate_series(1, ${q.MAX_KEPT}) n`;
    await sql`INSERT INTO notifications (user_id, app_id, sender, title, created_at) VALUES
      (${anaRow.id}, 'seerr', 'youeye', 'an update', NOW() - INTERVAL '9 days'), (${anaRow.id}, 'sonarr', 'app', 'other', NOW() - INTERVAL '9 days')`;
    const cleoHas = (await db.select().from(notifications)).filter((row) => row.userId !== anaRow.id).length;
    assert.equal(await q.storeAppNotice("seerr", [ana], { ...notice, title: "newest" }), 1);
    const kept = await db.select().from(notifications);
    const own = kept.filter((row) => row.userId === anaRow.id && row.appId === "seerr" && row.sender === "app");
    assert.equal(own.length, q.MAX_KEPT);
    assert.ok(own.some((row) => row.title === "newest") && own.some((row) => row.title === "old 1") && !own.some((row) => row.title === `old ${q.MAX_KEPT}`));
    assert.ok(kept.some((row) => row.title === "an update") && kept.some((row) => row.title === "other"));
    assert.equal(kept.filter((row) => row.userId !== anaRow.id).length, cleoHas);

    for (let n = 0; n < 3; n++) await q.holdNotice("seerr", { item: `i${n}`, group: null, title: "New", message: null, link: null });
    const waiting = await q.waitingNotices("seerr");
    assert.deepEqual(waiting.map((item) => item.item), ["i0", "i1", "i2"]);
    await q.dropWaiting("other", waiting.map((item) => item.id));
    await q.dropWaiting("seerr", [waiting[0].id]);
    assert.equal((await q.appNotifyState()).apps[0].waiting, 2);
    await sql`UPDATE app_notify_waiting SET created_at = NOW() - INTERVAL '2 days' WHERE item = 'i1'`;
    assert.equal((await q.appNotifyState()).apps[0].waiting, 1, "an old one is dropped");

    assert.deepEqual(await q.notifySenders(), ["seerr"]);
    assert.deepEqual(await q.applyAppNotify({ ...projection, revision: 4, enabled: false, tokenSha256: null }), { applied: true });
    assert.equal((await q.findNotifySender(hash("app")))!.enabled, false, "the old token says off, not wrong");
    assert.equal((await q.waitingNotices("seerr")).length, 0);
    assert.deepEqual(await q.notifySenders(), []);
    await q.removeAppNotify("seerr");
    assert.equal(await q.findNotifySender(hash("app")), null);
    assert.equal(await q.findNotifySender(hash("ana")), null);
    assert.deepEqual((await q.appNotifyState()).apps, []);
  } finally {
    await sql.end();
  }
});
