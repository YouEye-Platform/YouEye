import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as storagePlaces from '../src/lib/storage-places';
import { withRealOperations } from './fixtures/update-provider-harness';

// Household access: every file in a shared folder can be changed by every app that uses it. Spine's pass gives the
// household group access; the Control Panel asks for it after an install, after a shared folder restore, at its start
// and every hour, and marks a folder done on its volume so the hourly pass skips it. Nothing of it ever throws into
// an install or a restore.
const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const nodeRequire = createRequire(import.meta.url);

function load(file: string, mocks: Record<string, unknown>): Record<string, any> {
  const output = ts.transpileModule(readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const exports = {};
  new Function('require', 'exports', output)(withRealOperations((name: string): any => {
    if (name in mocks) return mocks[name];
    if (name.startsWith('node:')) return nodeRequire(name);
    if (/(^|\/)storage-places$/.test(name)) return storagePlaces;
    throw new Error(`Unexpected import: ${name}`);
  }), exports);
  return exports;
}

class SpineAPIError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

type Status = { state: string; remove?: boolean; files?: number; error?: string; volume_created_at?: string };

const CREATED = '2026-12-01T10:00:00Z';

function world(options: { markers?: Record<string, string>; spine?: Record<string, Status>; oldSpine?: boolean; incusDown?: boolean;
  startAs?: string; spineDown?: boolean; onStart?: (markers: Record<string, string>) => void;
  afterRead?: (markers: Record<string, string>) => void; slowStatus?: Promise<void> } = {}) {
  const calls: string[] = [];
  const markers: Record<string, string> = { 'ye-shared-media': '', ...options.markers };
  const spine: Record<string, Status> = { ...options.spine };
  const refuseOld = () => { if (options.oldSpine) throw new SpineAPIError('Request failed with status 404', 404); };
  const access = load('src/lib/market/shared-folder-access.ts', {
    '@/lib/spine/client': {
      SpineAPIError,
      spineClient: {
        sharedFolderAccess: async (pool: string, volume: string) => {
          calls.push(`spine status ${pool}/${volume}`);
          await options.slowStatus;
          refuseOld();
          return { pool, volume, remove: false, files: 0, changed: 0, errors: 0, ...(spine[volume] ?? { state: 'none' }) };
        },
        startSharedFolderAccess: async (pool: string, volume: string, remove: boolean) => {
          calls.push(`spine start ${pool}/${volume}${remove ? ' remove' : ''}`);
          refuseOld();
          if (options.spineDown) throw new SpineAPIError('Request failed with status 500', 500);
          options.onStart?.(markers);
          spine[volume] = { state: options.startAs ?? 'running', remove, volume_created_at: CREATED };
          return { pool, volume, files: 0, changed: 0, errors: 0, ...spine[volume] };
        },
      },
    },
    './storage': {
      sharedFolderAccessMarker: async (_pool: string, volume: string) => {
        if (options.incusDown) throw new Error('Incus is not answering');
        const found = volume in markers ? { marker: markers[volume], created: CREATED } : null;
        const after = options.afterRead;
        options.afterRead = undefined;
        after?.(markers);
        return found;
      },
      setSharedFolderAccessMarker: async (pool: string, volume: string, marker: string, expected?: string) => {
        if (markers[volume] === marker) return true;
        if (expected !== undefined && markers[volume] !== expected) {
          calls.push(`marker ${pool}/${volume} not ${marker || '(none)'}: it is ${markers[volume] || '(none)'}`);
          return false;
        }
        calls.push(`marker ${pool}/${volume} ${marker || '(none)'}`);
        markers[volume] = marker;
        return true;
      },
      listSharedFolderVolumes: async () => Object.entries(markers).map(([name, marker]) => ({
        group: name.replace('ye-shared-', ''), pool: 'default', name, usedBy: [], sizeBytes: 0, householdAccess: marker })),
    },
    './update-admission': { outsideOperation: (work: () => unknown) => { calls.push('outside the operation'); return work(); } },
  });
  return { access, calls, markers, spine };
}

test('a folder marked done is ready without asking Spine', async () => {
  const { access, calls } = world({ markers: { 'ye-shared-media': '1' } });
  assert.deepEqual(await access.ensureSharedFolderAccess('default', 'ye-shared-media'), { state: 'ready' });
  assert.deepEqual(calls, []);
});

test('a folder without the marker gets its pass; one Spine finished is marked done', async () => {
  const { access, calls } = world();
  assert.deepEqual(await access.ensureSharedFolderAccess('default', 'ye-shared-media'), { state: 'running', files: 0 });
  // Asked again while it runs: it goes on, nothing new starts.
  assert.deepEqual(await access.ensureSharedFolderAccess('default', 'ye-shared-media'), { state: 'running', files: 0 });
  assert.deepEqual(calls, ['spine status default/ye-shared-media', 'spine start default/ye-shared-media', 'spine status default/ye-shared-media']);

  const done = world({ spine: { 'ye-shared-media': { state: 'done', files: 12, volume_created_at: CREATED } } });
  assert.deepEqual(await done.access.ensureSharedFolderAccess('default', 'ye-shared-media'), { state: 'ready', files: 12 });
  assert.deepEqual(done.calls, ['spine status default/ye-shared-media', 'marker default/ye-shared-media 1']);
});

test('a pass done on an older volume of the same name, or a remove pass, does not count: the pass starts again', async () => {
  for (const status of [{ state: 'done', volume_created_at: '2026-11-01T00:00:00Z' }, { state: 'done', remove: true, volume_created_at: CREATED },
    { state: 'failed', error: 'stopped before it finished', volume_created_at: CREATED }, { state: 'waiting', volume_created_at: CREATED }]) {
    const { access, calls } = world({ spine: { 'ye-shared-media': status } });
    await access.ensureSharedFolderAccess('default', 'ye-shared-media');
    assert.deepEqual(calls, ['spine status default/ye-shared-media', 'spine start default/ye-shared-media'], JSON.stringify(status));
  }
});

test('a folder no app runs on waits; an older Spine leaves it unavailable and unmarked; nothing ever throws', async () => {
  const waiting = world({ startAs: 'waiting' });
  assert.deepEqual(await waiting.access.ensureSharedFolderAccess('default', 'ye-shared-media'), { state: 'waiting' });
  const old = world({ oldSpine: true });
  assert.deepEqual(await old.access.ensureSharedFolderAccess('default', 'ye-shared-media'), { state: 'unavailable' });
  assert.equal(old.markers['ye-shared-media'], '');
  const down = world({ incusDown: true });
  assert.deepEqual(await down.access.ensureSharedFolderAccess('default', 'ye-shared-media'), { state: 'failed', error: 'Incus is not answering' });
  assert.equal((await world().access.ensureSharedFolderAccess('default', 'ye-shared-books')).state, 'failed');
});

test('the hourly pass skips folders marked done, asks for the others, and takes access off where the remove did not finish', async () => {
  const { access, calls } = world({
    markers: { 'ye-shared-media': '1', 'ye-shared-books': '', 'ye-shared-photos': 'removed', 'ye-shared-music': 'removed' },
    spine: { 'ye-shared-photos': { state: 'done', remove: true, volume_created_at: CREATED },
      'ye-shared-music': { state: 'failed', remove: true, error: 'stopped before it finished', volume_created_at: CREATED } },
  });
  await access.ensureAllSharedFolderAccess();
  assert.deepEqual(calls, ['spine status default/ye-shared-books', 'spine start default/ye-shared-books',
    'spine status default/ye-shared-photos', 'spine status default/ye-shared-music', 'spine start default/ye-shared-music remove']);
});

test('a folder taken off whose remove pass never ran here, ran on an older volume, or was stopped gets it again', async () => {
  for (const status of [undefined, { state: 'done', remove: true, volume_created_at: '2026-11-01T00:00:00Z' },
    { state: 'done', volume_created_at: CREATED }, { state: 'waiting', remove: true, volume_created_at: CREATED }]) {
    const { access, calls } = world({ markers: { 'ye-shared-media': 'removed' }, spine: status ? { 'ye-shared-media': status } : {} });
    assert.equal((await access.ensureSharedFolderAccess('default', 'ye-shared-media')).state, 'removing', JSON.stringify(status));
    assert.deepEqual(calls, ['spine status default/ye-shared-media', 'spine start default/ye-shared-media remove'], JSON.stringify(status));
  }
  // Waiting for an app to run, it says so.
  const waiting = world({ markers: { 'ye-shared-media': 'removed' }, spine: { 'ye-shared-media': { state: 'waiting', remove: true, volume_created_at: CREATED } } });
  assert.deepEqual(await waiting.access.householdAccessStatus('default', 'ye-shared-media'), { state: 'waiting' });
});

test('a pass that finishes while the owner takes access off never marks the folder done, nor stops the remove', async () => {
  // The owner's remove lands right after the marker was read.
  const done = world({ spine: { 'ye-shared-media': { state: 'done', volume_created_at: CREATED } },
    afterRead: markers => { markers['ye-shared-media'] = 'removed'; } });
  assert.equal((await done.access.ensureSharedFolderAccess('default', 'ye-shared-media')).state, 'removing');
  assert.equal(done.markers['ye-shared-media'], 'removed');
  assert.deepEqual(done.calls, ['spine status default/ye-shared-media', 'marker default/ye-shared-media not 1: it is removed',
    'spine status default/ye-shared-media', 'spine start default/ye-shared-media remove']);
  // Or while the pass was being asked for: the add Spine started would stop the remove, so the remove is asked again.
  const started = world({ onStart: markers => { markers['ye-shared-media'] = 'removed'; } });
  assert.equal((await started.access.ensureSharedFolderAccess('default', 'ye-shared-media')).state, 'removing');
  assert.deepEqual(started.calls, ['spine status default/ye-shared-media', 'spine start default/ye-shared-media',
    'spine status default/ye-shared-media', 'spine start default/ye-shared-media remove']);
});

test('what is decided about one folder is decided one at a time: the owner\'s remove waits for an install\'s ask', async () => {
  let answer!: () => void;
  const { access, calls, markers } = world({ markers: { 'ye-shared-books': '' },
    spine: { 'ye-shared-media': { state: 'done', volume_created_at: CREATED } },
    slowStatus: new Promise<void>(resolve => { answer = resolve; }) });
  const asked = access.ensureSharedFolderAccess('default', 'ye-shared-media');
  const removed = access.setSharedFolderHouseholdAccess('default', 'ye-shared-media', true);
  const other = access.ensureSharedFolderAccess('default', 'ye-shared-books');
  try {
    await new Promise(resolve => setImmediate(resolve));
    // The remove has not touched the marker while the ask waits for Spine; another folder is not held up by it.
    assert.deepEqual(calls, ['spine status default/ye-shared-media', 'spine status default/ye-shared-books']);
  } finally {
    answer();
  }
  assert.deepEqual(await asked, { state: 'ready', files: 0 });
  assert.equal((await removed).state, 'removing');
  await other;
  assert.equal(markers['ye-shared-media'], 'removed');
  assert.deepEqual(calls.filter(call => call.includes('ye-shared-media')), ['spine status default/ye-shared-media',
    'marker default/ye-shared-media 1', 'marker default/ye-shared-media removed', 'spine start default/ye-shared-media remove']);
});

test('a restored folder loses its marker and gets its pass again', async () => {
  const { access, calls } = world({ markers: { 'ye-shared-media': '1' }, spine: { 'ye-shared-media': { state: 'done', volume_created_at: CREATED } } });
  // Spine forgets the folder's passes on a restore; a status it still had would be for the old volume.
  await access.sharedFolderRestored('default', 'ye-shared-media');
  assert.deepEqual(calls.slice(0, 1), ['marker default/ye-shared-media (none)']);
  const fresh = world({ markers: { 'ye-shared-media': '1' } });
  assert.deepEqual(await fresh.access.sharedFolderRestored('default', 'ye-shared-media'), { state: 'running', files: 0 });
  assert.deepEqual(fresh.calls, ['marker default/ye-shared-media (none)', 'spine status default/ye-shared-media', 'spine start default/ye-shared-media']);
  // Taken off before the restore (Spine keeps that marker): the restored copy gets the remove pass.
  const off = world({ markers: { 'ye-shared-media': 'removed' } });
  assert.deepEqual(await off.access.sharedFolderRestored('default', 'ye-shared-media'), { state: 'removing', files: 0 });
  assert.deepEqual(off.calls, ['marker default/ye-shared-media not (none): it is removed', 'spine status default/ye-shared-media',
    'spine start default/ye-shared-media remove']);
  assert.equal(off.markers['ye-shared-media'], 'removed');
});

test('taken off, a folder stays off; given back, its pass runs again', async () => {
  const { access, calls, markers, spine } = world({ markers: { 'ye-shared-media': '1' } });
  assert.deepEqual(await access.setSharedFolderHouseholdAccess('default', 'ye-shared-media', true), { state: 'removing', files: 0 });
  assert.deepEqual(calls, ['marker default/ye-shared-media removed', 'spine start default/ye-shared-media remove']);
  spine['ye-shared-media'] = { state: 'done', remove: true, volume_created_at: CREATED };
  assert.deepEqual(await access.householdAccessStatus('default', 'ye-shared-media'), { state: 'off', files: 0 });
  calls.length = 0;
  await access.ensureAllSharedFolderAccess();
  assert.deepEqual(await access.ensureSharedFolderAccess('default', 'ye-shared-media'), { state: 'off', files: 0 });
  assert.ok(!calls.some(call => call.startsWith('spine start')), calls.join('; '));

  calls.length = 0;
  assert.equal((await access.setSharedFolderHouseholdAccess('default', 'ye-shared-media', false)).state, 'running');
  assert.deepEqual(calls, ['marker default/ye-shared-media (none)', 'spine start default/ye-shared-media']);
  assert.equal(markers['ye-shared-media'], '');
});

test('given again on a folder marked done, a new pass runs over every file (an app may have set its own permissions)', async () => {
  const { access, calls } = world({ markers: { 'ye-shared-media': '1' }, spine: { 'ye-shared-media': { state: 'done', volume_created_at: CREATED } } });
  assert.equal((await access.setSharedFolderHouseholdAccess('default', 'ye-shared-media', false)).state, 'running');
  assert.deepEqual(calls, ['marker default/ye-shared-media (none)', 'spine start default/ye-shared-media']);
});

test('a change Spine cannot be asked for puts the marker back and says why', async () => {
  const old = world({ oldSpine: true, markers: { 'ye-shared-media': '1' } });
  await assert.rejects(old.access.setSharedFolderHouseholdAccess('default', 'ye-shared-media', true), /update the box first/);
  assert.equal(old.markers['ye-shared-media'], '1');
  const down = world({ spineDown: true, markers: { 'ye-shared-media': 'removed' } });
  await assert.rejects(down.access.setSharedFolderHouseholdAccess('default', 'ye-shared-media', false), /status 500/);
  assert.equal(down.markers['ye-shared-media'], 'removed');
  const off = world({ spineDown: true, markers: { 'ye-shared-media': '' } });
  await assert.rejects(off.access.setSharedFolderHouseholdAccess('default', 'ye-shared-media', true), /status 500/);
  assert.equal(off.markers['ye-shared-media'], '');
});

test('the status shown never starts a pass', async () => {
  const { access, calls } = world({ spine: { 'ye-shared-media': { state: 'running', files: 40, volume_created_at: CREATED } } });
  assert.deepEqual(await access.householdAccessStatus('default', 'ye-shared-media'), { state: 'running', files: 40 });
  const none = world();
  // No pass asked for yet (the minute after the Control Panel starts): not 'waiting', which would say no app runs.
  assert.deepEqual(await none.access.householdAccessStatus('default', 'ye-shared-media'), { state: 'pending' });
  const older = world({ spine: { 'ye-shared-media': { state: 'done', volume_created_at: '2026-11-01T00:00:00Z' } } });
  assert.deepEqual(await older.access.householdAccessStatus('default', 'ye-shared-media'), { state: 'pending' });
  const toRemove = world({ markers: { 'ye-shared-media': 'removed' } });
  assert.deepEqual(await toRemove.access.householdAccessStatus('default', 'ye-shared-media'), { state: 'remove-pending' });
  const failed = world({ spine: { 'ye-shared-media': { state: 'failed', error: '2 could not be changed', volume_created_at: CREATED } } });
  assert.deepEqual(await failed.access.householdAccessStatus('default', 'ye-shared-media'),
    { state: 'failed', files: 0, error: '2 could not be changed' });
  assert.ok(![...calls, ...none.calls, ...older.calls, ...toRemove.calls, ...failed.calls].some(call => call.startsWith('spine start') || call.startsWith('marker')));
});

test('after an install its shared folders get their pass in the background, each once, outside the install', async () => {
  const { access, calls } = world({ markers: { 'ye-shared-media': '' } });
  access.requestSharedFolderAccess([
    { pool: 'default', name: 'ye-shared-media', sharedGroup: 'media' },
    { pool: 'default', name: 'ye-shared-media', sharedGroup: 'media' },
    { pool: 'default', name: 'ye-qbittorrent-main-config' },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['outside the operation', 'spine status default/ye-shared-media', 'spine start default/ye-shared-media']);
  access.requestSharedFolderAccess([{ pool: 'default', name: 'ye-memos-main-data' }]);
  assert.equal(calls.length, 3);
});

test('the call sites: install, restore, Control Panel start, the API and Settings', () => {
  // An app update that adds a shared folder (updater.ts, the inventory's addedSharedFolders) records it in the install
  // record's storageVolumes with its sharedGroup, then asks for the pass like an install: after a success, and after a
  // committed update whose later step failed. The ask is in the background and never fails the update.
  const updater = readFileSync(path.join(root, 'src/lib/market/updater.ts'), 'utf8');
  const recorded = updater.search(/installMeta\.storageVolumes = \[\.\.\.\(installMeta\.storageVolumes \?\? \[\]\), \.\.\.addedFolders\.map\(/);
  const afterSuccess = updater.search(/if \(result\.success\) requestAccessOfSharedFolders\(installMeta\.storageVolumes\);/);
  const afterCommitted = updater.search(/if \(committed\) requestAccessOfSharedFolders\(installMeta\.storageVolumes\);/);
  assert.ok(recorded > 0 && afterSuccess > recorded && afterCommitted > afterSuccess, 'recorded at the commit, asked for after it');
  assert.match(updater, /function requestAccessOfSharedFolders\([^)]*\): void \{\n\s+if \(!volumes\?\.some\(\(volume\) => volume\.sharedGroup\)\) return;\n\s+void import\('\.\/shared-folder-access'\)\n\s+\.then\(\(\{ requestSharedFolderAccess \}\) => requestSharedFolderAccess\(volumes\)\)\n\s+\.catch\(/);
  assert.match(readFileSync(path.join(root, '..', 'docs', 'market.md'), 'utf8'), /after an app update \(a folder the update added\)/);

  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
  const engine = read('src/lib/market/engine.ts');
  assert.match(engine, /await activateWaitingConnections\(\);\n\s+\/\/ Its shared folders[^\n]*\n\s+requestSharedFolderAccess\(finalMetadata\?\.storageVolumes \?\? \[\]\);/);
  assert.match(engine, /await activateWaitingConnections\(\);\n\s+requestSharedFolderAccess\(finalMetadata\.storageVolumes \?\? \[\]\);\n\s+return;/);
  assert.match(read('src/instrumentation.ts'), /startSharedFolderAccessPass\(\);/);
  assert.match(read('src/lib/backup/shared-restore.ts'), /await sharedFolderRestored\(pool, `ye-shared-\$\{copy\.group\}`\);/);
  const route = read('src/app/api/shared-folders/route.ts');
  assert.match(route, /householdAccess: await householdAccessStatus\(folder\.pool, folder\.volume\)/);
  assert.match(route, /body\?\.action === 'access'/);
  for (const locale of ['en', 'de', 'es', 'fr', 'ru']) {
    const strings = JSON.parse(read(`messages/${locale}.json`)).settingsApps.sharedFolders;
    for (const key of ['householdReady', 'householdRunning', 'householdPending', 'householdRemovePending', 'householdWaiting', 'householdFailed', 'householdRemoving', 'householdOff', 'householdUnavailable']) {
      assert.equal(typeof strings[key], 'string', `${locale} ${key}`);
    }
  }
});

test('the marker is a user key on the folder\'s volume: set and taken off alone, and only while it is what was read', async () => {
  const config: Record<string, string> = { 'user.youeye.kind': 'shared', 'user.youeye.storage_group': 'media', 'security.shifted': 'true' };
  const patches: Array<Record<string, unknown>> = [];
  const storage = load('src/lib/market/storage.ts', {
    '../incus/server': {
      incusRequest: async (method: string, url: string, body?: { config: Record<string, string> }) => {
        if (method === 'PATCH') {
          // Incus merges the keys into the config; an empty value unsets one.
          patches.push({ url, ...body });
          for (const [key, value] of Object.entries(body?.config ?? {})) {
            if (value) config[key] = value;
            else delete config[key];
          }
          return { type: 'sync', metadata: {} };
        }
        if (url === '/1.0/storage-pools/default/volumes/custom/ye-shared-media') {
          return { type: 'sync', metadata: { name: 'ye-shared-media', type: 'custom', content_type: 'filesystem', description: 'YouEye shared media storage',
            config: { ...config }, created_at: CREATED } };
        }
        return { type: 'error', error_code: 404 };
      },
    },
    './update-admission': { withAppLifecycle: (_app: string, work: () => unknown) => work() },
  });
  assert.equal(storage.HOUSEHOLD_ACCESS_KEY, 'user.youeye.household_access');
  assert.deepEqual(await storage.sharedFolderAccessMarker('default', 'ye-shared-media'), { marker: '', created: CREATED });
  await storage.setSharedFolderAccessMarker('default', 'ye-shared-media', '1');
  assert.deepEqual(await storage.sharedFolderAccessMarker('default', 'ye-shared-media'), { marker: '1', created: CREATED });
  assert.equal(config['security.shifted'], 'true');
  assert.equal(await storage.setSharedFolderAccessMarker('default', 'ye-shared-media', '1'), true); // already so: no write
  // Changed meanwhile: left as it is.
  assert.equal(await storage.setSharedFolderAccessMarker('default', 'ye-shared-media', 'removed', ''), false);
  assert.equal(await storage.setSharedFolderAccessMarker('default', 'ye-shared-media', '', '1'), true);
  assert.deepEqual(patches, [
    { url: '/1.0/storage-pools/default/volumes/custom/ye-shared-media', description: 'YouEye shared media storage', config: { 'user.youeye.household_access': '1' } },
    { url: '/1.0/storage-pools/default/volumes/custom/ye-shared-media', description: 'YouEye shared media storage', config: { 'user.youeye.household_access': '' } },
  ]);
  assert.ok(!('user.youeye.household_access' in config));
  assert.equal(config['user.youeye.storage_group'], 'media');
  // Only a YouEye shared folder has one.
  assert.equal(await storage.sharedFolderAccessMarker('default', 'ye-memos-main-data'), null);
  await assert.rejects(storage.setSharedFolderAccessMarker('default', 'ye-memos-main-data', '1'), /not a YouEye shared folder/);
});
