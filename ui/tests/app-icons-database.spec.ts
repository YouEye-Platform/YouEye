// Run against an isolated PostgreSQL database whose name starts with app_icons_ and ends with _test:
//   APP_ICONS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/app_icons_test node --import tsx --test tests/app-icons-database.spec.ts
// The Control Panel sends the installed apps' icons (POST /api/v1/apps/icons): who may, what is written, and what an
// older database keeps through the update.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";

const databaseUrl = process.env.APP_ICONS_TEST_DATABASE_URL;
const root = path.join(import.meta.dirname, "..");
const TOKEN = "bridge-token-of-the-test";
const picture = (text: string, type = "svg+xml") => `data:image/${type};base64,${Buffer.from(text).toString("base64")}`;

test("the installed apps' icons on a real database", { skip: !databaseUrl }, async (t) => {
  if (!databaseUrl || !/^app_icons_[a-z0-9_]*test$/.test(new URL(databaseUrl).pathname.slice(1))) {
    throw new Error("The icons database test needs an isolated database (app_icons_…_test)");
  }
  process.env.DATABASE_URL = databaseUrl;
  // The bridge token is a file of the box: the test's own.
  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, "readFileSync", ((file: string, ...rest: unknown[]) => file === "/etc/youeye/ui-bridge-token"
    ? TOKEN : (readFileSync as (...args: unknown[]) => unknown)(file, ...rest)) as typeof readFileSync);
  (await import("node:module")).syncBuiltinESMExports();
  const { db, ensureSchema } = await import("../src/db");
  t.after(() => db.$client.end());
  const sql = db.$client;
  const { registerApp } = await import("../src/lib/db/queries/app-management");
  const { POST } = await import("../src/app/api/v1/apps/icons/route");
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await ensureSchema();

  const stored = async () => Object.fromEntries((await sql`SELECT id, icon, icon_dark, updated_at FROM apps ORDER BY id`)
    .map((row) => [row.id, { icon: row.icon, dark: row.icon_dark, at: new Date(row.updated_at).getTime() }]));
  const post = async (body: unknown, token: string | null = TOKEN) => {
    const response = await POST(new Request("http://box.example.test/api/v1/apps/icons", {
      method: "POST", headers: { "Content-Type": "application/json", ...(token ? { "X-UI-Bridge-Token": token } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() as { changed?: string[] } };
  };

  await registerApp({ id: "vault", name: "Vault", containerUrl: "http://vault", icon: picture("<svg/>") });
  await registerApp({ id: "notes", name: "Notes", containerUrl: "http://notes", icon: "notebook" });

  await t.test("an app's picture starts on the light tile in dark mode until its market says otherwise; a symbol needs none", async () => {
    const now = await stored();
    assert.deepEqual([now.vault.dark, now.notes.dark], ["tile", null]);
  });

  await t.test("registering an app again without an icon keeps what the dashboard knew of the dark one", async () => {
    await registerApp({ id: "vault", name: "Vault", containerUrl: "http://vault" });
    const { vault } = await stored();
    assert.deepEqual([vault.icon, vault.dark], [picture("<svg/>"), "tile"]);
  });

  await t.test("only the Control Panel may send icons", async () => {
    const before = await stored();
    const apps = [{ id: "vault", icon_dark: null }];
    assert.equal((await post({ apps }, null)).status, 401);
    assert.equal((await post({ apps }, "another-token")).status, 401);
    assert.deepEqual(await stored(), before);
  });

  await t.test("only what changed is written; an unknown app and a bad entry are passed over", async () => {
    const before = await stored();
    const apps = [
      { id: "vault", icon: picture("<svg id='new'/>"), icon_dark: picture("dark", "png") },
      { id: "notes", icon_dark: null },
      { id: "nobody", icon: picture("<svg/>") },
      { id: "notes", icon: "https://example.org/icon.png" },
      { id: "notes", icon_dark: "javascript:alert(1)" },
      { id: "../notes", icon_dark: "tile" },
      { id: "notes", icon: `data:image/png;base64,${"A".repeat(1024 * 1024)}` },
      null, "notes",
    ];
    const answer = await post({ apps });
    assert.deepEqual([answer.status, answer.body.changed], [200, ["vault"]]);
    const now = await stored();
    assert.deepEqual([now.vault.icon, now.vault.dark], [picture("<svg id='new'/>"), picture("dark", "png")]);
    assert.deepEqual(now.notes, before.notes);
    assert.deepEqual((await post({ apps })).body.changed, [], "the same icons again write nothing");
    assert.deepEqual(await stored(), now);
  });

  await t.test("null means the icon as it is; a key left out keeps what is stored", async () => {
    assert.deepEqual((await post({ apps: [{ id: "vault", icon_dark: null }, { id: "notes", icon: picture("<svg/>"), icon_dark: "tile" }] })).body.changed, ["vault", "notes"]);
    assert.deepEqual((await post({ apps: [{ id: "notes", icon: picture("<svg/>") }] })).body.changed, []);
    const now = await stored();
    assert.deepEqual([now.vault.icon, now.vault.dark], [picture("<svg id='new'/>"), null]);
    assert.deepEqual([now.notes.icon, now.notes.dark], [picture("<svg/>"), "tile"]);
  });

  await t.test("anything but a list is refused", async () => {
    assert.equal((await post("no json")).status, 400);
    assert.equal((await post({ apps: "vault" })).status, 400);
    assert.equal((await post({ apps: Array.from({ length: 1001 }, () => null) })).status, 400);
  });

  await t.test("a database from before the column starts and keeps its icons, on the light tile in dark mode", async () => {
    await sql`ALTER TABLE apps DROP COLUMN icon_dark`;
    const icons = await sql`SELECT id, icon FROM apps ORDER BY id`;
    // A fresh process starting the dashboard on this database, as after an update.
    execFileSync(process.execPath, ["--import", "tsx", "-e",
      "const { ensureSchema, db } = await import('./src/db/index.ts'); await ensureSchema(); await db.$client.end();"],
    { cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: "pipe" });
    const now = await sql`SELECT id, icon, icon_dark FROM apps ORDER BY id`;
    assert.deepEqual(now.map(({ id, icon }) => ({ id, icon })), icons.map(({ id, icon }) => ({ id, icon })));
    assert.ok(now.every((row) => row.icon_dark === "tile"));
  });
});
