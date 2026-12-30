import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { FakeSpineAPIError, fakeSpineLeftover, loadSource, loadUpdateProvider, fakeIncus } from './fixtures/update-provider-harness';
import * as appImageFile from '../src/lib/market/app-image-file';
import { ownDatabaseApp } from './fixtures/update-provider-app';
import * as imageStore from '../src/lib/incus/image-store-use';
import * as systemContainerLock from '../src/lib/infrastructure/system-container-lock';
import * as appJobs from '../src/lib/market/app-jobs';
import * as formatVariables from '../src/lib/market/app-format/variables';
import { resultFailureMessage } from '../src/lib/market/update-http';

const SRC = join(import.meta.dirname, '../src');
const DIGEST = 'a'.repeat(64);
const FINGERPRINT = 'f'.repeat(64);
const IMAGE = `ghcr.io/home-assistant/home-assistant@sha256:${DIGEST}`;
/** How Incus describes an OCI image it pulled (client/oci_images.go): the alias, and `<registry>/<repository> (OCI)`. */
const STORED = { fingerprint: FINGERPRINT, cached: false,
  properties: { type: 'oci', id: `home-assistant/home-assistant@sha256:${DIGEST}`, description: 'ghcr.io/home-assistant/home-assistant (OCI)' } };

type Answer = Record<string, unknown>;
const ON_POOL = { expanded_devices: { eth0: { type: 'nic' }, data: { type: 'disk', path: '/data', pool: 'other', source: 'v' },
  root: { type: 'disk', path: '/', pool: 'tank' } } };

