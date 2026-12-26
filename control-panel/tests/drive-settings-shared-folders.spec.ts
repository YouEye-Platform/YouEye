// Run: node --import tsx --test tests/drive-settings-shared-folders.spec.ts
// Settings → Drive → Library: what uses each shared folder, Delete on one nothing uses, whether the apps have their
// access, and all of it while Drive's own settings can't be read. The page is drawn with the real messages.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { changeFailedText, phaseAfterFailure } from '../src/components/settings-shell/drive-client';
import {
  canDelete, deleteSharedFolder, DriveLibrarySection, readFolderUse, type FolderToDelete, type FolderUse, type SharedSpace,
} from '../src/components/settings-shell/drive-library-section';

const ROOT = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const messages = (locale: string) => JSON.parse(read(`messages/${locale}.json`));
type Words = (key: string, values?: Record<string, string>) => string;
const words = (locale: string, namespace: string) => createTranslator({ locale, messages: messages(locale), namespace }) as unknown as Words;

const NAMES = { en: 'Media', ru: 'Медиа', es: 'Multimedia', de: 'Medien', fr: 'Médias' };
const MOVIES = { en: 'Movies', ru: 'Фильмы', es: 'Películas', de: 'Filme', fr: 'Films' };
const MUSIC = { en: 'Music', ru: 'Музыка', es: 'Música', de: 'Musik', fr: 'Musique' };
const folder = (more: Partial<FolderUse> = {}): FolderUse => ({ name: 'papers', sizeBytes: 3e9, apps: [], keptBy: [], mountedBy: [],
  householdAccess: { state: 'ready' }, ...more });
const media = (more: Partial<FolderUse> = {}): FolderUse => folder({ name: 'media', space: { names: NAMES,
  folders: [{ kind: 'movies', names: MOVIES }, { kind: 'music', names: MUSIC }] }, ...more });
const plain = (more: Partial<SharedSpace> = {}): SharedSpace => ({ group: 'papers', members: 'everyone', sizeBytes: 3e9, apps: [], ...more });
const space = (apps: string[] = [], rows: string[] = apps): SharedSpace => ({ group: 'media', members: 'everyone', sizeBytes: 5e9, apps, names: NAMES,
  folders: [{ id: 'movies', names: MOVIES, members: 'everyone', level: 'edit', apps: rows }, { id: 'music', names: MUSIC, members: 'everyone', level: 'view', apps: [] }] });

function draw(shared: SharedSpace[] | null, use: FolderUse[] | null, locale = 'en') {
  const asked: FolderToDelete[] = [];
  const props = { shared, use, useLoaded: true, format: (bytes: number | null | undefined) => bytes == null ? 'size unknown' : `${bytes / 1e9} GB`,
    membersLine: () => 'Everyone', onManageFolder() {}, onManageShared() {}, onDelete: (one: FolderToDelete) => { asked.push(one); }, onRetry() {} };
  // The section inside a component, so its elements (and the Delete buttons' handlers) can be reached too.
  let tree: React.ReactNode;
  const Probe = () => { tree = DriveLibrarySection(props); return tree; };
  const html = renderToStaticMarkup(React.createElement(NextIntlClientProvider, { locale, messages: messages(locale), timeZone: 'UTC' } as never,
    React.createElement(Probe)));
  const press = (label: string) => {
    let found: (() => void) | undefined;
    const walk = (node: React.ReactNode): void => React.Children.forEach(node, child => {
      if (!React.isValidElement(child)) return;
      const own = child.props as { 'aria-label'?: string; onClick?: () => void; children?: React.ReactNode };
      if (own['aria-label'] === label) found = own.onClick;
      walk(own.children);
    });
    walk(tree);
    assert.ok(found, `${label} is there`);
    found();
  };
  return { html, press, asked, text: html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ') };
}

/** The Control Panel's answers: the CSRF token, then `answer`. */
async function answering<T>(answer: () => Response, work: (asked: Array<{ url: string; init?: RequestInit }>) => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const asked: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(input), init });
    return String(input) === '/settings/api/auth/csrf' ? Response.json({ csrfToken: 'token' }) : answer();
  }) as typeof fetch;
  try { return await work(asked); } finally { globalThis.fetch = original; }
}

test('how a folder can be deleted is said only where there is one', () => {
  assert.match(draw([plain()], [folder()]).text, /You can delete one here once no app uses it/);
  assert.match(draw(null, [folder()]).text, /You can delete one here once no app uses it/);
  assert.doesNotMatch(draw([], []).text, /You can delete one here/);
});

test('a quiet read that fails never leaves the page waiting', () => {
  assert.equal(phaseAfterFailure('loading', true), 'failed');
  assert.equal(phaseAfterFailure('ready', true), 'ready');
  assert.equal(phaseAfterFailure('ready', false), 'failed');
});

