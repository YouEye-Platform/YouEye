import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import path from 'node:path';
import type { ConfigFileSpec, StorageVolumeMeta } from '../src/lib/market/types';

function fixture(rootMode = '0700') {
  let pending = false;
  let failUpload = false;
  const files = new Map<string, Buffer>();
  const writes: string[] = [];
  const modes = new Map<string, string>();
  const source = readFileSync(join(import.meta.dirname, '../src/lib/market/config-writer.ts'), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports: any = {};
  const volumeKey = (pool: string, volume: string, file: string) => `${pool}/${volume}${file}`;
  new Function('require', 'exports', output)((name: string) => {
    if (name === 'path') return path;
    if (name === '../incus/snapshot') return { waitForContainerExec: async () => {} };
    if (name === './variables') return { resolveVariables: (value: string) => value.replace('${input.path}', 'private') };
    if (name === '../incus/server') return {
      incusUploadFile: async (_container: string, file: string, content: Buffer) => {
        if (file.startsWith('/data/')) throw new Error('Stopped instance has no mounted /data');
        writes.push(`root:${file}`);
        files.set(file, content);
      },
      incusDownloadFile: async (_container: string, file: string) => files.get(file),
      incusInspectVolumeFile: async (pool: string, volume: string, file: string) =>
        files.has(volumeKey(pool, volume, file)) ? { type: 'file', mode: modes.get(volumeKey(pool, volume, file)) ?? '0600',
          size: files.get(volumeKey(pool, volume, file))!.length }
          : file === '/' ? { type: 'directory', mode: rootMode } : null,
      incusCreateVolumeDirectory: async () => {},
      incusDeleteVolumeFile: async (pool: string, volume: string, file: string) => {
        const key = volumeKey(pool, volume, file);
        writes.push('remove:' + key);
        files.delete(key);
      },
      incusUploadVolumeFile: async (pool: string, volume: string, file: string, content: Buffer, options: { mode: string }) => {
        if (failUpload) throw new Error('interrupted upload');
        modes.set(volumeKey(pool, volume, file), options.mode);
        const key = volumeKey(pool, volume, file);
        writes.push(`volume:${key}`);
        files.set(key, content);
      },
      incusDownloadVolumeFile: async (pool: string, volume: string, file: string) =>
        files.get(volumeKey(pool, volume, file)),
    };
    throw new Error(`Unexpected import ${name}`);
  }, exports);
  const repair = (...args: unknown[]) => exports.repairKeptScript(...args,
    async () => ({ pending, save: async (value: boolean) => { pending = value; } }));
  return { modes, repair, write: exports.writeAllConfigFiles, writes, files,
    fail: (value: boolean) => { failUpload = value; }, folders: exports.checkStoredConfigFolders };

}

const spec = (file: string): ConfigFileSpec => ({
  container: 'main', path: file, template: 'new-config',
  permission: '0o600', directoryPermission: '0o700',
});
const volume = (overrides: Partial<StorageVolumeMeta> = {}): StorageVolumeMeta => ({
  appId: 'fixture', containerName: 'app-fixture', name: 'fixture-data',
  logicalName: 'data', containerPath: '/data', pool: 'default',
  type: 'data', readOnly: false, backup: true, ...overrides,
});

test('stopped native updates write mounted config through its volume and root config through the instance', async () => {
  const f = fixture();
  await f.write([spec('/data/config'), spec('/etc/app-config')], 'main', 'app-fixture', {}, [volume()], true);
  assert.deepEqual(f.writes, ['volume:default/fixture-data/config', 'root:/etc/app-config']);
  assert.equal(f.files.get('default/fixture-data/config')?.toString(), 'new-config');
  assert.equal(f.files.get('/etc/app-config')?.toString(), 'new-config');
});

test('a native nested read-only attachment is refused instead of falling back to writable root transport', async () => {
  const f = fixture();
  await assert.rejects(f.write([spec('/data/private/config')], 'main', 'app-fixture', {}, [
    volume(), volume({ name: 'private-data', containerPath: '/data/private', readOnly: true }),
  ], true), /read-only/);
  assert.deepEqual(f.writes, []);
});

test('OCI updates still reject root config outside declared durable storage', async () => {
  const f = fixture();
  await assert.rejects(f.write([spec('/etc/app-config')], 'main', 'app-fixture', {}, [volume()]),
    /does not resolve to durable app storage/);
  assert.deepEqual(f.writes, []);
});

test('native source-volume aliases keep their backing subpath when the instance is stopped', async () => {
  const f = fixture();
  await f.write([spec('/data/config')], 'main', 'app-fixture', {},
    [volume({ attachmentOnly: true, sourcePath: 'app/config' })], true);
  assert.deepEqual(f.writes, ['volume:default/fixture-data/app/config/config']);
});

test('adopting kept data repairs a generated start script without changing edited or shared files', async () => {
  const writer = fixture();
  const script = { ...spec('/data/start.sh'), permission: '0o755' };
  const key = 'default/fixture-data/start.sh';
  await writer.repair('fixture', script, {}, [volume()]);
  assert.deepEqual(writer.writes, []);
  writer.files.set(key, Buffer.from(script.template));
  writer.modes.set(key, '0700');
  await writer.repair('fixture', script, {}, [volume()]);
  assert.deepEqual(writer.writes, []);
  writer.modes.set(key, '0000');
  writer.files.set(key, Buffer.from('user-edits'));
  await writer.repair('fixture', script, {}, [volume()]);
  assert.deepEqual(writer.writes, []);
  writer.files.set(key, Buffer.from(script.template));
  await writer.repair('fixture', script, {}, [volume({ sharedGroup: 'media' })]);
  assert.deepEqual(writer.writes, []);
  await writer.repair('fixture', script, {}, [volume()]);
  assert.deepEqual(writer.writes, ['remove:' + key, 'volume:' + key]);
  assert.equal(writer.files.get(key)?.toString(), script.template);
  await writer.repair('fixture', script, {}, [volume()]);
  assert.equal(writer.writes.length, 2);
});

test('an interrupted generated script repair resumes only for a proven missing script and keeps edits', async () => {
  for (const edited of [false, true]) {
    const f = fixture();
    const script = { ...spec('/data/start.sh'), permission: '0o755' };
    const key = 'default/fixture-data/start.sh';
    f.files.set(key, Buffer.from(script.template));
    f.modes.set(key, '0000');
    f.fail(true);
    await assert.rejects(f.repair('fixture', script, {}, [volume()]), /interrupted upload/);
    assert.ok(!f.files.has(key));
    if (edited) f.files.set(key, Buffer.from('user-edits'));
    f.fail(false);
    await f.repair('fixture', script, {}, [volume()]);
    assert.equal(f.files.get(key)?.toString(), edited ? 'user-edits' : script.template);
    f.files.delete(key);
    await f.repair('fixture', script, {}, [volume()]);
    assert.ok(!f.files.has(key), 'the completed or superseded repair must not undo a later deletion');
  }
});

test('a declared 0755 cannot hide the actual 0700 mount root', async () => {
  const f = fixture();
  const script = { ...spec('/data/start.sh'), directoryPermission: '0o755' };
  const seen: string[] = [];
  await f.folders(script, {}, [volume()], (path: string, mode: string) => seen.push(path, mode));
  assert.deepEqual(seen, ['/data', '0700']);
  assert.deepEqual(f.writes, []);
});

test('stored file permissions are checked before the writer runs, including through an alias', async () => {
  const f = fixture('0755');
  const script = { ...spec('/data/start.sh'), permission: '0o755', directoryPermission: '0o755' };
  const key = 'default/fixture-data/start.sh';
  f.files.set(key, Buffer.from('old'));
  f.modes.set(key, '0700');
  const seen: string[] = [];
  const check = () => f.folders(script, {}, [volume({ attachmentOnly: true })],
    (_path: string, _mode: string, fileMode?: string) => { if (fileMode) seen.push(fileMode); });
  await assert.rejects(check(), /0700.*0755/);
  assert.deepEqual(seen, ['0700']);
  f.modes.set(key, '0755');
  await check();
  await assert.rejects(f.write([script], 'main', 'app-fixture', {}, [volume({ backup: false })]), /backed-up folder/);
  assert.deepEqual(f.writes, []);
});

test('access messages show the manifest path without expanding private values', async () => {
  const f = fixture();
  const shown: string[] = [];
  await f.folders(spec('/data/${input.path}/start.sh'), {}, [volume({ containerPath: '/data/private' })],
    (folder: string) => shown.push(folder));
  assert.deepEqual(shown, ['/data/${input.path}']);
});
