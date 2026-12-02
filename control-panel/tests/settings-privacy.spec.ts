import { englishInterfaceSource } from "./helpers/localized-source.mjs";
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

// Source-regression checks for the Settings Privacy page.
// Run: CONTROL_PANEL_ROOT="$PWD" pnpm exec node --import tsx --test tests/settings-privacy.spec.ts
const repoRoot = process.env.CONTROL_PANEL_ROOT || join(import.meta.dirname, '..');
const read = (p: string) => englishInterfaceSource(readFileSync(join(repoRoot, p), 'utf8'));
const has = (p: string) => existsSync(join(repoRoot, p));

test('Privacy page is a personal page (renders for non-admins; only PAM/CLI redirect)', () => {
  const p = read('src/app/settings/(shell)/privacy/page.tsx');
  assert.match(p, /<PrivacyClient \/>/);
  assert.match(p, /authMethod === "pam"/);
  // not gated to admins only (unlike People/System/Network/General)
  assert.doesNotMatch(p, /if \(!session\?\.isAdmin\) redirect/);
});

test('Timeline: collection and the lock sit together in one group', () => {
  const c = read('src/components/settings-shell/privacy-client.tsx');
  assert.match(c, /<TimelineCollection \/>\s*<TimelineLock \/>/);
  assert.match(c, /uiSettingsApi\("timeline\/collection"\)/);
  assert.match(c, /Timeline lock/);
});

test('Timeline lock wired to real PIN endpoints, presented honestly (no fake off-toggle)', () => {
  const c = read('src/components/settings-shell/privacy-client.tsx');
  assert.match(c, /uiSettingsApi\("pin\/status"\)/);
  assert.match(c, /uiSettingsApi\("pin\/create"\)/);
  assert.match(c, /uiSettingsApi\("pin\/change"\)/);
  assert.match(c, /uiSettingsApi\("pin\/session"\)/);
  // There is no remove endpoint: once set, the lock can be changed or locked now, and the page says so.
  assert.match(c, /Removing the lock isn’t available yet/);
});

test('Privacy is personal only: no dead export row, no server statistics (they are on General)', () => {
  const c = read('src/components/settings-shell/privacy-client.tsx');
  assert.doesNotMatch(c, /Coming soon/);
  assert.doesNotMatch(c, /Export my data/);
  assert.doesNotMatch(c, /telemetry/);
  assert.doesNotMatch(c, /isAdmin/);
  assert.match(read('src/components/settings-shell/general-client.tsx'), /\/settings\/api\/settings\/diagnostics/);
});

test('local usage statistics are gone: no tracker, no telemetry routes, no per-request POST', () => {
  for (const p of ['src/lib/telemetry/tracker.ts', 'src/lib/telemetry/counter.ts', 'src/app/api/telemetry/record/route.ts',
    'src/app/api/telemetry/export/route.ts', 'src/app/api/telemetry/settings/route.ts', 'src/app/settings/api/telemetry/export/route.ts',
    '../ui/src/lib/telemetry/tracker.ts', '../ui/src/components/telemetry/telemetry-provider.tsx',
    '../ui/src/app/api/v1/telemetry/record/route.ts', '../ui/src/app/api/v1/telemetry/export/route.ts']) {
    assert.ok(!has(p), p);
  }
  assert.doesNotMatch(read('src/proxy.ts'), /telemetry/);
  assert.doesNotMatch(read('../ui/src/middleware.ts'), /telemetry/);
  assert.doesNotMatch(read('../ui/src/components/layout/app-drawer.tsx'), /sendBeacon|telemetry/);
  // Their files go on the first start of a release without them.
  assert.match(read('src/instrumentation.ts'), /fs\.rm\("\/opt\/youeye-control-data\/telemetry\.json", \{ force: true \}\)/);
  assert.match(read('../ui/src/instrumentation.ts'), /fs\.rm\("\/opt\/youeye-ui-data\/telemetry\.json", \{ force: true \}\)/);
});

test('No raw inputs or radix deps on the Privacy surface', () => {
  const c = read('src/components/settings-shell/privacy-client.tsx');
  assert.doesNotMatch(c, /<input/);
  assert.doesNotMatch(c, /from ["']@radix-ui/);
});
