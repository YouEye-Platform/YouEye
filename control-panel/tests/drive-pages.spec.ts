/**
 * Drive's own pages (drive-web, served by youeye-drive) and the admin side in Settings: what the Control Panel hands
 * the pages (app icons as pictures), the admin page's shared folders and apps that open files, and the pages' own
 * words in every language.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { driveAppIcon } from '../src/lib/drive/keeper';
import { tightRoom } from '../src/lib/drive/backup-room';
import { backupRooms, openerRow, sharedFolderRows, versionPools } from '../src/lib/drive/service';
import { driveIcon } from '../src/lib/drive/config';

const ROOT = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

test('an app\'s icon reaches the pages as a picture: a Lucide name becomes its SVG, pictures stay', async () => {
  const film = await driveAppIcon('film');
  assert.match(film, /^data:image\/svg\+xml;base64,/);
  assert.match(Buffer.from(film.split(',')[1], 'base64').toString('utf8'), /^\s*<svg/);
  assert.ok(driveIcon(film), 'Drive takes it');
  assert.equal(await driveAppIcon('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(await driveAppIcon('https://cdn.example.com/a.png'), 'https://cdn.example.com/a.png');
  assert.equal(await driveAppIcon('no-such-icon-anywhere'), 'no-such-icon-anywhere', 'the pages draw a folder');
});

test('the admin page lists the apps that open files: on unless turned off, whatever their tags say', () => {
  const settings = { openWith: { diagrams: false } };
  const wopi = { discovery: '/hosting/discovery' };
  const file = (types: string[]) => ({ types, url: '/?name=${open.name}', write: false, by: 'link' as const });
  assert.deepEqual(openerRow('office', { metadata: { name: 'Office' }, opens: { wopi } }, settings),
    { app: 'office', name: 'Office', on: true, office: true, types: [] });
  assert.deepEqual(openerRow('diagrams', { opens: { files: [file(['vsdx', 'dio']), file(['dio'])] } }, settings),
    { app: 'diagrams', name: 'diagrams', on: false, office: false, types: ['dio', 'vsdx'] });
  assert.equal(openerRow('tagged', { metadata: { name: 'Tagged', tags: ['office'] } as { name: string } }, settings), null);
  assert.equal(openerRow('unreadable', null, settings), null);
  // The switch says what an app gets, and is named after its app.
  const page = read('src/components/settings-shell/drive-client.tsx');
  assert.match(page, /openWithDescription/);
  assert.match(page, /<Switch checked=\{row\.on\}[^>]*aria-label=\{t\("openWithNamed", \{ app: row\.name \}\)\}/s);
  for (const language of ['de', 'en', 'es', 'fr', 'ru']) {
    const words = JSON.parse(read(`messages/${language}.json`)).driveAdmin;
    for (const key of ['openWith', 'openWithDescription', 'noOpenWith', 'openWithOffice', 'openWithTypes', 'openWithNamed', 'openWithOn', 'openWithOff']) {
      assert.ok(words[key], `${language}: ${key}`);
    }
  }
});

test('the admin page lists each shared folder once, with its size only when every part is known, and its apps', () => {
  const rows = sharedFolderRows([
    { group: 'media', sizeBytes: 10 }, { group: 'media', sizeBytes: 5 }, { group: 'photos', sizeBytes: 3 }, { group: 'photos', sizeBytes: null },
    { group: 'books', sizeBytes: 0 },
  ], { shared: { photos: { members: ['p1'] } } }, [{ id: 'sonarr', name: 'Sonarr', folders: ['media'] }, { id: 'jellyfin', name: 'Jellyfin', folders: ['media'] }]);
  assert.deepEqual(rows, [
    { group: 'books', members: 'everyone', sizeBytes: 0, apps: [] },
    { group: 'media', members: 'everyone', sizeBytes: 15, apps: ['Jellyfin', 'Sonarr'] },
    { group: 'photos', members: ['p1'], sizeBytes: null, apps: [] },
  ]);
});

test('a space of the Library lists its folders: who sees each and what they may do, as in force, and the apps that use it', () => {
  const names = (en: string) => ({ en, ru: `${en} ru`, es: `${en} es`, de: `${en} de`, fr: `${en} fr` });
  const record = {
    spaces: { media: { names: names('Media') }, personal: { names: names('Personal') } },
    folders: {
      movies: { space: 'media', at: 'Movies', names: names('Movies'), icon: 'film' },
      downloads: { space: 'media', at: 'Downloads', names: names('Downloads'), icon: 'download', people: 'read' as const },
      music: { space: 'media', at: 'Music', names: names('Music'), icon: 'music' },
      photos: { space: 'personal', at: 'Photos', names: names('Photos'), icon: 'image' },
    },
  };
  const apps = [
    { id: 'player', name: 'Player', folders: ['media'], household: [{ kind: 'movies', access: 'read' as const }] },
    { id: 'fetcher', name: 'Fetcher', folders: ['media'], household: [{ kind: 'movies', access: 'write' as const }, { kind: 'downloads', access: 'write' as const }] },
    { id: 'old', name: 'Old', folders: ['games'] },
  ];
  const settings = { shared: { personal: { members: ['p1'] } }, folders: { movies: { members: 'admins' as const }, music: { level: 'view' as const } } };
  const parts = [{ group: 'media', sizeBytes: 10 }, { group: 'personal', sizeBytes: 5 }, { group: 'games', sizeBytes: 1 }];
  const [games, media, personal] = sharedFolderRows(parts, settings, apps, record);
  // A space with no folders is the row it was.
  assert.deepEqual(games, { group: 'games', members: 'everyone', sizeBytes: 1, apps: ['Old'] });
  assert.equal(media.names?.en, 'Media');
  assert.equal(media.sizeBytes, 10);
  assert.deepEqual(media.folders?.map(({ id, members, level, apps: used }) => ({ id, members, level, used })), [
    { id: 'downloads', members: 'everyone', level: 'view', used: ['Fetcher'] },
    { id: 'movies', members: 'admins', level: 'edit', used: ['Fetcher', 'Player'] },
    { id: 'music', members: 'everyone', level: 'view', used: [] },
  ]);
  // A folder with no setting of its own keeps to the people its space was kept to.
  assert.deepEqual(personal.folders?.map(folder => [folder.id, folder.members]), [['photos', ['p1']]]);
  // A record that can't be read: every space as a plain row.
  assert.ok(sharedFolderRows(parts, settings, apps).every(row => !row.folders && !row.names));
});

/** Every key of a nested message object, plural and rich forms by their own names. */
function keys(value: unknown, prefix = ''): string[] {
  if (typeof value === 'string') return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => keys(inner, prefix ? `${prefix}.${key}` : key));
}
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
const tags = (text: string) => [...text.matchAll(/<\/?(\w+)>/g)].map(match => match[0]).sort();

