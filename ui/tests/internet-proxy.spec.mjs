import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const root = join(import.meta.dirname, "..");

function read(path) {
  return readFileSync(join(root, path), "utf8");
}

test("launch requirements derive internet permissions from manifest proxy scopes", () => {
  const scopes = read("src/lib/internet/scopes.ts");
  const launch = read("src/app/api/v1/apps/[appId]/launch-requirements/route.ts");
  const bridge = read("src/app/api/ui-bridge/app-launch-permissions/route.ts");

  assert.match(scopes, /collectInternetPermissions/);
  assert.match(scopes, /permissionForInternetHost/);
  assert.match(launch, /collectInternetPermissions\(manifest\)/);
  assert.match(bridge, /collectInternetPermissions\(manifest\)/);
});

test("internet proxy validates app token, user permission, scope, and SSRF guards", () => {
  const route = read("src/app/api/apps/v1/internet/route.ts");
  const middleware = read("src/middleware.ts");

  assert.match(middleware, /"\/api\/apps\/v1\/internet"/);
  assert.match(route, /validateAppToken\(request\)/);
  assert.match(route, /resolveServiceAuth\(request\)/);
  assert.match(route, /findInternetScope\(manifest, targetUrl, request\.method\)/);
  assert.match(route, /checkPermission\(serviceUser\.id, sourceAppId, permissionForInternetHost\(scope\.host\)\)/);
  assert.match(route, /const pinned = await resolvePublicTarget\(targetUrl\.hostname\)/);
  assert.match(route, /pinnedProxyRequest\(targetUrl, pinned, /);
  assert.doesNotMatch(route, /\bfetch\(/, "no second DNS lookup: the request connects to the checked address");
  assert.match(route, /resolvePublicTarget\(redirectUrl\.hostname\)/);
  assert.match(route, /Upstream redirect leaves allowed internet scope/);
  assert.doesNotMatch(route, /http:\/\/youeye-ui\.youeye/);
});

test("internet proxy hands apps plain bodies (Next drops content-encoding from route responses)", () => {
  const route = read("src/app/api/apps/v1/internet/route.ts");
  // The app's own Accept-Encoding is never forwarded; the gateway asks for what it decodes.
  assert.match(route, /DROPPED_REQUEST_HEADERS = new Set\(\[[^\]]*"accept-encoding"/);
  assert.match(route, /headers\["accept-encoding"\] = upstreamAcceptEncoding\("range" in headers\)/);
  assert.match(route, /return decodedUpstreamResponse\(\{[\s\S]*?\}, request\.method, request\.signal\)/);
  assert.doesNotMatch(route, /new Response\(upstream\.body/);
});
