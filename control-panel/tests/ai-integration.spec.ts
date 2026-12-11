import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { allowedPointerManagementPath } from '../src/lib/pointer/management-path';
import { allowedPointerAssetPath } from '../src/lib/pointer/ui-assets';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const read = (filename: string) => readFileSync(path.join(root, filename), 'utf8');

test('personal Pointer management paths reject traversal, private lifecycle and inference', () => {
  for (const path of ['/api/providers', '/api/connections/codex/accounts', '/api/groups/fixture', '/api/sources/settings', '/api/admin/settings']) assert.equal(allowedPointerManagementPath(path), true);
  assert.equal(allowedPointerManagementPath('/api/stats/summary?days=30&model=model%2Fexample'), true);
  assert.equal(allowedPointerManagementPath('/api/catalog/detail?slug=example%2Fwith%2Edots'), true);
  for (const path of ['/api/stats/model%2Fexample?days=30', '/api/stats/%2e%2e/auth?model=safe', '/api/stats/../auth?model=%2Fsafe', '/api/auth/login?next=%2Fapi%2Fstats', '/api/stats?model=x#fragment']) assert.equal(allowedPointerManagementPath(path), false);
  for (const path of ['/v1/models', '/api/platform/v1/installations', '/api/auth/login', '//evil.test/api/providers', '/api/providers/../platform', '/api/providers/%2e%2e/keys', '/api/providersx']) assert.equal(allowedPointerManagementPath(path), false);
});

test('public assets cannot read engine or account files', () => {
  for (const path of ['manifest.json', 'entry-0123456789abcdef.js', 'fonts/0123456789abcdef-plex-sans.woff2']) assert.equal(allowedPointerAssetPath(path), true);
  for (const path of ['../server.env', '/api/connections', 'manifest.json?token=secret', 'fonts/%2e%2e/account.json']) assert.equal(allowedPointerAssetPath(path), false);
});

test('bundled AI SVG brands have a clean-checkout TypeScript module contract', () => {
  const declaration = read('src/types/svg.d.ts');
  assert.match(declaration, /declare module '\*\.svg'/);
  assert.match(declaration, /src: string/);
  assert.match(declaration, /width: number/);
  assert.match(declaration, /height: number/);
});

test('same-origin AI adapter authenticates users server-side and rejects route or CSRF expansion', () => {
  const route = read('src/app/api/ai/[...path]/route.ts');
  const pointer = read('src/lib/pointer/client.ts');
  const tokens = read('src/lib/identity/tokens.ts');
  assert.match(route, /getSession/);
  assert.match(route, /verifyCSRFToken/);
  assert.match(route, /allowedPointerManagementPath/);
  assert.match(route, /pointerManagementFetch/);
  assert.match(route, /upstream\.body/);
  assert.doesNotMatch(route, /upstream\.arrayBuffer/);
  assert.doesNotMatch(route, /request\.headers\.get\(['"]authorization/);
  assert.match(pointer, /authorization: `Bearer \$\{assertion\}`/);
  assert.match(read('src/lib/pointer/management-path.ts'), /new URL\(path, 'http:\/\/pointer\.internal'\)\.pathname/);
  assert.match(pointer, /AI settings require a YouEye user account/);
  assert.match(tokens, /pointer_owner_scope: 'actor'/);
  assert.match(tokens, /sub: user\.id/);
  assert.match(tokens, /setExpirationTime\('2m'\)/);
  assert.match(tokens, /setJti\(randomUUID\(\)\)/);
});

test('Pointer is a managed core service with isolated listeners, database, secrets, update migration, and backup', () => {
  const lifecycle = read('src/lib/pointer/lifecycle.ts');
  const runtime = read('src/lib/pointer/runtime.ts');
  const lxdDeployer = read('src/lib/infrastructure/lxd-deployer.ts');
  const definitions = read('src/lib/apps/definitions.ts');
  const backup = read('src/lib/backup/core-backup.ts');
  const postgres = read('src/lib/backup/postgres.ts');
  const staticIps = read('src/lib/incus/static-ips.ts');
  const security = read('src/lib/infrastructure/security-posture.ts');
  const appNetwork = read('src/lib/incus/app-network.ts');
  const spineStaticIps = read('../spine/internal/incus/static_ips.go');
  // Its own OCI container from its release's image; the configuration is a file on the host, read-only inside.
  assert.match(runtime, /export const POINTER_CONTAINER = 'youeye-pointer'/);
  assert.match(runtime, /POINTER_IMAGE_ASSET = 'image\.tar'/);
  assert.match(runtime, /POINTER_ETC = '\/var\/lib\/youeye\/pointer\/etc'/);
  assert.match(runtime, /container: POINTER_ETC_MOUNT, readOnly: true/);
  assert.match(lifecycle, /const POINTER_DATABASE = 'pointer'/);
  assert.match(runtime, /MANAGEMENT_PORT: '4001'/);
  assert.match(runtime, /INFERENCE_PORT: '4002'/);
  assert.match(runtime, /PLATFORM_SIGNING_ALGORITHMS: 'RS256'/);
  assert.match(runtime, /POINTER_MIGRATE_ON_START: 'pointer'/);
  assert.match(runtime, /MANAGED_SERVICE_PRINCIPAL_NAME: 'YouEye managed applications'/);
  assert.match(lifecycle, /identity\.externalUrl\}\/oauth\/jwks/);
  assert.doesNotMatch(lifecycle, /application\/o\/jwks/);
  assert.match(lifecycle, /writePointerFile\(POINTER_ENV_FILE, [\s\S]*0o600\)/);
  assert.match(lifecycle, /\$\{POINTER_APP_DIR\}\/bun/);
  // Nothing of Pointer is made by the system-container deployer any more.
  assert.doesNotMatch(lxdDeployer, /youeye-pointer|\/opt\/pointer/);
  assert.match(definitions, /containers: \[\{ name: 'youeye-pointer', canControl: true \}\]/);
  assert.match(postgres, /'pointer'/);
  assert.match(backup, /'youeye-pointer'/);
  assert.match(backup, /`\$\{YOUEYE_DATA_DIR\}\/pointer\/`/);
  assert.match(staticIps, /'youeye-pointer': 17/);
  assert.match(staticIps, /raw\.dnsmasq/);
  assert.match(security, /Block UI from reaching Pointer directly/);
  assert.match(appNetwork, /block direct Pointer access/);
  assert.match(spineStaticIps, /"youeye-pointer":\s+17/);
});

test('the apex exposes inference only while management remains private and aggregate admin health stays separate', () => {
  const caddy = read('src/lib/caddy/client.ts');
  const admin = read('src/app/api/ai-system/route.ts');
  const adminPage = read('src/app/settings/(shell)/system/ai/page.tsx');
  assert.match(caddy, /path: \['\/v1', '\/v1\/\*', '\/v1beta', '\/v1beta\/\*'\]/);
  const routeSection = caddy.slice(caddy.indexOf('function configurePointerInferenceRoutes'), caddy.indexOf('function canonicalConfig'));
  assert.doesNotMatch(routeSection, /\/api\/|4001/);
  assert.match(admin, /requireAdmin/);
  assert.match(admin, /body\.status === 'ready'/);
  assert.match(admin, /database:/);
  assert.match(admin, /backup: 'included_in_core_backup'/);
  assert.doesNotMatch(admin, /provider-accounts|\/api\/keys|\/api\/groups|\/api\/instances/);
  assert.match(adminPage, /session\?\.isAdmin/);
});
