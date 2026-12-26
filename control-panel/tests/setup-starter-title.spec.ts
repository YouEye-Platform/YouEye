import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { firstIcon, renameDesign } from '../../packages/branding/creative/icon-options';
import { createStarter, serverNames } from '../../packages/branding/creative/starter';
import { supportsText } from '../../packages/branding/lib/coverage';
import { defaultDesign, fitDesign } from '../../packages/branding/lib/design';
import { householdName } from '../src/lib/setup/household-name';
import { setupStartingTitle, setupWantsStarter } from '../src/lib/setup/starter-title';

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
const starterFrom = (seed: number) => (name?: string) => firstIcon(createStarter(seeded(seed), name));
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

test('the owner\'s last name makes the suggested server name, in each language', () => {
  const names: Array<[string, Record<string, string | null>]> = [
    ['Rivera', { en: 'The Riveras', es: 'Los Rivera', fr: 'Les Rivera', de: 'Familie Rivera', ru: 'Семья Rivera' }],
    ['Lynch', { en: 'The Lynches', es: 'Los Lynch', fr: 'Les Lynch', de: 'Familie Lynch', ru: 'Семья Lynch' }],
    ['Marx', { en: 'The Marxes', es: 'Los Marx', fr: 'Les Marx', de: 'Familie Marx', ru: 'Семья Marx' }],
    ['Kennedy', { en: 'The Kennedys', es: 'Los Kennedy', fr: 'Les Kennedy', de: 'Familie Kennedy', ru: 'Семья Kennedy' }],
    ['  García   López ', { en: 'The García Lópezes', es: 'Los García López', fr: 'Les García López', de: 'Familie García López', ru: 'Семья García López' }],
    ['', { en: null, es: null, fr: null, de: null, ru: null }],
    ['   ', { en: null, ru: null }],
    ['山田', { en: null, es: null, fr: null, de: null, ru: null }],
    ['a'.repeat(70), { en: null, es: null, fr: null, de: null, ru: null }],
  ];
  for (const [last, wanted] of names) {
    for (const [locale, name] of Object.entries(wanted)) assert.equal(householdName(last, locale), name, `${last} in ${locale}`);
  }
  for (const [last, plural] of [['Jones', 'The Joneses'], ['Ruiz', 'The Ruizes'], ['Bush', 'The Bushes'], ['Smith', 'The Smiths'], ['Weiß', 'The Weißes'], ["O'Neil", "The O'Neils"],
    ['LYNCH', 'The LYNCHES'], ['RIVERA', 'The RIVERAS'], ['McCoy', 'The McCoys'], ['X', 'The Xes']]) {
    assert.equal(householdName(last, 'en'), plural);
  }
  assert.equal(householdName('Rivera', 'de-AT'), 'Familie Rivera');
  // The longest that fits a title, and one more letter.
  assert.equal(householdName('a'.repeat(59), 'en')?.length, 64);
  assert.equal(householdName('a'.repeat(60), 'en'), null);
  assert.equal(householdName(undefined, 'en'), null);
  // What people type who have no last name.
  for (const none of ['-', '—', '.', '123']) assert.equal(householdName(none, 'en'), null, none);
  // A Cyrillic name takes no Latin article.
  for (const locale of ['en', 'es', 'fr', 'de']) assert.equal(householdName('Иванов', locale), null);
});

test('a Russian last name is the whole family\'s, whichever form the owner has', () => {
  for (const [last, family] of [
    ['Иванов', 'Ивановых'], ['Иванова', 'Ивановых'], ['Медведев', 'Медведевых'], ['Соловьёва', 'Соловьёвых'], ['Пушкин', 'Пушкиных'],
    ['Синицына', 'Синицыных'], ['Достоевский', 'Достоевских'], ['Достоевская', 'Достоевских'], ['Троцкая', 'Троцких'], ['Высоцкий', 'Высоцких'],
    ['Шевченко', 'Шевченко'], ['Лин', 'Лин'], ['Иванова-Петровская', 'Ивановых-Петровских'], ['ИВАНОВ', 'ИВАНОВЫХ'], ['ДОСТОЕВСКАЯ', 'ДОСТОЕВСКИХ'],
  ]) assert.equal(householdName(last, 'ru'), `Семья ${family}`);
});

test('the suggested name opens the title step under a random look, before the random name', () => {
  const start = setupStartingTitle({ ...fresh, suggestedName: 'The Riveras' }, starterFrom(3));
  assert.equal(start.siteName, 'The Riveras');
  assert.equal(start.design!.name, 'The Riveras');
  assert.equal(start.design!.icon.letters, 'R');
  assert.ok(supportsText(start.design!.font, start.design!.uppercase ? 'THE RIVERAS' : 'The Riveras'));
  assert.equal(setupStartingTitle({ ...fresh, suggestedName: householdName('Иванова', 'ru') }, starterFrom(3)).design!.icon.letters, 'И');
  // No last name, or no answer: a random name, as before.
  assert.ok(serverNames.includes(setupStartingTitle({ ...fresh, suggestedName: null }, starterFrom(3)).siteName!));
  // What was saved wins, and a retry keeps what the owner typed; the name is not even asked for then.
  const saved = fitDesign({ ...structuredClone(defaultDesign), name: 'Maple House' });
  assert.equal(setupStartingTitle({ ...fresh, saved, suggestedName: 'The Riveras' }, starterFrom(3)).siteName, 'Maple House');
  assert.deepEqual(setupStartingTitle({ ...fresh, configName: 'Rivera Home', suggestedName: 'The Riveras' }, starterFrom(3)), { siteName: 'Rivera Home' });
  assert.deepEqual(setupStartingTitle({ ...fresh, starterApplied: true, suggestedName: 'The Riveras' }, starterFrom(3)), {});
  assert.equal(setupWantsStarter(fresh), true);
  assert.equal(setupWantsStarter({ ...fresh, saved }), false);
  assert.equal(setupWantsStarter({ ...fresh, configName: 'Rivera Home' }), false);
  assert.equal(setupWantsStarter({ ...fresh, starterApplied: true }), false);
});

test('setup uses the shared starter and passes the saved design through', () => {
  const page = readFileSync(path.join(root, 'src/app/setup/page.tsx'), 'utf8');
  assert.match(page, /saved: design\.success \? design\.data : null, configName: config\.site_name, starterApplied: starterApplied\.current/);
  assert.match(page, /setupStartingTitle\(\{ \.\.\.opening, suggestedName \}, starterDesign\)/);
  assert.match(page, /starterApplied\.current = true;/);
});
