import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// The stores the busy check reads live in a temporary directory, set before the modules read their paths.
const root = mkdtempSync(path.join(tmpdir(), 'youeye-image-prune-'));
process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR = path.join(root, 'app-updates');
process.env.YOUEYE_CONTAINER_MAINTENANCE_DIR = path.join(root, 'container-maintenance');
process.env.YOUEYE_INSTALL_OPERATIONS_DIR = path.join(root, 'operations');
mkdirSync(process.env.YOUEYE_INSTALL_OPERATIONS_DIR, { recursive: true, mode: 0o700 });
test.after(() => rmSync(root, { recursive: true, force: true }));

// Imported once the paths are set (a static import would run first).
const loaded = (async () => ({
  prune: await import('../src/lib/incus/image-prune'),
  trigger: await import('../src/lib/incus/image-prune-trigger'),
  journal: await import('../src/lib/market/update-journal'),
  tracker: await import('../src/lib/market/install-tracker'),
  maintenance: await import('../src/lib/maintenance/container-maintenance'),
  admission: await import('../src/lib/market/update-admission'),
  store: await import('../src/lib/incus/image-store-use'),
}))();

const NOW = Date.parse('2026-12-03T12:00:00Z');
const LONG_AGO = '2026-11-01T00:00:00Z';
const fp = (n: number) => n.toString(16).padStart(2, '0').repeat(32);

interface FakeImage { fingerprint: string; aliases?: { name: string }[]; uploaded_at?: string; last_used_at?: string; size?: number; project?: string; properties?: Record<string, string> }
interface FakeInstance { name: string; project?: string; base?: string; snapshots?: string[] }

/** A fake Incus: images and instances (with the images their snapshots were taken from); it records deletions. */
function incus(images: FakeImage[], instances: FakeInstance[], options: { failSnapshots?: string; refuse?: string } = {}) {
  const deleted: string[] = [];
  const deletedAliases: string[] = [];
  const request = async <T>(method: string, url: string) => {
    const answer = (metadata: unknown, extra: Record<string, unknown> = {}) => ({ type: 'sync', metadata: metadata as T, ...extra });
    if (method === 'GET' && url === '/1.0/images?recursion=1&all-projects=true') {
      return answer(images.filter((image) => !deleted.includes(image.fingerprint)).map((image) => ({
        aliases: [], uploaded_at: LONG_AGO, last_used_at: LONG_AGO, size: 100_000_000, project: 'default', ...image,
      })));
    }
    if (method === 'GET' && url === '/1.0/instances?recursion=1&all-projects=true') {
      return answer(instances.map((instance) => ({
        name: instance.name, project: instance.project ?? 'default',
        config: instance.base ? { 'volatile.base_image': instance.base } : {},
      })));
    }
    const snapshots = /^\/1\.0\/instances\/([^/]+)\/snapshots\?recursion=1&project=(.+)$/.exec(url);
    if (method === 'GET' && snapshots) {
      const name = decodeURIComponent(snapshots[1]);
      if (name === options.failSnapshots) return { type: 'error', metadata: null as T, error: 'not found' };
      const instance = instances.find((candidate) => candidate.name === name);
      assert.equal(snapshots[2], instance?.project ?? 'default');
      return answer((instance?.snapshots ?? []).map((base, i) => ({ name: `snap${i}`, config: { 'volatile.base_image': base } })));
    }
    const alias = /^\/1\.0\/images\/aliases\/([^/?]+)\?project=default$/.exec(url);
    if (method === 'DELETE' && alias) {
      if (alias[1] === options.refuse) return { type: 'error', metadata: null as T, error: 'not allowed' };
      deletedAliases.push(alias[1]);
      for (const image of images) image.aliases = image.aliases?.filter((entry) => entry.name !== alias[1]);
      return answer({});
    }
    const remove = /^\/1\.0\/images\/([0-9a-f]{64})\?project=(.+)$/.exec(url);
    if (method === 'DELETE' && remove) {
      if (remove[1] === options.refuse) return { type: 'error', metadata: null as T, error: 'image is in use' };
      deleted.push(remove[1]);
      return answer({}, { type: 'async', operation: `/1.0/operations/${remove[1].slice(0, 8)}` });
    }
    throw new Error(`unexpected Incus request ${method} ${url}`);
  };
  const waited: string[] = [];
  return {
    deleted, deletedAliases, waited,
    deps: (busy: () => string | null = () => null, wait: () => Promise<void> = async () => {},
      jobImages: () => Promise<Set<string> | null> = async () => new Set()) => ({
      request, busy, now: () => NOW, jobImages,
      waitFor: async (operation: string) => { waited.push(operation); await wait(); },
    }),
  };
}

