// Run: node --import tsx --test tests/app-opened-route.spec.ts
// POST /api/v1/apps/<id>/opened: the dashboard's own pages count an open (sendBeacon); another origin, a signed-out
// browser, an unknown app or an app the person may not use change nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { NextRequest, NextResponse } from "next/server";
import * as sameOrigin from "../../shared/same-origin";

const root = path.join(import.meta.dirname, "..");

function load(file: string, dependencies: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const api: Record<string, any> = {};
  const code = ts.transpileModule(readFileSync(path.join(root, file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(code, {
    exports: api, URL, console: { log() {}, error() {} }, process,
    require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency: ${id}`);
    },
  });
  return api;
}

function openedRoute(state: { session: { userId: string; identityId: string } | null; registered: string[]; admitted: string[]; counts: Map<string, number> }) {
  return load("src/app/api/v1/apps/[appId]/opened/route.ts", {
    "next/server": { NextResponse },
    "@/lib/auth": { getSession: async () => state.session },
    "@/db": {
      ensureSchema: async () => {},
      db: {
        select: () => ({ from: () => ({ where: (appId: string) => ({ limit: async () => state.registered.includes(appId) ? [{ id: appId, enabled: true }] : [] }) }) }),
      },
    },
    "@/db/schema": { apps: { id: "id", enabled: "enabled" } },
    "drizzle-orm": { eq: (_column: unknown, value: string) => value },
    "@/lib/admission/store": { evaluateLocalAdmission: (appId: string) => ({ allowed: state.admitted.includes(appId) }) },
    "@/lib/db/queries/apps": {
      isPlatformApp: (appId: string) => appId.startsWith("platform-"),
      recordAppOpen: async (userId: string, appId: string) => {
        const key = `${userId}:${appId}`;
        state.counts.set(key, (state.counts.get(key) ?? 0) + 1);
        return state.counts.get(key);
      },
    },
    "../../../../../../../../shared/same-origin": sameOrigin,
  });
}

const post = (appId: string, headers: Record<string, string>) => ({
  request: new NextRequest(`http://youeye-ui:3000/api/v1/apps/${appId}/opened`, { method: "POST", headers }),
  context: { params: Promise.resolve({ appId }) },
});
const own = { host: "example.test", "x-forwarded-proto": "https", origin: "https://example.test" };

test("counts an open from the dashboard's own origin, one at a time", async () => {
  const state = { session: { userId: "u1", identityId: "i1" }, registered: ["notes"], admitted: ["notes"], counts: new Map() };
  const route = openedRoute(state);
  for (const expected of [1, 2]) {
    const { request, context } = post("notes", own);
    const response = await route.POST(request, context);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, count: expected });
  }
  const { request, context } = post("platform-market", own);
  assert.equal((await route.POST(request, context)).status, 200, "Market and Settings count too");
});

test("another origin gets 403, a signed-out browser 401, an unknown app 404, an app not for this person 403", async () => {
  const state: Parameters<typeof openedRoute>[0] = { session: { userId: "u1", identityId: "i1" }, registered: ["notes", "wiki"], admitted: ["notes"], counts: new Map() };
  const route = openedRoute(state);
  for (const headers of <Record<string, string>[]>[
    { ...own, origin: "https://evil.test" },
    { ...own, origin: "https://notes.example.test" },
    { host: "example.test", "sec-fetch-site": "cross-site" },
  ]) {
    const { request, context } = post("notes", headers);
    assert.equal((await route.POST(request, context)).status, 403, JSON.stringify(headers));
  }
  let call = post("ghost", own);
  assert.equal((await route.POST(call.request, call.context)).status, 404);
  call = post("wiki", own);
  assert.equal((await route.POST(call.request, call.context)).status, 403);
  state.session = null;
  call = post("notes", own);
  assert.equal((await route.POST(call.request, call.context)).status, 401);
  assert.equal(state.counts.size, 0, "nothing counted");
});
