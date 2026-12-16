import test from 'node:test';
import * as autostartOrder from '../src/lib/apps/autostart-order';
import * as platformAutorestart from '../src/lib/incus/platform-autorestart';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { firstMultipartPart } from '../src/lib/incus/server';
import { boxOCIArchitecture, readOCIImageConfig, readOCIImageVolumes } from '../src/lib/market/update-oci';
import {
  applyImageVolumeDevices, diskMountPaths, imageConfigFor, imageVolumeDevices, imageVolumeDevicesFor, isImageVolumeDevice,
  localImageVolumes, nestedMountPaths, tarFile, volumesFromImageMetadata, withImageEnvironment, withImageVolumeDevices,
} from '../src/lib/incus/oci-image-volumes';

const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const TMPFS = { type: 'disk', source: 'tmpfs:', path: '/var/lib/postgresql' };

/** A registry with one multi-architecture image whose configuration declares `volumes`; blobs answer with a redirect. */
function registry(volumes: Record<string, object> | null, options: { tamper?: boolean } = {}) {
  const config = JSON.stringify({ architecture: 'amd64', config: { Volumes: volumes,
    Env: ['PATH=/usr/bin:/usr/lib/postgresql/18/bin', 'PG_MAJOR=18', 'EMPTY=', 'bad key=x', 7] } });
  const configDigest = sha(config);
  const amd64 = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: configDigest },
    layers: [{ digest: sha('layer-1'), size: 30_000_000 }, { digest: sha('layer-2'), size: 1_500_000 }] });
  const arm64 = JSON.stringify({ schemaVersion: 2, config: { digest: sha('other') } });
  const index = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [
    { digest: sha(arm64), platform: { os: 'linux', architecture: 'arm64' } },
    { digest: sha(amd64), platform: { os: 'linux', architecture: 'amd64' } },
  ] });
  const calls: Array<{ url: string; authorization?: string; redirect?: string }> = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const text = String(url);
    calls.push({ url: text, authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
      redirect: init?.redirect });
    if (text.endsWith('/manifests/18')) return new Response(index);
    if (text.endsWith(`/manifests/${encodeURIComponent(sha(amd64))}`)) return new Response(amd64);
    if (text.endsWith(`/blobs/${configDigest}`)) {
      return new Response(null, { status: 307, headers: { location: 'https://storage.example.test/blob?sig=1' } });
    }
    if (text === 'https://storage.example.test/blob?sig=1') return new Response(options.tamper ? `${config} ` : config);
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test('the VOLUMEs of an image are read from its configuration, for the box\'s architecture', async () => {
  const r = registry({ '/var/lib/postgresql': {} });
  assert.deepEqual(await readOCIImageVolumes('ghcr.io/example/postgres:18', { arch: 'amd64', fetchImpl: r.fetchImpl }),
    ['/var/lib/postgresql']);
  // The storage redirect is followed by hand, never with the registry's token.
  const storage = r.calls.find(c => c.url.startsWith('https://storage.example.test/'))!;
  assert.equal(storage.authorization, undefined);
  assert.equal(r.calls.find(c => c.url.includes('/blobs/'))!.redirect, 'manual');
  assert.deepEqual(await readOCIImageVolumes('ghcr.io/example/postgres:18',
    { arch: 'amd64', fetchImpl: registry(null).fetchImpl }), []);
  assert.deepEqual((await readOCIImageConfig('ghcr.io/example/postgres:18', { arch: 'amd64', fetchImpl: registry(null).fetchImpl })).env,
    { PATH: '/usr/bin:/usr/lib/postgresql/18/bin', PG_MAJOR: '18', EMPTY: '' });
  // What a download fetches: the layers of the box's architecture (the space an update checks before it).
  assert.equal((await readOCIImageConfig('ghcr.io/example/postgres:18', { arch: 'amd64', fetchImpl: registry(null).fetchImpl })).compressedBytes,
    31_500_000);
  assert.equal(boxOCIArchitecture('x64'), 'amd64');
  assert.equal(boxOCIArchitecture('arm64'), 'arm64');
});

test('a configuration that does not match its digest, or a missing architecture, is refused', async () => {
  await assert.rejects(readOCIImageVolumes('ghcr.io/example/postgres:18',
    { arch: 'amd64', fetchImpl: registry({}, { tamper: true }).fetchImpl }), /digest does not match/);
  await assert.rejects(readOCIImageVolumes('ghcr.io/example/postgres:18',
    { arch: 'riscv64', fetchImpl: registry({}).fetchImpl }), /no linux\/riscv64 variant/);
});