test('the pages say the same things in every language, with the same placeholders and tags', () => {
  const dir = join(ROOT, 'drive-web', 'messages');
  const languages = readdirSync(dir).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort();
  assert.deepEqual(languages, ['de', 'en', 'es', 'fr', 'ru']);
  const en = JSON.parse(readFileSync(join(dir, 'en.json'), 'utf8'));
  const flat = (messages: Record<string, unknown>) => {
    const out = new Map<string, string>();
    const walk = (value: unknown, prefix: string) => {
      if (typeof value === 'string') out.set(prefix, value);
      else for (const [key, inner] of Object.entries(value as Record<string, unknown>)) walk(inner, prefix ? `${prefix}.${key}` : key);
    };
    walk(messages, '');
    return out;
  };
  // A plural is one message: its forms may differ by language (Russian has few and many, English none of them).
  const base = (key: string) => key.replace(/\.(zero|one|two|few|many|other)$/, '');
  const english = flat(en);
  const englishBases = new Set([...english.keys()].map(base));
  for (const language of languages.filter(code => code !== 'en')) {
    const messages = flat(JSON.parse(readFileSync(join(dir, `${language}.json`), 'utf8')));
    assert.deepEqual(new Set([...messages.keys()].map(base)), englishBases, `${language}: the same messages`);
    for (const [key, text] of messages) {
      const englishText = english.get(key) ?? english.get(`${base(key)}.other`) ?? '';
      assert.deepEqual(placeholders(text).filter(name => name !== 'count'), placeholders(englishText).filter(name => name !== 'count'),
        `${language} ${key}: placeholders`);
      assert.deepEqual(tags(text), tags(englishText), `${language} ${key}: tags`);
    }
    for (const key of [...messages.keys()].filter(key => /\.other$/.test(key))) assert.ok(messages.has(key), `${language} ${key}`);
  }
  assert.ok(keys(en).length > 100);
});

