import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { firstIcon, renameDesign } from '../../packages/branding/creative/icon-options';
import { createStarter, serverNames } from '../../packages/branding/creative/starter';
import { defaultDesign, fitDesign } from '../../packages/branding/lib/design';
import { setupStartingTitle } from '../src/lib/setup/starter-title';

const root = process.env.CONTROL_PANEL_ROOT || process.cwd();

/** A seeded random, so each starter below is a different draw that stays the same from run to run. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
}
/** What setup's `starterDesign()` makes, with a chosen random. */
const starterFrom = (seed: number) => () => firstIcon(createStarter(seeded(seed)));
const fresh = { saved: null, configName: 'YouEye', starterApplied: false };

test('a fresh box opens on a random curated name and look, not "YouEye"', () => {
  const looks = new Set<string>();
  const names = new Set<string>();
  for (let seed = 1; seed <= 12; seed++) {
    const start = setupStartingTitle(fresh, starterFrom(seed));
    assert.ok(start.design, `seed ${seed}: a starter design`);
    assert.equal(start.siteName, start.design.name);
    assert.notEqual(start.siteName, 'YouEye');
    assert.ok(serverNames.includes(start.siteName!), `${start.siteName} is one of the curated names`);
    // Its first icon is made from the name: initials on a tile.
    assert.equal(start.design.icon.mode, 'monogram');
    assert.ok(start.design.icon.letters);
    names.add(start.siteName!);
    looks.add(JSON.stringify([start.design.font, start.design.effect, start.design.shape, start.design.light.ink]));
  }
  assert.ok(names.size > 1, 'the name is random');
  assert.ok(looks.size > 1, 'the look is random');
  // An empty config name (nothing stored yet) starts the same way.
  assert.ok(setupStartingTitle({ ...fresh, configName: '' }, starterFrom(3)).design);
  assert.ok(setupStartingTitle({ ...fresh, configName: undefined }, starterFrom(3)).design);
});

test('a name typed before a retry is kept: the starter is drawn once per page', () => {
  let draws = 0;
  const starter = () => { draws++; return starterFrom(5)(); };
  const first = setupStartingTitle(fresh, starter);
  assert.equal(draws, 1);
  // The owner types a name; the page checks the setup state again (Retry, or a language change).
  const typed = renameDesign(first.design!, 'Rivera Home');
  const again = setupStartingTitle({ ...fresh, starterApplied: true }, starter);
  assert.deepEqual(again, {}, 'nothing to change: the typed name and its design stay');
  assert.equal(draws, 1);
  assert.equal(typed.name, 'Rivera Home');
});

test('a design saved earlier or restored from a backup is kept, on the first check and on a retry', () => {
  const saved = fitDesign({ ...structuredClone(defaultDesign), name: 'Maple House' });
  let draws = 0;
  const starter = () => { draws++; return starterFrom(7)(); };
  for (const starterApplied of [false, true]) {
    for (const configName of ['YouEye', 'Maple House', 'Something Else', undefined]) {
      const start = setupStartingTitle({ saved, configName, starterApplied }, starter);
      assert.equal(start.design, saved);
      assert.equal(start.siteName, 'Maple House');
    }
  }
  assert.equal(draws, 0, 'no starter over a saved design');
});

test('a site name saved earlier (without a design) is kept and no starter replaces it', () => {
  let draws = 0;
  const starter = () => { draws++; return starterFrom(9)(); };
  for (const starterApplied of [false, true]) {
    assert.deepEqual(setupStartingTitle({ saved: null, configName: 'Rivera Home', starterApplied }, starter), { siteName: 'Rivera Home' });
  }
  assert.equal(draws, 0);
});

test('setup uses the shared starter and passes the saved design through', () => {
  const page = readFileSync(path.join(root, 'src/app/setup/page.tsx'), 'utf8');
  assert.match(page, /setupStartingTitle\(\s*\{ saved: design\.success \? design\.data : null, configName: config\.site_name, starterApplied: starterApplied\.current \},\s*starterDesign,\s*\)/);
  assert.match(page, /starterApplied\.current = true;/);
});