test('only a VOLUME above a mount, and not itself a mount, gets an empty tmpfs device', () => {
  assert.deepEqual(imageVolumeDevices(['/var/lib/postgresql'], ['/var/lib/postgresql/data']),
    { 'image-volume-var-lib-postgresql': TMPFS });
  // PostgreSQL 14 declared the data folder itself: Incus leaves out its tmpfs, nothing to add.
  assert.deepEqual(imageVolumeDevices(['/var/lib/postgresql/data'], ['/var/lib/postgresql/data']), {});
  // A VOLUME beside or below the mounts is Incus's tmpfs as before.
  assert.deepEqual(imageVolumeDevices(['/var/lib/postgres', '/data/cache', '/'], ['/var/lib/postgresql/data', '/data']), {});
  assert.deepEqual(nestedMountPaths(['/data', '/', '/var/lib/postgresql/data/']), ['/var/lib/postgresql/data']);
});

test('the image is read only when a mount sits deeper than one folder, and once per digest', async () => {
  let reads = 0;
  const read = async () => { reads++; return ['/var/lib/postgresql']; };
  assert.deepEqual(await imageVolumeDevicesFor('ghcr.io/example/app:1', ['/data', '/config'], read), {});
  assert.equal(reads, 0);
  assert.deepEqual(await imageVolumeDevicesFor('ghcr.io/example/postgres:18', ['/var/lib/postgresql/data'], read),
    { 'image-volume-var-lib-postgresql': TMPFS });
  assert.equal(reads, 1);
  let configs = 0;
  const config = async () => { configs++; return { volumes: ['/var/lib/postgresql'], env: { PG_MAJOR: '18' }, compressedBytes: 0 }; };
  const image = `ghcr.io/example/postgres@${sha('x')}`;
  for (let i = 0; i < 2; i++) assert.equal((await imageConfigFor(image, config)).env.PG_MAJOR, '18');
  assert.equal(configs, 1);
  // A tag may move: read each time.
  for (let i = 0; i < 2; i++) await imageConfigFor('ghcr.io/example/postgres:18', config);
  assert.equal(configs, 3);
});

test('after a rebuild the new image\'s variables replace the old image\'s, never the manifest\'s or the trust bundle\'s', () => {
  const installed = {
    PATH: '/usr/local/bin:/usr/bin:/usr/lib/postgresql/14/bin', PG_MAJOR: '14', GOSU_VERSION: '1.17',
    PGDATA: '/var/lib/postgresql/data', POSTGRES_USER: 'immich',
    SSL_CERT_FILE: '/etc/youeye/trust/ca-bundle.crt', OLD_ONLY: 'kept',
  };
  const image = { PATH: '/usr/local/bin:/usr/bin:/usr/lib/postgresql/18/bin', PG_MAJOR: '18',
    PGDATA: '/var/lib/postgresql/18/docker', SSL_CERT_FILE: '/etc/ssl/image.pem', LANG: 'en_US.utf8' };
  assert.deepEqual(withImageEnvironment(installed, image, ['PGDATA', 'POSTGRES_USER']), {
    PATH: '/usr/local/bin:/usr/bin:/usr/lib/postgresql/18/bin', PG_MAJOR: '18', GOSU_VERSION: '1.17',
    PGDATA: '/var/lib/postgresql/data', POSTGRES_USER: 'immich',
    SSL_CERT_FILE: '/etc/youeye/trust/ca-bundle.crt', OLD_ONLY: 'kept', LANG: 'en_US.utf8',
  });
  // An image value the trust bundle never set is the image's.
  assert.equal(withImageEnvironment({ SSL_CERT_FILE: '/etc/ssl/old.pem' }, image, []).SSL_CERT_FILE, '/etc/ssl/image.pem');
});

