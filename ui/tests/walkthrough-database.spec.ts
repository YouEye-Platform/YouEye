import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { NextRequest, NextResponse } from "next/server";
import ts from "typescript";
import * as sameOrigin from "../../shared/same-origin";

const url = process.env.WALKTHROUGH_TEST_DATABASE_URL;
const root = join(import.meta.dirname, "..");

test("an update exempts existing people once and a welcome belongs to the signed-in person", { skip: !url }, async (t) => {
  if (!url || !/^walkthrough_[a-z0-9_]*test$/.test(new URL(url).pathname.slice(1))) {
    throw Error("Use an isolated walkthrough_…_test database");
  }
  process.env.DATABASE_URL = url;
  const { db, ensureSchema } = await import("../src/db");
  const sql = db.$client;
  t.after(() => sql.end());
  await sql.unsafe("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await ensureSchema();
  await sql`ALTER TABLE users DROP COLUMN walkthrough_seen_at, DROP COLUMN walkthrough_done_at`;
  await sql`INSERT INTO users (username) VALUES ('one'), ('two')`;
  function restart() {
    execFileSync(process.execPath, ["--import", "tsx", "-e",
      "const { ensureSchema, db } = await import('./src/db/index.ts'); await ensureSchema(); await db.$client.end();"],
    { cwd: root, stdio: "pipe" });
  }
  restart();
  const snapshot = async () => JSON.stringify(await sql`SELECT username, walkthrough_seen_at::text AS seen, walkthrough_done_at::text AS done FROM users ORDER BY username`);
  const existing = JSON.parse(await snapshot());
  assert.equal(existing.length, 2);
  assert.ok(existing[0].seen && existing[1].seen);
  assert.ok(existing[0].done && existing[1].done, "nor does the button come to people who were here before");
  const [person] = await sql`INSERT INTO users (username) VALUES ('three') RETURNING id`;
  const before = await snapshot();
  restart();
  assert.equal(await snapshot(), before);
  const queries = await import("../src/lib/db/queries/users");
  assert.equal(await queries.walkthroughSeen(person.id), false);
  let session: { userId: string } | null = null;
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse },
    "@/lib/auth": { getSession: async () => session },
    "@/lib/db/queries/users": queries,
    "../../../../../../../shared/same-origin": sameOrigin,
  };
  function poster(name: string) {
    const route = {} as { POST(request: NextRequest): Promise<Response> };
    const source = readFileSync(join(root, `src/app/api/v1/me/${name}/route.ts`), "utf8");
    runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
      { exports: route, require: (key: string) => dependencies[key] });
    return (origin = "https://example.test") => route.POST(new NextRequest(`https://example.test/api/v1/me/${name}`,
      { method: "POST", headers: { host: "example.test", origin } }));
  }
  const post = poster("walkthrough-seen"), finish = poster("walkthrough-done");
  assert.equal((await post()).status, 401);
  assert.equal((await finish()).status, 401);
  session = { userId: person.id };
  assert.equal((await post("https://app.example.test")).status, 403);
  assert.equal((await finish("https://app.example.test")).status, 403);
  assert.equal(await snapshot(), before);
  assert.deepEqual(await (await post()).json(), { first: true });
  assert.equal(await queries.walkthroughSeen(person.id), true);
  const after = await snapshot();
  assert.deepEqual(await (await post()).json(), { first: false });
  assert.equal(await snapshot(), after);

  // The welcome opening is not the end of the tour: that is a mark of its own, set once, for this person alone.
  const mine = async () => JSON.parse(await snapshot()).find((row: { username: string }) => row.username === "three");
  assert.equal((await mine()).done, null);
  await sql`INSERT INTO users (username) VALUES ('four')`;
  assert.deepEqual(await (await finish()).json(), { done: true });
  const { done } = await mine();
  assert.ok(done);
  await finish();
  assert.equal((await mine()).done, done);
  assert.equal(JSON.parse(await snapshot()).find((row: { username: string }) => row.username === "four").done, null);

  // An update from the release that had the welcome but no button: only who never had the welcome can still get it.
  await sql`ALTER TABLE users DROP COLUMN walkthrough_done_at`;
  restart();
  assert.deepEqual((await sql`SELECT username, walkthrough_done_at IS NULL AS open FROM users ORDER BY username`).map((row) => [row.username, row.open]),
    [["four", true], ["one", false], ["three", false], ["two", false]]);
});