/** snapshot.ts over a scripted Incus: `store` is the image list; `operation` answers each read of the download. */
function snapshotWith(options: { store?: unknown[] | (() => unknown[]); operation?: (reads: number) => Answer; post?: Answer;
  rebuild?: (count: number) => Answer; present?: (asked: number) => boolean; rebuildOperation?: (count: number) => Answer;
  instance?: Answer | Error; release?: () => Promise<unknown> } = {}) {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  let reads = 0;
  let rebuilds = 0;
  let asked = 0;
  const incusRequest = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/1.0/images?recursion=1') return { type: 'sync', status_code: 200, metadata: typeof options.store === 'function' ? options.store() : options.store ?? [] };
    if (method === 'POST' && path === '/1.0/images') return options.post ?? { type: 'async', status_code: 100, operation: '/1.0/operations/op-1' };
    if (method === 'GET' && path === '/1.0/operations/op-1') return options.operation?.(++reads) ?? { type: 'error', error_code: 404, status_code: 404 };
    if (method === 'DELETE' && path === '/1.0/operations/op-1') return { type: 'sync', status_code: 200 };
    if (method === 'POST' && path.endsWith('/rebuild')) return options.rebuild?.(++rebuilds) ?? { type: 'sync', status_code: 200 };
    if (method === 'GET' && /^\/1\.0\/images\/[0-9a-f]{64}$/.test(path)) {
      return (options.present?.(++asked) ?? true) ? { type: 'sync', status_code: 200, metadata: STORED }
        : { type: 'error', error_code: 404, status_code: 404, error: 'Image not found' };
    }
    if (method === 'GET' && path === '/1.0/instances/app-home-assistant') {
      if (options.instance instanceof Error) throw options.instance;
      return { type: 'sync', status_code: 200, metadata: options.instance ?? ON_POOL };
    }
    if (method === 'GET' && path.startsWith('/1.0/operations/rebuild-')) {
      return options.rebuildOperation?.(rebuilds) ?? { type: 'sync', status_code: 200, metadata: { status: 'Success' } };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  const snapshot = loadSource('lib/incus/snapshot.ts', (name) => name === './server'
    ? { incusRequest, execShell: async () => ({ exitCode: 0, stdout: '' }), forgetExecPath: () => {} }
    : name === '../spine/client' ? { spineClient: { releaseStoppedInstanceRoot: async (pool: string, container: string) => {
      calls.push({ method: 'SPINE', path: `${pool}/${container}`, body: undefined });
      return options.release ? options.release() : { state: 'clean' };
    } } }
    : name === '../infrastructure/image-fetch-retry' ? { retryImageFetch: (run: () => Promise<unknown>) => run() } : {});
  return { snapshot, calls };
}

const running = (progress: string) => ({ type: 'sync', status_code: 200, metadata: { status: 'Running', metadata: { download_progress: progress } } });
const success = { type: 'sync', status_code: 200, metadata: { status: 'Success', metadata: { fingerprint: FINGERPRINT, size: '123' } } };
const noWait = { sleep: async () => {} };

test('an image already in the store is used as it is: no download', async () => {
  const { snapshot, calls } = snapshotWith({ store: [{ fingerprint: 'b'.repeat(64), properties: { type: 'oci', id: 'other/app@sha256:' + DIGEST, description: 'ghcr.io/other/app (OCI)' } }, STORED] });
  assert.deepEqual(await snapshot.fetchImage(IMAGE, noWait), { fingerprint: FINGERPRINT, reference: IMAGE });
  assert.ok(!calls.some(c => c.method === 'POST'));
  // Docker Hub's images are named the same way.
  const hub = snapshotWith({ store: [{ fingerprint: FINGERPRINT, properties: { type: 'oci', id: `library/caddy@sha256:${DIGEST}`, description: 'docker.io/library/caddy (OCI)' } }] });
  assert.equal((await hub.snapshot.fetchImage(`docker.io/library/caddy@sha256:${DIGEST}`, noWait)).fingerprint, FINGERPRINT);
});

test('a missing image is pulled into the store, its progress passed on, and its fingerprint returned', async () => {
  const { snapshot, calls } = snapshotWith({
    operation: reads => reads === 1 ? running('Retrieving OCI image from registry') : reads === 2 ? running('Retrieving OCI image from registry')
      : reads === 3 ? running('Generating rootfs tarball: 812.5MB (40.2MB/s)') : success,
  });
  const progress: string[] = [];
  const local = await snapshot.fetchImage(IMAGE, { ...noWait, onProgress: (text: string) => progress.push(text) });
  assert.deepEqual(local, { fingerprint: FINGERPRINT, reference: IMAGE });
  assert.deepEqual(calls.find(c => c.method === 'POST')!.body, { source: { type: 'image', mode: 'pull', server: 'https://ghcr.io',
    protocol: 'oci', alias: `home-assistant/home-assistant@sha256:${DIGEST}` } });
  assert.deepEqual(progress, ['Retrieving OCI image from registry', 'Generating rootfs tarball: 812.5MB (40.2MB/s)']);
});

test('a tag is never downloaded or matched in the store: it can move', async () => {
  const tagged = { fingerprint: FINGERPRINT, properties: { type: 'oci', id: 'acme/app:2', description: 'ghcr.io/acme/app (OCI)' } };
  const { snapshot, calls } = snapshotWith({ store: [tagged], operation: () => success });
  assert.equal(await snapshot.findLocalImage('ghcr.io/acme/app:2'), null);
  await assert.rejects(snapshot.fetchImage('ghcr.io/acme/app:2', noWait), /needs a digest-pinned reference/);
  assert.deepEqual(calls, []);
});

test('a finished download Incus no longer lists is read from the store', async () => {
  // The store is empty before the pull; once Incus has forgotten the operation, the image is there.
  let pulled = false;
  const { snapshot } = snapshotWith({
    store: () => pulled ? [STORED] : [],
    operation: () => { pulled = true; return { type: 'error', error_code: 404, status_code: 404 }; },
  });
  assert.equal((await snapshot.fetchImage(IMAGE, noWait)).fingerprint, FINGERPRINT);
  const lost = snapshotWith({ operation: () => ({ type: 'error', error_code: 404, status_code: 404 }) });
  await assert.rejects(lost.snapshot.fetchImage(IMAGE, noWait), /its operation ended without an image/);
});

test('a failed or overdue download fails, and an overdue one is cancelled', async () => {
  const failed = snapshotWith({ operation: () => ({ type: 'sync', status_code: 200, metadata: { status: 'Failure', err: 'manifest unknown' } }) });
  await assert.rejects(failed.snapshot.fetchImage(IMAGE, noWait), /Image download failed: manifest unknown/);
  const refused = snapshotWith({ post: { type: 'error', error_code: 500, status_code: 500, error: 'lookup ghcr.io: i/o timeout' } });
  await assert.rejects(refused.snapshot.fetchImage(IMAGE, noWait), /i\/o timeout/);
  const slow = snapshotWith({ operation: () => running('Retrieving OCI image from registry') });
  await assert.rejects(slow.snapshot.fetchImage(IMAGE, { ...noWait, timeoutMs: -1 }), /did not finish within/);
  assert.ok(slow.calls.some(c => c.method === 'DELETE' && c.path === '/1.0/operations/op-1'));
});

test('the rebuild takes the local image by fingerprint: no registry while the app is down', async () => {
  const { snapshot, calls } = snapshotWith();
  await snapshot.rebuildContainer('app-home-assistant', { fingerprint: FINGERPRINT, reference: IMAGE });
  // Spine is asked last, right before the rebuild: a root Incus left mounted would make it fail.
  assert.deepEqual(calls, [{ method: 'GET', path: `/1.0/images/${FINGERPRINT}`, body: undefined },
    { method: 'GET', path: '/1.0/instances/app-home-assistant', body: undefined },
    { method: 'SPINE', path: 'tank/app-home-assistant', body: undefined },
    { method: 'POST', path: '/1.0/instances/app-home-assistant/rebuild', body: { source: { type: 'image', fingerprint: FINGERPRINT } } }]);
});

test('a rebuild goes on whatever Spine says about the old root, and a root it unmounted is in the log', async (t) => {
  const warned: string[] = [];
  t.mock.method(console, 'warn', (line: string) => warned.push(line));
  const refusal = (statusCode: number, message: string, code?: string) => async () => { throw Object.assign(new Error(message), { statusCode, code }); };
  const cases: { options: Parameters<typeof snapshotWith>[0]; says?: RegExp; asked?: number }[] = [
    { options: { release: async () => ({ state: 'released', unmounted: 1 }) }, says: /root of app-home-assistant was still mounted .* unmounted it \(1\)/ },
    // An older Spine, and a box that is not a sealed appliance: as before this call, without a word.
    { options: { release: refusal(404, '404 page not found') } },
    { options: { release: refusal(409, 'only on a sealed appliance', 'appliance_required') } },
    { options: { release: refusal(409, 'something still reads it', 'leftover_refused') }, says: /could not be checked before its rebuild: something still reads it/ },
    { options: { instance: new Error('socket closed') }, says: /socket closed/, asked: 0 },
    { options: { instance: { expanded_devices: {} } }, asked: 0 },
  ];
  for (const { options, says, asked = 1 } of cases) {
    warned.length = 0;
    const { snapshot, calls } = snapshotWith(options);
    await snapshot.rebuildContainer('app-home-assistant', { fingerprint: FINGERPRINT, reference: IMAGE });
    assert.equal(calls.filter(c => c.method === 'SPINE').length, asked);
    assert.equal(calls.filter(c => c.path.endsWith('/rebuild')).length, 1);
    if (says) assert.match(warned.join('\n'), says); else assert.deepEqual(warned, []);
  }
});

const asyncRebuild = (count: number): Answer => ({ type: 'async', status_code: 100, operation: `/1.0/operations/rebuild-${count}` });
/** What Incus 7.0 does with a rebuild from a fingerprint it no longer has: the operation starts, then fails. */
const imageNotProvided = { type: 'sync', status_code: 200, metadata: { status: 'Failure', err: 'Image not provided for instance rebuild' } };

test('an image that left the store before its rebuild is downloaded again, then rebuilt from', async (t) => {
  t.mock.method(console, 'warn', () => {});
  // Incus dropped the cached image before the rebuild: the store says so, and the download puts it back.
  const gone = snapshotWith({
    present: () => false,
    store: () => gone.calls.some(c => c.method === 'POST' && c.path === '/1.0/images') ? [STORED] : [],
    operation: () => success,
    rebuild: asyncRebuild,
  });
  await gone.snapshot.rebuildContainer('app-home-assistant', { fingerprint: FINGERPRINT, reference: IMAGE });
  assert.deepEqual(gone.calls.filter(c => c.method === 'POST').map(c => c.path),
    ['/1.0/images', '/1.0/instances/app-home-assistant/rebuild']);
  // It expired between the check and the rebuild: Incus's operation fails, the image is downloaded again, the rebuild
  // runs once more.
  const late = snapshotWith({
    present: asked => asked === 1,
    store: () => late.calls.filter(c => c.method === 'POST' && c.path === '/1.0/images').length > 0 ? [STORED] : [],
    operation: () => success,
    rebuild: asyncRebuild,
    rebuildOperation: count => count === 1 ? imageNotProvided : { type: 'sync', status_code: 200, metadata: { status: 'Success' } },
  });
  await late.snapshot.rebuildContainer('app-home-assistant', { fingerprint: FINGERPRINT, reference: IMAGE });
  assert.deepEqual(late.calls.filter(c => c.method === 'POST').map(c => c.path),
    ['/1.0/instances/app-home-assistant/rebuild', '/1.0/images', '/1.0/instances/app-home-assistant/rebuild']);
  // The same failure with the image still there is the rebuild's own: no download, no second rebuild.
  const kept = snapshotWith({ rebuild: asyncRebuild, rebuildOperation: () => imageNotProvided });
  await assert.rejects(kept.snapshot.rebuildContainer('app-home-assistant', { fingerprint: FINGERPRINT, reference: IMAGE }), /Image not provided/);
  assert.equal(kept.calls.filter(c => c.method === 'POST').length, 1);
  // Any other refusal is the rebuild's failure.
  const refused = snapshotWith({ rebuild: () => ({ type: 'error', error_code: 400, status_code: 400, error: 'Instance must be stopped' }) });
  await assert.rejects(refused.snapshot.rebuildContainer('app-home-assistant', { fingerprint: FINGERPRINT, reference: IMAGE }), /Rebuild failed: Instance must be stopped/);
  assert.equal(refused.calls.filter(c => c.method === 'POST').length, 1);
  // The box still holds the old root filesystem: no second try, and a code the update turns into words that help.
  const err = "Error deleting storage volume: Failed to remove '/var/lib/incus/storage-pools/default/containers/app-home-assistant': "
    + 'remove /var/lib/incus/storage-pools/default/containers/app-home-assistant: device or resource busy';
  const held = snapshotWith({ rebuild: asyncRebuild, rebuildOperation: () => ({ type: 'sync', status_code: 200, metadata: { status: 'Failure', err } }) });
  await assert.rejects(held.snapshot.rebuildContainer('app-home-assistant', { fingerprint: FINGERPRINT, reference: IMAGE }),
    (error: Error & { code?: string }) => error.code === 'runtime-busy' && error.message.includes('device or resource busy'));
  assert.equal(held.calls.filter(c => c.method === 'POST').length, 1);
  await assert.rejects(kept.snapshot.rebuildContainer('app-home-assistant', { fingerprint: FINGERPRINT, reference: IMAGE }),
    (error: Error & { code?: string }) => error.code === undefined);
  // A store that cannot be read fails the rebuild before it starts.
  const broken = snapshotWith({ present: () => { throw new Error('socket closed'); } });
  await assert.rejects(broken.snapshot.rebuildContainer('app-home-assistant', { fingerprint: FINGERPRINT, reference: IMAGE }), /socket closed/);
  assert.equal(broken.calls.filter(c => c.method === 'POST').length, 0);
});

/** The System container updater over fakes: `events` in order. */
function systemUpdater(options: { local?: boolean; fetchFails?: boolean; free?: number }) {
  const events: string[] = [];
  /** Who held the image store at each image lookup and rebuild (the unused image pruning reads it). */
  const holders: Array<string | null> = [];
  const image = 'docker.io/library/caddy@sha256:0c994536bddb66445885237f1a5dcc1916bccea922661c76b4e9fc24061f9b52';
  const incusRequest = async (method: string, path: string) => {
    if (path === '/1.0/instances/youeye-caddy') {
      return { metadata: { config: { 'user.youeye.market.image': 'docker.io/library/caddy@sha256:old', 'user.youeye.market.version': '2.10' },
        expanded_devices: { root: { type: 'disk', path: '/', pool: 'default' } } } };
    }
    if (path.endsWith('/state')) return { metadata: { status: 'Running' } };
    if (path === '/1.0/storage-pools/default/resources') return { metadata: { space: { total: 100e9, used: 100e9 - (options.free ?? 50e9) } } };
    if (method === 'GET') return { error: 'not found' };
    return {};
  };
  const local = { fingerprint: FINGERPRINT, reference: image };
  const updater = loadSource('lib/infrastructure/system-updater.ts', (name) => ({
    '@/lib/incus/server': { incusRequest, execCommand: async () => ({ exitCode: 0 }) },
    '@/lib/incus/snapshot': {
      findLocalImage: async () => { events.push('find'); holders.push(imageStore.imageStoreUser()); return options.local ? local : null; },
      fetchImage: async (_: string, o: { onProgress: (t: string) => void }) => {
        events.push('fetch');
        holders.push(imageStore.imageStoreUser());
        o.onProgress('Retrieving OCI image from registry');
        if (options.fetchFails) throw new Error('lookup registry-1.docker.io: i/o timeout');
        return local;
      },
      stopContainer: async (name: string) => { events.push(`stop:${name}`); },
      rebuildContainer: async (name: string, from: typeof local) => {
        events.push(`rebuild:${name}>${from.fingerprint.slice(0, 4)}`);
        holders.push(imageStore.imageStoreUser());
      },
      startContainer: async (name: string) => { events.push(`start:${name}`); },
      waitForRunning: async () => {},
      stopTimeoutSec: () => 60,
    },
    './system-container-lock': systemContainerLock,
    '@/lib/incus/image-store-use': imageStore,
    '@/lib/market/update-oci': { readOCIImageConfig: async () => { events.push('size'); return { compressedBytes: 20e6 }; } },
    './resource-policy': { applyResourcePolicy: async () => {} },
    './secrets': {},
    './health-checks': { waitForCaddy: async () => true },
    './system-images': {
      SYSTEM_IMAGES: { caddy: { version: '2.11.4', image, containerName: 'youeye-caddy' } }, SYSTEM_IMAGE_IDS: ['caddy'],
      RECORDED_IMAGE_KEY: 'user.youeye.market.image', RECORDED_VERSION_KEY: 'user.youeye.market.version',
      recordSystemContainerImage: async () => { events.push('record'); },
    },
  } as Record<string, unknown>)[name] ?? {});
  const messages: string[] = [];
  const run = () => updater.updateSystemContainer({ systemId: 'caddy', hostIP: '192.0.2.1', confirmMaintenanceWindow: true,
    confirmContainerName: 'youeye-caddy' }, (event: { message: string }) => messages.push(event.message));
  return { run, events, messages, holders };
}

test('a System container downloads its new image before it stops', async () => {
  const s = systemUpdater({});
  const result = await s.run();
  assert.equal(result.success, true, result.error);
  assert.deepEqual(s.events.slice(0, 6), ['find', 'size', 'fetch', 'stop:youeye-caddy', `rebuild:youeye-caddy>ffff`, 'start:youeye-caddy']);
  assert.ok(s.messages.includes('Downloading the new image of youeye-caddy: Retrieving OCI image from registry'));
  // Already in the store: no size read, no download.
  const local = systemUpdater({ local: true });
  assert.equal((await local.run()).success, true);
  assert.deepEqual(local.events.slice(0, 3), ['find', 'stop:youeye-caddy', 'rebuild:youeye-caddy>ffff']);
});

test('a System container whose download fails, or has no room, is never stopped', async () => {
  for (const options of [{ fetchFails: true }, { free: 50e6 }]) {
    const s = systemUpdater(options);
    const result = await s.run();
    assert.equal(result.success, false);
    assert.match(result.error, /could not be downloaded: .*Nothing was changed; youeye-caddy kept running\./);
    assert.ok(!s.events.some(e => e.startsWith('stop:') || e.startsWith('rebuild:')), s.events.join());
  }
});

test('the download needs four times the image beside the update\'s own reserve, in the pool of each rebuilt root', async () => {
  const incus = fakeIncus();
  const asked: string[] = [];
  const { IncusAppUpdateProvider } = loadUpdateProvider(incus, {
    '@/lib/incus/server': { incusRequest: async (_: string, path: string) => {
      asked.push(path);
      return { type: 'sync', status_code: 200, metadata: { space: { total: 10e9, used: 6e9 } } };
    } },
  });
  const plan = {
    instances: [
      { name: 'app-ha-main', expanded_devices: { root: { type: 'disk', path: '/', pool: 'default' } } },
      { name: 'app-ha-db', expanded_devices: { root: { type: 'disk', path: '/', pool: 'fast' } } },
    ],
    capacity: { pools: [{ name: 'default', requiredBytes: 1e9 }, { name: 'fast', requiredBytes: 0 }], stateBytes: 0 },
  };
  const provider = new IncusAppUpdateProvider(plan);
  // 4 GB free, 1 GB reserved for the restore point: 3 GB for downloads.
  await provider.assertImageDownloadRoom(['app-ha-main'], 3e9);
  assert.deepEqual(asked, ['/1.0/storage-pools/default/resources']);
  await assert.rejects(provider.assertImageDownloadRoom(['app-ha-main'], 3.1e9), (error: any) =>
    error.code === 'insufficient-recovery-capacity' && /about 3\.1 GB free .*3\.0 GB is free\. Nothing was changed\./.test(error.message));
  // Nothing to download: no check.
  asked.length = 0;
  await provider.assertImageDownloadRoom(['app-ha-main', 'app-ha-db'], 0);
  assert.deepEqual(asked, []);
});

test('the updater downloads every new image before its transaction stops anything, and a failed download changes nothing', () => {
  const updater = readFileSync(join(SRC, 'lib/market/updater.ts'), 'utf8');
  const download = updater.indexOf('await fetchImage(image, {');
  const room = updater.indexOf('await preflight.provider.assertImageDownloadRoom(');
  const transaction = updater.indexOf('runAppUpdateTransaction(appUpdateJournalStore()');
  const stop = updater.indexOf("transaction.mutate(`stop-runtime-${i}`");
  assert.ok(room > 0 && download > room && transaction > download && stop > transaction);
  // An app told to leave its GPU (a release without gpu:) is told only once the downloads are done.
  const gpuDrop = updater.indexOf('await runGpuSetup(appId, preflight.old, null)');
  assert.ok(gpuDrop > download && gpuDrop < transaction);
  // The rebuild and a moving database take the local copy; nothing rebuilds from a registry reference.
  assert.match(updater, /await rebuildContainer\(name, localImage\(artifact\.image\)\)/);
  assert.match(updater, /local: localImage\(image\)/);
  assert.doesNotMatch(updater, /rebuildContainer\(\w+, [\w.]+\.image\)/);
  assert.match(updater, /throw new ImageDownloadError\(/);
  assert.match(updater, /Nothing was changed; \$\{appName\} kept running\./);
  const provider = readFileSync(join(SRC, 'lib/market/update-provider.ts'), 'utf8');
  assert.match(provider, /await rebuildContainer\(name, options\.local\)/);
});

test('the nightly job counts a failed download as a skipped night, not a failure', async () => {
  const { classifyAutomaticUpdate } = await import('../src/lib/market/auto-update/classify');
  // No journal record: the update ended before it.
  assert.deepEqual(classifyAutomaticUpdate({ thrown: true, thrownCode: 'image-download-failed', operation: null }),
    { kind: 'not-started', code: 'image-download-failed' });
  // What updateMarketApp returns for it (above): no operation.
  assert.deepEqual(classifyAutomaticUpdate({ result: { success: false, errorCode: 'image-download-failed' }, operation: null }),
    { kind: 'not-started', code: 'image-download-failed' });
  const job = readFileSync(join(SRC, 'lib/market/auto-update/job.ts'), 'utf8');
  assert.match(job, /'image-download-failed'/);
});

test('a rollback clears the failed instance\'s path between its delete and the rename', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const f = ownDatabaseApp();
  await f.prepare();
  f.apply();
  f.events.length = 0;
  f.record.phase = 'recovering';
  await f.provider.restore(f.record);
  const del = f.events.indexOf('delete:app-fixture-main');
  const leftover = f.events.indexOf('leftover:default/app-fixture-main');
  const rename = f.events.findIndex(e => /^rename:ye-rollback-.*>app-fixture-main$/.test(e));
  assert.ok(del >= 0 && leftover > del && rename > leftover, f.events.join('\n'));
});

test('a refused or unreachable clear stops the rollback with the path; a Spine without the call, or an unsealed box, leaves it as before', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const refusals: Array<[() => Promise<unknown>, RegExp]> = [
    [async () => { throw new FakeSpineAPIError('/dev/sdb1 (ext4) is mounted there and is not a dataset of the storage pool default', 409); },
      /^Error: \/var\/lib\/incus\/storage-pools\/default\/containers\/app-fixture-\w+ blocks the restore: \/dev\/sdb1 \(ext4\) is mounted/],
    [async () => { throw new Error('Control Panel could not reach the Spine API through its socket'); }, /blocks the restore: Control Panel could not reach/],
  ];
  for (const [answer, message] of refusals) {
    const f = ownDatabaseApp({ stubs: incus => ({ '@/lib/spine/client': fakeSpineLeftover(incus, answer) }) });
    await f.prepare();
    f.apply();
    f.record.phase = 'recovering';
    await assert.rejects(f.provider.restore(f.record), message);
    assert.ok(!f.events.some(e => e.startsWith('rename:')), 'never renamed onto a blocked path');
  }
  // An older Spine (404), or a box that is not a sealed appliance (409 appliance_required): renamed as before.
  for (const refusal of [new FakeSpineAPIError('Request failed with status 404: 404 page not found', 404),
    new FakeSpineAPIError('managed remote access is available only on a sealed appliance', 409, 'appliance_required')]) {
    const older = ownDatabaseApp({ stubs: incus => ({ '@/lib/spine/client': fakeSpineLeftover(incus, async () => { throw refusal; }) }) });
    await older.prepare();
    older.apply();
    older.record.phase = 'recovering';
    await older.provider.restore(older.record);
    assert.ok(older.events.some(e => /^rename:ye-rollback-.*>app-fixture-main$/.test(e)), refusal.message);
  }
});

