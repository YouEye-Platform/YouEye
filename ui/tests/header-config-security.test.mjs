import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

// Header-config app-list security fix.
// Run: node --test tests/header-config-security.test.mjs
const root = process.env.UI_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('header/config omits the installed-app list for native-app (service) calls', () => {
  const r = read('src/app/api/v1/header/config/route.ts');
  // service calls (X-YouEye-App) get NO apps/pins; the UI's own header keeps them
  assert.match(r, /isServiceCall \? \{\} : \{ apps, pins: appsData\.pins \}/);
  assert.match(r, /app-list security fix/);
  // the service-call flag is derived from the app header
  assert.match(r, /const isServiceCall = !!request\.headers\.get\("x-youeye-app"\)/);
});

test('ui settings bridge exposes the UI base URL for CP iframe hosts', () => {
  const r = read('src/app/api/ui-bridge/settings/[...path]/route.ts');

  assert.match(r, /function getUiBaseUrl\(request: NextRequest\)/);
  assert.match(r, /ui_base_url: uiBaseUrl/);
});

test('ui settings bridge returns absolute avatar URLs to cross-origin native apps', () => {
  const r = read('src/app/api/ui-bridge/settings/[...path]/route.ts');

  assert.match(r, /function normalizeAvatarUrl/);
  assert.match(r, /image: normalizeAvatarUrl\(user\.image, uiBaseUrl\)/);
  assert.match(r, /avatar_url: avatarUrl/);
});

// Drive's own server (lib/drive-pages.ts; the key checks are in drive-pages.spec.ts).
test("header config and the unread count answer Drive's server only through its key, without the app list", () => {
  const config = read("src/app/api/v1/header/config/route.ts");
  assert.match(config, /const driveCall = claimsDrive\(request\.headers\);/);
  assert.match(config, /const session = driveCall \? null : await getSession/);
  assert.match(config, /if \(!user\) return NextResponse\.json\(\{ error: "Drive's key and a person who may use Drive required" \}, \{ status: 403 \}\)/);
  assert.match(config, /driveCall \? \{ apps: \[\], pins: \[\] \} : getUserAppsWithConfig\(userId\)/);
  // A native app's token never reaches Drive's branch: it is Drive's only when X-YouEye-App says drive.
  assert.match(config, /isServiceCall \? \{\} : \{ apps, pins: appsData\.pins \}/);
  const notifications = read("src/app/api/v1/notifications/route.ts");
  assert.match(notifications, /if \(claimsDrive\(request\.headers\)\) \{[\s\S]*?return NextResponse\.json\(\{ unread_count: unread \}/);
  assert.match(notifications, /status: 403/);
  const bridge = read("src/app/api/ui-bridge/drive/route.ts");
  assert.match(bridge, /if \(!verifyBridgeToken\(request\)\) return NextResponse\.json\(\{ error: "Unauthorized" \}, \{ status: 401 \}\)/);
});
