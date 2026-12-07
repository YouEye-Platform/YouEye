import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { firstIcon, initials, renameDesign } from '../../packages/branding/creative/icon-options';
import { createStarter } from '../../packages/branding/creative/starter';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

test('the first icon follows the name the owner types instead of the random starter name', () => {
  const starter = firstIcon({ ...createStarter(), name: 'Ember Grove' });
  assert.equal(starter.icon.mode, 'monogram');
  assert.equal(starter.icon.letters, 'EG');

  const renamed = renameDesign(starter, 'Rivera Home');
  assert.equal(renamed.name, 'Rivera Home');
  assert.equal(renamed.icon.letters, 'RH');
  assert.equal(renamed.icon.letters, initials('Rivera Home'));
  // Everything else about the icon stays: shape, colours, size.
  assert.deepEqual({ ...renamed.icon, letters: 'EG' }, starter.icon);
  // Typing on, letter by letter, keeps following.
  assert.equal(renameDesign(renameDesign(starter, 'R'), 'Ri').icon.letters, 'R');
  assert.equal(renameDesign(starter, starter.name), starter);
});

test('letters the owner chose and other pictures stay when the name changes', () => {
  const starter = firstIcon({ ...createStarter(), name: 'Ember Grove' });
  const chosen = { ...starter, icon: { ...starter.icon, letters: 'Zz' } };
  assert.equal(renameDesign(chosen, 'Rivera Home').icon.letters, 'Zz');
  const symbol = { ...starter, icon: { ...starter.icon, mode: 'symbol' as const, symbol: 'house' } };
  assert.deepEqual(renameDesign(symbol, 'Rivera Home').icon, symbol.icon);
  const empty = { ...starter, icon: { ...starter.icon, letters: '' } };
  assert.equal(renameDesign(empty, 'Rivera Home').icon.letters, '');
});

test('setup and the title studio rename through renameDesign', () => {
  const page = read('src/app/setup/page.tsx');
  assert.match(page, /mytitle: renameDesign\(titleDesign, siteName\)/);
  assert.match(page, /design=\{renameDesign\(titleDesign, siteName\)\}/);
  assert.doesNotMatch(page, /\{ \.\.\.titleDesign, name: siteName \}/);
  const shared = read('../packages/branding/creative/shared.tsx');
  assert.doesNotMatch(shared, /onChange\(\{ \.\.\.d, name/);
  assert.equal((shared.match(/renameDesign\(d, /g) || []).length, 2);
  assert.match(read('../packages/branding/creative/TitleBuilder.tsx'), /renameDesign\(d, randomName\(d\.name\)\)/);
});
