/**
 * Native apps in OCI containers (`platform: native`, YouEye 0.8.0) and app images that come as release files
 * (`image_file:`): the manifest, what it compiles to, the credential check, package adoption, the app definition,
 * the Market index kind, and the staging of a file image.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';

import { AppFormatError, parseApp, parseAppSource } from '../src/lib/market/app-format/parse';
import { loadApp } from '../src/lib/market/app-format/compile';
import { requiresProblems } from '../src/lib/market/app-format/since';
import { nativeManifestChanged } from '../src/lib/market/update-release-metadata';
import { appDefinitionFromManifest } from '../src/lib/apps/definitions';
import {
  fileImageOf, frozenFileImage, imageConfigFromMetadata, imageDigest, stageFileImage,
} from '../src/lib/market/app-image-file';
import { appDocument } from './fixtures/app-format';
import { loadSource } from './fixtures/update-provider-harness';

const DIGEST = `sha256:${'b'.repeat(64)}`;
const IMAGE = `ghcr.io/youeye-platform/notes@${DIGEST}`;
const FILE = { url: 'https://github.com/YouEye-Platform/Notes/releases/download/v0.8.0/image.tar', sha256: 'c'.repeat(64), size: 123456 };

function nativeImageDocument(changes: Record<string, unknown> = {}): Record<string, unknown> {
  return appDocument({
    image: IMAGE, image_file: { ...FILE }, platform: 'native', port: 3000, health: '/api/health',
    requires: { youeye: '>=0.8.0' }, ...changes,
  });
}

function rejects(run: () => unknown, pattern: RegExp): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof AppFormatError, `expected AppFormatError, got ${String(error)}`);
    assert.match(error.message, pattern);
    return true;
  });
}

test('platform: native makes an image app native, in an OCI container, with its image file', () => {
  const manifest = loadApp({ manifest: stringify(nativeImageDocument()) }, { market: true });
  assert.equal(manifest.integration, 'native');
  const [main] = manifest.containers;
  assert.equal(main.type, 'oci');
  assert.equal(main.image, IMAGE);
  assert.equal(main.source, undefined);
  assert.deepEqual(main.imageFile, FILE);
  // Without platform: an ordinary container app, its image file all the same.
  const basic = loadApp({ manifest: stringify(nativeImageDocument({ platform: undefined })) });
  assert.equal(basic.integration, 'basic');
  assert.deepEqual(basic.containers[0].imageFile, FILE);
  // A registry image with platform: native (another market's app) is native too.
  const registry = loadApp({ manifest: stringify(nativeImageDocument({ image_file: undefined })) });
  assert.equal(registry.integration, 'native');
  assert.equal(registry.containers[0].imageFile, undefined);
});

test('an image app that is native has what a container app has: sidecars, the home network, jobs', () => {
  const manifest = loadApp({ manifest: stringify(nativeImageDocument({
    lan: { reason: 'Finds your devices' }, sidecars: [{ name: 'cache', image: `docker.io/library/valkey@sha256:${'d'.repeat(64)}` }],
  })) });
  assert.equal(manifest.integration, 'native');
  assert.equal(manifest.containers.length, 2);
  assert.ok(manifest.containers.every((container) => container.type === 'oci'));
  // The limits of source: apps stay theirs.
  rejects(() => parseApp(stringify(appDocument({ image: undefined, source: { node: '24' }, port: 3000, lan: { reason: 'Finds your devices' } }))),
    /an app with source: cannot join the home network/);
});

test('platform and image_file are refused where they cannot apply', () => {
  rejects(() => parseApp(stringify(nativeImageDocument({ platform: 'basic' }))), /platform/);
  rejects(() => parseApp(stringify(nativeImageDocument({ image: 'ghcr.io/youeye-platform/notes:0.8.0' }))), /image_file needs image: pinned by its digest|pinned by digest/);
  rejects(() => parseApp(stringify(appDocument({ image: undefined, source: { node: '24' }, port: 3000, image_file: { ...FILE } }))), /image_file/);
  rejects(() => parseApp(stringify(nativeImageDocument({ image_file: { ...FILE, url: 'http://example.org/image.tar' } }))), /image_file url/);
  rejects(() => parseApp(stringify(nativeImageDocument({ image_file: { ...FILE, sha256: 'C'.repeat(64) } }))), /image_file sha256/);
  rejects(() => parseApp(stringify(nativeImageDocument({ image_file: { ...FILE, size: 1024 ** 3 + 1 } }))), /image_file size/);
  rejects(() => parseApp(stringify(nativeImageDocument({ image_file: { ...FILE, mirror: 'https://x.org/a' } }))), /unknown field "mirror"/);
});

test('platform and image_file need YouEye 0.8.0', () => {
  const problems = requiresProblems(parseAppSource({ manifest: stringify(nativeImageDocument({ requires: { youeye: '>=0.7.0' } })), setups: {} }));
  assert.ok(problems.some((problem) => /platform.*0\.8\.0/.test(problem)), problems.join('\n'));
  assert.ok(problems.some((problem) => /image_file.*0\.8\.0/.test(problem)), problems.join('\n'));
  assert.deepEqual(requiresProblems(parseAppSource({ manifest: stringify(nativeImageDocument()), setups: {} })), []);
});

test('a native app in an OCI container takes a new manifest as an ordinary update, never by package adoption', () => {
  const meta = { integration: 'native' as const, manifestPath: 'apps/notes/youeye-app.yaml', manifestDigest: 'old' };
  assert.equal(nativeManifestChanged({ ...meta, containers: [{ type: 'oci' }] }, 'new'), false);
  assert.equal(nativeManifestChanged({ ...meta, containers: [{ type: 'lxd' }] }, 'new'), true);
  // A record without containers (older records) is read as before.
  assert.equal(nativeManifestChanged(meta, 'new'), true);
});

test('the app definition of a native app in an OCI container is an OCI app', () => {
  const manifest = loadApp({ manifest: stringify(nativeImageDocument()) }, { market: true });
  assert.equal(appDefinitionFromManifest(manifest).type, 'oci-single');
  const system = loadApp({ manifest: stringify(appDocument({ image: undefined, source: { node: '24' }, port: 3000 })) });
  assert.equal(appDefinitionFromManifest(system).type, 'lxd');
  // An older record without container types is native by its integration alone.
  assert.equal(appDefinitionFromManifest({ ...manifest, containers: manifest.containers.map(({ type: _type, ...rest }) => rest) }).type, 'lxd');
});

test('the credential check runs node from the image PATH in an OCI container and skips an image without node', async () => {
  const calls: Array<{ name: string; command: string[] }> = [];
  let exitCode = 0;
  const probe = loadSource('lib/apps/service-credential-probe.ts', (name) => ({
    '../incus/server': { execCommand: async (container: string, command: string[]) => {
      calls.push({ name: container, command });
      return { exitCode, stdout: '', stderr: '' };
    } },
    '../market/engine-helpers': { getContainerName: (appId: string, spec: string) => `app-${appId}-${spec}` },
  } as Record<string, unknown>)[name] ?? {});
  const manifest = loadApp({ manifest: stringify(nativeImageDocument({
    env: { YOUEYE_APP_TOKEN: '${youeye.app_token}', YOUEYE_APP_ID: '${app.id}', YOUEYE_GATEWAY: '${youeye.gateway_url}' },
  })) }, { market: true });
  await probe.probeNativeAppCredential('demo', manifest);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command[0], 'node');
  assert.equal(calls[0].command[1], '-e');
  assert.ok(!calls[0].command.some((word) => word.startsWith('--env-file')));
  exitCode = 127;
  const warned = console.warn;
  console.warn = () => undefined;
  try {
    await probe.probeNativeAppCredential('demo', manifest);
  } finally {
    console.warn = warned;
  }
  exitCode = 1;
  await assert.rejects(probe.probeNativeAppCredential('demo', manifest), /credential probe failed/);
  // An ordinary container app is not checked.
  calls.length = 0;
  await probe.probeNativeAppCredential('demo', { ...manifest, integration: 'basic' });
  assert.equal(calls.length, 0);
});

test('a container takes its image file only for the image the file holds', () => {
  const spec = { image: IMAGE, imageFile: FILE };
  assert.deepEqual(fileImageOf(spec), { image: IMAGE, imageFile: FILE });
  assert.equal(fileImageOf(spec, `ghcr.io/youeye-platform/notes-cuda@sha256:${'e'.repeat(64)}`), null);
  assert.equal(fileImageOf({ image: IMAGE }), null);
  assert.equal(imageDigest(IMAGE), DIGEST);
  assert.throws(() => imageDigest('ghcr.io/x/y:1'), /pinned by its digest/);
  assert.deepEqual(frozenFileImage({ image: IMAGE, imageFile: FILE }), { image: IMAGE, sha256: 'b'.repeat(64) });
});

test('a file image is used from the store, or downloaded, checked, loaded, and its file removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'app-image-file-'));
  try {
    const log: string[] = [];
    const deps = {
      root,
      find: async () => null,
      download: async (url: string, path: string, max: number) => {
        log.push(`download ${url} ${max}`);
        await writeFile(path, 'x');
        return { bytes: FILE.size, sha256: FILE.sha256 };
      },
      load: async (path: string, expect: string) => {
        log.push(`load ${path.startsWith(root) && path.endsWith('/image.tar')} ${expect}`);
        return { digest: expect, fingerprint: 'f'.repeat(64) };
      },
    };
    const staged = await stageFileImage({ image: IMAGE, imageFile: FILE }, { deps });
    assert.deepEqual(staged, { fingerprint: 'f'.repeat(64), reference: IMAGE, loaded: true });
    assert.deepEqual(log, [`download ${FILE.url} ${FILE.size}`, `load true ${DIGEST}`]);
    assert.deepEqual(await readdir(root), []);

    // Already in the store: nothing is downloaded.
    log.length = 0;
    const found = await stageFileImage({ image: IMAGE, imageFile: FILE }, {
      deps: { ...deps, find: async () => ({ fingerprint: 'a'.repeat(64), reference: IMAGE }) } });
    assert.equal(found.loaded, false);
    assert.deepEqual(log, []);

    // Another file than the manifest names: refused, nothing loaded, the file removed.
    await assert.rejects(stageFileImage({ image: IMAGE, imageFile: FILE }, {
      deps: { ...deps, download: async (_url: string, path: string) => { await writeFile(path, 'y'); return { bytes: FILE.size, sha256: '0'.repeat(64) }; } } }),
    /not the one the manifest names/);
    assert.deepEqual(log, []);
    assert.deepEqual(await readdir(root), []);

    // The loader's refusals in plain words.
    const refuse = (code: string) => ({ ...deps, load: async () => { throw Object.assign(new Error('refused'), { code }); } });
    await assert.rejects(stageFileImage({ image: IMAGE, imageFile: FILE }, { what: 'the image of Notes', deps: refuse('digest_mismatch') }),
      /the image of Notes holds another image than the one its manifest names/);
    await assert.rejects(stageFileImage({ image: IMAGE, imageFile: FILE }, { deps: refuse('invalid_archive') }), /not a usable OCI image archive/);
    await assert.rejects(stageFileImage({ image: IMAGE, imageFile: FILE }, { deps: refuse('no_space') }), /not enough free space/);
    assert.deepEqual(await readdir(root), []);

    // A loader that answers for another image is not believed.
    await assert.rejects(stageFileImage({ image: IMAGE, imageFile: FILE }, {
      deps: { ...deps, load: async () => ({ digest: `sha256:${'0'.repeat(64)}`, fingerprint: 'f'.repeat(64) }) } }),
    /answered for another image/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a loaded image's configuration is read from its Incus metadata", () => {
  const config = imageConfigFromMetadata(Buffer.from(JSON.stringify({
    process: { env: ['PATH=/opt/app/.youeye-runtime:/usr/bin', 'PORT=3000', '=bad', 'BAD KEY=x'] },
    mounts: [
      { destination: '/var/cache/app', type: 'tmpfs', source: 'none' },
      { destination: '/data', type: 'tmpfs', source: 'none' },
      { destination: '/proc', type: 'proc', source: 'proc' },
      { destination: '/dev/shm', type: 'tmpfs', source: 'none' },
    ],
  })));
  assert.deepEqual(config, {
    env: { PATH: '/opt/app/.youeye-runtime:/usr/bin', PORT: '3000' },
    volumes: ['/data', '/var/cache/app'],
    compressedBytes: 0,
  });
});

test('an update records each container with the type of the new release (a system container rebuilt into an OCI one)', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/lib/market/updater.ts', import.meta.url), 'utf8');
  assert.match(source, /installMeta\.containers = installMeta\.containers\.map\(\(container\) => \{[\s\S]{0,600}const next = \{ \.\.\.container, type: spec\.type,/);
  // what reads the recorded type then treats the app as an OCI app: no package to adopt, no system service
  const record = { integration: 'native' as const, manifestPath: 'apps/notes/youeye-app.yaml', nativeArtifacts: [], manifestDigest: 'a' };
  assert.equal(nativeManifestChanged({ ...record, containers: [{ type: 'oci' }] }, 'b'), false);
  assert.equal(nativeManifestChanged({ ...record, containers: [{ type: 'lxd' }] }, 'b'), true);
});

test('a system container rebuilt from an image keeps its environment: read at preflight, used after the rebuild', async () => {
  const provider = await readFile(new URL('../src/lib/market/update-provider.ts', import.meta.url), 'utf8');
  // Preflight reads /etc/<name>.env of each system container whose target is an OCI container, while it exists.
  assert.match(provider, /if \(spec\.type !== 'lxd' \|\| target\.containers\.find\(c => c\.name === spec\.name\)\?\.type !== 'oci'\) continue;\s*\n\s*const name = [^\n]+\n\s*systemEnvironments\[name\] = await readSystemEnvironment\(name\);/);
  assert.match(provider, /\.\.\.\(Object\.keys\(systemEnvironments\)\.length \? \{ systemEnvironments \} : \{\}\)/);
  // The configuration step takes the saved copy before it would read a file the rebuild removed.
  assert.match(provider, /environments\[spec\.name\] = plan\.systemEnvironments\?\.\[name\] \?\? await readSystemEnvironment\(name\);/);
});
