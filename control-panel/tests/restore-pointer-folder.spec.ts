/**
 * A restore keeps this box's own YouEye AI configuration folder: a backup from before 0.8.0 has none (youeye-pointer
 * mounts it, so it could not start), and one from another box carries that box's secrets.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { keepBoxPointerFolder } from '../src/lib/backup/pointer-folder';

async function staging(withEtc: boolean, archive = 'volumes/pointer') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'restore-pointer-'));
  const core = path.join(root, 'core');
  const volume = path.join(core, archive);
  await mkdir(path.join(volume, 'runtime', 'engine'), { recursive: true });
  await writeFile(path.join(volume, 'runtime', 'engine', 'state'), 'backup state');
  if (withEtc) {
    await mkdir(path.join(volume, 'etc'));
    await writeFile(path.join(volume, 'etc', 'pointer.env'), 'DATABASE_URL=another box');
  }
  await writeFile(path.join(core, 'volume-map.json'), JSON.stringify({
    schema: 'youeye.backup.volume-map.v1',
    volumes: [{ source: '/var/lib/youeye/config', archive_path: 'volumes/config' }, { source: '/var/lib/youeye/pointer/', archive_path: archive }],
  }));
  const box = path.join(root, 'box-etc');
  await mkdir(box, { mode: 0o700 });
  await writeFile(path.join(box, 'pointer.env'), 'DATABASE_URL=this box', { mode: 0o600 });
  await writeFile(path.join(box, 'ca-bundle.crt'), 'this box roots', { mode: 0o644 });
  return { root, core, volume, box };
}

test('a backup from before 0.8.0 (no etc) gets this box\'s folder; its engine state is untouched', async (t) => {
  const { root, core, volume, box } = await staging(false);
  t.after(() => rm(root, { recursive: true, force: true }));
  await keepBoxPointerFolder(core, box);
  assert.equal(await readFile(path.join(volume, 'etc', 'pointer.env'), 'utf8'), 'DATABASE_URL=this box');
  assert.equal(await readFile(path.join(volume, 'etc', 'ca-bundle.crt'), 'utf8'), 'this box roots');
  assert.equal((await stat(path.join(volume, 'etc'))).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(volume, 'etc', 'pointer.env'))).mode & 0o777, 0o600);
  assert.equal(await readFile(path.join(volume, 'runtime', 'engine', 'state'), 'utf8'), 'backup state');
});

test('another box\'s etc in the backup is replaced by this box\'s; with none here it is left out', async (t) => {
  const { root, core, volume, box } = await staging(true);
  t.after(() => rm(root, { recursive: true, force: true }));
  await keepBoxPointerFolder(core, box);
  assert.deepEqual((await readdir(path.join(volume, 'etc'))).sort(), ['ca-bundle.crt', 'pointer.env']);
  assert.equal(await readFile(path.join(volume, 'etc', 'pointer.env'), 'utf8'), 'DATABASE_URL=this box');
  await keepBoxPointerFolder(core, path.join(root, 'absent'));
  await assert.rejects(stat(path.join(volume, 'etc')), { code: 'ENOENT' });
});

test('a backup without YouEye AI\'s volume is left alone; a path out of the staging is refused', async (t) => {
  const { root, core, box } = await staging(false);
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(core, 'volume-map.json'), JSON.stringify({ volumes: [{ source: '/var/lib/youeye/config', archive_path: 'volumes/config' }] }));
  await keepBoxPointerFolder(core, box);
  await writeFile(path.join(core, 'volume-map.json'), JSON.stringify({ volumes: [{ source: '/var/lib/youeye/pointer', archive_path: '../outside' }] }));
  await assert.rejects(keepBoxPointerFolder(core, box), /invalid volume map/);
});

test('both restores keep the folder, leave YouEye AI stopped until it is configured again from the restored settings', () => {
  const restore = readFileSync(path.join(import.meta.dirname, '../src/lib/backup/full-restore.ts'), 'utf8');
  const volumes = restore.slice(restore.indexOf("runStep('restore-volumes'"), restore.indexOf("runStep('restore-config'"));
  assert.ok(volumes.indexOf('await keepBoxPointerFolder(coreStagingDir)') >= 0);
  assert.ok(volumes.indexOf('await keepBoxPointerFolder(coreStagingDir)') < volumes.indexOf('spineClient.applyBackupVolumes('));
  const restart = restore.slice(restore.indexOf("runStep('restart-services'"), restore.indexOf("runStep('restore-caddy'"));
  assert.match(restart, /if \(container === POINTER_CONTAINER\) continue;/);
  // Setup: reconcileSetupRuntime configures it; in place: its own step after the routes.
  assert.match(restore, /await configurePointerForPlatform\(\);\n  await withCaddyMutation\(\(\) => caddy\.reconcileManagedRoutes\(domain\)\);/);
  assert.ok(restore.indexOf("runStep('configure-pointer'") > restore.indexOf("runStep('restore-caddy'"));
  assert.match(restore.slice(restore.indexOf("runStep('configure-pointer'")), /if \(config\.setupMode\) return;[\s\S]*await configurePointerForPlatform\(\)/);
});
