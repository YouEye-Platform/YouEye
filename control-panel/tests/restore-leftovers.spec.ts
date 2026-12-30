/**
 * What a failed or cut-off app restore leaves on Data (`lib/backup/leftovers.ts`), on a real folder tree: the copies from
 * before a restore go only by the app's exact id, staging folders only when idle and unused, and nothing follows a link.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import {
  listAppRestoreCopies, parseCopyName, removeAppRestoreCopy, removeCopiesOfApp, restoreCopiesHint, spineBackupActive,
  STAGING_IDLE_MS, sweepStaging, withRestoreCopiesHint,
} from '../src/lib/backup/leftovers';

const UUID = '0b0f3f3a-5a55-4a38-9b1f-2d3c4b5a6978';
const copyName = (app: string, time = '2026-12-25T10-20-30') => `app-${app}-${time}-${UUID}`;
const MINUTE = 60_000;
const root = path.join(import.meta.dirname, '..');

async function tree(t: test.TestContext) {
  const base = await mkdtemp(path.join(tmpdir(), 'restore-leftovers-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const copies = path.join(base, '.rollback');
  const staging = ['create', 'restore'].map(kind => path.join(base, '.staging', kind));
  for (const folder of [copies, ...staging]) await mkdir(folder, { recursive: true });
  const copy = async (name: string, bytes = 10) => {
    const folder = path.join(copies, name, 'youeye', 'apps', 'x');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'archive.tar.enc'), Buffer.alloc(bytes));
  };
  const stage = async (kind: 'create' | 'restore', name: string) => {
    const folder = path.join(base, '.staging', kind, name, 'volumes');
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'data'), 'x');
    return path.join(base, '.staging', kind, name);
  };
  /** A sweep as if it ran `minutes` from now: what the test wrote is that old. */
  const sweep = (minutes: number, busy: () => boolean = () => false) =>
    sweepStaging({ roots: staging, now: () => Date.now() + minutes * MINUTE, busy });
  return { base, copies, staging, copy, stage, sweep, names: () => readdir(copies).then(list => list.sort()) };
}

test('a copy is an app\'s only by its whole name', () => {
  assert.deepEqual(parseCopyName(copyName('hermes')), { appId: 'hermes', madeAt: '2026-12-25T10:20:30.000Z' });
  assert.equal(parseCopyName(copyName('hermes-agent'))?.appId, 'hermes-agent');
  // An app whose id looks like the start of another copy's name.
  assert.equal(parseCopyName(copyName('a-2026-01-01'))?.appId, 'a-2026-01-01');
  for (const name of ['app-hermes', `app-hermes-2026-12-25T10-20-30`, `hermes-2026-12-25T10-20-30-${UUID}`,
    `app-../x-2026-12-25T10-20-30-${UUID}`, `app-hermes-2026-13-45T10-20-30-${UUID}`, `${copyName('hermes')}/..`]) {
    assert.equal(parseCopyName(name), null, name);
  }
});

test('an app restored or removed with its data takes its own copies along, not those of an app with a longer name', async t => {
  const f = await tree(t);
  for (const name of [copyName('hermes'), copyName('hermes', '2026-12-01T00-00-00'), copyName('hermes-agent')]) await f.copy(name);
  await mkdir(path.join(f.copies, 'app-hermes-something-else'));
  assert.equal((await removeCopiesOfApp('hermes', { root: f.copies })).length, 2);
  assert.deepEqual(await f.names(), [copyName('hermes-agent'), 'app-hermes-something-else'].sort());
});

test('a copy a later restore made stays', async t => {
  const f = await tree(t);
  await f.copy(copyName('hermes', '2026-12-25T10-20-30'));
  await f.copy(copyName('hermes', '2026-12-26T10-20-30'));
  await removeCopiesOfApp('hermes', { root: f.copies, madeBefore: Date.parse('2026-12-26T00:00:00Z') });
  assert.deepEqual(await f.names(), [copyName('hermes', '2026-12-26T10-20-30')]);
});

test('the list has each copy with its size, newest first, and leaves out links and other folders', async t => {
  const f = await tree(t);
  await f.copy(copyName('hermes', '2026-12-01T00-00-00'), 100);
  await f.copy(copyName('wiki'), 250);
  await mkdir(path.join(f.copies, 'other'));
  await symlink(f.staging[0], path.join(f.copies, copyName('linked')));
  assert.deepEqual((await listAppRestoreCopies(f.copies)).map(({ appId, sizeBytes }) => [appId, sizeBytes]), [['wiki', 250], ['hermes', 100]]);
  assert.deepEqual(await listAppRestoreCopies(path.join(f.base, 'missing')), []);
});