test('the leftover call: a Spine without the route (Go\'s plain-text 404) is a 404, a refusal keeps its reason', async () => {
  const { SpineClient, SpineAPIError } = await import('../src/lib/spine/client');
  const dir = await mkdtemp(join(tmpdir(), 'spine-leftover-'));
  const socket = join(dir, 'spine.sock');
  const asked: unknown[] = [];
  let older = true;
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      asked.push({ method: request.method, url: request.url, body: JSON.parse(body) });
      if (older) {
        response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 page not found\n');
        return;
      }
      response.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        code: 'leftover_refused', error: '/dev/sdb1 (ext4) is mounted there', path: '/var/lib/incus/storage-pools/default/containers/app-memos' }));
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  try {
    const client = new SpineClient(socket);
    const missing = await client.clearLeftoverInstancePath('default', 'app-memos').catch(error => error);
    assert.ok(missing instanceof SpineAPIError);
    assert.equal(missing.statusCode, 404);
    older = false;
    const refused = await client.clearLeftoverInstancePath('default', 'app-memos').catch(error => error);
    assert.ok(refused instanceof SpineAPIError);
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.message, '/dev/sdb1 (ext4) is mounted there');
    assert.deepEqual(asked[0], { method: 'POST', url: '/api/appliance/incus/leftover-instance-path', body: { pool: 'default', name: 'app-memos' } });
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

