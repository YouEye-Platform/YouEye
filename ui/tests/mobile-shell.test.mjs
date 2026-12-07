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
  assert.match(bar, /<AppDrawer embedded layout="sheet"/);
  assert.match(button, /<BottomSheet /);
  assert.match(button, /<NotificationBell embedded inSheet/);
  assert.match(css, /display-mode: standalone/);
});