test('a folder nothing uses has Delete, which asks about that folder and deletes it with its files', async () => {
  const page = draw([plain()], [folder()]);
  assert.match(page.text, /papers Everyone, 3 GB, no app uses it/);
  page.press('Delete papers');
  assert.deepEqual(page.asked, [{ group: 'papers', name: 'papers', sizeBytes: 3e9, folders: '' }]);
  await answering(() => Response.json({ deleted: { name: 'papers', sizeBytes: 3e9 } }), async asked => {
    await deleteSharedFolder('papers');
    const sent = asked.at(-1)!;
    assert.equal(sent.url, '/settings/api/shared-folders');
    assert.equal(sent.init?.method, 'POST');
    assert.equal((sent.init?.headers as Record<string, string>)['X-CSRF-Token'], 'token');
    assert.deepEqual(JSON.parse(String(sent.init?.body)), { action: 'delete', name: 'papers', confirm: true });
  });
});

test('a space is deleted whole, and the question names its folders', () => {
  for (const [locale, label, folders] of [['en', 'Delete Media', 'Movies and Music'], ['ru', 'Удалить: Медиа', 'Фильмы и Музыка']]) {
    const page = draw([space()], [media()], locale);
    page.press(label);
    assert.deepEqual(page.asked, [{ group: 'media', name: label.replace(/^\S+ /, ''), sizeBytes: 3e9, folders }], locale);
    assert.equal(page.html.match(/text-destructive/g)?.length, 1, 'one Delete for the space, none for a folder in it');
  }
  const question = words('en', 'driveAdmin')('deleteFolderDescription', { name: 'Media', size: '3 GB' });
  assert.equal(question, 'Media (3 GB) and all its files are deleted. This cannot be undone.');
  assert.equal(words('en', 'householdFolders')('deleteFolders', { folders: 'Movies and Music' }),
    'Its folders (Movies and Music) are deleted with it, and every file in them.');
  const client = read('src/components/settings-shell/drive-client.tsx');
  assert.match(client, /editing\.folder\.folders \? \[household\("deleteFolders", \{ folders: editing\.folder\.folders \}\)\]/);
});

