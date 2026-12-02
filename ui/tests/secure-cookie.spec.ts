// Run: node --import tsx --test tests/secure-cookie.spec.ts
// The dashboard's cookies get Secure per request, as the Control Panel's do: on the box's name always,
// on an address (IP, youeye.local, localhost) by the scheme Caddy reports. Spine's fixed SECURE_COOKIES=false is gone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { NextRequest, NextResponse } from "next/server";
import * as oauthTransaction from "../../shared/oauth-transaction";
import * as logLevels from "../src/lib/log-levels";
import * as secureCookie from "../src/lib/auth/secure-cookie";

const root = path.join(import.meta.dirname, "..");
const { secureCookieFor, isAddressHost } = secureCookie;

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

const request = (url: string, headers: Record<string, string> = {}) => ({ url, headers: new Headers(headers) });

test("a named host always gets Secure; an address follows the scheme Caddy reports", () => {
  for (const host of ["example.test", "box.example", "dash.box.example:443", "youeye.local.example.test", "myyouye.local"]) {
    assert.equal(isAddressHost(host), false, host);
    assert.equal(secureCookieFor(request("http://10.0.0.5:3000/", { host, "x-forwarded-proto": "http" })), true, host);
    assert.equal(secureCookieFor(request(`https://${host}/`, { host })), true, host);
  }
  for (const host of ["192.0.2.50", "192.0.2.50:80", "youeye.local", "YouEye-2.local", "localhost:3000", "[::1]:3000", "[fd00::5]"]) {
    assert.equal(isAddressHost(host), true, host);
    assert.equal(secureCookieFor(request("https://10.0.0.5:3000/", { host, "x-forwarded-proto": "http" })), false, host);
    assert.equal(secureCookieFor(request("http://10.0.0.5:3000/", { host, "x-forwarded-proto": "https" })), true, host);
    assert.equal(secureCookieFor(request(`http://${host}/`, { host })), false, `${host} without Caddy`);
    assert.equal(secureCookieFor(request(`https://${host}/`, { host })), true, `${host} without Caddy`);
  }
  assert.equal(secureCookieFor(request("http://10.0.0.5:3000/", {})), true, "no Host: Secure");
  assert.equal(secureCookieFor({ headers: new Headers({ host: "youeye.local" }) }), true, "an address with no scheme known: Secure");
});

test("the environment's SECURE_COOKIES no longer turns Secure off", () => {
  const previous = process.env.SECURE_COOKIES;
  process.env.SECURE_COOKIES = "false";
  try {
    assert.equal(secureCookieFor(request("https://example.test/", { host: "example.test", "x-forwarded-proto": "https" })), true);
  } finally {
    if (previous === undefined) delete process.env.SECURE_COOKIES;
    else process.env.SECURE_COOKIES = previous;
  }
  for (const file of ["src/lib/auth/session.ts", "src/lib/crypto/pin-session.ts", "src/app/api/auth/sso/route.ts",
    "src/app/api/auth/callback/route.ts", "src/app/api/auth/logout/route.ts"]) {
    const source = readFileSync(path.join(root, file), "utf8");
    assert.ok(!source.includes("SECURE_COOKIES"), file);
    assert.match(source, /secureCookieFor(CurrentRequest)?\(/, file);
  }
  const spine = readFileSync(path.join(root, "../spine/internal/api/server.go"), "utf8");
  assert.ok(!spine.includes("SECURE_COOKIES=false"), "Spine no longer writes it for the dashboard");
});

function callback(url: string, headers: Record<string, string>) {
  const state = "b".repeat(64);
  const route = load("src/app/api/auth/callback/route.ts", {
    "next/server": { NextResponse },
    "../../../../../../shared/oauth-transaction": oauthTransaction,
    "@/lib/auth": {
      exchangeCodeForToken: async () => ({ access_token: "at", id_token: "id.token.sig", token_type: "Bearer" }),
      fetchUserInfo: async () => ({ sub: "u1", preferred_username: "tess", groups: [] }),
      isSSOConfigured: () => true,
      createSession: async () => "session-jwt",
      generateCSRFToken: () => "csrf",
      ID_TOKEN_COOKIE: "ye-ui-id-token", ID_TOKEN_COOKIE_PATH: "/api/auth/logout", ID_TOKEN_COOKIE_MAX_VALUE: 3800,
    },
    "@/lib/db/queries/users": { upsertUser: async () => ({ id: "db-1", isAdmin: false }) },
    "@/lib/auth/id-token": { verifyIdentityToken: async () => ({ payload: { token_use: "id", sid: "sid-1", sub: "u1" } }) },
    "@/lib/auth/secure-cookie": secureCookie,
    "@/lib/log-levels": logLevels,
  }, { fetch: async () => new Response(JSON.stringify({ issuer: "https://id.example.test/application/o/youeye-ui/", jwks_uri: "x" })) });
  const transaction = oauthTransaction.oauthTransactionName("ui", state)!;
  return route.GET(new NextRequest(`${url}/api/auth/callback?code=c&state=${state}`, {
    headers: { ...headers, cookie: `${transaction}=${encodeURIComponent(oauthTransaction.oauthTransactionValue(state, "/"))}` },
  })) as Promise<NextResponse>;
}

test("sign-in sets the session, CSRF and ID token cookies Secure on the box's name", async () => {
  process.env.UI_EXTERNAL_URL = "https://example.test";
  process.env.IDENTITY_URL = "https://id.example.test";
  process.env.IDENTITY_CLIENT_ID = "youeye-ui";
  // Caddy hands the request to the dashboard over plain http on its container address.
  const named = await callback("http://10.23.221.15:3000", { host: "example.test", "x-forwarded-proto": "https" });
  for (const name of ["ye-ui-session", "ye-ui-csrf", "ye-ui-id-token"]) {
    assert.equal(named.cookies.get(name)?.secure, true, name);
  }
  const address = await callback("http://10.23.221.15:3000", { host: "192.0.2.50", "x-forwarded-proto": "http" });
  for (const name of ["ye-ui-session", "ye-ui-csrf", "ye-ui-id-token"]) {
    assert.equal(address.cookies.get(name)?.secure, false, `${name} on http://<ip>`);
  }
});

test("the sign-in attempt cookie follows the same rule", async () => {
  const route = load("src/app/api/auth/sso/route.ts", {
    "next/server": { NextResponse },
    "../../../../../../shared/oauth-transaction": oauthTransaction,
    "@/lib/auth": {
      isSSOConfigured: () => true,
      generateOAuthState: () => "c".repeat(64),
      buildAuthorizeUrl: () => "https://id.example.test/application/o/authorize/",
    },
    "@/lib/auth/secure-cookie": secureCookie,
  });
  process.env.UI_EXTERNAL_URL = "https://example.test";
  const attempt = (response: NextResponse) => response.cookies.getAll().find((cookie) => cookie.name.startsWith("ye-oauth") || cookie.value.length > 0);
  const named: NextResponse = await route.GET(new NextRequest("http://10.23.221.15:3000/api/auth/sso", { headers: { host: "example.test", "x-forwarded-proto": "https" } }));
  assert.equal(attempt(named)?.secure, true);
  const address: NextResponse = await route.GET(new NextRequest("http://10.23.221.15:3000/api/auth/sso", { headers: { host: "youeye.local", "x-forwarded-proto": "http" } }));
  assert.equal(attempt(address)?.secure, false);
});
