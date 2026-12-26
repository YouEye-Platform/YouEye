import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { appVolumeName, sharedVolumeName } from '../src/lib/market/storage';

async function source(path: string) {
  return readFile(join(process.cwd(), path), 'utf8');
}

test('app storage has stable, bounded Incus identities', () => {
  assert.equal(appVolumeName('immich', 'server', 'photos'), 'ye-immich-server-photos');
  assert.equal(sharedVolumeName('media'), 'ye-shared-media');
  assert.throws(() => appVolumeName('../bad', 'server', 'data'));
  assert.throws(() => sharedVolumeName('Media'));
});

test('app storage is Incus-owned and disconnected pools fail closed', async () => {
  const storage = await source('src/lib/market/storage.ts');
  const oci = await source('src/lib/infrastructure/oci-deployer.ts');
  const prober = await source('src/lib/market/app-prober.ts');
  const status = await source('src/app/api/market/status/route.ts');

  assert.match(storage, /security\.shifted/);
  assert.match(storage, /pool-disconnected/);
  assert.match(storage, /storage-pools\/\$\{encode\(volume\.pool\)\}\/resources/);
  assert.match(storage, /configured-but-disconnected pool/);
  assert.match(storage, /must never cause YouEye\s+\* to recreate an empty replacement volume/);
  assert.match(oci, /type: 'disk'/);
  assert.match(oci, /pool: vol\.pool/);
  assert.doesNotMatch(oci, /mkdir.*volume\.host/s);
  assert.match(prober, /storage is disconnected/);
  assert.match(status, /storageStatus/);
});