test('only a real copy is removed, and never through a link', async t => {
  const f = await tree(t);
  await f.copy(copyName('hermes'));
  const outside = path.join(f.base, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'keep'), 'x');
  await symlink(outside, path.join(f.copies, copyName('linked')));
  // Inside a copy too: the link goes, what it points at stays.
  await symlink(outside, path.join(f.copies, copyName('hermes'), 'link'));
  assert.equal(await removeAppRestoreCopy(copyName('linked'), f.copies), false);
  assert.deepEqual(await removeCopiesOfApp('linked', { root: f.copies }), []);
  assert.equal(await removeAppRestoreCopy('../outside', f.copies), false);
  assert.equal(await removeAppRestoreCopy(copyName('hermes'), f.copies), true);
  assert.equal(await removeAppRestoreCopy(copyName('hermes'), f.copies), false);
  assert.ok(existsSync(path.join(outside, 'keep')));
  // The folder of copies itself a link: nothing in it is touched.
  await f.copy(copyName('wiki'));
  await symlink(f.copies, path.join(f.base, 'link'));
  assert.equal(await removeAppRestoreCopy(copyName('wiki'), path.join(f.base, 'link')), false);
});

test('a refusal for space names what the copies take and where they go; any other reason stays as it is', async t => {
  const f = await tree(t);
  const reason = 'not enough free space on Data for a backup (needs about 3.0 GB, 1.0 GB free): free some space first';
  assert.equal(await withRestoreCopiesHint(reason, f.copies), reason, 'no copies');
  await f.copy(copyName('hermes'), 5 * 1024 ** 2);
  await f.copy(copyName('wiki'), 7 * 1024 ** 2);
  assert.equal(await withRestoreCopiesHint(reason, f.copies),
    `${reason}. Copies of apps from before a restore take 12 MB: they can be removed in Settings → Backup`);
  assert.equal(await withRestoreCopiesHint('Backup of wiki failed', f.copies), 'Backup of wiki failed');
  assert.match(await restoreCopiesHint(f.copies), /12 MB/);
});

test('staging that a cut-off backup or restore left goes once nothing wrote to it for 15 minutes', async t => {
  const f = await tree(t);
  await f.stage('create', 'core-2026-12-25T10-20-30');
  await f.stage('restore', `app-hermes-2026-12-25T10-20-30-${UUID}`);
  await writeFile(path.join(f.staging[0], 'a-file'), 'x');
  assert.deepEqual(await f.sweep(14), { removed: [], left: [], busy: false });
  assert.deepEqual((await f.sweep(16)).removed, ['core-2026-12-25T10-20-30', `app-hermes-2026-12-25T10-20-30-${UUID}`]);
  assert.deepEqual(await readdir(f.staging[0]), ['a-file'], 'only folders go');
  assert.deepEqual(await readdir(f.staging[1]), []);
});

test('staging stays while something deep in it is written, and files unpacked with an old time count as new', async t => {
  const f = await tree(t);
  const written = await f.stage('create', 'app-wiki-2026-12-25T10-20-30');
  const soon = new Date(Date.now() + 10 * MINUTE);
  await utimes(path.join(written, 'volumes', 'data'), soon, soon);
  assert.deepEqual((await f.sweep(16)).removed, []);
  const old = new Date('2020-01-01');
  await utimes(path.join(written, 'volumes', 'data'), old, old);
  for (const folder of [path.join(written, 'volumes'), written]) await utimes(folder, old, old);
  assert.deepEqual((await f.sweep(0)).removed, [], 'unpacked just now');
  assert.equal((await f.sweep(STAGING_IDLE_MS / MINUTE + 1)).removed.length, 1);
});

test('while a backup or restore runs no staging goes, also one that begins during the sweep', async t => {
  const f = await tree(t);
  for (const name of ['a', 'b', 'c']) await f.stage('restore', name);
  assert.deepEqual(await f.sweep(60, () => true), { removed: [], left: [], busy: true });
  let asked = 0;
  assert.deepEqual(await f.sweep(60, () => ++asked > 1), { removed: ['a'], left: [], busy: true });
  assert.deepEqual(await readdir(f.staging[1]), ['b', 'c']);
});

