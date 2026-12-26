// Run: node --import tsx --test tests/apps-surfaces-own-looks.spec.ts
// GET /api/v1/apps/surfaces gives each person their own name and icon for an app, and nobody else's, although the
// declarations themselves are cached for everybody.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { NextRequest, NextResponse } from "next/server";

const declarations = Object.freeze([
  Object.freeze({ appId: "weather", appName: "Weather", containerUrl: null, subdomain: "weather", icon: "/w.png", iconDark: null, category: null, surfaces: [{ id: "today", kind: "widget", placement: "dashboard" }, { id: "week", kind: "widget", placement: "dashboard" }] }),
  Object.freeze({ appId: "notes", appName: "Notes", containerUrl: null, subdomain: "notes", icon: null, iconDark: null, category: null, surfaces: [{ id: "recent", kind: "widget", placement: "dashboard" }] }),
]);
const looks: Record<string, Map<string, { customName: string | null; customIconUrl: string | null }>> = {
  "user-a": new Map([["weather", { customName: "Sky", customIconUrl: "/a/sky.png" }]]),
  "user-b": new Map([["notes", { customName: "Lists", customIconUrl: null }]]),
};

function route(caller: { session?: string; service?: string }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const api: Record<string, any> = {};
  const file = path.join(import.meta.dirname, "../src/app/api/v1/apps/surfaces/route.ts");
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse },
    "@/lib/auth": { getSession: async () => caller.session ? { userId: caller.session } : null },
    "@/lib/auth/service": { resolveServiceAuth: async () => caller.service ? { id: caller.service } : null },
    "@/lib/db/queries/app-management": { getAppSurfaceDeclarations: async () => declarations },
    "@/lib/db/queries/apps": { getOwnAppLooks: async (userId: string) => looks[userId] ?? new Map() },
    "@/lib/admission/store": { evaluateUiUserAdmission: async () => ({ allowed: true }) },
    "@/lib/surfaces/app-url": { publicAppUrl: (d: { subdomain: string }, base: string) => `https://${d.subdomain}.${base}`, publicBaseDomain: () => "box.example" },
  };
  runInNewContext(ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports: api,
    require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency: ${id}`);
    },
  });
  return api;
}

async function own(caller: { session?: string; service?: string }) {
  const response = await route(caller).GET(new NextRequest("http://localhost:3000/api/v1/apps/surfaces", { headers: { host: "box.example" } }));
  assert.equal(response.status, 200);
  const { surfaces } = await response.json();
  return surfaces.map((s: Record<string, unknown>) => [s.surface_id, s.app_name, s.custom_name, s.custom_icon_url]);
}

test("each person gets their own names and icons, on every widget of the app", async () => {
  assert.deepEqual(await own({ session: "user-a" }), [["today", "Weather", "Sky", "/a/sky.png"], ["week", "Weather", "Sky", "/a/sky.png"], ["recent", "Notes", null, null]]);
  assert.deepEqual(await own({ session: "user-b" }), [["today", "Weather", null, null], ["week", "Weather", null, null], ["recent", "Notes", "Lists", null]]);
  assert.deepEqual(await own({ session: "user-c" }), [["today", "Weather", null, null], ["week", "Weather", null, null], ["recent", "Notes", null, null]]);
});

test("an app asking for a person isn't told what they call their apps", async () => {
  assert.deepEqual((await own({ service: "user-b" }))[2], ["recent", "Notes", null, null]);
});

test("nobody signed in gets nothing", async () => {
  assert.equal((await route({}).GET(new NextRequest("http://localhost:3000/api/v1/apps/surfaces"))).status, 401);
});
