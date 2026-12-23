// `drive:` in the format (docs/app-manifest.md, "Files in Drive"): the three kinds of app parse and compile, the strict
// parser refuses what Drive could not do, and an installed app's frozen copy loads whatever its drive: says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'yaml';

import { AppFormatError, parseAppSource } from '../src/lib/market/app-format/parse';
import { loadApp, loadFrozenApp } from '../src/lib/market/app-format/compile';
import { readDriveDeclaration } from '../src/lib/market/app-format/drive';
import { newerFieldsUsed, requiresProblems } from '../src/lib/market/app-format/since';
import { appDocument } from './fixtures/app-format';
import { apiUserSetup, immichAuth, immichDrive, nextcloudAuth, nextcloudDrive, paperlessAuth, paperlessDrive } from './fixtures/drive-apps';

const yaml = (value: unknown) => stringify(value, { aliasDuplicateObjects: false });
const clone = <T>(value: T): T => structuredClone(value);

function source(auth: Record<string, unknown>, drive: unknown, extra: Record<string, unknown> = {}) {
  return {
    manifest: yaml(appDocument({ requires: { youeye: '>=0.11.0' }, api: { auth: [auth] }, drive, ...extra })),
    setups: Object.fromEntries(Object.entries(auth.provision === 'setup' ? apiUserSetup : {}).map(([name, value]) => [name, yaml(value)])),
  };
}

function refused(auth: Record<string, unknown>, drive: unknown, pattern: RegExp) {
  assert.throws(() => parseAppSource(source(auth, drive)), (error: unknown) => {
    assert.ok(error instanceof AppFormatError, String(error));
    assert.match(error.issues.join('\n'), pattern);
    return true;
  });
}

test('Nextcloud (WebDAV), Immich (photos) and Paperless-ngx (documents) parse and compile with their drive:', () => {
  for (const [auth, drive] of [[nextcloudAuth, nextcloudDrive], [immichAuth, immichDrive], [paperlessAuth, paperlessDrive]] as const) {
    const manifest = loadApp(source(auth, drive));
    assert.deepEqual(manifest.drive, drive);
  }
  // A pasted key works the same (Nextcloud's app password from Keys and access).
  const pasted = loadApp(source({ ...nextcloudAuth, provision: 'manual', hint: 'Settings → Security → App passwords' }, nextcloudDrive));
  assert.equal(pasted.drive?.webdav?.user, '${vault.user}');
  // No drive: no folder.
  assert.equal(loadApp(source(immichAuth, undefined)).drive, undefined);
});

test('drive: needs YouEye 0.11.0', () => {
  const parsed = parseAppSource(source(immichAuth, immichDrive));
  assert.ok(newerFieldsUsed(parsed).some((use) => use.field === 'drive' && use.since === '0.11.0'));
  const old = parseAppSource(source(immichAuth, immichDrive, { requires: { youeye: '>=0.10.0' } }), { lenient: true });
  assert.match(requiresProblems(old).join('\n'), /drive needs YouEye 0\.11\.0/);
});

