import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

// Drive's icon: every render (its pages' PWA icons, the dashboard's copy) comes from packages/branding/icons/drive.svg.
// Run: node --test tests/drive-icons.test.mjs
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test("Drive's icons are rendered from their SVG", () => {
  assert.doesNotThrow(() => execFileSync(process.execPath, [join(root, 'scripts/render-drive-icons.mjs'), '--check'], { cwd: root, stdio: 'pipe' }));
});
