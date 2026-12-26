// Run against an isolated PostgreSQL database whose name starts with app_drawer_ and ends with _test:
//   APP_DRAWER_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/app_drawer_test node --import tsx --test tests/app-drawer-database.spec.ts
// The drawer holds only what each person pins, All apps keeps its order through the update, a bundle's new apps
// arrive in one folder, and removing an app, a folder or a person takes their pins with them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";

const databaseUrl = process.env.APP_DRAWER_TEST_DATABASE_URL;
const root = path.join(import.meta.dirname, "..");

test("drawer pins, All apps placement and the update on a real database", { skip: !databaseUrl }, async (t) => {
  if (!databaseUrl || !/^app_drawer_[a-z0-9_]*test$/.test(new URL(databaseUrl).pathname.slice(1))) {
    throw new Error("The drawer database test needs an isolated database (app_drawer_…_test)");
  }
  process.env.DATABASE_URL = databaseUrl;
  const { db, ensureSchema } = await import("../src/db");
  t.after(() => db.$client.end());
  const sql = db.$client;
  const { users, apps } = await import("../src/db/schema");
  const { eq } = await import("drizzle-orm");
  const { admissionLeases } = await import("../src/lib/admission/store");
  const queries = await import("../src/lib/db/queries/apps");
  const { registerApp, unregisterApp } = await import("../src/lib/db/queries/app-management");
  const { pinTarget } = await import("../src/lib/apps/pin-target");

  /** A fresh process starting the dashboard on this database (its schema run), as after an update or a restart. */
  const startAgain = () => execFileSync(process.execPath, ["--import", "tsx", "-e",
    "const { ensureSchema, db } = await import('./src/db/index.ts'); await ensureSchema(); await db.$client.end();"],
  { cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: "pipe" });

  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await ensureSchema();

  // People and the apps they may use, as the Control Panel pushes it.
  const person = async (name: string) => {
    const identityId = randomUUID();
    const [row] = await db.insert(users).values({ username: name, identityId, createdAt: new Date(Date.now() - 3_600_000) }).returning();
    return { id: row.id, identityId };
  };
  const ana = await person("ana");
  const ben = await person("ben");
  const cy = await person("cy");
  let sequence = 0;
  const installations = new Map<string, string>();
  const admit = (appId: string, people: { id: string; identityId: string }[]) => {
    const now = Date.now();
    if (!installations.has(appId)) installations.set(appId, randomUUID());
    const accepted = admissionLeases.apply({
      schemaVersion: 1, challenge: admissionLeases.challenge, sequence: ++sequence, issuedAt: now, expiresAt: now + 50_000,
      policy: {
        schemaVersion: 1, appId, installationId: installations.get(appId), ownerId: people[0].identityId, mode: "users",
        userIds: people.map((p) => p.identityId), groupIds: [], revision: sequence, state: "ready", publicAccess: false,
        createdAt: new Date(now - 1000).toISOString(), updatedAt: new Date(now - 1000).toISOString(),
      },
      principals: [ana, ben, cy].map((p) => ({ id: p.identityId, active: true, deleted: false, groupIds: [], uiUserId: p.id })),
    });
    assert.ok(accepted, `admission for ${appId}`);
  };
  /** A drawer save as the pins route does it: checked against what the person has now. */
  const setPins = async (who: { id: string }, pins: { kind: "app" | "folder"; id: string }[]) =>
    queries.setDrawerPins(who.id, pins, await queries.getUserAppsWithConfig(who.id));
  /** An All apps save of the person's grid as it is now, as the All apps page sends it. */
  const saveLayoutAsShown = async (who: { id: string }) => {
    const now = await queries.getUserAppsWithConfig(who.id);
    const shown = new Set(now.apps.map((app) => app.folderId).filter(Boolean));
    await queries.updateLauncherLayout(who.id,
      now.folders.filter((folder) => shown.has(folder.folderId)).map((folder) => ({ id: folder.folderId, name: folder.name, order: folder.displayOrder })),
      now.apps.map((app) => ({ id: app.id, folderId: app.folderId, order: app.displayOrder })));
  };
  const everyone = [ana, ben, cy];
  const appIds = Array.from({ length: 10 }, (_, i) => `app${i}`);
  for (const [index, id] of appIds.entries()) {
    await registerApp({ id, name: `App ${index}`, containerUrl: `http://${id}` });
    await db.update(apps).set({ displayOrder: index }).where(eq(apps.id, id));
    admit(id, everyone);
  }

  await t.test("Drive is listed for the people on the keeper's list while its pages are set up, and opens its address", async () => {
    const { setDrivePages } = await import("../src/lib/db/queries/drive-pages");
    await setDrivePages({ origin: "https://drive.example.com", subjects: [ana.identityId], keySha256: "a".repeat(64) });
    const anaApps = await queries.getUserAppsWithConfig(ana.id);
    assert.deepEqual(anaApps.suggestions, ["platform-drive", "app0", "app1", "app2"]);
    const drive = anaApps.apps.find((app) => app.id === "platform-drive");
    assert.ok(drive, "Drive for someone on the list");
    assert.equal(drive.containerUrl, "https://drive.example.com");
    assert.equal(drive.icon, "/icons/drive.svg");
    assert.equal(drive.platform, true);
    assert.equal(drive.launcherVisible, true, "in All apps from the start");
    assert.deepEqual(anaApps.apps.slice(-2).map((app) => app.id), ["platform-drive", "platform-settings"]);
    assert.ok(!(await queries.getUserAppsWithConfig(ben.id)).apps.some((app) => app.id === "platform-drive"), "not for someone off the list");
    // Pinned, then gone (an app took drive.<domain>): the pin is left out, and back with Drive.
    await setPins(ana, [{ kind: "app", id: "platform-drive" }]);
    assert.deepEqual((await queries.getUserAppsWithConfig(ana.id)).pins, [{ kind: "app", id: "platform-drive" }]);
    assert.deepEqual((await queries.getUserAppsWithConfig(ana.id)).suggestions, []);
    await setDrivePages(null);
    const without = await queries.getUserAppsWithConfig(ana.id);
    assert.deepEqual(without.pins, []);
    assert.ok(!without.apps.some((app) => app.id === "platform-drive"));
    await setDrivePages({ origin: "https://drive.example.com", subjects: [ana.identityId], keySha256: "a".repeat(64) });
    assert.deepEqual((await queries.getUserAppsWithConfig(ana.id)).pins, [{ kind: "app", id: "platform-drive" }]);
    await setPins(ana, []);
    await setDrivePages(null);
  });

  await t.test("only an admin has the Market; a member who had it pinned and placed gets both back as an admin", async () => {
    const market = { kind: "app" as const, id: "platform-market" };
    const has = (data: Awaited<ReturnType<typeof queries.getUserAppsWithConfig>>) => data.apps.some((app) => app.id === market.id);
    // As it was before: pinned and in a folder of All apps.
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, ben.id));
    const before = await queries.getUserAppsWithConfig(ben.id);
    assert.ok(has(before), "an admin has it");
    await setPins(ben, [{ kind: "app", id: "app3" }, market]);
    await queries.updateLauncherLayout(ben.id, [{ id: "tools", name: "Tools", order: 0 }],
      before.apps.map((app, order) => ({ id: app.id, folderId: app.id === market.id ? "tools" : null, order })));

    await db.update(users).set({ isAdmin: false }).where(eq(users.id, ben.id));
    const member = await queries.getUserAppsWithConfig(ben.id);
    assert.ok(!has(member), "in no list a screen draws from: the drawer, All apps, search, the home");
    assert.deepEqual(member.pins, [{ kind: "app", id: "app3" }]);
    assert.ok(member.apps.some((app) => app.id === "platform-settings"), "Settings is everyone's");
    assert.equal(await pinTarget(ben.id, { appId: market.id }), null);
    // The member arranges the drawer: what they can't see stays stored.
    await setPins(ben, [{ kind: "app", id: "app4" }]);

    await db.update(users).set({ isAdmin: true }).where(eq(users.id, ben.id));
    const again = await queries.getUserAppsWithConfig(ben.id);
    assert.deepEqual(again.pins, [{ kind: "app", id: "app4" }, market]);
    assert.equal(again.apps.find((app) => app.id === market.id)?.folderId, "tools");
    await setPins(ben, []);
    await sql`DELETE FROM user_app_config WHERE user_id = ${ben.id}`;
    await sql`DELETE FROM user_launcher_folders WHERE user_id = ${ben.id}`;
    await db.update(users).set({ isAdmin: false }).where(eq(users.id, ben.id));
  });

  await t.test("a new person's drawer is empty and suggests the first four of All apps", async () => {
    const data = await queries.getUserAppsWithConfig(cy.id);
    assert.deepEqual(data.pins, []);
    assert.ok(data.apps.every((app) => !app.pinned));
    assert.deepEqual(data.suggestions, ["app0", "app1", "app2", "app3"]);
  });

  await t.test("the update: drawers that showed every app start empty, All apps keeps its order, a second start changes nothing", async () => {
    // The drawer as it was: every app visible, in sections, for two people with their own orders.
    await sql.unsafe(`ALTER TABLE user_app_config ADD COLUMN visible BOOLEAN DEFAULT TRUE;
      ALTER TABLE user_app_config ADD COLUMN section_id TEXT;
      CREATE TABLE user_drawer_sections (id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE, section_id TEXT NOT NULL, name TEXT NOT NULL,
        display_order INTEGER DEFAULT 0, collapsed BOOLEAN DEFAULT FALSE)`);
    for (const p of [ana, ben]) {
      await sql`INSERT INTO user_drawer_sections (user_id, section_id, name) VALUES (${p.id}, 'work', 'Work')`;
      for (const [index, id] of appIds.entries()) {
        const order = p === ana ? index : 9 - index;
        await sql`INSERT INTO user_app_config (user_id, app_id, display_order, visible, section_id)
          VALUES (${p.id}, ${id}, ${order}, TRUE, ${index < 3 ? "work" : null})`;
      }
    }
    startAgain();
    const columns = await sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'user_app_config'`;
    assert.ok(!columns.some((c) => c.column_name === "visible" || c.column_name === "section_id"));
    assert.equal((await sql`SELECT to_regclass('user_drawer_sections') AS t`)[0].t, null);
    const snapshot = async () => JSON.stringify([
      await sql`SELECT user_id, app_id, display_order, folder_id FROM user_app_config ORDER BY user_id, app_id`,
      await sql`SELECT * FROM user_drawer_pins ORDER BY user_id, position`,
    ]);
    const before = await snapshot();
    const anaApps = await queries.getUserAppsWithConfig(ana.id);
    const benApps = await queries.getUserAppsWithConfig(ben.id);
    assert.deepEqual(anaApps.pins, []);
    assert.deepEqual(benApps.pins, []);
    assert.deepEqual(anaApps.apps.filter((a) => !a.platform).map((a) => a.id), appIds);
    assert.deepEqual(benApps.apps.filter((a) => !a.platform).map((a) => a.id), [...appIds].reverse());
    startAgain();
    assert.equal(await snapshot(), before);
  });

  await t.test("pins: an app and a folder, in order; the v1 fields say pinned and the place in the drawer", async () => {
    await queries.updateLauncherLayout(ana.id, [{ id: "f-media", name: "Media", order: 0 }], [
      ...appIds.map((id, index) => ({ id, folderId: index < 2 ? "f-media" : null, order: index })),
      { id: "platform-market", folderId: null, order: 20 }, { id: "platform-settings", folderId: null, order: 21 },
    ]);
    await setPins(ana, [{ kind: "app", id: "app5" }, { kind: "folder", id: "f-media" }, { kind: "app", id: "app3" }]);
    const data = await queries.getUserAppsWithConfig(ana.id);
    assert.deepEqual(data.pins, [{ kind: "app", id: "app5" }, { kind: "folder", id: "f-media" }, { kind: "app", id: "app3" }]);
    assert.equal(data.folders.find((f) => f.folderId === "f-media")?.pinned, true);
    assert.deepEqual(data.suggestions, [], "a drawer with pins suggests nothing");
    const { drawerJson } = await import("../src/lib/apps/drawer-json");
    const json = drawerJson(data, { host: "example.test" });
    const app3 = json.apps.find((a) => a.id === "app3")!;
    assert.equal(app3.pinned, true);
    assert.equal(app3.visible, true);
    assert.equal(app3.order, 2);
    assert.equal(app3.launcher_order, 3);
    assert.equal(json.apps.find((a) => a.id === "app4")!.visible, false);
    // The phone home lists pinned apps first, in drawer order (phone-home.tsx sorts by `pinned`, then `order`).
    const phoneOrder = [...json.apps].sort((a, b) => (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1) || a.order - b.order);
    assert.deepEqual(phoneOrder.slice(0, 2).map((a) => a.id), ["app5", "app3"]);
  });

  await t.test("arranging All apps leaves the drawer alone, and the other way round", async () => {
    const order = async () => (await queries.getUserAppsWithConfig(ana.id)).apps.map((a) => `${a.id}:${a.displayOrder}:${a.folderId}`);
    const pinsBefore = (await queries.getUserAppsWithConfig(ana.id)).pins;
    // All apps: reverse the loose apps and move app2 into the folder.
    await queries.updateLauncherLayout(ana.id, [{ id: "f-media", name: "Media", order: 0 }], [
      ...appIds.map((id, index) => ({ id, folderId: index < 3 ? "f-media" : null, order: 20 - index })),
      { id: "platform-market", folderId: null, order: 30 }, { id: "platform-settings", folderId: null, order: 31 },
    ]);
    assert.deepEqual((await queries.getUserAppsWithConfig(ana.id)).pins, pinsBefore);
    const allAppsBefore = await order();
    await setPins(ana, [...pinsBefore].reverse());
    assert.deepEqual(await order(), allAppsBefore);
    await setPins(ana, pinsBefore);
  });

  await t.test("a folder that is removed in All apps leaves the drawer too", async () => {
    await queries.updateLauncherLayout(ana.id, [], [
      ...appIds.map((id, index) => ({ id, folderId: null, order: index })),
      { id: "platform-market", folderId: null, order: 20 }, { id: "platform-settings", folderId: null, order: 21 },
    ]);
    const data = await queries.getUserAppsWithConfig(ana.id);
    assert.deepEqual(data.pins, [{ kind: "app", id: "app5" }, { kind: "app", id: "app3" }]);
    assert.equal((await sql`SELECT count(*)::int AS n FROM user_drawer_pins WHERE kind = 'folder'`)[0].n, 0);
  });

  await t.test("opens count per person, the household's opens order the suggestions", async () => {
    assert.equal(await queries.recordAppOpen(ben.id, "app7"), 1);
    assert.equal(await queries.recordAppOpen(ben.id, "app7"), 2);
    await queries.recordAppOpen(cy.id, "app9");
    await queries.recordAppOpen(cy.id, "app9");
    await queries.recordAppOpen(cy.id, "app9");
    await queries.recordAppOpen(cy.id, "app7");
    const data = await queries.getUserAppsWithConfig(cy.id);
    assert.deepEqual(data.suggestions.slice(0, 2), ["app7", "app9"], "app7: 3 opens over everyone, app9: 3; ties by name");
  });

  await t.test("a bundle's apps arrive in one folder for the people admitted to both, loose for one admitted to one", async () => {
    const bundle = { id: "private-search", name: "Private Search" };
    await registerApp({ id: "searxng", name: "SearXNG", containerUrl: "http://searxng", bundle, newInstall: true });
    await registerApp({ id: "search", name: "Search", containerUrl: "http://search", bundle, newInstall: true });
    admit("searxng", everyone);
    admit("search", [ana, ben]);
    for (const p of [ana, ben]) {
      const data = await queries.getUserAppsWithConfig(p.id);
      const folder = data.folders.find((f) => f.bundleId === "private-search");
      assert.ok(folder, "a folder for the bundle");
      assert.equal(folder.name, "Private Search");
      const members = data.apps.filter((a) => a.folderId === folder.folderId).map((a) => a.id).sort();
      assert.deepEqual(members, ["search", "searxng"]);
      assert.ok(data.apps.filter((a) => a.folderId === folder.folderId).every((a) => a.isNew));
      const grid = (await import("../src/lib/apps/arrangement")).gridEntries(
        data.apps.map((a) => ({ id: a.id, order: a.displayOrder, folderId: a.folderId })),
        data.folders.map((f) => ({ id: f.folderId, order: f.displayOrder })));
      assert.deepEqual(grid[0], { kind: "folder", id: folder.folderId }, "at the start of All apps");
    }
    const cyApps = await queries.getUserAppsWithConfig(cy.id);
    assert.equal(cyApps.folders.length, 0);
    const searxng = cyApps.apps.find((a) => a.id === "searxng")!;
    assert.equal(searxng.folderId, null);
    assert.equal(searxng.isNew, true);
    assert.ok(cyApps.apps.every((a) => a.id === "searxng" || a.displayOrder > searxng.displayOrder), "loose at the start");
    // Reading again places nothing twice.
    const again = await queries.getUserAppsWithConfig(ana.id);
    assert.equal(again.folders.filter((f) => f.bundleId === "private-search").length, 1);
    // Opening it takes the New dot away.
    await queries.recordAppOpen(cy.id, "searxng");
    assert.equal((await queries.getUserAppsWithConfig(cy.id)).apps.find((a) => a.id === "searxng")!.isNew, false);
    // Pin after install: the folder for ana, the app for cy.
    assert.deepEqual((await pinTarget(ana.id, { bundleId: "private-search" }))?.map((p) => p.kind), ["folder"]);
    assert.deepEqual(await pinTarget(cy.id, { bundleId: "private-search" }), [{ kind: "app", id: "searxng" }]);
    assert.equal(await pinTarget(cy.id, { appId: "search" }), null, "not an app cy may use");
  });

  await t.test("apps from before the update stay where they are; a re-registration places nothing", async () => {
    await registerApp({ id: "app0", name: "App 0 renamed", containerUrl: "http://app0" });
    const data = await queries.getUserAppsWithConfig(ben.id);
    assert.equal(data.apps.find((a) => a.id === "app0")!.isNew, false);
  });

  await t.test("removing an app takes its pins, its opens and a folder it leaves empty (with that folder's pin)", async () => {
    const before = await queries.getUserAppsWithConfig(ana.id);
    const folder = before.folders.find((f) => f.bundleId === "private-search")!;
    assert.ok(before.pins.some((p) => p.kind === "folder" && p.id === folder.folderId));
    await setPins(ana, [...before.pins, { kind: "app", id: "searxng" }]);
    await unregisterApp("searxng");
    let pins = await sql`SELECT kind, item_id FROM user_drawer_pins WHERE item_id = 'searxng'`;
    assert.equal(pins.length, 0);
    assert.equal((await sql`SELECT count(*)::int AS n FROM user_app_opens WHERE app_id = 'searxng'`)[0].n, 0);
    assert.equal((await queries.getUserAppsWithConfig(ana.id)).folders.some((f) => f.folderId === folder.folderId), true, "search is still in it");
    await unregisterApp("search");
    assert.equal((await sql`SELECT count(*)::int AS n FROM user_launcher_folders WHERE bundle_id = 'private-search'`)[0].n, 0);
    pins = await sql`SELECT kind, item_id FROM user_drawer_pins WHERE kind = 'folder'`;
    assert.equal(pins.length, 0);
  });

  await t.test("an app removed keeping its data comes back pinned where it was, and in its folder", async () => {
    await setPins(ben, [{ kind: "app", id: "app2" }]);
    // app2 alone in a folder of ben's
    const before = await queries.getUserAppsWithConfig(ben.id);
    await queries.updateLauncherLayout(ben.id, [{ id: "f-kept", name: "Kept", order: 0 }],
      before.apps.map((app, order) => ({ id: app.id, folderId: app.id === "app2" ? "f-kept" : null, order })));
    await unregisterApp("app2", true);
    assert.deepEqual((await queries.getUserAppsWithConfig(ben.id)).pins, []);
    // Meanwhile ben changes his drawer and arranges All apps: neither knows app2 or its folder.
    await setPins(ben, [{ kind: "app", id: "app4" }]);
    await saveLayoutAsShown(ben);
    // A pin of an app ben does not have is left out, the rest is saved.
    const { checkPins } = await import("../src/lib/apps/pin-input");
    assert.deepEqual(checkPins([{ kind: "app", id: "app2" }, { kind: "app", id: "app4" }], await queries.getUserAppsWithConfig(ben.id)),
      { pins: [{ kind: "app", id: "app4" }] });
    await registerApp({ id: "app2", name: "App 2", containerUrl: "http://app2", newInstall: true });
    const after = await queries.getUserAppsWithConfig(ben.id);
    assert.deepEqual(after.pins, [{ kind: "app", id: "app4" }, { kind: "app", id: "app2" }]);
    assert.equal(after.apps.find((app) => app.id === "app2")?.folderId, "f-kept");
    assert.ok(after.folders.some((folder) => folder.folderId === "f-kept"));
  });

  await t.test("an app whose folder is gone shows loose", async () => {
    await sql`UPDATE user_app_config SET folder_id = 'f-nowhere' WHERE user_id = ${ana.id} AND app_id = 'app6'`;
    assert.equal((await queries.getUserAppsWithConfig(ana.id)).apps.find((app) => app.id === "app6")?.folderId, null);
  });

  await t.test("empty drawers lead with Drive only for the people who have it", async () => {
    const { setDrivePages } = await import("../src/lib/db/queries/drive-pages");
    await setDrivePages({ origin: "https://drive.example.com", subjects: [ana.identityId], keySha256: "a".repeat(64) });
    for (const person of everyone) await setPins(person, []);
    assert.equal((await queries.getUserAppsWithConfig(ana.id)).suggestions[0], "platform-drive");
    for (const person of [ben, cy]) {
      assert.ok(!(await queries.getUserAppsWithConfig(person.id)).suggestions.includes("platform-drive"));
    }
  });

  await t.test("deleting a person deletes their drawer and their opens", async () => {
    await setPins(cy, [{ kind: "app", id: "app1" }]);
    await db.delete(users).where(eq(users.id, cy.id));
    assert.equal((await sql`SELECT count(*)::int AS n FROM user_drawer_pins WHERE user_id = ${cy.id}`)[0].n, 0);
    assert.equal((await sql`SELECT count(*)::int AS n FROM user_app_opens WHERE user_id = ${cy.id}`)[0].n, 0);
  });
});