test('the sweep never goes through a link or outside its two folders', async t => {
  const f = await tree(t);
  const outside = path.join(f.base, 'outside');
  await mkdir(path.join(outside, 'create', 'folder'), { recursive: true });
  await mkdir(path.join(f.base, '.staging', 'other', 'folder'), { recursive: true });
  await symlink(path.join(outside, 'create'), path.join(f.staging[1], 'linked'));
  await symlink(outside, path.join(await f.stage('restore', 'with-link'), 'link'));
  assert.deepEqual((await f.sweep(60)).removed, ['with-link']);
  assert.ok(existsSync(path.join(outside, 'create', 'folder')));
  assert.ok(existsSync(path.join(f.base, '.staging', 'other', 'folder')));
  assert.deepEqual(await readdir(f.staging[1]), ['linked']);
  // `.staging`, or one of its two folders, itself a link.
  await rm(f.staging[1], { recursive: true });
  await symlink(path.join(outside, 'create'), f.staging[1]);
  await mkdir(path.join(f.base, 'second'));
  await symlink(outside, path.join(f.base, 'second', '.staging'));
  const swept = await sweepStaging({ roots: [f.staging[1], path.join(f.base, 'second', '.staging', 'create')],
    now: () => Date.now() + 60 * MINUTE, busy: () => false });
  assert.deepEqual(swept.removed, []);
  assert.ok(existsSync(path.join(outside, 'create', 'folder')));
});

test('a backup Spine still makes counts as running; a status left by a Spine that stopped does not for ever', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  assert.equal(spineBackupActive({ status: 'encrypting', updated_at: '2026-12-25T10:00:00Z' }, now), true);
  assert.equal(spineBackupActive({ status: 'encrypting', updated_at: '2026-12-24T10:00:00Z' }, now), false);
  for (const status of ['idle', 'completed', 'failed']) assert.equal(spineBackupActive({ status, updated_at: '2026-12-25T11:59:00Z' }, now), false);
  assert.equal(spineBackupActive(null, now), false);
});

const require = createRequire(import.meta.url);
function load(file: string, mocks: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  const exports: Record<string, any> = {};
  new Function('require', 'exports', output)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name.startsWith('node:')) return require(name);
    throw new Error(`Unexpected dependency ${name} in ${file}`);
  }, exports);
  return exports;
}

function copiesRoute(options: { admin?: boolean; csrf?: boolean; running?: boolean } = {}) {
  const removed: string[] = [];
  const route = load('src/app/api/backup/restore-copies/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/auth': { getSession: async () => ({ isAdmin: options.admin !== false }), verifyCSRFToken: async () => options.csrf !== false },
    '@/lib/backup/leftovers': {
      parseCopyName,
      listAppRestoreCopies: async () => [
        { id: copyName('hermes'), appId: 'hermes', madeAt: '2026-12-25T10:20:30.000Z', sizeBytes: 5 },
        { id: copyName('gone'), appId: 'gone', madeAt: '2026-12-24T10:20:30.000Z', sizeBytes: 6 }],
      removeAppRestoreCopy: async (id: string) => { removed.push(id); return true; },
    },
    '@/lib/backup/platform-backup': { isBackupOrRestoreRunning: () => options.running === true },
    '@/lib/market/frozen-manifest': { readInstalledAppManifest: async (appId: string) => {
      if (appId === 'gone') throw new Error('not installed');
      return { metadata: { name: 'Hermes' } };
    } },
  });
  const post = async (body: unknown) => {
    const response: Response = await route.POST(new Request('https://cp.example.test/', { method: 'POST', headers: { 'X-CSRF-Token': 't' }, body: JSON.stringify(body) }));
    return { status: response.status, body: await response.json() };
  };
  return { get: async () => { const response: Response = await route.GET(); return { status: response.status, body: await response.json() }; }, post, removed };
}

test('an admin lists the copies by app name and removes one; not during a restore, not without the token', async () => {
  const f = copiesRoute();
  assert.deepEqual((await f.get()).body.copies.map((copy: { appName: string }) => copy.appName), ['Hermes', 'gone']);
  assert.equal((await f.post({ action: 'remove', id: copyName('hermes') })).status, 200);
  assert.deepEqual(f.removed, [copyName('hermes')]);
  for (const body of [null, {}, { action: 'remove' }, { action: 'remove', id: '../../x' }, { id: copyName('hermes') }]) {
    assert.equal((await f.post(body)).status, 400);
  }
  const running = copiesRoute({ running: true });
  assert.deepEqual((await running.get()).body, { copies: [], running: true });
  assert.deepEqual([(await running.post({ action: 'remove', id: copyName('hermes') })).body.code, running.removed.length], ['busy', 0]);
  for (const refused of [copiesRoute({ admin: false }), copiesRoute({ csrf: false })]) {
    assert.equal((await refused.post({ action: 'remove', id: copyName('hermes') })).status, 403);
    assert.deepEqual(refused.removed, []);
  }
  assert.equal((await copiesRoute({ admin: false }).get()).status, 403);
});