import { checkConfigAccess, checkConfigMode } from '../src/lib/market/app-format/oci';

test('unreadable configuration refuses an update before download, journal or stop', async () => {
  const update = marketUpdate({ user: '65532' });
  assert.match((await update.run()).error, /youeye.*65532.*0700/);
  assert.deepEqual(update.events, []);
});

test('the actual 0700 mount blocks a change to a non-root image before the transaction', async () => {
  const update = marketUpdate({ user: '65532', actualMode: '0700' });
  assert.match((await update.run()).error, /youeye.*65532.*0700/);
  assert.deepEqual(update.events, ['inspect']);
});

test('an existing 0700 script refuses a non-root update before the journal opens', async () => {
  const update = marketUpdate({ user: '65532', actualMode: '0755', fileMode: '0700' });
  assert.match((await update.run()).error, /youeye.*65532.*file mode is 0700/);
  assert.deepEqual(update.events, ['inspect']);
});

/** What `reserveAppProxyAddress` throws (app-network.ts). */
class AppProxyAddressError extends Error { readonly code = 'proxy-address-unavailable'; }

/** The real updater.ts for one OCI app added by URL, with everything around it stubbed; `events` in order. */
function marketUpdate(options: { fileMode?: string; actualMode?: string; user?: string; local?: boolean;
  fetch?: () => Promise<unknown>; room?: () => Promise<void>; jobs?: unknown[]; file?: boolean;
  addsSignIn?: boolean; existingClient?: boolean; household?: unknown; allowFolders?: boolean;
  proxy?: () => Promise<string> } = {}) {
  const events: string[] = [];
  const holders: Array<string | null> = [];
  const pinned = `ghcr.io/acme/demo@sha256:${DIGEST}`;
  const manifest = { version: '2.0.0', frozen: { digest: 'd' }, metadata: { name: 'Demo', id: 'demo' },
    configFiles: [{ container: 'main', path: '/youeye/start.sh', directoryPermission: options.actualMode ? '0o755' : '0o700', permission: '0o755' }], secrets: [], setups: [], inputs: [],
    ...(options.addsSignIn ? { sso: { callback_path: '/callback', additional_callbacks: [] } } : {}),
    ...(options.proxy ? { env_mapping: { TRUSTED_PROXY: '${app.proxy_address}' } } : {}),
    containers: [options.file
      ? { name: 'main', type: 'oci', image: pinned, imageFile: { url: 'https://releases.example.test/demo/image.tar', sha256: 'c'.repeat(64), size: 5000 } }
      : { name: 'main', type: 'oci', image: 'ghcr.io/acme/demo:2' }], ...(options.jobs ? { jobs: options.jobs } : {}) };
  const clients = new Map(options.existingClient ? [['youeye-app-demo', { client_secret: 'existing', public_issuer: false }]] : []);
  const bindings = new Set(clients.keys());
  const signIn = loadSource('lib/market/update-sign-in.ts', (name) => {
    if (name === '@/lib/identity/store') return {
      getClient: async (id: string) => { events.push('check-client'); return clients.get(id) ?? null; },
    };
    if (name === '@/lib/identity/provider') return {
      removeOAuthClient: async (id: string) => { events.push('remove-client'); clients.delete(id); bindings.delete(id); },
    };
    return {};
  });
  const stubs: Record<string, unknown> = {
    './update-admission': { withAppLifecycle: (_: string, work: () => unknown) => work(), appUpdateJournalStore: () => ({ read: () => undefined }) },
    '../incus/app-network': { withAppNetworkOperationLock: (_: string, __: string, work: () => unknown) => work(), AppProxyAddressError,
      reserveAppProxyAddress: async (appId: string) => { events.push(`proxy:${appId}`); return options.proxy!(); } },
    './app-format/variables': formatVariables,
    './installed-apps': { getInstalledApp: async () => ({ appId: 'demo', installedVersion: '1.0.0', sourceId: 'direct:abc' }) },
    './metadata': { readInstallMetadata: async () => ({ appId: 'demo', sourceId: 'direct:abc', serviceCredentialState: 'ready',
      usePerAppBridge: true, subdomain: 'demo', domain: 'box.example', containers: [{ name: 'main', containerName: 'app-demo', role: 'app' }] }),
      listInstalledApps: async () => [], listRetainedApps: async () => [] },
    './instance-ownership': { assertContainerNamesAvailable: (_: string, names: string[]) => { events.push(`names:${names}`); } },
    './catalog': { clearCatalogCache() {}, isMarketAppUnavailable: () => false },
    './household-folders': { planUpdateHouseholdFolders: async () => options.household ?? null },
    './update-routing': { recordedCatalogSourceIds: () => ['direct:abc'], sameBuild: () => false },
    './direct-apps': { fetchDirectMarketAppUpdate: async () => ({ entry: { sourceId: 'direct:abc', manifestUrl: 'https://apps.example.test/demo.yaml', manifest }, manifest }) },
    './update-release-metadata': { nativeManifestChanged: () => false },
    '@/lib/version': { isNewer: () => true },
    './platform-env': { assertYouEyeRequirement: async () => {}, buildCanonicalContext: async () => ({}), generateAppToken: async () => 'token' },
    './app-inputs': { readStoredInputs: async () => ({}), checkUpdateInputs: () => ({}), missingRequiredInputs: () => [] },
    './setup-context': { installedSsoClient: async () => undefined },
    './update-sign-in': signIn,
    './update-configuration': { assertAIValues: () => {}, withSignInOff: (context: object) => context },
    './engine-helpers': { getContainerName: () => 'app-demo' },
    './gpu': { readHostGpus: async () => ({}), containerImage: (spec: { image: string }) => spec.image, appUsesGpu: () => false, appliedGpu: () => null },
    './app-devices': { updatedAppDevices: () => ({}) },
    './native-artifact': { stageMarketNativeArtifacts: async () => ({ byContainerName: new Map(), cleanup: async () => {} }) },
    './manifest-secrets': { lostInstalledSecrets: () => [], neverWrittenSecrets: () => [], secretFileWritten: async () => false },
    './update-provider': { prepareIncusAppUpdate: async () => ({ old: { ...manifest, sso: undefined }, inventory: { resources: [], originalRunning: [] }, provider: {
      configurationContext: async (ctx: unknown) => ctx,
      assertImageDownloadRoom: async (containers: string[], bytes: number) => { events.push(`room:${containers}:${bytes}`); await options.room?.(); },
    } }) },
    './update-oci': { freezeUpdateOCIImage: async (image: string) => image.includes('busybox')
      ? { image: `docker.io/library/busybox@sha256:${'b'.repeat(64)}`, sha256: 'b'.repeat(64) } : { image: pinned, sha256: DIGEST } },
    './app-format/oci': { checkConfigAccess, checkConfigMode },
    './config-writer': { checkStoredConfigFolders: async (_file: unknown, _ctx: unknown, _volumes: unknown,
      check: (path: string, mode: string, file?: string) => void) => {
      if (options.actualMode) events.push('inspect');
      check('/youeye', options.actualMode ?? '0700', options.fileMode);
    } },
    '@/lib/incus/oci-image-volumes': { imageConfigFor: async () => ({ user: options.user, env: {}, compressedBytes: 1000 }) },
    './app-image-file': { ...appImageFile,
      stageFileImage: async (file: { image: string }, o: { what: string }) => {
        events.push(`load:${file.image === pinned}:${o.what}`);
        holders.push(imageStore.imageStoreUser());
        return { fingerprint: FINGERPRINT, reference: pinned, loaded: true };
      },
      localImageConfig: async (fingerprint: string) => { events.push(`config:${fingerprint === FINGERPRINT}`); return { env: {}, volumes: [], compressedBytes: 0 }; },
    },
    '@/lib/incus/snapshot': {
      findLocalImage: async () => {
        holders.push(imageStore.imageStoreUser());
        return options.local ? { fingerprint: FINGERPRINT, reference: pinned } : null;
      },
      fetchImage: async (_: string, o: { onProgress: (t: string) => void }) => {
        events.push('fetch');
        holders.push(imageStore.imageStoreUser());
        for (const text of ['Retrieving OCI image from registry', 'metadata: 100% (1.2MB/s)', 'rootfs: 0% (1MB/s)', 'rootfs: 45% (12.3MB/s)', 'rootfs: 45% (13.0MB/s)',
          'rootfs: 100% (9MB/s)', 'Unpacking the OCI image', 'failed to read /var/lib/incus/images/abc: token=x']) o.onProgress(text);
        return options.fetch ? options.fetch() : { fingerprint: FINGERPRINT, reference: pinned };
      },
      stopContainer: async (name: string) => { events.push(`stop:${name}`); },
    },
    // The transaction is where the journal record is made and the first container stopped: reaching it is enough here.
    './update-transaction': { runAppUpdateTransaction: async () => {
      events.push('transaction');
      holders.push(imageStore.imageStoreUser());
      throw new Error('past the downloads');
    } },
    '@/lib/incus/image-store-use': imageStore,
    './app-jobs': appJobs,
    './install-tracker': { logOperationFailure: () => {} },
    '@/lib/http/lifecycle-busy': { isLifecycleBusy: () => false },
    './update-workspace': { updateDigest: () => 'digest' },
    // An app added by URL: no market, so it keeps its own login (no `gate_bypass:` applies).
    './source': { sourceTakesPublicAccess: () => false },
    './public-access': { installYouEyeSignIn: () => false, youeyeSignInOn: () => false, recordedGateBypass: () => undefined },
  };
  const updater = loadSource('lib/market/updater.ts', (name) => stubs[name] ?? {});
  const messages: string[] = [];
  const shown: string[] = [];
  const run = () => updater.updateMarketApp({ appId: 'demo', allowSetup: true, ...(options.allowFolders ? { allowFolders: true } : {}) }, (event: { message: string; shown?: true }) => {
    messages.push(event.message);
    if (event.shown) shown.push(event.message);
  });
  return { run, events, messages, shown, holders, clients, bindings };
}

