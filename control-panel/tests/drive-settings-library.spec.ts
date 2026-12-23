/**
 * Settings → Drive, the Library (src/components/settings-shell/drive-client.tsx): what a folder's dialog sends — only
 * what the admin changed, so a folder nobody touched keeps following its space and its kind — and its words.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { folderChange } from '../src/components/settings-shell/drive-client';

const ROOT = join(import.meta.dirname, '..');
type Folder = Parameters<typeof folderChange>[0];
const folder = (more: Partial<Folder>): Folder => ({ kind: 'folder', id: 'movies', name: 'Movies', who: 'everyone', chosen: ['p1', 'p2'], level: 'edit',
  was: { members: 'everyone', level: 'edit' }, ...more });

test('a folder\'s dialog sends what was changed and nothing else', () => {
  assert.equal(folderChange(folder({})), null, 'Save with nothing changed sends nothing');
  assert.deepEqual(folderChange(folder({ who: 'admins' })), { members: 'admins' });
  assert.deepEqual(folderChange(folder({ level: 'view' })), { level: 'view' });
  assert.deepEqual(folderChange(folder({ who: 'chosen', chosen: ['p2', 'p1'], level: 'view' })), { members: ['p1', 'p2'], level: 'view' });
  // The same people in another order are no change; one taken out is.
  const kept = { members: ['p2', 'p1'], level: 'view' as const };
  assert.equal(folderChange(folder({ who: 'chosen', chosen: ['p1', 'p2'], level: 'view', was: kept })), null);
  assert.deepEqual(folderChange(folder({ who: 'chosen', chosen: ['p2'], level: 'view', was: kept })), { members: ['p2'] });
  // Admins only: they can change it anyway, so a level picked before that isn't sent.
  assert.deepEqual(folderChange(folder({ who: 'admins', level: 'view' })), { members: 'admins' });
});

test('the change goes through the folder\'s own route; a space with no folders keeps the one it had', () => {
  const source = readFileSync(join(ROOT, 'src/components/settings-shell/drive-client.tsx'), 'utf8');
  assert.match(source, /driveChange\(`\/folders\/\$\{encodeURIComponent\(editing\.id\)\}`, "PATCH", change\)/);
  assert.match(source, /driveChange\(`\/shared\/\$\{encodeURIComponent\(editing\.group\)\}`, "PATCH"/);
  assert.ok(readFileSync(join(ROOT, 'src/app/settings/api/drive/folders/[id]/route.ts'), 'utf8').includes('PATCH'));
});

test('the Library\'s words in Settings, in every language', () => {
  const words = (locale: string) => JSON.parse(readFileSync(join(ROOT, 'messages', `${locale}.json`), 'utf8')).driveAdmin as Record<string, string>;
  const english = words('en');
  for (const locale of ['de', 'es', 'fr', 'ru']) {
    for (const key of ['library', 'libraryDescription', 'noLibrary', 'canView', 'canEdit', 'adminsOnly', 'folderTitle', 'whoSeesLabel',
      'everyoneHome', 'chosenPeople', 'levelLabel', 'levelView', 'levelEdit', 'levelHint', 'folderSaved', 'shared', 'spaceNotConnected']) {
      assert.ok(words(locale)[key], `${locale}.${key}`);
      assert.notEqual(words(locale)[key], english[key], `${locale}.${key} is translated`);
    }
    assert.equal(words(locale).libraryLine, '{people}, {level}');
  }
});
