import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const uiRoot = process.env.UI_ROOT || join(import.meta.dirname, '..');

function read(path) {
  return readFileSync(join(uiRoot, path), 'utf8');
}

test('app connection proxy validates app token and enforces approved route scope', () => {
  const route = read('src/app/api/apps/v1/proxy/[targetAppId]/[...path]/route.ts');
  const middleware = read('src/middleware.ts');
  const bridge = read('src/app/api/ui-bridge/app-connections/route.ts');
  const discovery = read('src/app/api/v1/my-connections/route.ts');

  assert.match(route, /validateAppToken\(request\)/);
  assert.match(route, /App token does not match X-YouEye-App/);
  assert.match(route, /allowedByMethod/);
  assert.match(route, /allowedByPath/);
  assert.match(route, /resolveServiceAuth\(request\)/);
  assert.match(route, /Connection proxy requires current user identity/);
  assert.match(route, /checkPermission\(serviceUser\.id, sourceAppId, permission\)/);
  assert.match(route, /Connection to "\$\{targetAppId\}" is not approved or active/);
  assert.match(route, /X-YouEye-App-Token/);
  // The caller's own credential is never forwarded to the target app as Authorization.
  assert.doesNotMatch(route, /headers\.set\("Authorization"/);
  // The token is passed only on the Caddy grant path (which deletes it); direct connections never receive it.
  assert.match(route, /copyRequestHeaders\(request, connection\.transport \? bearer : null\)/);
  assert.match(route, /fetch\(upstreamUrl, init\)/);
  assert.match(middleware, /"\/api\/apps\/v1\/proxy"/);
  assert.match(bridge, /available: available \?\? \[\]/);
  assert.match(discovery, /resolveServiceAuth\(request\)/);
  assert.match(discovery, /checkPermission\(serviceUser\.id, appId, permission\)/);
  assert.match(discovery, /available: grantedCandidates,/);
  assert.match(discovery, /evaluateUiUserAdmission/);
  assert.match(discovery, /active_app_user_required/);
});

test('app connection proxy hands apps plain bodies on the managed-transport path too', () => {
  const route = read('src/app/api/apps/v1/proxy/[targetAppId]/[...path]/route.ts');
  assert.match(route, /headers\.set\("Accept-Encoding", upstreamAcceptEncoding\(headers\.has\("range"\)\)\)/);
  // A managed transport returns raw HTTP bytes: decoded before the app gets them.
  assert.match(route, /if \(connection\.transport\) \{[\s\S]*?return decodedUpstreamResponse\([\s\S]*?\}, request\.method, request\.signal\)/);
  // The fetch() path decodes by itself; the stale content-encoding and content-length are dropped.
  assert.match(route, /DECODED_BODY_HEADERS = new Set\(\["content-encoding", "content-length"\]\)/);
});