test('a restore made of several steps counts as running from the request to its end, and gives it back once', async () => {
  const { holdBackupOperations, isBackupOrRestoreRunning } = await import('../src/lib/backup/platform-backup');
  assert.equal(isBackupOrRestoreRunning(), false);
  const [first, second] = [holdBackupOperations(), holdBackupOperations()];
  first(); first();
  assert.equal(isBackupOrRestoreRunning(), true);
  second();
  assert.equal(isBackupOrRestoreRunning(), false);
  const route = readFileSync(path.join(root, 'src/app/api/backup/restore/route.ts'), 'utf8');
  assert.match(route, /= holdBackupOperations\(\);[\s\S]*finally \{[\s\S]*?\breleaseOperations\(\);/);
});

function removalRoute(options: { dataRemoved?: boolean | null; success?: boolean; unresolved?: string[]; forRestore?: boolean }) {
  const forgotten: Array<{ appId: string; madeBefore: number }> = [];
  const route = load('src/app/api/market/uninstall/route.ts', {
    'next/server': { NextResponse: Response },
    '@/lib/market/uninstaller': { uninstallApp: async () => ({ success: options.success !== false, errors: [], verification: { dataRemoved: options.dataRemoved ?? null } }) },
    '@/lib/events/emitter': { emitEvent() {} }, '@/lib/auth/rbac': { requireAdmin: async () => ({}) },
    '@/lib/auth/session': { verifyCSRFToken: async () => true },
    '@/lib/market/install-tracker': { isRestoreInstallCleanupPending: () => options.forRestore === true, logOperationFailure() {} },
    '@/lib/market/update-admission': { withUserOperationLockWait: (work: () => unknown) => work() },
    '@/lib/http/lifecycle-busy': {}, '@/lib/incus/app-network': {},
    '@/lib/market/app-queue': { holdAppJobs: () => ({ cancel: () => [], release() {} }) },
    '@/lib/market/update-removal': { pendingRemovalUpdate: () => null },
    '@/lib/market/reconciler': { cleanupAppByScan: async () => ({ repaired: [], unresolved: options.unresolved ?? [] }) },
    '@/lib/backup/leftovers': { removeCopiesOfApp: async (appId: string, { madeBefore }: { madeBefore: number }) => { forgotten.push({ appId, madeBefore }); } },
  });
  return async (body: Record<string, unknown>) => {
    await route.POST(new Request('https://cp.example.test/', { method: 'POST', body: JSON.stringify({ appId: 'hermes', ...body }) }));
    return forgotten.map(item => item.appId);
  };
}

test('only a removal that an admin asked for with the data, and that ended well, takes the copies along', async () => {
  assert.deepEqual(await removalRoute({ dataRemoved: true })({ keepData: false }), ['hermes']);
  assert.deepEqual(await removalRoute({ dataRemoved: true })({}), []);
  assert.deepEqual(await removalRoute({ dataRemoved: false })({ keepData: false }), []);
  assert.deepEqual(await removalRoute({ dataRemoved: true, success: false })({ keepData: false }), []);
  assert.deepEqual(await removalRoute({})({ keepData: false, force: true }), ['hermes']);
  assert.deepEqual(await removalRoute({})({ force: true }), []);
  assert.deepEqual(await removalRoute({ unresolved: ['data:hermes'] })({ keepData: false, force: true }), []);
  assert.deepEqual(await removalRoute({ forRestore: true })({ keepData: false, force: true }), []);
});

test('Settings lists the copies in all five languages and asks before it removes one', () => {
  const client = readFileSync(path.join(root, 'src/components/settings-shell/backup-client.tsx'), 'utf8');
  const used = [...client.matchAll(/t\("copies\.(\w+)"/g)].map(match => match[1]);
  assert.ok(used.includes('confirm') && used.includes('noSpaceWithCopies'));
  for (const language of ['en', 'ru', 'es', 'de', 'fr']) {
    const messages = JSON.parse(readFileSync(path.join(root, `messages/${language}.json`), 'utf8')).settingsServer.backups.copies;
    for (const key of used) assert.ok(messages[key], `${language}: ${key}`);
  }
  assert.match(client, /onClick=\{\(\) => setCopyToRemove\(copy\)\}/);
  assert.match(client, /<ConfirmDialog open=\{Boolean\(copyToRemove\)\}[^\n]*destructive onConfirm=\{\(\) => void removeCopy\(\)\}/);
  const startup = readFileSync(path.join(root, 'src/instrumentation.ts'), 'utf8');
  assert.match(startup, /startStagingSweep\(\);/);
});
