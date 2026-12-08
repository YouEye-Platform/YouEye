import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const repoRoot = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');

function read(path) {
  return readFileSync(join(repoRoot, path), 'utf8');
}

test('scoped app-token proxy routes deny unapproved app-token fallthrough', () => {
  const caddy = read('src/lib/caddy/client.ts');
  const manager = read('src/lib/bridges/manager.ts');
  const caddyCa = read('src/lib/market/caddy-ca.ts');
  const schema = read('src/lib/market/app-format/schema.ts');
  const repairRoute = read('src/app/api/setup/control-routes/route.ts');

  assert.match(caddy, /SCOPED_APP_GRANT_DENY_ROUTE_ID = 'app-grant-token-deny'/);
  assert.match(caddy, /header:\s*\{\s*'X-Youeye-App-Token': \['\*'\]/);
  assert.match(caddy, /handler: 'static_response'/);
  // The caller's app token is the grant's match key only; Caddy deletes it, and every service-auth header the caller
  // could make up, before the target app. The :443 header strip leaves the app token alone, so the grants
  // can run behind it (leadingRouteRank: strip, ping, grants, deny).
  assert.match(caddy, /SCOPED_APP_GRANT_DELETED_HEADERS = \['X-Youeye-App-Token', \.\.\.STRIPPED_REQUEST_HEADERS\]/);
  assert.match(caddy, /headers: \{ request: \{ delete: \[\.\.\.SCOPED_APP_GRANT_DELETED_HEADERS\] \} \}/);
  assert.match(caddy, /status_code: 403/);
  assert.match(caddy, /terminal: true/);
  assert.match(caddy, /server\.routes = upsertScopedAppGrantDenyRoute\(server\.routes\)/);
  assert.match(caddy, /export async function ensureScopedAppGrantDenyRoute/);
  assert.match(caddy, /methods\?: string\[\]/);
  assert.match(caddy, /method: route\.methods\?\.length \? route\.methods : \['GET'\]/);

  assert.doesNotMatch(caddy.slice(caddy.indexOf('const stripRoute: CaddyRoute'), caddy.indexOf('routes.unshift(stripRoute)')), /X-Youeye-App-Token/);
  assert.match(caddy, /return withLeadingRoutesFirst\(\[\.\.\.filtered, denyRoute\]\);/);
  const grantInsertIndex = caddy.indexOf('server.routes.unshift(grantRoute)');
  const denyInsertIndex = caddy.indexOf('server.routes = upsertScopedAppGrantDenyRoute(server.routes)');
  const setConfigIndex = caddy.indexOf('await setConfig(cfg);', denyInsertIndex);
  assert.ok(grantInsertIndex > -1);
  assert.ok(denyInsertIndex > grantInsertIndex);
  assert.ok(setConfigIndex > denyInsertIndex);

  assert.match(repairRoute, /ensureScopedAppGrantDenyRoute/);
  assert.match(repairRoute, /app-grant-token-deny/);

  assert.match(manager, /injectCaddyRootCA/);
  assert.match(manager, /async function getProxyScopeSpec/);
  // Scoped grants come from the installed app's frozen copy, never the live catalog.
  assert.match(manager, /readInstalledAppManifest\(from\)/);
  assert.doesNotMatch(manager, /fetchManifest/);
  assert.match(manager, /w\.appId === to && w\.proxy\?\.paths\?\.length/);
  assert.doesNotMatch(manager, /caddyGrant/);
  assert.match(manager, /accessMode: scopedGrant \? 'proxy' : 'network'/);
  assert.match(manager, /allowedMethods: b\.allowedMethods/);
  assert.match(manager, /allowedMethods: scopedGrant\?\.methods/);
  // The consumer restarts exactly (its connection NIC in place) through the shared restart helper, which repairs its route.
  assert.match(manager, /restartContainer\(containerName, \{ timeoutSec: 30, clean: true, reason: 'connection restart' \}\)/);
  const addGrantIndex = manager.indexOf('await addScopedAppGrantRoute');
  const injectCaIndex = manager.indexOf('await injectCaddyRootCA(fromContainer)');
  const restartIndex = manager.indexOf('await restartInstanceExact(fromContainer)', injectCaIndex);
  assert.ok(addGrantIndex > -1);
  assert.ok(injectCaIndex > addGrantIndex);
  assert.ok(restartIndex > injectCaIndex);

  assert.match(caddyCa, /CONTAINER_TRUST_BUNDLE = '\/etc\/youeye\/trust\/ca-bundle\.crt'/);
  assert.match(caddyCa, /NODE_EXTRA_CA_CERTS=\$\{CONTAINER_TRUST_BUNDLE\}/);
  assert.match(caddyCa, /SSL_CERT_FILE=\$\{CONTAINER_TRUST_BUNDLE\}/);
  assert.match(caddyCa, /REQUESTS_CA_BUNDLE=\$\{CONTAINER_TRUST_BUNDLE\}/);
  assert.match(caddyCa, /youeye-caddy-ca\.conf/);

  // Connection proxy scopes: paths + methods (GET unless declared), compiled per connection.
  assert.match(schema, /const Methods = z\.array\(z\.enum\(\['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'\]\)\)\.min\(1\)/);
  assert.match(schema, /proxy: xobject\(\{ paths: /);
});

test('bridge JSON stores use atomic temp-file rename writes', () => {
  const helper = read('src/lib/bridges/atomic-json-store.ts');
  const bridgeStore = read('src/lib/bridges/store.ts');
  const internetStore = read('src/lib/bridges/internet-store.ts');
  const suggestionsStore = read('src/lib/bridges/suggestions.ts');

  assert.match(helper, /const tmpPath = `\$\{filePath\}\.tmp-\$\{process\.pid\}-\$\{randomUUID\(\)\}`/);
  assert.match(helper, /await open\(tmpPath, 'wx', 0o600\)/);
  assert.match(helper, /await handle\.sync\(\)/);
  assert.match(helper, /await rename\(tmpPath, filePath\)/);
  assert.match(helper, /await directoryHandle\.sync\(\)/);
  assert.match(helper, /await rm\(tmpPath, \{ force: true \}\)/);

  assert.match(bridgeStore, /writeJsonAtomically\(BRIDGES_FILE, bridges\)/);
  assert.match(internetStore, /writeJsonAtomically\(STORE_FILE, grants\)/);
  assert.match(suggestionsStore, /writeJsonAtomically\(STORE_FILE, suggestions\)/);
});
