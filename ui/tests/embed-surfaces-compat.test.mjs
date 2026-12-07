import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

// Apps from before the phone bar still embed /embed/drawer and /embed/launcher (the overlay, and
// ?surface=sheet inside their own account sheet); the redesign keeps both answering the same way.
// Run: node --test tests/embed-surfaces-compat.test.mjs
const root = process.env.UI_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

test('/embed/drawer keeps the overlay with its "All apps" button, and ?surface=sheet the app list in the sheet', () => {
  const page = read('src/app/embed/drawer/page.tsx');
  assert.match(page, /surface === "sheet"/);
  assert.match(page, /<AppDrawer embedded layout="sheet" isAdmin=\{isAdmin\} \/>/);
  assert.match(page, /<EmbedOverlayShell[\s\S]*<AppDrawer embedded isAdmin=\{isAdmin\} onOpenLauncher=\{postOpenLauncher\} \/>/);
});

test('/embed/launcher answers ?surface=sheet and the overlay as before', () => {
  const page = read('src/app/embed/launcher/page.tsx');
  assert.match(page, /surface === "sheet"[\s\S]*<Launcher embedded \/>/);
  assert.match(page, /<EmbedOverlayShell[\s\S]*<Launcher embedded onClose=\{postOverlayClose\} \/>/);
});

test('the drawer popover keeps the saved drawer preferences and folders; only the phone sheet sets its own grid', () => {
  const drawer = read('src/components/layout/app-drawer.tsx');
  assert.match(drawer, /const cols = sheet \? 4 : prefs\.columns;/);
  assert.match(drawer, /const iconPx = sheet \? 52 : 40 \* prefs\.iconScale;/);
  assert.match(drawer, /onOpenLauncher && !sheet/);
  assert.match(drawer, /layout = "popover"/);
});
