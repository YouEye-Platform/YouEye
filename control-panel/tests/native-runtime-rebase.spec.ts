import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { FakeSpineAPIError, fakeIncus, loadUpdateProvider } from './fixtures/update-provider-harness';

const PINNED = 'pinned-base';
const SRC = join(import.meta.dirname, '../src');

/**
 * A box with one native app on `base` and its data volume, and Spine's rebase as Spine does it: a stopped container
 * on another base gets the pinned one (its root only; volumes and devices stay), one on the pinned base is `current`,
 * and a running one is refused. `answer` replaces Spine's answer.
 */
function box(base: string, options: { status?: 'Running' | 'Stopped'; answer?: () => Promise<unknown> } = {}) {
  const incus = fakeIncus();
  incus.addInstance('app-notes', options.status ?? 'Stopped', { config: { 'volatile.base_image': base, 'image.os': 'Debian' },
    devices: { root: { type: 'disk', path: '/', pool: 'default' }, data: { type: 'disk', pool: 'default', source: 'app-notes-data', path: '/data' } } });
  incus.addVolume('app-notes-data', ['app-notes'], 'the notes');
  const spine = {
    SpineAPIError: FakeSpineAPIError,
    spineClient: {
      rebaseContainer: async (name: string) => {
        incus.log.push(`rebase:${name}`);
        if (options.answer) return options.answer();
        const instance = incus.instances.get(name)!;
        if (instance.status !== 'Stopped') throw new FakeSpineAPIError(`${name} is not stopped`, 409, 'rebase_refused');
        const from = instance.config['volatile.base_image'];
        if (from === PINNED) return { state: 'current', name, to: PINNED };
        instance.config = { ...instance.config, 'volatile.base_image': PINNED, 'image.release': 'trixie' };
        return { state: 'rebased', name, from, to: PINNED, release: 'trixie' };
      },
    },
  };
  const { IncusAppUpdateProvider } = loadUpdateProvider(incus, { '@/lib/spine/client': spine });
  const plan = {
    instances: [structuredClone(incus.instances.get('app-notes'))],
    metadata: { appId: 'notes', containers: [{ name: 'main', containerName: 'app-notes', type: 'lxd', primary: true }] },
    manifest: { metadata: { id: 'notes' } },
  };
  const provider = new IncusAppUpdateProvider(plan);
  provider.load = () => plan;
  const record = { id: 'op-1', appId: 'notes' };
  return { incus, provider, record };
}

test('an update moves a native app on an older base onto the pinned one, its data volume unchanged', async () => {
  const { incus, provider, record } = box('debian-12-image');
  const before = structuredClone(incus.instances.get('app-notes')!);
  assert.equal(await provider.rebaseNativeRuntime(record, 'app-notes'), 'app-notes moved onto the current Debian base (trixie)');
  const after = incus.instances.get('app-notes')!;
  assert.equal(after.config['volatile.base_image'], PINNED);
  assert.deepEqual(after.devices, before.devices);
  const volume = incus.volumes.get('app-notes-data')!;
  assert.equal(volume.data, 'the notes');
  assert.deepEqual(volume.used_by, ['/1.0/instances/app-notes']);
  assert.deepEqual(incus.log, ['rebase:app-notes']);
});

test('a native app already on the pinned base is not moved again', async () => {
  const { incus, provider, record } = box(PINNED);
  const before = structuredClone(incus.instances.get('app-notes')!);
  assert.equal(await provider.rebaseNativeRuntime(record, 'app-notes'), 'app-notes runs on the current Debian base');
  assert.deepEqual(incus.instances.get('app-notes'), before);
});

test('a running runtime is stopped first: Spine moves only a stopped container', async () => {
  const { incus, provider, record } = box('debian-12-image', { status: 'Running' });
  await provider.rebaseNativeRuntime(record, 'app-notes');
  assert.deepEqual(incus.log, ['stop:app-notes:60', 'rebase:app-notes']);
  assert.equal(incus.instances.get('app-notes')!.config['volatile.base_image'], PINNED);
});

test('a runtime Spine will not move, or a Spine without the call, keeps its base and the update goes on', async () => {
  for (const error of [
    new FakeSpineAPIError('the root of app-notes is not on ZFS', 409, 'rebase_refused'),
    new FakeSpineAPIError('Not Found', 404),
    new FakeSpineAPIError('this box is not a sealed appliance', 409, 'appliance_required'),
  ]) {
    const { incus, provider, record } = box('debian-12-image', { answer: async () => { throw error; } });
    assert.equal(await provider.rebaseNativeRuntime(record, 'app-notes'), 'app-notes keeps its base image');
    assert.equal(incus.instances.get('app-notes')!.config['volatile.base_image'], 'debian-12-image');
  }
});

test('any other failure fails the update, which restores the runtime\'s copy', async () => {
  const { provider, record } = box('debian-12-image', {
    answer: async () => { throw new FakeSpineAPIError('unpacking the image\'s root: no space left', 500, 'internal'); } });
  await assert.rejects(provider.rebaseNativeRuntime(record, 'app-notes'),
    /Moving app-notes onto the box's Debian base failed: unpacking the image's root: no space left/);
  // Only the app's own runtimes: never its database engine or anything outside the update.
  await assert.rejects(provider.rebaseNativeRuntime(record, 'app-other'), /outside the application writer set/);
});

test('the updater moves a native runtime before its new package goes in, as a step of the transaction', () => {
  const updater = readFileSync(join(SRC, 'lib/market/updater.ts'), 'utf8');
  const rebase = updater.indexOf('transaction.mutate(`native-rebase-${i}`');
  const replace = updater.indexOf('transaction.mutate(`native-replace-${i}`');
  assert.ok(rebase > 0 && replace > rebase);
});

test('a native app compiles to the box\'s own base image; an app record\'s older `debian/12` is not read for it', async () => {
  const { loadApp } = await import('../src/lib/market/app-format/compile');
  const notes = loadApp({ manifest: readFileSync(join(import.meta.dirname, 'fixtures/native-apps/notes.yaml'), 'utf8'), setups: {} });
  assert.equal(notes.containers[0].type, 'lxd');
  assert.equal(notes.containers[0].image, 'youeye-debian');
  const { SYSTEM_BASE_IMAGE_ALIAS } = await import('../src/lib/infrastructure/base-image');
  assert.equal(notes.containers[0].image, SYSTEM_BASE_IMAGE_ALIAS);
});