test('a folder in use has no Delete and says by what, or why it is kept', () => {
  const cases: Array<[SharedSpace, FolderUse, RegExp]> = [
    [plain({ apps: ['Paperless-ngx'] }), folder({ apps: ['paperless'] }), /papers Everyone, 3 GB, used by Paperless-ngx Manage/],
    [plain(), folder({ keptBy: ['paperless'] }), /, counted by the kept data of paperless/],
    [plain(), folder({ mountedBy: ['someone'] }), /, used by someone/],
    [space(['Jellyfin']), media({ apps: ['jellyfin'] }), /Movies Everyone, can edit, used by Jellyfin/],
    // An app that uses the space without any of its folders is named beside the space.
    [space(['Files'], []), media({ apps: ['files'] }), /Media 5 GB, used by Files/],
    [space(), media({ keptBy: ['radarr', 'sonarr'] }), /Media 5 GB, counted by the kept data of radarr and sonarr/],
    [plain({ available: false }), folder({ available: false, sizeBytes: null, householdAccess: undefined }), /This folder's storage isn't connected\./],
    [{ ...space(), available: false }, media({ available: false, sizeBytes: null, householdAccess: undefined }), /Its storage isn't connected/],
  ];
  for (const [shared, use, said] of cases) {
    const page = draw([shared], [use]);
    assert.match(page.text, said);
    assert.doesNotMatch(page.html, /aria-label="Delete/, String(said));
    assert.equal(canDelete(use), false);
  }
  assert.doesNotMatch(draw([space(['Jellyfin'])], [media({ apps: ['jellyfin'] })]).text, /Media 5 GB, used by/, 'not said twice');
});

test('what uses the folders could not be read: no Delete, and the page says so', () => {
  const page = draw([plain(), space()], null);
  assert.doesNotMatch(page.html, /aria-label="Delete/);
  assert.match(page.text, /What uses these folders couldn't be read, so none can be deleted now\. Try again/);
});

test('the apps\' access is said while they don\'t have it, with the reason, and not once they do', () => {
  const said: Array<[NonNullable<FolderUse['householdAccess']>, RegExp | null]> = [
    [{ state: 'ready' }, null],
    [{ state: 'waiting' }, /Household access: waiting for an app that uses it to run/],
    [{ state: 'failed', error: '2 could not be changed' }, /Household access failed: 2 could not be changed/],
    [{ state: 'off' }, /Household access: off/],
    [{ state: 'running', files: 40 }, /being set up \(40 files so far\)/],
    [{ state: 'removing', files: 1 }, /being taken off \(1 file so far\)/],
    [{ state: 'pending' }, /set up within the hour/],
    [{ state: 'remove-pending' }, /taken off within the hour/],
    [{ state: 'unavailable' }, /available after the next YouEye update/],
  ];
  for (const [householdAccess, line] of said) {
    for (const page of [draw([plain()], [folder({ householdAccess })]), draw([space()], [media({ householdAccess })]), draw(null, [folder({ householdAccess })])]) {
      if (line) assert.match(page.text, line, householdAccess.state);
      else assert.doesNotMatch(page.text, /Household access/);
    }
  }
});

test('Drive\'s settings can\'t be read: the folders are listed all the same, with Delete', async () => {
  const page = draw(null, [media(), folder({ apps: ['paperless'] }), folder({ name: 'scans', sizeBytes: 0 })]);
  assert.match(page.text, /Media Folders: Movies and Music 3 GB, no app uses it Delete papers 3 GB, used by paperless scans empty, no app uses it Delete/);
  assert.doesNotMatch(page.text, /Manage/, 'who may use them is Drive\'s own setting');
  page.press('Delete Media');
  assert.equal(page.asked[0].group, 'media');
  // The page shows the list when Drive's settings failed or are slow, from a request of its own.
  const client = read('src/components/settings-shell/drive-client.tsx');
  assert.match(client, /phase !== "ready" && alone && !!use\.folders\?\.length && library/);
  assert.match(client, /setPhase\(now => phaseAfterFailure\(now, quiet\)\);\s+setAlone\(true\)/);
  assert.match(client, /setTimeout\(\(\) => setAlone\(true\), SLOW_MS\)/);
  await answering(() => Response.json({ folders: [folder()] }), async asked => {
    assert.deepEqual(await readFolderUse(), [folder()]);
    assert.deepEqual(asked.map(one => one.url), ['/settings/api/shared-folders']);
  });
  for (const answer of [() => Response.json({ error: 'down' }, { status: 500 }), () => new Response('<html>'), () => { throw new TypeError('Failed to fetch'); }]) {
    assert.equal(await answering(answer, () => readFolderUse()), null);
  }
});

test('a refused delete says why, in the reader\'s language', async () => {
  const refused = async (status: number, body: unknown) => {
    let failure: unknown;
    await answering(() => Response.json(body, { status }), async () => { await deleteSharedFolder('papers').catch(error => { failure = error; }); });
    assert.ok(failure, 'the refusal is thrown');
    return failure;
  };
  const editing = { kind: 'deleteFolder' as const, folder: { group: 'papers', name: 'papers', sizeBytes: 1, folders: '' } };
  const text = (failure: unknown, locale: string) => changeFailedText(editing, failure, words(locale, 'driveAdmin'), words(locale, 'driveRefusals'));
  const installing = await refused(409, { error: 'An install is running (jellyfin); try again when it finishes', code: 'installing' });
  assert.equal(text(installing, 'en'), "papers couldn't be deleted. An app is being installed. Try again when that finishes.");
  assert.equal(text(installing, 'ru'), 'Не удалось удалить папку «papers». Сейчас устанавливается приложение. Попробуйте снова, когда установка закончится.');
  assert.equal(text(await refused(500, { error: 'Could not delete papers: pool is busy' }), 'en'), "papers couldn't be deleted. Try again.");
  // Each reason the server gives has a code; only a name that can't be one has none.
  const server = read('src/lib/market/shared-folders.ts');
  const bare = [...server.matchAll(/new SharedFolderRefusedError\((.*)\);/g)].map(match => match[1]).filter(args => !/, (?:'[a-z_]+'|inUseCode\(folder\))$/.test(args));
  assert.deepEqual(bare, ["'Shared folder name is invalid', 400"]);
  assert.match(read('src/app/api/shared-folders/route.ts'), /error\.code \? \{ code: error\.code \}/);
});

test('admins only: the page, the list and the delete', () => {
  assert.match(read('src/app/settings/(shell)/drive/page.tsx'), /if \(!session\?\.isAdmin\) redirect\("\/settings"\)/);
  const route = read('src/app/api/shared-folders/route.ts');
  assert.match(route, /GET\(\) \{\s+const auth = await requireAdmin\(\);\s+if \(auth\.error\) return auth\.error;/);
  assert.match(route, /POST\(request: NextRequest\) \{\s+const auth = await requireAdminCsrf\(request\);\s+if \(auth\.error\) return auth\.error;/);
});

test('Settings → Apps has no list of its own; its old address leads to Settings → Drive', () => {
  const apps = read('src/components/settings-shell/apps-client.tsx');
  assert.doesNotMatch(apps, /SharedFoldersSection/);
  assert.match(apps, /window\.location\.hash === "#shared-folders"\) router\.replace\("\/settings\/drive#shared-folders"\)/);
  assert.match(draw([plain()], [folder()]).html, /<section id="shared-folders"/);
  const english = messages('en').driveAdmin as Record<string, string>;
  for (const locale of ['en', 'ru', 'es', 'de', 'fr']) {
    const own = messages(locale);
    assert.equal(own.settingsApps.sharedFolders, undefined, locale);
    for (const key of ['sharedFoot', 'useUnread', 'deleteFolder', 'deleteFolderNamed', 'deleteFolderTitle', 'deleteFolderDescription', 'folderDeleted',
      'folderDeleteFailed', 'folderDeleteFailedReason', 'folderUnused', 'folderKeptBy', 'accessWaiting', 'accessFailed', 'accessOff']) {
      assert.ok(own.driveAdmin[key], `${locale}.${key}`);
      if (locale !== 'en') assert.notEqual(own.driveAdmin[key], english[key], `${locale}.${key} is translated`);
    }
  }
});