test('the devices are set again after a rebuild, written only when they change, never over a foreign one', async () => {
  const devices: Record<string, Record<string, string>> = {
    root: { type: 'disk', path: '/', pool: 'default' },
    pgdata: { type: 'disk', pool: 'default', source: 'ye-app-pgdata', path: '/var/lib/postgresql/data' },
  };
  let instance = { devices, expanded_devices: devices, config: { a: 'b' } };
  const puts: Array<Record<string, unknown>> = [];
  const deps = (volumes: string[]) => ({
    get: async () => structuredClone(instance),
    put: async (_name: string, body: any) => { puts.push(body); instance = { ...body, expanded_devices: body.devices }; },
    read: async () => volumes,
  });
  await applyImageVolumeDevices('app-db', 'example/postgres:18', deps(['/var/lib/postgresql']));
  assert.equal(puts.length, 1);
  assert.equal('expanded_devices' in puts[0], false);
  assert.deepEqual(instance.devices['image-volume-var-lib-postgresql'], TMPFS);
  assert.equal((instance.config as Record<string, string>).a, 'b');
  // Its own device does not count as a mount, and the same devices are not written again.
  assert.deepEqual(diskMountPaths(instance.devices), ['/var/lib/postgresql/data']);
  await applyImageVolumeDevices('app-db', 'example/postgres:18', deps(['/var/lib/postgresql']));
  assert.equal(puts.length, 1);
  // An image that no longer declares it: the device goes.
  await applyImageVolumeDevices('app-db', 'example/postgres:19', deps([]));
  assert.equal(instance.devices['image-volume-var-lib-postgresql'], undefined);
  assert.equal(isImageVolumeDevice('image-volume-x', { ...TMPFS, pool: 'default' }), false);
  assert.throws(() => withImageVolumeDevices({ 'image-volume-x': { type: 'disk', source: '/srv/x', path: '/x' } }, {}),
    /did not make/);
});

test('an app installed from a registry image gets the tmpfs device in the devices it is created with', async () => {
  const { loadSource } = await import('./fixtures/update-provider-harness');
  const imageVolumes = await import('../src/lib/incus/oci-image-volumes');
  const created: any[] = [];
  const read: string[] = [];
  const deployer = loadSource('lib/infrastructure/oci-deployer.ts', (module: string) => {
    if (module === '../incus/server') return {
      incusRequest: async (method: string, url: string, body?: any) => {
        if (method === 'GET') return { type: 'error', error: 'Instance not found', error_code: 404 };
        if (method === 'POST' && url === '/1.0/instances') { created.push(body); return { type: 'sync' }; }
        throw new Error(`Unexpected Incus request ${method} ${url}`);
      },
    };
    if (module === '../incus/snapshot' || module === '../incus/container-ip') return {};
    if (module === '../incus/static-ips') return { applyStaticIP: async () => {} };
    if (module === '../market/instance-ownership') return { ownershipConfig: () => ({ 'user.youeye.app_id': 'fixture' }) };
    if (module === '../apps/autostart-order') return autostartOrder;
    if (module === '../incus/platform-autorestart') return platformAutorestart;
    if (module === './image-fetch-retry') return { retryImageFetch: (fn: () => Promise<void>) => fn() };
    if (module === './oci-network-files') return { replaceSymlinkedNetworkFiles: async () => [] };
    if (module === '@/lib/incus/oci-image-volumes') return { ...imageVolumes,
      imageVolumeDevicesFor: (image: string, paths: string[]) => imageVolumes.imageVolumeDevicesFor(image, paths,
        async (i: string) => { read.push(i); return ['/var/lib/postgresql']; }) };
    throw new Error(`Unexpected import ${module}`);
  });
  const manifest = (image: Record<string, string>) => ({ name: 'fixture', containerName: 'app-fixture-postgres', ...image,
    environment: {}, ports: [], volumes: [
      { kind: 'custom', pool: 'default', source: 'ye-fixture-pgdata', container: '/var/lib/postgresql/data' }] });
  await deployer.deployOCIContainer(manifest({ image: 'ghcr.io/example/postgres:18' }), '', undefined,
    { owner: { kind: 'app' }, start: false });
  assert.deepEqual(read, ['ghcr.io/example/postgres:18']);
  assert.deepEqual(created[0].devices['image-volume-var-lib-postgresql'], TMPFS);
  assert.equal(created[0].devices.volume0.path, '/var/lib/postgresql/data');
});

/** A tar archive (gzip when `gzip`) of `files`, as Incus keeps an image's metadata. */
function tarOf(files: Record<string, string>, gzip = true): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write('0000644\0', 100);
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('0', 156);
    header.write('ustar\0', 257);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  const tar = Buffer.concat(blocks);
  return gzip ? gzipSync(tar) : tar;
}