test('Settings → Drive is for admins, in This server, and says admins can\'t see files', () => {
  assert.match(read('src/app/settings/(shell)/drive/page.tsx'), /if \(!session\?\.isAdmin\) redirect\("\/settings"\)/);
  const shell = read('src/components/settings-shell/settings-shell.tsx');
  assert.match(shell, /const ADMIN_SECTIONS = \[[\s\S]*\{ id: "drive", icon: HardDrive, href: "\/settings\/drive" \}[\s\S]*\] as const;/);
  const client = read('src/components/settings-shell/drive-client.tsx');
  assert.match(client, /t\("privacy"\)/);
  const en = JSON.parse(read('messages/en.json'));
  assert.match(en.driveAdmin.privacy, /never what is in anyone's files/);
  assert.equal(en.settingsNavigation.drive, 'Drive');
});

test('the Control Panel\'s image carries the pages, built where Drive serves them from', () => {
  const build = readFileSync(join(ROOT, '..', '.youeye', 'build', 'control-panel'), 'utf8');
  assert.match(build, /scripts\/build-drive-web\.mjs "\$standalone_root\/\.youeye-runtime\/drive-web"/);
  const script = read('scripts/build-drive-web.mjs');
  assert.match(script, /drive-web\/src\/main\.tsx|'drive-web', 'src', 'main\.tsx'/);
});

test('Connect shows each platform its address and offers Time Machine only on a Mac with a disk', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ConnectDialog } = await import('../drive-web/src/dialogs');
  const me = {
    dashboard: 'https://example.test/', site_name: 'Garden', places: [],
    connect: { domain: 'example.test', smb: 'smb://example.test/home', windows: '\\\\example.test\\home',
      webdav: 'https://example.test/dav/', time_machine: true },
  } as unknown as import('../drive-web/src/api').Me;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const render = (userAgent: string) => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent } });
    const html = renderToStaticMarkup(createElement(ConnectDialog, { me, onClose() {} }));
    assert.match(html, /Keep a folder in sync/);
    return html;
  };
  try {
    assert.match(render('Macintosh'), /Garden under Locations.*Add Backup Disk/);
    assert.match(render('Windows'), /network discovery.*under Network/);
    assert.match(render('Linux'), /Other Locations.*smb:\/\/example.test\/home/);
    for (const phone of ['Android', 'iPhone', 'iPad']) {
      const html = render(phone);
      assert.match(html, /Connect to Server.*Android.*SMB.*smb:\/\/example.test</);
      assert.doesNotMatch(html, /\/dav\/|\/home|Add Backup Disk/);
    }
    me.connect.time_machine = false;
    assert.doesNotMatch(render('Macintosh'), /Time Machine/);
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else Reflect.deleteProperty(globalThis, 'navigator');
  }
});

test('Time Machine\'s space is counted per storage location: a disk\'s own, or the one a new disk would be made on', () => {
  const homes = [{ person: 'anna', pool: 'default' }, { person: 'ben', pool: 'big' }, { person: 'carl', pool: 'default' }, { person: 'dora', pool: 'away' }];
  const disks = [{ person: 'carl', pool: 'big', used: 40 }, { person: 'gone', pool: 'big', used: 7 }];
  const space = new Map([['default', { free: 500, size: 900 }], ['big', { free: 8000, size: null }]]);
  assert.deepEqual(backupRooms(['anna', 'ben', 'carl', 'dora', 'new'], homes, disks, space, new Set(['default'])),
    [{ people: 1, used: 0, free: 500, size: 900, versions: true }, { people: 2, used: 40, free: 8000, size: null, versions: false }]);
});

test('Time Machine\'s limits leave room for older versions, where those are kept', () => {
  const GB = 1e9;
  const room = { people: 2, used: 0, free: 700 * GB, size: 1000 * GB, versions: true };
  // 1 TB with 700 GB free: more than is free; 60 GB left of the 100 GB older versions need; 200 GB left.
  assert.deepEqual(tightRoom([room], 500 * GB), { free: 700 * GB, pausesVersions: true });
  assert.deepEqual(tightRoom([room], 320 * GB), { free: 700 * GB, pausesVersions: true });
  assert.equal(tightRoom([room], 250 * GB), null);
  assert.equal(tightRoom([room], 300 * GB), null);
  // What the disks take now is not free, and part of their limit.
  assert.equal(tightRoom([{ ...room, used: 50 * GB }], 320 * GB), null);
  // No older versions there, or its size isn't known: only what doesn't fit at all.
  for (const other of [{ ...room, versions: false }, { ...room, size: null }]) {
    assert.deepEqual(tightRoom([other], 500 * GB), { free: 700 * GB, pausesVersions: false });
    assert.equal(tightRoom([other], 320 * GB), null);
  }
  // Two locations: the free space of the fullest tight one, and older versions paused on either.
  assert.deepEqual(tightRoom([room, { ...room, free: 600 * GB, versions: false }], 320 * GB), { free: 600 * GB, pausesVersions: true });
  assert.equal(tightRoom([], 500 * GB), null);
});

test('where older versions are kept: the Homes\' and the spaces\' storage, as they are on, where it can', () => {
  const homes = [{ pool: 'default' }];
  const shared = [{ group: 'photos', pool: 'big' }, { group: 'movies', pool: 'slow' }, { group: 'photos', pool: 'plain' }];
  const row = (group: string, on: boolean) => ({ group, on, chosen: null, defaultOn: true, bytes: 0 });
  const kept = (on: boolean, available = true) => ({ available, homes: { on, chosen: null, bytes: 0 }, spaces: [row('photos', true), row('movies', false)] });
  const state = { pools: { plain: { notZfs: true as const } } };
  assert.deepEqual([...versionPools(kept(true), homes, shared, state)], ['default', 'big']);
  assert.deepEqual([...versionPools(kept(false), homes, shared, state)], ['big']);
  assert.deepEqual([...versionPools(kept(true, false), homes, shared, state)], ['big']);
});
