import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const root = process.env.UI_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');

function read(path) {
  return readFileSync(join(root, path), 'utf8');
}

test('navbar exposes the phone bar: the Apps sheet and the one YouEye button with its sheet', () => {
  const navbar = read('src/components/layout/navbar.tsx');
  const bar = read('src/components/layout/mobile-tab-bar.tsx');
  const button = read('src/components/layout/youeye-button.tsx');
  const css = read('src/app/globals.css');

  assert.match(navbar, /<MobileTabBar /);
  assert.match(bar, /<YouEyeButton/);
  assert.match(bar, /<AppDrawer\s+embedded\s+layout="sheet"/);
  // All apps is the All apps page, not the drawer (which holds only pins).
  assert.match(bar, /<PlatformOverlayFrame\s+kind="launcher"/);
  assert.match(bar, /onOpenLauncher=\{openAllApps\}/);
  assert.match(button, /<BottomSheet /);
  assert.match(button, /<NotificationBell embedded inSheet/);
  assert.match(button, /<AccountSheet/);
  assert.match(css, /display-mode: standalone/);
});