test('only an image no container, copy or snapshot uses, with no alias, older than an hour, is deleted', async () => {
  const { prune } = await loaded;
  const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
  const box = incus([
    { fingerprint: fp(1) },                                  // a running app
    { fingerprint: fp(2) },                                  // an app that is stopped
    { fingerprint: fp(3) },                                  // kept with a removed app's data
    { fingerprint: fp(4) },                                  // an app update's rollback copy
    { fingerprint: fp(5) },                                  // only a snapshot was taken from it
    { fingerprint: fp(6), aliases: [{ name: 'youeye-debian' }] },  // the pinned system base
    { fingerprint: fp(7), uploaded_at: minutesAgo(10), last_used_at: minutesAgo(10) }, // imported by a restore
    { fingerprint: fp(8), last_used_at: minutesAgo(30) },   // an install just made a container from it
    { fingerprint: fp(9), properties: { description: 'docker.io/example/app:1' } },     // unused
    { fingerprint: fp(10), project: 'other' },               // unused, in another project
    { fingerprint: 'not-a-fingerprint' },
  ], [
    { name: 'app-one', base: fp(1) },
    { name: 'app-two', base: fp(2) },
    { name: 'ye-retained-three-1', base: fp(3) },
    { name: 'ye-rollback-0123-0', base: fp(4) },
    { name: 'app-five', base: fp(1), snapshots: [fp(5)] },
    { name: 'youeye-control', project: 'default' },
  ]);
  const result = await prune.pruneUnusedImages(box.deps());
  assert.deepEqual(box.deleted, [fp(9), fp(10)]);
  assert.deepEqual(box.waited.length, 2);
  assert.equal(result.bytes, 200_000_000);
  assert.deepEqual(result.left, []);
  assert.deepEqual(result.deleted.map((image) => image.project), ['default', 'other']);
  const line = prune.describeImagePrune(result);
  assert.match(line ?? '', /deleted 2 unused app image\(s\), 0\.20 GB: 090909090909 \(docker\.io\/example\/app:1\), 0a0a0a0a0a0a/);
  // A second run has nothing to say.
  assert.equal(prune.describeImagePrune(await prune.pruneUnusedImages(box.deps())), null);
});

test('an installed app\'s job image is kept between runs; the records unreadable, nothing is deleted', async () => {
  const { prune } = await loaded;
  const { ociReference } = await import('../src/lib/incus/snapshot');
  const digest = `sha256:${'ab'.repeat(32)}`;
  const oci = (id: string, description: string) => ({ type: 'oci', id, description });
  const box = incus([
    { fingerprint: fp(1), properties: oci(`library/busybox@${digest}`, 'docker.io/library/busybox (OCI)') }, // a job's
    { fingerprint: fp(2), properties: oci(`library/busybox@sha256:${'cd'.repeat(32)}`, 'docker.io/library/busybox (OCI)') }, // its old one
    { fingerprint: fp(3), properties: oci(`example/migrate@${digest}`, 'ghcr.io/example/migrate (OCI)') },   // removed app's job
  ], []);
  const recorded = async () => new Set([ociReference(`docker.io/library/busybox@${digest}`)]);
  assert.equal((await prune.pruneUnusedImages(box.deps(() => null, async () => {}, async () => null))).skipped,
    'the app records cannot be read');
  assert.deepEqual(box.deleted, []);
  await prune.pruneUnusedImages(box.deps(() => null, async () => {}, recorded));
  assert.deepEqual(box.deleted, [fp(2), fp(3)]);
});

test('two apps that share an image keep it until both are gone', async () => {
  const { prune } = await loaded;
  const instances: FakeInstance[] = [{ name: 'app-valkey-a', base: fp(1) }, { name: 'app-valkey-b', base: fp(1) }];
  const box = incus([{ fingerprint: fp(1) }], instances);
  await prune.pruneUnusedImages(box.deps());
  instances.pop();
  await prune.pruneUnusedImages(box.deps());
  assert.deepEqual(box.deleted, []);
  instances.pop();
  await prune.pruneUnusedImages(box.deps());
  assert.deepEqual(box.deleted, [fp(1)]);
});

