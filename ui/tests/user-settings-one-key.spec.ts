// A person's settings are written one key at a time: the wallpaper, the language, the theme's mode, the drawer, the
// phone's home, an app's own settings and the notifications each change only their own key (`jsonb_set`, `#-`), so
// two saves at the same moment both hold. Before, each writer read the whole object and wrote it back, and the
// later of two saves undid the other.
//
// The statements: keys and value are bound parameters, never part of the SQL text. Every file under src/: nothing
// writes `settings` into user_settings outside the helpers. With SETTINGS_TEST_DATABASE_URL (an empty PostgreSQL
// database), the statements also run there, twenty at once, and every one holds.
// Run: node --import tsx --test tests/user-settings-one-key.spec.ts
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { DASHBOARD_SETTINGS_KEYS, removeUserSettingStatement, setUserSettingStatements } from "@/lib/db/queries/settings";

const dialect = new PgDialect();
const query = (statement: SQL) => dialect.sqlToQuery(statement);
const USER = "6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f";

test("setting one key: the row if missing, then only that key, with the path and value as parameters", () => {
  const statements = setUserSettingStatements(USER, ["themeMode"], "dark").map(query);
  assert.equal(statements.length, 2);
  assert.match(statements[0].sql, /^INSERT INTO user_settings \(user_id, settings\) VALUES \(\$1, '\{\}'::jsonb\) ON CONFLICT \(user_id\) DO NOTHING$/);
  assert.deepEqual(statements[0].params, [USER]);
  assert.match(statements[1].sql, /SET settings = jsonb_set\(COALESCE\(settings, '\{\}'::jsonb\), ARRAY\[\$1\]::text\[\], \$2::jsonb, true\), updated_at = NOW\(\)/);
  assert.match(statements[1].sql, /WHERE user_id = \$3$/);
  assert.deepEqual(statements[1].params, ["themeMode", JSON.stringify("dark"), USER]);
});

test("a deeper key makes each missing parent object first", () => {
  const statements = setUserSettingStatements(USER, ["notifications", "off"], ["notes", "wiki"]).map(query);
  assert.equal(statements.length, 3);
  assert.match(statements[1].sql, /jsonb_set\(COALESCE\(settings, '\{\}'::jsonb\), ARRAY\[\$1\]::text\[\], '\{\}'::jsonb, true\)/);
  assert.match(statements[1].sql, /jsonb_typeof\(COALESCE\(settings, '\{\}'::jsonb\) #> ARRAY\[\$3\]::text\[\]\) IS DISTINCT FROM 'object'/);
  assert.deepEqual(statements[1].params, ["notifications", USER, "notifications"]);
  assert.match(statements[2].sql, /ARRAY\[\$1, \$2\]::text\[\], \$3::jsonb, true\)/);
  assert.deepEqual(statements[2].params, ["notifications", "off", JSON.stringify(["notes", "wiki"]), USER]);
});

test("removing one key is #- on that path, nothing else", () => {
  const statement = query(removeUserSettingStatement(USER, ["phoneHome"]));
  assert.match(statement.sql, /^UPDATE user_settings SET settings = COALESCE\(settings, '\{\}'::jsonb\) #- ARRAY\[\$1\]::text\[\], updated_at = NOW\(\)\s+WHERE user_id = \$2$/);
  assert.deepEqual(statement.params, ["phoneHome", USER]);
});

test("a key or a value that looks like SQL stays a parameter", () => {
  const key = "x'], '{}'); DROP TABLE users; --";
  const value = { note: "'); DELETE FROM user_settings; --" };
  for (const statement of [...setUserSettingStatements(USER, ["notes", key], value), removeUserSettingStatement(USER, [key])].map(query)) {
    assert.doesNotMatch(statement.sql, /DROP|DELETE/);
  }
});

test("a path is one to eight plain keys; a value is never undefined", () => {
  assert.throws(() => setUserSettingStatements(USER, [] as unknown as ["x"], 1));
  assert.throws(() => setUserSettingStatements(USER, [""], 1));
  assert.throws(() => setUserSettingStatements(USER, ["a", "b", "c", "d", "e", "f", "g", "h", "i"], 1));
  assert.throws(() => setUserSettingStatements(USER, ["a"], undefined));
  assert.throws(() => removeUserSettingStatement(USER, [""]));
});

/** Every file under a folder, as paths from it. */
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : /\.(ts|tsx|mjs|js)$/.test(entry.name) ? [join(dir, entry.name)] : []);
}

