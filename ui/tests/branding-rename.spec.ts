// Run: node --import tsx --test tests/branding-rename.spec.ts
// The dashboard's own branding save (`PUT /api/v1/branding`) never renames the server on its own: YouEye ID, the apps
// and the CLI read the name from the server's settings, which only the Control Panel writes (its Title Studio save
// renames both). A save that keeps the name is the dashboard's as before.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { NextResponse } from "next/server";
import * as brandingName from "../../shared/branding-name";

const root = path.join(import.meta.dirname, "..");

class BrandingConflictError extends Error {}

function brandingRoute(saved: { site_name: string }) {
  const updates: Record<string, unknown>[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const api: Record<string, any> = {};
  const file = "src/app/api/v1/branding/route.ts";
  const code = ts.transpileModule(readFileSync(path.join(root, file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dependencies: Record<string, unknown> = {
    "next/server": { NextResponse },
    "@/lib/auth": { getSession: async () => ({ isAdmin: true }) },
    "@/lib/db/queries/branding": {
      getBranding: async () => ({ ...saved, site_name_style: null }),
      updateBranding: async (data: Record<string, unknown>) => { updates.push(data); return { ...saved, ...data }; },
      BrandingConflictError,
    },
    "@/lib/icon-renderer": { renderIconPNGs: async () => undefined },
    "../../../../../../shared/branding-name": brandingName,
  };
  runInNewContext(code, {
    exports: api, console: { log() {}, warn() {}, error() {} },
    require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency/effect: ${id}`);
    },
  });
  const put = (body: unknown) => api.PUT({ json: async () => body }) as Promise<Response>;
  return { put, updates };
}

const design = (name: string) => ({ fontFamily: "Inter", mytitle: { name, font: "inter" } });

test("a new name is refused with where to rename the server; nothing is saved", async () => {
  for (const body of [
    { site_name: "Kitchen" },
    { site_name_style: design("Kitchen"), expected_revision: null },
    { site_name: "Kitchen", site_name_style: design("Kitchen"), expected_revision: null },
    { site_name: "DevVM", site_name_style: design("Kitchen"), expected_revision: null },
  ]) {
    const route = brandingRoute({ site_name: "DevVM" });
    const response = await route.put(body);
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.deepEqual(await response.json(), { error: brandingName.RENAME_IN_SETTINGS });
    assert.deepEqual(route.updates, []);
  }
});

test("a save that keeps the name, or sets none, is the dashboard's", async () => {
  for (const body of [
    { accent_color: "#112233" },
    { site_name: "Bob's Box", accent_color: "#112233" },
    { site_name_style: design("Bob's Box"), expected_revision: null },
    { site_name_style: { fontFamily: "Inter" } },
  ]) {
    const route = brandingRoute({ site_name: "Bob's Box" });
    const response = await route.put(body);
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(route.updates.length, 1);
  }
});

test("the name a body sets is its design's, else site_name", () => {
  assert.equal(brandingName.brandingBodyName({ site_name: "A", site_name_style: design("B") }), "B");
  assert.equal(brandingName.brandingBodyName({ site_name: "A", site_name_style: { fontFamily: "Inter" } }), "A");
  assert.equal(brandingName.brandingBodyName({ site_name_style: { mytitle: { name: 7 } } }), undefined);
  assert.equal(brandingName.brandingBodyName({ accent_color: "#fff" }), undefined);
});