test('nothing is deleted while an operation runs, or when a listing fails', async () => {
  const { prune } = await loaded;
  const unused = [{ fingerprint: fp(9) }, { fingerprint: fp(10) }];
  const busy = incus(unused, []);
  const skipped = await prune.pruneUnusedImages(busy.deps(() => 'an app update is unfinished'));
  assert.equal(skipped.busy, true);
  assert.deepEqual(busy.deleted, []);
  assert.equal(prune.describeImagePrune(skipped), null);

  // An operation that starts during the run stops it before the next deletion.
  let asked = 0;
  const midway = incus(unused, []);
  const stopped = await prune.pruneUnusedImages(midway.deps(() => (++asked > 2 ? 'an app install is running' : null)));
  assert.deepEqual(midway.deleted, [fp(9)]);
  assert.equal(stopped.busy, true);
  assert.match(stopped.left.join(), /an app install is running/);

  const broken = incus(unused, [{ name: 'app-one', base: fp(1) }], { failSnapshots: 'app-one' });
  const unknown = await prune.pruneUnusedImages(broken.deps());
  assert.deepEqual(broken.deleted, []);
  assert.match(unknown.skipped ?? '', /snapshots of app-one/);
  assert.match(prune.describeImagePrune(unknown) ?? '', /nothing deleted/);
});

test('an image Incus refuses to delete is left and the rest goes', async () => {
  const { prune } = await loaded;
  const box = incus([{ fingerprint: fp(9) }, { fingerprint: fp(10) }], [], { refuse: fp(9) });
  const result = await prune.pruneUnusedImages(box.deps());
  assert.deepEqual(box.deleted, [fp(10)]);
  assert.match(result.left.join(), /^090909090909 \(image is in use\)$/);
});

test('the busy check sees an unfinished app update, a tracked install and container maintenance', async () => {
  const { prune, trigger, journal, tracker, maintenance } = await loaded;
  assert.equal(prune.appOperationRunning(), null);

  const store = new journal.AppUpdateJournalStore(process.env.YOUEYE_APP_UPDATE_JOURNAL_DIR);
  const hash = 'a'.repeat(64);
  const lease = store.create({
    appId: 'fixture', source: { manifestSHA256: hash, artifactSHA256: [hash] }, target: { manifestSHA256: hash, artifactSHA256: [hash] },
    resources: [{ kind: 'app', scope: 'market', name: 'fixture', ownerAppId: 'fixture', mutable: false }],
    originalRunning: {}, metadataBeforeSHA256: hash,
  });
  assert.equal(prune.appOperationRunning(), 'an app update is unfinished');
  // Its cleanup asks for a pruning.
  const asked: string[] = [];
  trigger.setImagePruneRunner((reason) => asked.push(reason));
  lease.transition('recovering');
  lease.rolledBack();
  lease.transition('cleanup');
  lease.finishCleanup();
  trigger.setImagePruneRunner(undefined);
  assert.deepEqual(asked, ['an app update']);
  assert.equal(prune.appOperationRunning(), null);

  tracker.startTracking('fixture', 'Fixture');
  assert.equal(prune.appOperationRunning(), 'an app install is running');
  tracker.finishTracking('fixture');
  assert.equal(prune.appOperationRunning(), null);

  const maintained = maintenance.beginContainerMaintenance(['app-fixture']);
  assert.equal(prune.appOperationRunning(), 'a container is under maintenance');
  maintained.release();
  assert.equal(prune.appOperationRunning(), null);
});

test('an app held by an operation of this process counts as running', async () => {
  const { prune, admission } = await loaded;
  await admission.withAppLifecycle('fixture', async () => {
    assert.equal(prune.appOperationRunning(), 'an app operation is running');
  });
  assert.equal(prune.appOperationRunning(), null);
});

test('a request without a runner does nothing', async () => {
  const { trigger } = await loaded;
  trigger.setImagePruneRunner(undefined);
  trigger.requestImagePrune('nothing');
  trigger.setImagePruneRunner(() => { throw new Error('broken'); });
  trigger.requestImagePrune('a broken runner'); // logged, never thrown
  trigger.setImagePruneRunner(undefined);
});


