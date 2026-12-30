/**
 * Which UI /api/ routes a request reaches without a session, and what checks it then.
 *
 * App containers reach the UI directly on port 3000. Before 0.6.21 the proxy (then middleware) let any /api/ request through
 * that carried bare `X-YouEye-App` + `X-YouEye-User`, or any `X-UI-Bridge-Token`, whatever its value: the routes
 * that only rely on the proxy's session check were open to them. Now:
 * - public: the proxy lets every request through; the route decides (most check a session themselves);
 * - app: an app's service headers reach it, and the route checks the app's credential (resolveServiceAuth,
 *   validateAppToken);
 * - notify: an app's own message: the route checks its notification token and that it came straight from an app network
 *   (receiveNotice); an app's service credential opens nothing there;
 * - bridge: the Control Panel's bridge header reaches it, and the route checks the token (verifyBridgeToken,
 *   authorizeCredentialBridge);
 * - agent: youeye-api's agent bridge header reaches it, and the route checks youeye-api's key (verifyAgentBridgeToken);
 * - identity: a POST with a bearer reaches it, and the route checks YouEye ID's signature (verifyTimelineRequest);
 * - session: only a signed-in browser.
 * A new route has to be added here with its check.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const root = new URL("..", import.meta.url).pathname;

const ROUTES = [
  ["/api/agent-bridge/[...path]", "agent"],
  ["/api/agent-timeline/[action]", "identity"],
  ["/api/apps/v1/credential-probe", "public+app"],
  ["/api/apps/v1/inter-app-ticket", "public+app"],
  ["/api/apps/v1/internet", "public+app"],
  ["/api/apps/v1/notify/[...path]", "public+notify"],
  ["/api/apps/v1/platform", "public+app"],
  ["/api/apps/v1/proxy/[targetAppId]/[...path]", "public+app"],
  ["/api/auth/callback", "public"],
  ["/api/auth/logout", "public"],
  ["/api/auth/sso", "public"],
  ["/api/health", "public"],
  ["/api/settings/accounts", "session"],
  ["/api/ui-bridge/admission", "bridge"],
  ["/api/ui-bridge/admission/renew", "bridge"],
  ["/api/ui-bridge/app-connections", "bridge"],
  ["/api/ui-bridge/app-credentials/[appId]/ready", "bridge"],
  ["/api/ui-bridge/app-credentials/[appId]/restore-fence", "bridge"],
  ["/api/ui-bridge/app-credentials/[appId]", "bridge"],
  ["/api/ui-bridge/app-launch-permissions", "bridge"],
  ["/api/ui-bridge/app-notify", "bridge"],
  ["/api/ui-bridge/app-notify/[appId]", "bridge"],
  ["/api/ui-bridge/app-notify/[appId]/messages", "bridge"],
  ["/api/ui-bridge/branding/icon", "bridge"],
  ["/api/ui-bridge/branding", "bridge"],
  ["/api/ui-bridge/branding/upload", "bridge"],
  ["/api/ui-bridge/core-component", "bridge"],
  ["/api/ui-bridge/drive", "bridge"],
  ["/api/ui-bridge/language", "bridge"],
  ["/api/ui-bridge/notifications/withdraw", "bridge"],
  ["/api/ui-bridge/settings/[...path]", "bridge"],
  ["/api/ui-bridge/timezone", "bridge"],
  ["/api/ui-bridge/user-avatar", "bridge"],
  ["/api/ui-bridge/user-language", "bridge"],
  ["/api/ui-bridge/user-profile", "bridge"],
  ["/api/ui-bridge/wordart-presets", "bridge"],
  ["/api/v1/admin/apps/[appId]/branding", "session"],
  ["/api/v1/admin/apps/[appId]/wordart/presets", "session"],
  ["/api/v1/admin/gateway/stats", "session"],
  ["/api/v1/apps/[appId]/launch-requirements", "app"],
  ["/api/v1/apps/[appId]/link-handlers", "session"],
  ["/api/v1/apps/[appId]/manifest", "bridge"],
  ["/api/v1/apps/[appId]/opened", "session"],
  ["/api/v1/apps/[appId]/rate-limit-status", "session"],
  ["/api/v1/apps/[appId]", "session"],
  ["/api/v1/drive", "session"],
  ["/api/v1/apps/[appId]/status", "bridge"],
  ["/api/v1/apps/[appId]/unregister", "bridge"],
  ["/api/v1/apps/[appId]/user-settings", "app"],
  ["/api/v1/apps/icons", "bridge"],
  ["/api/v1/apps/install-queue", "bridge"],
  ["/api/v1/apps/drawer/[appId]", "session"],
  ["/api/v1/apps/drawer/prefs", "session"],
  ["/api/v1/apps/drawer", "session"],
  ["/api/v1/apps/drawer/pins", "session"],
  ["/api/v1/apps/launcher/layout", "session"],
  ["/api/v1/apps/register", "bridge"],
  ["/api/v1/apps/request", "session"],
  ["/api/v1/apps/sso-entry-url", "bridge"],
  ["/api/v1/apps/surfaces", "app"],
  ["/api/v1/apps/webhooks/register", "session"],
  ["/api/v1/apps/webhooks/trigger", "session"],
  ["/api/v1/branding/icon", "public"],
  ["/api/v1/branding", "public"],
  ["/api/v1/branding/upload", "public"],
  ["/api/v1/header/config", "public+app"],
  ["/api/v1/home/phone", "session"],
  ["/api/v1/home/weather", "session"],
  ["/api/v1/me/walkthrough-done", "session"],
  ["/api/v1/me/walkthrough-seen", "session"],
  ["/api/v1/my-connections", "public+app"],
  ["/api/v1/notifications/[id]", "public"],
  ["/api/v1/notifications/clear", "public"],
  ["/api/v1/notifications/read", "public"],
  ["/api/v1/notifications", "public+app+bridge"],
  ["/api/v1/onboarding", "public"],
  ["/api/v1/permissions/app/[appId]", "session"],
  ["/api/v1/permissions/check", "app"],
  ["/api/v1/permissions/list", "session"],
  ["/api/v1/permissions/request", "app"],
  ["/api/v1/pin/change", "session"],
  ["/api/v1/pin/create", "session"],
  ["/api/v1/pin/session", "session"],
  ["/api/v1/pin/status", "session"],
  ["/api/v1/pin/verify", "session"],
  ["/api/v1/settings/background", "session"],
  ["/api/v1/settings/notifications", "session"],
  ["/api/v1/themes/[id]", "session"],
  ["/api/v1/themes/active", "app"],
  ["/api/v1/themes/presets", "session"],
  ["/api/v1/themes", "session"],
  ["/api/v1/timeline/[collection]", "session"],
  ["/api/v1/timeline/collection", "app"],
  ["/api/v1/timeline/entry/[id]", "session"],
  ["/api/v1/timeline", "app"],
  ["/api/v1/user-assets/upload", "session"],
  ["/api/v1/user/apps/[appId]/branding", "session"],
  ["/api/v1/user/apps/[appId]/wordart/presets", "session"],
  ["/api/v1/user/avatar/[id]", "public"],
  ["/api/v1/user/avatar", "public"],
  ["/api/v1/user/language", "session"],
  ["/api/v1/user/profile", "session"],
  ["/api/v1/user", "session"],
  ["/api/v1/user/wordart/presets", "session"],
  ["/api/v1/user/wordart", "session"],
  ["/api/v1/users", "bridge"],
  ["/api/v1/widgets", "public"],
];

function loadProxy() {
  const source = fs.readFileSync(path.join(root, "src/proxy.ts"), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  runInNewContext(code, {
    exports, process: { env: {} }, URL, TextEncoder,
    require(id) {
      if (id === "jose") return { jwtVerify: async () => { throw Error("No session"); } };
      if (id === "next/server") return { NextResponse: {
        next: () => ({ next: true }),
        json: (body, options) => ({ body, status: options.status, cookies: { delete() {} } }),
        redirect: (url) => ({ redirect: url.href, cookies: { delete() {} } }),
      } };
      throw Error(`Unexpected proxy dependency ${id}`);
    },
  });
  return exports.proxy;
}
const proxy = loadProxy();

function routeFiles(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) return routeFiles(child);
    return entry.name === "route.ts" ? [child] : [];
  });
}

/** A concrete path for a route pattern: `[appId]` → one segment, `[...path]` → two. */
const samplePath = (route) => route.replace(/\[\.\.\.[^\]]+\]/g, "a/b").replace(/\[[^\]]+\]/g, "sample");