test('the strict parser refuses a drive: Drive could not read', () => {
  refused(immichAuth, { auth: 'own' }, /drive: one of webdav or tree/);
  refused(nextcloudAuth, { ...nextcloudDrive, tree: immichDrive.tree }, /drive: one of webdav or tree/);
  refused(immichAuth, { ...immichDrive, auth: 'other' }, /"other" is not an api\.auth id/);
  refused({ ...immichAuth, principal: 'admin' }, immichDrive, /is not a person's own key/);
  refused(immichAuth, { ...nextcloudDrive }, /a user name is sent only with the basic scheme/);
  refused(nextcloudAuth, { ...nextcloudDrive, colour: 'blue' }, /unknown field "colour"/);
  refused(nextcloudAuth, { ...nextcloudDrive, view: 'music' }, /drive\.view/);
  // Variables: never the key itself, nothing but vault values and who the person is (file values in upload forms only).
  refused(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, path: '/dav/${vault.key}' } }, /\$\{vault\.key\} is the key itself/);
  refused(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, path: '/dav/${person.email}' } }, /\$\{person\.email\} is not filled in here/);
  refused(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, path: '/dav/${secret.admin}' } }, /\$\{secret\.admin\} is not filled in here/);
  const fileInPath = clone(immichDrive);
  fileInPath.tree[0].files.download = '/api/assets/${file.name}';
  refused(immichAuth, fileInPath, /\$\{file\.name\} is not filled in here/);
  // Paths stay on the app.
  refused(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, path: 'https://elsewhere.example/dav' } }, /must be a path on the app/);
  refused(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, path: '/dav/../admin' } }, /must be a path on the app/);
  refused(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, open: '//elsewhere.example/x?dir={dir}' } }, /must be a page of the app/);
  refused(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, open: '/x?dir={dir}#top' } }, /must be a page of the app/);
  const queryInPath = clone(immichDrive);
  queryInPath.tree[1].each!.path = '/api/albums?shared=true';
  refused(immichAuth, queryInPath, /no query: use query:/);
  // {id} stands where an item is; {dir} only in webdav.open.
  const idInList = clone(immichDrive);
  idInList.tree[0].files.path = '/api/search/{id}';
  refused(immichAuth, idInList, /\{id\} stands only for an item's id/);
  const idInEach = clone(immichDrive);
  idInEach.tree[1].each!.path = '/api/albums/{id}';
  refused(immichAuth, idInEach, /\{id\} stands only for an item's id/);
  const dirInTree = clone(immichDrive);
  dirInTree.tree[0].files.open = '/photos/{dir}';
  refused(immichAuth, dirInTree, /\{dir\} is only for webdav\.open/);
  refused(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, path: '/dav/{dir}' } }, /\{id\} and \{dir\} are only for webdav\.open/);
  refused(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, open: '/f/{id}' } }, /there is no \{id\}/);
  // Options that don't go together.
  const twice = clone(paperlessDrive);
  twice.tree[1].folder = 'all documents';
  refused(paperlessAuth, twice, /"all documents" is used twice/);
  const uploadToEach = clone(paperlessDrive);
  (uploadToEach.tree[1] as Record<string, unknown>).upload = paperlessDrive.tree[0].upload;
  refused(paperlessAuth, uploadToEach, /a file is sent to a folder of files/);
  const bodyOnGet = clone(immichDrive);
  delete (bodyOnGet.tree[0].files as Record<string, unknown>).method;
  refused(immichAuth, bodyOnGet, /a body is sent with method: POST only/);
  const bothPagings = clone(paperlessDrive);
  (bothPagings.tree[0].files as Record<string, unknown>).page = { param: 'page' };
  refused(paperlessAuth, bothPagings, /next or page, not both/);
  const bigBody = clone(immichDrive);
  bigBody.tree[0].files.body = { filler: 'x'.repeat(5000) } as never;
  refused(immichAuth, bigBody, /at most 4096 bytes/);
  const namesWithoutTags = clone(paperlessDrive);
  delete (namesWithoutTags.tree[0].files as Record<string, unknown>).tags;
  refused(paperlessAuth, namesWithoutTags, /names for tags need tags:/);
  const protoField = clone(immichDrive);
  protoField.tree[0].files.name = '__proto__.x';
  refused(immichAuth, protoField, /may not name __proto__/);
  const tooMany = clone(paperlessDrive);
  tooMany.tree = Array.from({ length: 9 }, (_, index) => ({ ...paperlessDrive.tree[0], folder: `Folder ${index}` }));
  refused(paperlessAuth, tooMany, /drive\.tree/);
  const badName = clone(paperlessDrive);
  badName.tree[0].folder = 'a/b';
  refused(paperlessAuth, badName, /a folder name is 1–64 printable characters/);
  // The app's folder's own name keeps the same rule.
  for (const name of ['a/b', '..', '.hidden', 'a\\b', ' Photos']) {
    refused(nextcloudAuth, { ...nextcloudDrive, name }, /a folder name is 1–64 printable characters/);
  }
});

test('an installed app\'s frozen copy loads whatever its drive: says; only a readable one gives a folder', () => {
  const frozen = (drive: unknown) => ({
    manifest: yaml(appDocument({ requires: { youeye: '>=0.11.0' }, api: { auth: [immichAuth] }, drive })),
    setups: { 'setup/api-user.yaml': yaml(apiUserSetup['setup/api-user.yaml']) },
  });
  // A newer format's field, a broken rule, or a drive: that is not even an object: the app loads, with no folder.
  for (const drive of [{ ...immichDrive, sort: 'newest' }, { ...immichDrive, auth: 'gone' }, 'yes', [1, 2]]) {
    const manifest = loadFrozenApp(frozen(drive));
    assert.equal(manifest.drive, undefined, JSON.stringify(drive));
    assert.equal(manifest.metadata.id, 'demo');
  }
  assert.deepEqual(loadFrozenApp(frozen(immichDrive)).drive, immichDrive);
  // An app frozen before drive: existed loads as before.
  const before = loadFrozenApp({ manifest: yaml(appDocument()), setups: {} });
  assert.equal(before.drive, undefined);
  assert.equal(readDriveDeclaration({}), null);
});

test('drive: variables are not checked as the app\'s own (person and vault values are fine there)', () => {
  // ${person.username} anywhere else in youeye-app.yaml is refused; in drive: it is Drive's to fill in.
  assert.throws(() => parseAppSource(source(nextcloudAuth, nextcloudDrive, { env: { WHO: '${person.username}' } })), AppFormatError);
  parseAppSource(source(nextcloudAuth, { ...nextcloudDrive, webdav: { ...nextcloudDrive.webdav, path: '/remote.php/dav/files/${person.username}' } }));
});
