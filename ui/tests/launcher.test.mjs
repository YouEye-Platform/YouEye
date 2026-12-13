import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

// All apps: the UI-served page (one implementation; the dashboard, the Control Panel and native apps frame it).
// Behaviour is covered by tests/all-apps.browser.mjs; this checks the source keeps its contracts.
// Run: node --test tests/launcher.test.mjs
const root = process.env.UI_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const launcher = () => read('src/components/layout/launcher.tsx');
const allApps = (name) => read(`src/components/layout/all-apps/${name}`);

test('All apps shows search and one grid of apps and folders, platform apps included, from the arrangement', () => {
  const l = launcher();
  assert.match(l, /useTranslations\("allApps"\)/);
  assert.match(l, /placeholder=\{t\("search"\)\}/);
  assert.match(l, /hits\.map/);
  assert.match(l, /gridKeys\.map/);
  assert.doesNotMatch(l, /launcher_visible/);
  assert.doesNotMatch(l, /use-grid-drag|useGridDrag/);
  const model = allApps('model.ts');
  assert.match(model, /launcher_order/, 'the order is the launcher order, not the drawer order');
  assert.match(model, /gridEntries\(/);
});

test('data comes from the dashboard API only, never the Control Panel', () => {
  const api = allApps('api.ts');
  assert.match(api, /\/api\/v1\/apps\/drawer/);
  assert.match(api, /\/api\/v1\/apps\/launcher\/layout/);
  assert.match(api, /\/api\/v1\/apps\/drawer\/pins/);
  for (const source of [launcher(), api]) assert.doesNotMatch(source, /CP_|control\.|ui-bridge|10\.87/);
});

test('saves run one after another and a 409 asks for a fresh list', () => {
  const api = allApps('api.ts');
  assert.match(api, /tail = next/);
  assert.match(api, /409 \? "changed"/);
});

test('every movement goes through @youeye/motion', () => {
  const files = [launcher(), allApps('use-tile-drag.ts'), allApps('use-grid-flip.ts'), allApps('folder-panel.tsx'), allApps('menu.tsx'), allApps('message.tsx')];
  for (const source of files) {
    assert.doesNotMatch(source, /\.animate\(|requestAnimationFrame\(\s*function|@keyframes|transition-transform/);
  }
  assert.match(allApps('use-tile-drag.ts'), /createPointerDrag/);
  assert.match(allApps('use-grid-flip.ts'), /from "@youeye\/motion"/);
});

test('opening an app records it and opens it in the top window when framed', () => {
  const l = launcher();
  assert.match(l, /recordAppOpen\(app\.id\)/);
  assert.match(l, /window\.top\.location\.href/);
  assert.match(l, /\/settings\/apps\/\$\{encodeURIComponent\(id\)\}/);
});

test('the host shows and hides it by message; Ctrl+K goes to the drawer search', () => {
  const l = launcher();
  assert.match(l, /"youeye:overlay-visibility"/);
  assert.match(l, /kind !== "launcher"/);
  assert.match(l, /isDrawerSearchShortcut\(event\)/);
  assert.match(l, /\(onDrawerSearch \?\? postOpenDrawerSearch\)\(\)/);
});

test('/embed/launcher serves All apps (UI origin) with theme via ?mode, as an overlay or in a sheet', () => {
  const p = read('src/app/embed/launcher/page.tsx');
  assert.match(p, /<Launcher embedded/);
  assert.match(p, /useSearchParams/);
  assert.match(p, /classList\.add\("dark"\)/);
  assert.match(p, /surface === "sheet"/);
  assert.match(p, /<EmbedOverlayShell panelClassName="absolute inset-0">/);
});