/** umoci's config.json for an image that declares `volumes`, with the runtime's own tmpfs mounts beside them. */
const umociConfig = (volumes: string[]) => JSON.stringify({ ociVersion: '1.2.1', mounts: [
  { destination: '/proc', type: 'proc', source: 'proc' },
  { destination: '/dev', type: 'tmpfs', source: 'tmpfs' },
  { destination: '/dev/shm', type: 'tmpfs', source: 'shm' },
  ...volumes.map(destination => ({ destination, type: 'tmpfs', source: 'none', options: ['rw', 'nosuid'] })),
] });

test('the VOLUMEs of an image already on the box are read from the config.json in its Incus metadata', async () => {
  const metadata = tarOf({ 'metadata.yaml': 'architecture: x86_64\n', 'config.json': umociConfig(['/var/lib/postgresql']) });
  assert.deepEqual(volumesFromImageMetadata(metadata), ['/var/lib/postgresql']);
  assert.deepEqual(volumesFromImageMetadata(tarOf({ './config.json': umociConfig(['/data', '/srv/a']) }, false)), ['/data', '/srv/a']);
  // A system image (no config.json) declares none.
  assert.deepEqual(volumesFromImageMetadata(tarOf({ 'metadata.yaml': 'x' })), []);
  assert.equal(tarFile(metadata, 'metadata.yaml')!.toString(), 'architecture: x86_64\n');
  const asked: string[] = [];
  assert.deepEqual(await localImageVolumes('abc123', async (fp) => { asked.push(fp); return metadata; }), ['/var/lib/postgresql']);
  assert.deepEqual(asked, ['abc123']);
});