test('nothing is deleted while an app or System container update holds the image store', async () => {
  const { prune, store } = await loaded;
  const box = incus([{ fingerprint: fp(9) }, { fingerprint: fp(10) }], []);
  await store.withImageStoreUse('the update of pihole', async () => {
    // Pi-hole was rebuilt onto its new image: the old one is named by no container, and is its way back.
    assert.equal(prune.appOperationRunning(), 'the update of pihole is running');
    const skipped = await prune.pruneUnusedImages(box.deps(prune.appOperationRunning));
    assert.equal(skipped.busy, true);
    assert.equal(skipped.skipped, 'the update of pihole is running');
    // A busy check that misses it is caught at the deletion itself.
    const caught = await prune.pruneUnusedImages(box.deps());
    assert.equal(caught.busy, true);
    assert.deepEqual(caught.left, ['the rest (the update of pihole is running)']);
  });
  assert.deepEqual(box.deleted, []);
  assert.equal(prune.appOperationRunning(), null);
  await prune.pruneUnusedImages(box.deps(prune.appOperationRunning));
  assert.deepEqual(box.deleted, [fp(9), fp(10)]);
});

test('an update that starts during a deletion waits for it, and the pruning stops there', async () => {
  const { prune, store } = await loaded;
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const box = incus([{ fingerprint: fp(9) }, { fingerprint: fp(10) }], []);
  const run = prune.pruneUnusedImages(box.deps(prune.appOperationRunning, () => gate));
  while (box.waited.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  // The update asks for the store while Incus still deletes fp(9): it looks up its images only after that.
  const looked: string[][] = [];
  const update = store.withImageStoreUse('an app update', async () => {
    looked.push([...box.deleted]);
    await new Promise((resolve) => setTimeout(resolve, 10)); // its download and rebuild
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(looked, []);
  finish();
  const result = await run;
  await update;
  assert.deepEqual(looked, [[fp(9)]]);
  assert.deepEqual(result.deleted.map((image) => image.fingerprint), [fp(9)]);
  assert.equal(result.busy, true);
  assert.match(result.left.join(), /an app update is running/);
});

test('a deletion Incus has not finished is left, never counted as done', async () => {
  const { prune } = await loaded;
  const box = incus([{ fingerprint: fp(9) }], []);
  const result = await prune.pruneUnusedImages(box.deps(() => null, async () => { throw new Error('still being deleted after ten minutes'); }));
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.left, ['090909090909 (still being deleted after ten minutes)']);
});

// A box set up before the base image was named by its role: Spine moved youeye-debian-12 onto the pinned image for
// the Control Panel before this one; once youeye-debian exists, the old name goes and the image stays.
test('the old name of the system base image goes once the new one exists; the image stays', async () => {
  const { prune } = await loaded;
  const box = incus([
    { fingerprint: fp(1), aliases: [{ name: 'youeye-debian' }, { name: 'youeye-debian-12' }] },
    { fingerprint: fp(2) },
  ], []);
  const result = await prune.pruneUnusedImages(box.deps());
  assert.deepEqual(box.deletedAliases, ['youeye-debian-12']);
  assert.deepEqual(box.deleted, [fp(2)]);
  assert.equal(result.retiredAlias, 'youeye-debian-12');
  assert.match(prune.describeImagePrune(result) ?? '', /old base image name youeye-debian-12 deleted$/);
  assert.equal(prune.describeImagePrune(await prune.pruneUnusedImages(box.deps())), null);
  assert.deepEqual(box.deletedAliases, ['youeye-debian-12']);

  // Before Spine imported the new name (the Control Panel before it still runs), the old one is kept.
  const older = incus([{ fingerprint: fp(3), aliases: [{ name: 'youeye-debian-12' }] }], []);
  const kept = await prune.pruneUnusedImages(older.deps());
  assert.deepEqual([older.deletedAliases, older.deleted, kept.retiredAlias], [[], [], undefined]);

  // A refusal is said and tried again next time; nothing else stops.
  const refusing = incus([
    { fingerprint: fp(4), aliases: [{ name: 'youeye-debian' }] },
    { fingerprint: fp(5), aliases: [{ name: 'youeye-debian-12' }] },
    { fingerprint: fp(6) },
  ], [], { refuse: 'youeye-debian-12' });
  const refused = await prune.pruneUnusedImages(refusing.deps());
  assert.deepEqual(refusing.deleted, [fp(6)]);
  assert.match(refused.left.join(), /the old name youeye-debian-12 \(not allowed\)/);
});