test('an update that widens the household folders waits for the admin before anything is downloaded, and passes once allowed', async () => {
  const view = (folder: object) => ({ folders: [{ kind: 'photos', space: 'personal', names: { en: 'Photos' }, access: 'read', ...folder }], whole: [] });
  const wholeMedia = { folders: [], whole: [{ space: 'media', names: { en: 'Media' } }] };
  for (const [what, widening] of [['a private folder', view({ private: true })], ['a folder it now changes', view({ access: 'write' })],
    ['a whole space', wholeMedia]] as const) {
    const household = { problems: [], widens: true, widening, installed: [], added: widening, record: async () => {} };
    const waiting = marketUpdate({ household });
    const held = await waiting.run();
    assert.equal(held.errorCode, 'folders-widened', what);
    assert.match(held.error, /^The new version of Demo wants more of the household folders: .*(Photos|Media).*\. Nothing was changed\. .*--allow-folders\)$/, what);
    assert.deepEqual(held.householdFolders, widening);
    assert.equal(held.manifestDigest, 'd', 'the manifest they are of, for the Allow to ask for');
    assert.deepEqual(waiting.events, [], `${what}: nothing was downloaded or stopped`);
    const allowed = marketUpdate({ household, allowFolders: true });
    assert.equal((await allowed.run()).error, 'past the downloads', what);
    assert.ok(allowed.events.includes('transaction'), what);
  }
  // Narrower, or another folder everyone may see: no question. A folder the box can't give is refused, also when allowed.
  const narrower = marketUpdate({ household: { problems: [], widens: false, widening: { folders: [], whole: [] }, installed: [], record: async () => {} } });
  assert.equal((await narrower.run()).error, 'past the downloads');
  const refusals = [{ code: 'private-whole', space: { en: 'Personal' } }];
  const refused = marketUpdate({ allowFolders: true, household: { problems: ['No app may change all of Personal'], refusals, widens: true, installed: [] } });
  const result = await refused.run();
  assert.deepEqual([result.errorCode, result.error], ['folders-refused', 'No app may change all of Personal']);
  assert.deepEqual([result.householdRefusals, refused.events], [refusals, []]);
});