test('the metadata part of an image export is read without the rootfs after it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'incus-export-'));
  const socketPath = join(dir, 'unix.socket');
  const metadata = tarOf({ 'config.json': umociConfig(['/var/lib/postgresql']) });
  const boundary = 'b3b5c2fcee4f';
  let rootfsWritten = 0;
  let closedEarly = false;
  const server = createServer((socket) => {
    socket.once('data', (request) => {
      const line = request.toString('latin1').split('\r\n')[0];
      if (line === 'GET /1.0/images/aaaaaaaaaaaa/export HTTP/1.1') {
        socket.end('HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 4\r\n\r\nxxxx');
        return;
      }
      if (line === 'GET /1.0/images/bbbbbbbbbbbb/export HTTP/1.1') {
        const body = JSON.stringify({ type: 'error', error: 'not found', error_code: 404 });
        socket.end(`HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        return;
      }
      assert.equal(line, 'GET /1.0/images/24ca141aba25/export HTTP/1.1');
      const chunk = (data: Buffer) => Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from('\r\n')]);
      socket.write(`HTTP/1.1 200 OK\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nTransfer-Encoding: chunked\r\n\r\n`);
      const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="metadata"; filename="meta.tar.gz"\r\n`
        + 'Content-Type: application/octet-stream\r\n\r\n');
      const part = Buffer.concat([head, metadata, Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="rootfs"\r\n\r\n`)]);
      // In two chunks, split inside the metadata, then a rootfs that never ends unless the reader closes.
      socket.write(chunk(part.subarray(0, 40)));
      setTimeout(() => {
        socket.write(chunk(part.subarray(40)));
        const timer = setInterval(() => {
          if (socket.destroyed) return clearInterval(timer);
          rootfsWritten += 1;
          socket.write(chunk(Buffer.alloc(1024, 1)));
        }, 5);
        socket.on('close', () => { closedEarly = true; clearInterval(timer); });
      }, 10);
    });
    socket.on('error', () => {});
  });
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  const before = process.env.INCUS_SOCKET;
  process.env.INCUS_SOCKET = socketPath;
  try {
    const { incusImageMetadataFile } = await import('../src/lib/incus/server');
    const read = await incusImageMetadataFile('24ca141aba25');
    assert.deepEqual(read, metadata);
    assert.deepEqual(volumesFromImageMetadata(read), ['/var/lib/postgresql']);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(closedEarly, true);
    assert.ok(rootfsWritten < 50, `the rootfs was read: ${rootfsWritten} chunks`);
    await assert.rejects(incusImageMetadataFile('aaaaaaaaaaaa'), /not a split image/);
    await assert.rejects(incusImageMetadataFile('bbbbbbbbbbbb'), /could not be read: not found/);
    await assert.rejects(incusImageMetadataFile('../x'), /Invalid image fingerprint/);
  } finally {
    if (before === undefined) delete process.env.INCUS_SOCKET; else process.env.INCUS_SOCKET = before;
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(firstMultipartPart(Buffer.from('--b\r\nContent-Disposition: form-data; name="metadata"\r\n\r\nab'), 'b'), null);
  assert.throws(() => firstMultipartPart(Buffer.from('{"type":"error","error":"x"}'), 'b'), /not in the expected form/);
});

test('an app restored from its backup\'s runtime image gets the tmpfs device, read from the local image', async () => {
  const { loadSource } = await import('./fixtures/update-provider-harness');
  const imageVolumes = await import('../src/lib/incus/oci-image-volumes');
  const created: any[] = [];
  const registryReads: string[] = [];
  const localReads: string[] = [];
  let local: 'ok' | 'fails' = 'ok';
  let registryWorks = true;
  const deployer = loadSource('lib/infrastructure/oci-deployer.ts', (module: string) => {
    if (module === '../incus/server') return {
      incusRequest: async (method: string, url: string, body?: any) => {
        if (method === 'GET') return { type: 'error', error: 'Instance not found', error_code: 404 };
        if (method === 'POST' && url === '/1.0/instances') { created.push(body); return { type: 'sync' }; }
        throw new Error(`Unexpected Incus request ${method} ${url}`);
      },
    };
    if (module === '../incus/snapshot' || module === '../incus/container-ip') return {};
    if (module === '../incus/static-ips') return { applyStaticIP: async () => {} };
    if (module === '../market/instance-ownership') return { ownershipConfig: () => ({ 'user.youeye.app_id': 'fixture' }) };
    if (module === '../apps/autostart-order') return autostartOrder;
    if (module === '../incus/platform-autorestart') return platformAutorestart;
    if (module === './image-fetch-retry') return { retryImageFetch: (fn: () => Promise<void>) => fn() };
    if (module === './oci-network-files') return { replaceSymlinkedNetworkFiles: async () => [] };
    if (module === '@/lib/incus/oci-image-volumes') return { ...imageVolumes,
      localImageVolumes: (fp: string) => imageVolumes.localImageVolumes(fp, async (f: string) => {
        localReads.push(f);
        if (local === 'fails') throw new Error(`Image ${f} is not a split image`);
        return tarOf({ 'config.json': umociConfig(['/var/lib/postgresql']) });
      }),
      imageVolumeDevicesFor: (image: string, paths: string[], read?: (image: string) => Promise<string[]>) =>
        imageVolumes.imageVolumeDevicesFor(image, paths, read ?? (async (i: string) => {
          registryReads.push(i);
          if (!registryWorks) throw new Error('registry unreachable');
          return ['/var/lib/postgresql'];
        })) };
    throw new Error(`Unexpected import ${module}`);
  });
  const manifest = { name: 'fixture', containerName: 'app-fixture-postgres',
    image: 'ghcr.io/example/postgres:18@sha256:1111', imageFingerprint: 'abc123def456',
    environment: {}, ports: [], volumes: [
      { kind: 'custom', pool: 'default', source: 'ye-fixture-pgdata', container: '/var/lib/postgresql/data' }] };
  const deploy = () => deployer.deployOCIContainer(manifest, '', undefined, { owner: { kind: 'app' }, start: false });
  await deploy();
  assert.deepEqual(created[0].source, { type: 'image', fingerprint: 'abc123def456' });
  assert.deepEqual(created[0].devices['image-volume-var-lib-postgresql'], TMPFS);
  assert.deepEqual(localReads, ['abc123def456']);
  assert.deepEqual(registryReads, [], 'a restore needs no registry');
  // Metadata that cannot be read: the image's registry reference decides.
  local = 'fails';
  await deploy();
  assert.deepEqual(registryReads, ['ghcr.io/example/postgres:18@sha256:1111']);
  assert.deepEqual(created[1].devices['image-volume-var-lib-postgresql'], TMPFS);
  // Neither: refused before the container is made, never made without the device.
  registryWorks = false;
  await assert.rejects(deploy(), /image volumes of app-fixture-postgres could not be read: .*not a split image; registry unreachable/);
  assert.equal(created.length, 2);
  // No mount deeper than one folder: nothing is read.
  local = 'ok';
  await deployer.deployOCIContainer({ ...manifest, volumes: [
    { kind: 'custom', pool: 'default', source: 'ye-fixture-data', container: '/data' }] }, '', undefined,
  { owner: { kind: 'app' }, start: false });
  assert.equal(localReads.length, 3);
  assert.equal(created[2].devices['image-volume-var-lib-postgresql'], undefined);
});
