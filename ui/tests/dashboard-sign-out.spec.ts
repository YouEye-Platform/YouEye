// Run: node --import tsx --test tests/dashboard-sign-out.spec.ts
// the dashboard's logout checks its origin, and signs out of YouEye ID in one click by sending
// the ID token kept at sign-in as id_token_hint.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { decodeJwt } from "jose";
import { NextRequest, NextResponse } from "next/server";
import * as sameOrigin from "../../shared/same-origin";
import * as oauthTransaction from "../../shared/oauth-transaction";
import * as logLevels from "../src/lib/log-levels";
import * as secureCookie from "../src/lib/auth/secure-cookie";

const root = path.join(import.meta.dirname, "..");
const ID_TOKEN_COOKIE = "ye-ui-id-token";
const ID_TOKEN_COOKIE_PATH = "/api/auth/logout";

function load(file: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a module's exports, loaded without its types
  const api: Record<string, any> = {};
  const code = ts.transpileModule(readFileSync(path.join(root, file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(code, {
    exports: api, URL, URLSearchParams, AbortSignal, Buffer, console: { log() {}, error() {} }, process, ...globals,
    require(id: string) {
      if (Object.hasOwn(dependencies, id)) return dependencies[id];
      throw Error(`Unexpected dependency/effect: ${id}`);
    },
  });
  return api;
}

/** An unsigned JWT-shaped token: the logout route only reads its `sid` (YouEye ID verifies it). */
const token = (claims: Record<string, unknown>) =>
  `${Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

function logoutRoute(effects: string[], session: { username: string; identitySessionId: string } | null, lines: string[] = []) {
  return load("src/app/api/auth/logout/route.ts", {
    "next/server": { NextResponse },
    jose: { decodeJwt },
    "@/lib/auth": {
      getSession: async () => { effects.push("session"); return session; },
      clearSessionCookies: async () => { effects.push("clear"); },
      ID_TOKEN_COOKIE, ID_TOKEN_COOKIE_PATH,
    },
    "@/lib/auth/oauth": { getOAuthConfig: () => ({ identityUrl: "https://id.example.test", clientId: "youeye-ui" }) },
    "@/lib/auth/secure-cookie": secureCookie,
    "../../../../../../shared/same-origin": sameOrigin,
    "@/lib/log-levels": logLevels,
  }, { console: { log: (line: string) => lines.push(line), error() {} } });
}

/** The Set-Cookie header that clears the kept token, as the browser gets it (a parsed maxAge of 0 is not written). */
const clearedHeader = (response: Response) => response.headers.getSetCookie().find((line) => line.startsWith(`${ID_TOKEN_COOKIE}=`)) ?? "";

const ui = { host: "example.test", "x-forwarded-proto": "https" };
const post = (headers: Record<string, string>) =>
  new NextRequest("http://10.23.221.15:3000/api/auth/logout", { method: "POST", headers });
const live = { username: "sam", identitySessionId: "sid-1" };

test("a cross-site logout POST answers 403 and keeps the session", async () => {
  process.env.UI_EXTERNAL_URL = "https://example.test";
  for (const headers of [
    { ...ui, origin: "https://evil.test" },
    { ...ui, origin: "https://notes.example.test" },
    { ...ui, origin: "http://example.test" },
    { ...ui, "sec-fetch-site": "cross-site" },
    { ...ui, "sec-fetch-site": "same-site" },
  ]) {
    const effects: string[] = [];
    const response = await logoutRoute(effects, live).POST(post({ ...headers, cookie: `${ID_TOKEN_COOKIE}=${token({ sid: "sid-1" })}` }));
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.deepEqual(effects, [], "nothing read, nothing cleared");
    assert.equal(response.headers.get("set-cookie"), null);
  }
});

test("a same-origin logout clears the session and sends the kept ID token as id_token_hint, once", async () => {
  process.env.UI_EXTERNAL_URL = "https://example.test";
  const idToken = token({ sid: "sid-1", sub: "u1" });
  const effects: string[] = [];
  const lines: string[] = [];
  const response = await logoutRoute(effects, live, lines).POST(post({ ...ui, origin: "https://example.test", cookie: `${ID_TOKEN_COOKIE}=${idToken}` }));
  assert.equal(response.status, 200);
  assert.deepEqual(effects, ["session", "clear"]);
  // The journal line names the person without their username.
  assert.deepEqual(lines, [`User ${logLevels.who("sam")} logged out`]);
  assert.doesNotMatch(lines[0], /sam/);
  const url = new URL((await response.json()).logoutUrl);
  assert.equal(url.origin + url.pathname, "https://id.example.test/application/o/youeye-ui/end-session/");
  assert.equal(url.searchParams.get("id_token_hint"), idToken);
  assert.equal(url.searchParams.get("post_logout_redirect_uri"), "https://example.test/");
  // The kept token goes with this one sign-out: cleared on the path it was set on.
  assert.match(clearedHeader(response), /^ye-ui-id-token=; Path=\/api\/auth\/logout; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=lax$/i);

  // fetch() without Origin from the page itself (Sec-Fetch-Site same-origin), and curl: allowed too.
  for (const headers of [{ ...ui, "sec-fetch-site": "same-origin" }, ui]) {
    const ok = await logoutRoute([], live).POST(post(headers));
    assert.equal(ok.status, 200);
  }
});

test("no hint without a kept token, for another session, from a broken cookie or with no live session", async () => {
  process.env.UI_EXTERNAL_URL = "https://example.test";
  const cases: [string | null, typeof live | null][] = [
    [null, live], // a session from before the update: YouEye ID asks once
    [token({ sid: "sid-old" }), live], // a token of an earlier YouEye ID session: it would be refused
    ["not-a-jwt", live],
    [token({ sid: "sid-1" }), null], // the session is gone already: nothing to prove
  ];
  for (const [cookie, session] of cases) {
    const response = await logoutRoute([], session).POST(post({ ...ui, origin: "https://example.test", ...(cookie ? { cookie: `${ID_TOKEN_COOKIE}=${cookie}` } : {}) }));
    assert.equal(response.status, 200);
    const url = new URL((await response.json()).logoutUrl);
    assert.equal(url.searchParams.has("id_token_hint"), false, String(cookie));
    assert.equal(url.searchParams.get("post_logout_redirect_uri"), "https://example.test/");
    if (cookie) assert.match(clearedHeader(response), /Expires=Thu, 01 Jan 1970/);
    else assert.equal(response.headers.get("set-cookie"), null);
  }
});

function callbackRoute(idToken: string) {
  const state = "a".repeat(64);
  const route = load("src/app/api/auth/callback/route.ts", {
    "next/server": { NextResponse },
    "../../../../../../shared/oauth-transaction": oauthTransaction,
    "@/lib/auth": {
      exchangeCodeForToken: async () => ({ access_token: "at", id_token: idToken, token_type: "Bearer" }),
      fetchUserInfo: async () => ({ sub: "u1", preferred_username: "sam", groups: [] }),
      isSSOConfigured: () => true,
      createSession: async () => "session-jwt",
      generateCSRFToken: () => "csrf",
      ID_TOKEN_COOKIE, ID_TOKEN_COOKIE_PATH, ID_TOKEN_COOKIE_MAX_VALUE: 3800,
    },
    "@/lib/db/queries/users": { upsertUser: async () => ({ id: "db-1", isAdmin: false }) },
    "@/lib/auth/id-token": { verifyIdentityToken: async () => ({ payload: { token_use: "id", sid: "sid-1", sub: "u1" } }) },
    "@/lib/auth/secure-cookie": secureCookie,
    "@/lib/log-levels": logLevels,
  }, { fetch: async () => new Response(JSON.stringify({ issuer: "https://id.example.test/application/o/youeye-ui/", jwks_uri: "x" })) });
  const transaction = oauthTransaction.oauthTransactionName("ui", state)!;
  const request = new NextRequest(`https://example.test/api/auth/callback?code=c&state=${state}`, {
    headers: { cookie: `${transaction}=${encodeURIComponent(oauthTransaction.oauthTransactionValue(state, "/"))}` },
  });
  return route.GET(request) as Promise<NextResponse>;
}