test('an update to a version that names its proxy makes the address first, and is refused with the reason when it cannot', async () => {
  const ready = marketUpdate({ proxy: async () => '10.76.0.62' });
  assert.equal((await ready.run()).error, 'past the downloads');
  assert.equal(ready.events[0], 'proxy:demo');
  const why = 'demo needs the exact address …: the reverse proxy is not running. Check that the reverse proxy runs, then try again.';
  const refused = marketUpdate({ proxy: async () => { throw new AppProxyAddressError(why); } });
  const result = await refused.run();
  assert.deepEqual([result.success, result.errorCode, result.operationId], [false, 'proxy-address-unavailable', undefined]);
  // What the update's answer shows, on the page and in the command.
  assert.equal(resultFailureMessage(result, null), `${why} The app was not changed.`);
  assert.deepEqual(refused.events, ['proxy:demo'], 'nothing was downloaded or stopped');
  // Every other version: not asked.
  const plain = marketUpdate();
  await plain.run();
  assert.ok(!plain.events.some((event) => event.startsWith('proxy')));
});

test('an app update downloads its new image, with room for it, before its transaction', async () => {
  const update = marketUpdate();
  const result = await update.run();
  assert.equal(result.error, 'past the downloads');
  assert.deepEqual(update.events, ['room:app-demo:4000', 'fetch', 'transaction']);
  // The stream shows the download's stages and percentage in fixed words; Incus's own text never.
  assert.deepEqual(update.shown, ['Downloading the new version of Demo...', 'Downloading the new version of Demo... from its registry',
    'Downloading the new version of Demo... 0%', 'Downloading the new version of Demo... 45%', 'Downloading the new version of Demo... 100%',
    'Downloading the new version of Demo... unpacking', 'Downloaded the new version of Demo']);
  assert.ok(!update.messages.some((message) => /var\/lib|token|MB\/s|OCI/.test(message)), update.messages.join('\n'));
  // Already in the store: no room needed, no download.
  const local = marketUpdate({ local: true });
  await local.run();
  assert.deepEqual(local.events, ['room:app-demo:0', 'transaction']);
});

