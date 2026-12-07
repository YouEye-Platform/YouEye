import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const css = readFileSync(path.join(root, 'src/app/globals.css'), 'utf8');
const rule = (selector: string) => {
  const found = css.match(new RegExp(`${selector.replace(/[.>]/g, (c) => `\\${c}`)}\\s*\\{([^}]*)\\}`));
  assert.ok(found, `${selector} is styled`);
  return Object.fromEntries(found[1].split(';').map((d) => d.split(':').map((s) => s.trim())).filter(([k]) => k));
};
const px = (value: string) => Number(/^(\d+)px$/.exec(value)?.[1] ?? NaN);

// Overflowing text in a scroll box is clipped at its padding edge, so padding alone let a long command (Windows'
// netsh line) run under the copy button. The scroll box must end where the button begins.
test('setup command blocks scroll before the copy button instead of under it', () => {
  const pre = rule('.first-run-code pre');
  const button = rule('.first-run-code > button');
  assert.equal(pre['overflow-x'], 'auto');
  assert.ok(px(pre['margin-right']) >= px(button.right) + px(button.width), 'the scroll box stops before the button');
});