test("sign-in keeps the verified ID token in a cookie only the logout route gets", async () => {
  process.env.UI_EXTERNAL_URL = "https://example.test";
  process.env.IDENTITY_URL = "https://id.example.test";
  process.env.IDENTITY_CLIENT_ID = "youeye-ui";
  const idToken = token({ sid: "sid-1", sub: "u1" });
  const response = await callbackRoute(idToken);
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), "https://example.test/");
  const kept = response.cookies.get(ID_TOKEN_COOKIE);
  assert.equal(kept?.value, idToken);
  assert.equal(kept?.path, ID_TOKEN_COOKIE_PATH);
  assert.equal(kept?.httpOnly, true);
  assert.equal(kept?.secure, true);
  assert.equal(kept?.sameSite, "lax");
  assert.equal(response.cookies.get("ye-ui-session")?.value, "session-jwt");

  // A token too big for a cookie is not kept (and none from an earlier sign-in is left behind).
  const big = await callbackRoute(token({ sid: "sid-1", sub: "u1", groups: Array.from({ length: 400 }, (_, i) => `group-${i}`) }));
  assert.match(clearedHeader(big), /^ye-ui-id-token=; Path=\/api\/auth\/logout; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=lax$/i);
  assert.equal(big.cookies.get("ye-ui-session")?.value, "session-jwt");
});
