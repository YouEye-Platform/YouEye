import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const root = process.env.UI_ROOT || join(import.meta.dirname, '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

test('Market and Settings are regular drawer choices and always present in the all-app launcher', () => {
  const queries = read('src/lib/db/queries/apps.ts');
  const json = read('src/lib/apps/drawer-json.ts');
  const model = read('src/components/layout/all-apps/model.ts');
  assert.match(queries, /platform-market/);
  assert.match(queries, /platform-settings/);
  // In the drawer only when pinned, like any app; always in All apps.
  assert.match(json, /visible: app\.pinned/);
  assert.match(json, /launcher_visible/);
  const drawer = read('src/components/layout/app-drawer.tsx');
  const launcher = read('src/components/layout/launcher.tsx');
  const drawerParts = read('src/components/layout/drawer/parts.tsx');
  assert.match(drawer, /href="\/market"/);
  assert.match(drawer, /href=\{isAdmin \? "\/settings\/apps" : "\/settings"\}/);
  assert.match(drawerParts, /t\("pinApp", \{ name: app\.name \}\)/);
  assert.match(model, /Boolean\(apps\[keyId\(key\)\]\?\.url\)/);
  assert.doesNotMatch(launcher, /filter\(\(a\) => a\.launcher_visible\)/);
  assert.doesNotMatch(launcher, /Remove \$\{app\.name\} from launcher|Add to launcher|setLauncherPlacement/);
});

test('All apps drags through the motion package and saves the whole layout atomically', () => {
  const api = read('src/components/layout/all-apps/api.ts');
  const tile = read('src/components/layout/all-apps/tile.tsx');
  const drag = read('src/components/layout/all-apps/use-tile-drag.ts');
  const route = read('src/app/api/v1/apps/launcher/layout/route.ts');
  const queries = read('src/lib/db/queries/apps.ts');
  assert.match(api, /\/api\/v1\/apps\/launcher\/layout/);
  assert.match(tile, /touch-action:pan-y/);
  assert.match(drag, /createPointerDrag/);
  assert.match(drag, /@youeye\/motion/);
  assert.match(route, /currentIds\.size !== appIds\.size/);
  assert.match(queries, /db\.transaction/);
});