test('an update adding sign-in refuses an existing client before image download and preserves its binding', async () => {
  const update = marketUpdate({ addsSignIn: true, existingClient: true,
    fetch: async () => { throw new Error('image download should never run'); } });
  const result = await update.run();
  assert.match(result.error, /YouEye ID client for demo exists already/);
  assert.deepEqual(update.events, ['check-client']);
  assert.deepEqual(update.clients.get('youeye-app-demo'), { client_secret: 'existing', public_issuer: false });
  assert.deepEqual([...update.bindings], ['youeye-app-demo']);
});

test('a failed image download for an update adding sign-in never changes identity state', async () => {
  const update = marketUpdate({ addsSignIn: true, fetch: async () => { throw new Error('image download failed'); } });
  const result = await update.run();
  assert.match(result.error, /download/i);
  assert.deepEqual(update.events, ['check-client', 'room:app-demo:4000', 'fetch']);
  assert.equal(update.clients.size, 0);
  assert.equal(update.bindings.size, 0);
});

test('an app update whose image is a release file loads that file before its transaction, with no registry call', async () => {
  const update = marketUpdate({ file: true });
  assert.equal((await update.run()).error, 'past the downloads');
  // No registry: the file image is not frozen through it, nor its size read there; the file's size counts for room.
  assert.deepEqual(update.events, ['room:app-demo:20000', 'load:true:the new version of Demo', 'config:true', 'transaction']);
  assert.ok(update.messages.includes('Downloaded the new version of Demo'), update.messages.join('\n'));
  assert.ok(update.holders.every(Boolean), 'the image store is held while the file is loaded');
  // Already loaded: nothing to load, its configuration read from the store.
  const local = marketUpdate({ file: true, local: true });
  await local.run();
  assert.deepEqual(local.events, ['room:app-demo:0', 'config:true', 'transaction']);
});