test('generated configuration uses the Incus file contract and exact post-start permissions', async () => {
  const incus = await source('src/lib/incus/server.ts');
  const writer = await source('src/lib/market/config-writer.ts');
  const engine = await source('src/lib/market/engine.ts');

  assert.match(incus, /X-Incus-mode/);
  assert.match(incus, /incusCreateVolumeDirectory/);
  assert.match(incus, /incusInspectVolumeFile/);
  assert.match(incus, /X-Incus-write/);
  assert.match(incus, /storage-pools.*volumes\/custom.*files\?path/s);
  assert.doesNotMatch(incus, /X-LXD-(?:mode|create-dirs|write)/);
  assert.match(writer, /incusUploadVolumeFile/);
  assert.match(writer, /incusDownloadVolumeFile/);
  assert.match(writer, /deepestConfigStorageMount/);
  assert.match(writer, /App configuration cannot target read-only storage/);
  assert.match(writer, /ensureVolumeConfigParent/);
  assert.match(writer, /App configuration did not read back exactly from durable storage/);
  assert.match(writer, /enforceConfigFilePermissions/);
  assert.match(writer, /App configuration permissions did not read back exactly/);
  assert.match(engine, /deepestConfigStorageMount/);
  assert.match(engine, /App configuration cannot target read-only storage/);
  assert.match(engine, /App configuration cannot target ephemeral cache storage/);
  assert.match(engine, /writeAllConfigFiles\([\s\S]*?containerSpec\.type === 'oci'[\s\S]*?volumesForContainer\(storageVolumes, containerName\)/);
  assert.match(engine, /enforceAllConfigFilePermissions/);
});

test('uninstall treats an unrequested shared database cleanup as inapplicable', async () => {
  const uninstaller = await source('src/lib/market/uninstaller.ts');

  assert.match(uninstaller, /let databaseDropped: boolean \| null = droppedDb \? false : null/);
  assert.match(uninstaller, /verification\.databaseDropped === false/);
});

test('backup and restore carry exact Incus runtime and volume assets', async () => {
  const backup = await source('src/lib/backup/app-backup.ts');
  const restore = await source('src/lib/backup/app-restore.ts');
  const spineClient = await source('src/lib/spine/client.ts');
  const spine = await source('../spine/internal/backup/incus.go');

  assert.match(backup, /incus_runtimes/);
  assert.match(backup, /incus_volumes/);
  assert.match(backup, /volume\.containerName !== logicalDatabaseContainer/);
  assert.match(restore, /prepareIncusRecovery/);
  assert.match(restore, /runtimeImages/);
  assert.match(restore, /runtimeInstances/);
  assert.match(spineClient, /Array\.isArray\(response\.runtimes\)/);
  assert.match(spineClient, /Array\.isArray\(response\.volumes\)/);
  assert.match(spine, /youeye\.backup\.incus\.v1/);
  assert.match(spine, /image.*export/s);
  assert.match(spine, /image.*set-property.*type=oci/s);
  assert.match(spine, /storage.*volume.*export/s);
});

test('a new app backup exports the app\'s own volumes once each and never a shared folder', async () => {
  const { appBackupVolumes } = await import('../src/lib/backup/app-backup');
  const volume = (name: string, extra: Record<string, unknown> = {}) => ({ appId: 'qbittorrent', pool: 'default', name,
    logicalName: name, containerName: 'app-qbittorrent', containerPath: '/x', type: 'data', backup: true, ...extra }) as any;
  assert.deepEqual(appBackupVolumes([
    volume('ye-app-qbittorrent-config'),
    volume('ye-app-qbittorrent-config', { containerName: 'app-qbittorrent-2' }),
    volume('ye-shared-media', { sharedGroup: 'media', shareId: 'x' }),
    volume('ye-app-other-data', { attachmentOnly: true }),
    volume('ye-app-qbittorrent-db', { containerName: 'app-qbittorrent-postgres' }),
  ], 'app-qbittorrent-postgres'), [{ pool: 'default', name: 'ye-app-qbittorrent-config' }]);
});

test('omitted folders restore empty and policy changes preserve the existing volume', async () => {
  const { load } = await import('./fixtures/market-world');
  const { appFixture } = await import('./fixtures/app-format');
  const { appBackupVolumes, emptyOnRestore } = await import('../src/lib/backup/app-backup');
  const volumes = new Map<string, any>();
  const storage = load('src/lib/market/storage.ts', {
    './update-admission': { withAppLifecycle: (_: string, work: () => unknown) => work() },
    '../incus/operations': { waitForIncusOperation: async () => {} },
    '../incus/server': { incusRequest: async (method: string, path: string, data: any) => {
      if (path.includes('?recursion')) return { metadata: [{ name: 'default', status: 'Created' }] };
      if (path.endsWith('/resources')) return { metadata: {} };
      const name = path.split('/').at(-1)!;
      if (method === 'POST') {
        assert.equal(volumes.has(data.name), false);
        volumes.set(data.name, { ...data, contents: '' });
      } else if (method === 'PUT') Object.assign(volumes.get(name), data);
      else if (!volumes.has(name)) return { type: 'error', error_code: 404 };
      return { metadata: volumes.get(name) };
    } },
  });
  const app = appFixture({ data: ['/data', { path: '/models', backup: false }] });
  const planned = await storage.ensureAppStorage(app, {});
  const [data, models] = planned;
  assert.deepEqual(appBackupVolumes(planned), [{ pool: 'default', name: data.name }]);
  assert.deepEqual(emptyOnRestore(planned), [{ pool: 'default', name: models.name, containerPath: '/models' }]);
  volumes.get(data.name).contents = 'personal';
  volumes.get(models.name).contents = 'download';
  for (const backup of [true, false]) {
    app.containers[0].volumes[1].backup = backup;
    const [change] = storage.changedBackupPolicies(planned, app);
    await storage.setVolumeBackup(change);
    models.backup = backup;
    assert.equal(volumes.get(models.name).config['user.youeye.backup'], String(backup));
    assert.equal(volumes.get(models.name).contents, 'download');
    assert.equal(appBackupVolumes(planned).length, backup ? 2 : 1);
  }
  volumes.delete(models.name);
  await storage.ensureAppStorage(app, {});
  assert.equal(volumes.get(models.name).contents, '');
  assert.equal(volumes.get(data.name).contents, 'personal');
});

test('a restored volume of the app\'s former owner becomes the present owner\'s, and nobody else\'s does', async () => {
  const { load } = await import('./fixtures/market-world');
  const config = { 'user.youeye.kind': 'app', 'user.youeye.app_id': 'notes', 'user.youeye.installation_id': 'inst-1', 'user.youeye.data_owner_id': 'user-a' };
  const volume = { name: 'ye-app-notes-data', description: 'Notes', config: { ...config, 'security.shifted': 'true' } as Record<string, string> };
  const writes: unknown[] = [];
  const storage = load('src/lib/market/storage.ts', {
    './update-admission': { withAppLifecycle: (_: string, work: () => unknown) => work() },
    '../incus/operations': { waitForIncusOperation: async () => {} },
    '../incus/server': { incusRequest: async (method: string, _path: string, data: any) => {
      if (method === 'PUT') { writes.push(data); Object.assign(volume, data); }
      return { metadata: volume };
    } },
  });
  const place = { pool: 'default', name: volume.name };
  const binding = { appId: 'notes', installationId: 'inst-1', from: 'user-a', to: 'user-b' };
  for (const wrong of [{ appId: 'other' }, { installationId: 'inst-2' }, { from: 'user-c' }]) {
    await assert.rejects(storage.takeOverRestoredVolume(place, { ...binding, ...wrong }), /foreign or unresolved/);
  }
  assert.deepEqual(writes, []);
  await storage.takeOverRestoredVolume(place, binding);
  assert.equal(volume.config['user.youeye.data_owner_id'], 'user-b');
  assert.equal(volume.config['security.shifted'], 'true');
  assert.equal(volume.description, 'Notes');
});
