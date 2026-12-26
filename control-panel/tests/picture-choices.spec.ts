import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PROFILE_ICON_CATEGORIES, PROFILE_ICON_PRESETS, getProfileIconPreset } from '../src/lib/profile-icon-presets';
import { firstPictures, otherPictures, withPicture, type PictureChoice } from '../src/lib/picture-choices';
import { currentPicture } from '../src/components/settings-shell/use-picture-choice';

const ids = (list: PictureChoice[]) => list.map((choice) => (choice.kind === 'preset' ? choice.id : choice.kind));
const categories = (list: PictureChoice[]) => new Set(list.flatMap((choice) => (choice.kind === 'preset' ? [getProfileIconPreset(choice.id)!.category] : [])));

test('twelve different pictures from all categories, the one someone has first', () => {
  for (let i = 0; i < 50; i++) {
    const mine = firstPictures('/me', true);
    assert.equal(ids(mine.list)[0], 'current');
    assert.equal(mine.at, 0);
    let held = mine;
    for (let turn = 0; turn < 12; turn++) {
      assert.equal(held.list.length, 12);
      assert.equal(new Set(ids(held.list)).size, 12);
      assert.equal(categories(held.list).size, PROFILE_ICON_CATEGORIES.length);
      held = otherPictures({ list: held.list, at: turn % 12 });
    }
    assert.ok(ids(held.list).includes('current'), 'their own stays in reach');
  }
  assert.equal(firstPictures(null, true).at, 0);
  assert.equal(firstPictures(null, false).at, -1);
  assert.equal(otherPictures(firstPictures(null, false)).at, -1);
});

test('a picture from somewhere else comes first; a new photo takes the place of the last one', () => {
  const photo = (url: string): PictureChoice => ({ kind: 'photo', url, file: null as unknown as File });
  let held = withPicture(firstPictures('/me', true), photo('one'));
  held = withPicture(held, photo('two'));
  assert.deepEqual(ids(held.list).slice(0, 2), ['photo', 'current']);
  held = withPicture(held, { kind: 'preset', id: 'cat' });
  assert.deepEqual([ids(held.list).slice(0, 3), held.list.length, held.at], [['cat', 'photo', 'current'], 12, 0]);
  assert.equal(new Set(ids(held.list)).size, 12);
  held = withPicture({ ...held, at: 1 }, { kind: 'preset', id: 'cat' });
  assert.equal(ids(held.list).filter((id) => id === 'cat').length, 1);
});

test('a picture counts as none only when both profiles answered', () => {
  assert.deepEqual(currentPicture({}, { image: '/me' }), { known: true, url: '/me' });
  assert.deepEqual(currentPicture({ avatarUrl: '/id' }, null), { known: true, url: '/id' });
  assert.deepEqual(currentPicture(null, { image: '/me' }), { known: true, url: '/me' });
  assert.deepEqual(currentPicture({}, { image: null }), { known: true, url: null });
  for (const [account, local] of [[null, null], [{}, null], [null, { image: null }]] as const) assert.deepEqual(currentPicture(account, local), { known: false });
});

test('every picture and category has its name in every language', () => {
  const registry = JSON.parse(readFileSync(join(import.meta.dirname, '../../shared/languages.json'), 'utf8')) as { code: string }[];
  for (const { code } of registry) {
    const words = JSON.parse(readFileSync(join(import.meta.dirname, `../messages/${code}.json`), 'utf8')).profilePicture;
    assert.deepEqual(Object.keys(words.names).sort(), PROFILE_ICON_PRESETS.map((preset) => preset.id).sort());
    assert.equal(new Set(Object.values(words.names)).size, PROFILE_ICON_PRESETS.length, `${code}: two pictures share a name`);
    assert.deepEqual(Object.keys(words.categories), [...PROFILE_ICON_CATEGORIES]);
  }
});