test("nothing under src/ writes a person's whole settings object outside the helpers", () => {
  const src = new URL("../src", import.meta.url).pathname;
  const helpers = "lib/db/queries/settings.ts";
  const found: string[] = [];
  for (const file of files(src)) {
    const name = relative(src, file);
    const text = readFileSync(file, "utf8");
    // Drizzle: .set({ settings… }) or .values({ …, settings… }) on userSettings.
    if (/\.(?:set|values)\(\s*\{[^}]*\bsettings\b\s*[:,}]/.test(text) && /\buserSettings\b/.test(text)) found.push(`${name}: drizzle write of settings`);
    // Raw SQL into user_settings (the schema's CREATE TABLE is not a write).
    if (name !== helpers && /\b(?:UPDATE\s+user_settings|INSERT\s+INTO\s+user_settings)\b/i.test(text)) found.push(`${name}: SQL write to user_settings`);
  }
  assert.deepEqual(found, []);
  // And the helpers' own file writes only through them.
  const own = readFileSync(join(src, helpers), "utf8");
  assert.doesNotMatch(own, /\.insert\(userSettings\)|\.update\(userSettings\)/);
});

test("an app's settings sit beside the dashboard's own keys and may not take one of them", () => {
  const route = readFileSync(new URL("../src/app/api/v1/apps/[appId]/user-settings/route.ts", import.meta.url), "utf8");
  assert.match(route, /DASHBOARD_SETTINGS_KEYS\.has\(settingsAppId\)/);
  assert.match(route, /setUserSetting\(user\.userId, \[settingsAppId\], newAppSettings\)/);
  for (const key of ["background", "language", "themeMode", "drawerPrefs", "phoneHome", "notifications", "wordartOverride"]) {
    assert.ok(DASHBOARD_SETTINGS_KEYS.has(key), key);
  }
});

// ── Against PostgreSQL ──
const databaseUrl = process.env.SETTINGS_TEST_DATABASE_URL;

test("in PostgreSQL: twenty saves of different keys at once all hold, and a removal takes only its key", { skip: databaseUrl ? false : "set SETTINGS_TEST_DATABASE_URL to an empty PostgreSQL database" }, async (t) => {
  const { default: postgres } = await import("postgres");
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const client = postgres(databaseUrl!, { max: 20, onnotice: () => {} });
  // The statements go through Drizzle as the dashboard runs them (its driver passes JSON text through as it is).
  const db = drizzle(client);
  t.after(() => client.end());
  await client.unsafe(`DROP TABLE IF EXISTS user_settings`);
  await client.unsafe(`CREATE TABLE user_settings (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL UNIQUE,
    settings JSONB DEFAULT '{}', updated_at TIMESTAMP DEFAULT NOW())`);
  const run = async (statements: SQL[]) => {
    await db.transaction(async (tx) => {
      for (const statement of statements) await tx.execute(statement);
    });
  };
  // A key that was a string before becomes an object when a key under it is set.
  await run(setUserSettingStatements(USER, ["notifications"], "old"));
  const saves: Array<[string[], unknown]> = [
    [["background"], { type: "gradient", settings: { from: "#fff" } }], [["language"], "de"], [["themeMode"], "dark"],
    [["drawerPrefs"], { columns: 6, iconScale: 1.25, maxHeight: 400 }], [["phoneHome"], { pages: [[]] }],
    [["notifications", "off"], ["wiki"]], [["notes"], { sort: "updated" }], [["wiki"], { lang: "en" }], [["wordartOverride"], { text: "Home" }],
    ...Array.from({ length: 11 }, (_, index) => [[`app-${index}`, "deep", "key"], index] as [string[], unknown]),
  ];
  await Promise.all(saves.map(([path, value]) => run(setUserSettingStatements(USER, path as [string, ...string[]], value))));
  const [{ settings }] = await client`SELECT settings FROM user_settings WHERE user_id = ${USER}`;
  for (const [path, value] of saves) {
    let here: unknown = settings;
    for (const key of path) here = (here as Record<string, unknown>)?.[key];
    assert.deepEqual(here, value, path.join("."));
  }
  await run([removeUserSettingStatement(USER, ["phoneHome"]), removeUserSettingStatement(USER, ["app-3", "deep"])]);
  const [{ settings: after }] = await client`SELECT settings FROM user_settings WHERE user_id = ${USER}`;
  assert.equal(after.phoneHome, undefined);
  assert.deepEqual(after["app-3"], {});
  assert.equal(after.language, "de");
  assert.deepEqual(after.drawerPrefs, { columns: 6, iconScale: 1.25, maxHeight: 400 });
  await client.unsafe(`DROP TABLE user_settings`);
});