test('an update with a job downloads the job\'s image with the others, before its transaction, and holds its name', async () => {
  const update = marketUpdate({ jobs: [{ name: 'migrate', image: 'docker.io/library/busybox:1', environment: {}, data: [],
    when: ['update'], timeout: 600_000 }] });
  assert.equal((await update.run()).error, 'past the downloads');
  assert.deepEqual(update.events, ['names:app-demo-migrate', 'room:app-demo:8000', 'fetch', 'fetch', 'transaction']);
  assert.ok(update.messages.includes('Downloaded the job migrate of Demo'), update.messages.join('\n'));
});

test('an app update whose download fails, or has no room for it, ends before its transaction: nothing stopped, no journal record', async () => {
  const failed = marketUpdate({ fetch: async () => { throw new Error('Image download failed: manifest unknown'); } });
  const result = await failed.run();
  assert.equal(result.success, false);
  assert.equal(result.errorCode, 'image-download-failed');
  assert.equal(result.operationId, undefined);
  assert.match(result.error, /^The new version of Demo could not be downloaded: Image download failed: manifest unknown\. Nothing was changed; Demo kept running\.$/);
  assert.deepEqual(failed.events, ['room:app-demo:4000', 'fetch']);
  const full = marketUpdate({ room: async () => { throw Object.assign(new Error('no room'), { code: 'insufficient-recovery-capacity' }); } });
  const refused = await full.run();
  assert.equal(refused.errorCode, 'insufficient-recovery-capacity');
  assert.deepEqual(full.events, ['room:app-demo:4000']);
});

test('an app or System container update holds the image store from its image lookup through its rebuild', async () => {
  // The unused image pruning deletes nothing while one does (image-prune.spec.ts).
  const app = marketUpdate();
  await app.run();
  assert.deepEqual(app.holders, ['an app update', 'an app update', 'an app update']);
  assert.equal(imageStore.imageStoreUser(), null);
  const caddy = systemUpdater({});
  assert.equal((await caddy.run()).success, true);
  assert.deepEqual(caddy.holders, ['the update of caddy', 'the update of caddy', 'the update of caddy']);
  assert.equal(imageStore.imageStoreUser(), null);
});

test('an update that starts while the pruning deletes an image looks up its images only once the deletion ended', async () => {
  let finish!: () => void;
  const deleting = imageStore.deleteWhenStoreUnused(() => new Promise<void>((resolve) => { finish = resolve; }));
  const app = marketUpdate();
  const caddy = systemUpdater({});
  const runs = [app.run(), caddy.run()];
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(app.holders, []);
  assert.deepEqual(caddy.events, []);
  finish();
  assert.deepEqual(await deleting, { ran: true, value: undefined });
  await Promise.all(runs);
  // Both ran, each holding the store (the first holder is the one named).
  assert.ok(app.holders.length === 3 && app.holders.every(Boolean), app.holders.join());
  assert.deepEqual(caddy.events.slice(0, 3), ['find', 'size', 'fetch']);
  assert.equal(imageStore.imageStoreUser(), null);
});

test('a failed download tells the CLI and the page that nothing changed, and a room refusal names the download', async () => {
  const { resultFailureMessage } = await import('../src/lib/market/update-http');
  const failed = resultFailureMessage({ errorCode: 'image-download-failed', error: 'The new version of Demo could not be downloaded: registry refused.' }, null);
  assert.match(failed, /^Update not started: the new version could not be downloaded\. Nothing was changed; the app kept running\./);
  assert.doesNotMatch(failed, /registry refused|rolled back/);
  assert.match(resultFailureMessage({ errorCode: 'insufficient-recovery-capacity' }, null), /space for the new version's download/);
});