async function reach(route, headers = {}, method = "GET") {
  const url = new URL(samplePath(route), "http://10.23.221.20:3000");
  const result = await proxy({ nextUrl: url, url: url.href, method, headers: new Headers(headers), cookies: { get: () => undefined } });
  if (result.next) return "through";
  assert.equal(result.status, 401, `${route}: the proxy answers 401 or lets it through`);
  return "401";
}

const APP_HEADERS = { "x-youeye-app": "notes", "x-youeye-user": "00000000-0000-4000-8000-000000000001" };
const BRIDGE_HEADERS = { "x-ui-bridge-token": "x" };
const AGENT_HEADERS = { "x-agent-bridge-token": "x" };
const IDENTITY_HEADERS = { authorization: "Bearer x" };

test("every UI /api/ route is listed with its check", () => {
  const tree = routeFiles("src/app/api").map((file) => "/" + path.dirname(file).replace(/^src\/app\//, "")).sort();
  assert.deepEqual([...ROUTES.map(([route]) => route)].sort(), tree, "the table and src/app/api differ");
});

test("each app or bridge route checks that credential itself", () => {
  for (const [route, kind] of ROUTES) {
    const source = fs.readFileSync(path.join(root, "src/app", route, "route.ts"), "utf8");
    const kinds = kind.split("+");
    assert.equal(/resolveServiceAuth|validateAppToken/.test(source), kinds.includes("app"), `${route}: app credential check`);
    assert.equal(/verifyBridgeToken|authorizeCredentialBridge/.test(source), kinds.includes("bridge"), `${route}: bridge token check`);
    assert.equal(/receiveNotice/.test(source), kinds.includes("notify"), `${route}: notification token check`);
    assert.equal(/verifyAgentBridgeToken/.test(source), kinds.includes("agent"), `${route}: agent bridge token check`);
    assert.equal(/verifyTimelineRequest/.test(source), kinds.includes("identity"), `${route}: YouEye ID signature check`);
  }
});

test("app headers and the bridge header open only the routes that check them", async () => {
  for (const [route, kind] of ROUTES) {
    const kinds = kind.split("+");
    const isPublic = kinds.includes("public");
    assert.equal(await reach(route), isPublic ? "through" : "401", `${route}: no credential`);
    assert.equal(await reach(route, APP_HEADERS), isPublic || kinds.includes("app") ? "through" : "401", `${route}: app headers`);
    assert.equal(await reach(route, BRIDGE_HEADERS), isPublic || kinds.includes("bridge") ? "through" : "401", `${route}: bridge header`);
    assert.equal(await reach(route, AGENT_HEADERS), isPublic || kinds.includes("agent") ? "through" : "401", `${route}: agent bridge header`);
    assert.equal(await reach(route, IDENTITY_HEADERS, "POST"), isPublic || kinds.includes("identity") ? "through" : "401", `${route}: a bearer`);
    if (kinds.includes("identity")) assert.equal(await reach(route, IDENTITY_HEADERS), "401", `${route}: a bearer on a GET`);
  }
  // Before 0.6.21 these reached their handlers with made-up headers.
  for (const route of ["/api/v1/user/profile", "/api/v1/pin/status", "/api/settings/accounts", "/api/v1/themes", "/api/v1/apps/notes"]) {
    assert.equal(await reach(route, APP_HEADERS), "401", route);
    assert.equal(await reach(route, BRIDGE_HEADERS), "401", route);
    assert.equal(await reach(route, { ...APP_HEADERS, ...BRIDGE_HEADERS }), "401", route);
  }
  // One header of the pair is not an app request.
  assert.equal(await reach("/api/v1/timeline", { "x-youeye-app": "notes" }), "401");
});
