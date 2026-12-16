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
  // The sheet's own All apps opens in the same sheet (the hosts need nothing for it), with Back to the drawer;
  // the bar's Search opens it with the cursor in its search.
  assert.match(page, /<AppDrawer embedded layout="sheet" isAdmin=\{isAdmin\} onOpenLauncher=\{showAllApps\} focusSearch=\{focusSearch\} \/>/);
  assert.match(page, /<Launcher embedded surface="sheet" onClose=\{\(\) => showDrawer\("drawer-button"\)\} onDrawerSearch=\{\(\) => showDrawer\("drawer-search"\)\} \/>/);
  assert.match(page, /<EmbedOverlayShell[\s\S]*<AppDrawer embedded isAdmin=\{isAdmin\} onOpenLauncher=\{postOpenLauncher\} \/>/);
});

test('/embed/drawer?surface=sheet&focus=search opens the sheet with its search field focused (the phone bar\'s Search)', () => {
  const page = read('src/app/embed/drawer/page.tsx');
  const drawer = read('src/components/layout/app-drawer.tsx');
  assert.match(page, /const focusSearch = params\?\.get\("focus"\) === "search";/);
  // The drawer puts the cursor in its field once it is there.
  assert.match(drawer, /if \(!focusSearch\) return;[\s\S]*searchRef\.current\?\.focus\(/);
  assert.match(drawer, /ref=\{searchRef\}/);
});

test('/embed/drawer?surface=sheet: Escape in the frame closes the host\'s sheet', () => {
  const page = read('src/app/embed/drawer/page.tsx');
  // Not while All apps shows in the sheet: its own Escape goes back to the drawer.
  assert.match(page, /if \(surface !== "sheet" \|\| allApps\) return;[\s\S]*event\.key === "Escape" && !event\.defaultPrevented && !event\.isComposing\) postOverlayClose\(\)/);
});

test('/embed/drawer: Escape closes an open folder, then leaves editing, before it closes the sheet', () => {
  const drawer = read('src/components/layout/app-drawer.tsx');
  // The list's own listener takes the key first (capture) and marks it taken: its search, then an open
  // folder, then editing; in the sheet, nothing else (the page closes the sheet).
  assert.match(drawer, /if \(now\.query\) setQuery\(""\);\s*else if \(now\.folderId\) showFolder\(null\);\s*else if \(now\.editing\) leaveEdit\(\);\s*else if \(embedded && !sheet\) postOverlayClose\(\);\s*else return;[^\n]*\n\s*event\.preventDefault\(\);/);
  assert.match(drawer, /window\.addEventListener\("keydown", onKey, true\)/);
});

test('/embed/launcher answers ?surface=sheet and the overlay as before', () => {
  const page = read('src/app/embed/launcher/page.tsx');
  const launcher = read('src/components/layout/launcher.tsx');
  assert.match(page, /surface === "sheet"[\s\S]*<Launcher embedded \/>/);
  assert.match(page, /<EmbedOverlayShell[\s\S]*<Launcher embedded onClose=\{postOverlayClose\} \/>/);
  // The overlay draws its floating box; the sheet and the page on its own keep filling their place, without a box.
  assert.match(launcher, /const overlay = surface \? surface === "overlay" : Boolean\(onClose\);/);
  assert.match(launcher, /if \(!overlay\) \{\s*return \(\s*<div ref=\{rootRef\} data-all-apps="" className="relative flex h-full w-full flex-col overflow-hidden/);
  // The host still hears youeye:close (after the box's closing movement).
  assert.match(launcher, /finished\(motion, \(\) => \{[\s\S]*onClose\(\);/);
});

test('the drawer popover keeps the saved drawer preferences and folders; only the phone sheet sets its own grid', () => {
  const drawer = read('src/components/layout/app-drawer.tsx');
  assert.match(drawer, /const columns = sheet \? 4 : prefs\.columns;/);
  assert.match(drawer, /const iconSize = sheet \? 58 : Math\.round\(54 \* prefs\.iconScale\);/);
  assert.match(drawer, /\{onOpenLauncher && \(/);
  assert.match(drawer, /layout = "popover"/);
});
