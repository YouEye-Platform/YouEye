/**
 * Apps installed from a file (`.youeye-app`): the archive reader, the checks of an upload (a tampered image and a file
 * over the limit are refused), the version and source rules for an update from a file, the entry saved once the
 * owner agrees, and the image marking that keeps such an app's image from any registry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';

import { AppFileError, cleanEntryName, MAX_APP_FILE_BYTES, readAppFile } from '../src/lib/market/app-file';
import {
  addAppFileUpload, cleanFileName, fileAppVersionRefusal, fileMarketAppToMarketApp, inspectAppFileUpload, markFileImages,
  newAppFileUpload, noteAppFileUpload, sweepAppFileUploads, writeAppFileUpload,
} from '../src/lib/market/file-apps';
import { stageFileImage } from '../src/lib/market/app-image-file';
import { resolveAppIcon } from '../src/lib/market/app-icon';
import { appDocument } from './fixtures/app-format';
import { loadApp } from '../src/lib/market/app-format/compile';

function header(name: string, size: number, type = '0'): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, 'utf8');
  block.write('0000644\0', 100);
  block.write('0000000\0', 108);
  block.write('0000000\0', 116);
  block.write(size.toString(8).padStart(11, '0') + '\0', 124);
  block.write('00000000000\0', 136);
  block.write('        ', 148);
  block.write(type, 156);
  block.write('ustar\0', 257);
  block.write('00', 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return block;
}

/** A tar archive of `entries` (name → content, or [content, type]). */
function tar(entries: Array<[string, Buffer | string, string?]>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, content, type] of entries) {
    const data = Buffer.from(content);
    parts.push(header(name, data.length, type ?? '0'), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** An OCI archive whose index names `digest`. */
function ociArchive(digest: string): Buffer {
  const config = Buffer.from('{"config":{}}');
  return tar([
    ['oci-layout', '{"imageLayoutVersion":"1.0.0"}'],
    ['index.json', JSON.stringify({ schemaVersion: 2, manifests: [{ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest, size: 400 }] })],
    [`blobs/sha256/${createHash('sha256').update(config).digest('hex')}`, config],
  ]);
}

const DIGEST = `sha256:${'d'.repeat(64)}`;
const OTHER = `sha256:${'e'.repeat(64)}`;
const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';

function manifestYAML(changes: Record<string, unknown> = {}): string {
  const listing = { description: 'Notes from a file', category: 'utilities', icon: 'box', icon_file: 'icon.svg' };
  return stringify(appDocument({ id: 'filenotes', name: 'File Notes', listing, image: `ghcr.io/example/filenotes@${DIGEST}`, ...changes }));
}

function appFile(options: { manifest?: string; image?: Buffer; extra?: Array<[string, Buffer | string, string?]> } = {}): Buffer {
  return tar([
    ['youeye-app.yaml', options.manifest ?? manifestYAML()],
    ['icon.svg', ICON],
    ['image.tar', options.image ?? ociArchive(DIGEST)],
    ...(options.extra ?? []),
  ]);
}

async function staged(root: string, content: Buffer, name = 'filenotes-1.0.0.youeye-app') {
  const upload = await newAppFileUpload(root);
  await noteAppFileUpload(upload.folder, name);
  await writeFile(upload.path, content);
  return upload;
}

test('an app file is read where it lies: its manifest, its picture and the digest of the image it carries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'app-file-'));
  try {
    const path = join(dir, 'a.youeye-app');
    await writeFile(path, appFile({ extra: [['setup/install.yaml', 'x: 1\n']] }));
    const contents = await readAppFile(path);
    assert.match(contents.manifest, /id: filenotes/);
    assert.deepEqual(Object.keys(contents.setups), ['setup/install.yaml']);
    assert.equal(contents.pictures['icon.svg'].type, 'image/svg+xml');
    assert.equal(contents.image.digest, DIGEST);
    const whole = await readFile(path);
    assert.deepEqual(whole.subarray(contents.image.offset, contents.image.offset + contents.image.size), ociArchive(DIGEST));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('anything else in an app file is refused: links, other files, names that climb out, a part twice, no image', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'app-file-'));
  try {
    const cases: Array<[Buffer, RegExp]> = [
      [appFile({ extra: [['setup/link.yaml', '', '2']] }), /not a plain file/],
      [appFile({ extra: [['run.sh', 'echo hi']] }), /does not take: run\.sh/],
      [appFile({ extra: [['../escape.yaml', 'x']] }), /unsafe name/],
      [appFile({ extra: [['youeye-app.yaml', 'x']] }), /youeye-app\.yaml twice/],
      [tar([['youeye-app.yaml', manifestYAML()]]), /no image\.tar/],
      [appFile({ image: tar([['index.json', '{}']]) }), /not an OCI image archive/],
      [Buffer.alloc(4096, 7), /not a tar archive/],
    ];
    for (const [content, expected] of cases) {
      const path = join(dir, 'x.youeye-app');
      await writeFile(path, content);
      await assert.rejects(readAppFile(path), (error: unknown) => error instanceof AppFileError && expected.test(error.message));
      await rm(path);
    }
    assert.equal(cleanEntryName('./setup/x.yaml'), 'setup/x.yaml');
    assert.equal(cleanEntryName('/etc/passwd'), null);
    assert.equal(cleanEntryName('a/../../b'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a file whose image is not the one its manifest names is refused (tampered image)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'app-file-'));
  try {
    const upload = await staged(root, appFile({ image: ociArchive(OTHER) }));
    await assert.rejects(inspectAppFileUpload(upload.token, 'x', root),
      (error: unknown) => error instanceof AppFileError && error.code === 'image-mismatch' && error.message.includes(OTHER));
    // A source package app cannot come as a file, and an image must be pinned by digest.
    const tagged = await staged(root, appFile({ manifest: manifestYAML({ image: 'ghcr.io/example/filenotes:1' }) }));
    await assert.rejects(inspectAppFileUpload(tagged.token, 'x', root), /pinned by its digest|digest/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a file over the limit is refused as it arrives, and an upload that is not what it said', async () => {
  const root = await mkdtemp(join(tmpdir(), 'app-file-'));
  try {
    const body = (chunks: number, size: number) => new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < chunks; i++) controller.enqueue(new Uint8Array(size));
        controller.close();
      },
    });
    await assert.rejects(writeAppFileUpload(body(5, 1000), join(root, 'a'), 4000, null),
      (error: unknown) => error instanceof AppFileError && error.code === 'too-large');
    await assert.rejects(writeAppFileUpload(body(2, 1000), join(root, 'b'), 4000, 1500), /longer than it said/);
    await assert.rejects(writeAppFileUpload(body(1, 1000), join(root, 'c'), 4000, 1500), /ended before/);
    assert.equal(await writeAppFileUpload(body(3, 1000), join(root, 'd'), 4000, 3000), 3000);
    // An upload that stops sending is ended (the server itself lets a slow one run for hours).
    // Its cancel never settles, as a real request body's does not while a read waits on a silent client.
    let pulls = 0;
    const stalls = new ReadableStream<Uint8Array>({
      pull(controller) { if (pulls++ === 0) controller.enqueue(new Uint8Array(500)); return new Promise(() => undefined); },
      cancel() { return new Promise(() => undefined); },
    });
    await assert.rejects(writeAppFileUpload(stalls, join(root, 'e'), 4000, 1000, 50),
      (error: unknown) => error instanceof AppFileError && error.code === 'upload-incomplete' && /upload stopped: nothing arrived/.test(error.message));
    // A slow upload that keeps sending is not.
    let sent = 0;
    const slow = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (sent++ < 4) controller.enqueue(new Uint8Array(250)); else controller.close();
      },
    });
    assert.equal(await writeAppFileUpload(slow, join(root, 'f'), 4000, 1000, 50), 1000);
    assert.ok(MAX_APP_FILE_BYTES > 1024 ** 3);
    // A file larger than the limit on disk is refused by the reader too.
    const big = join(root, 'big.youeye-app');
    await writeFile(big, '');
    const { truncate } = await import('node:fs/promises');
    await truncate(big, MAX_APP_FILE_BYTES + 1);
    await assert.rejects(readAppFile(big), (error: unknown) => error instanceof AppFileError && error.code === 'too-large');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an update from a file must be newer, and a market app moves its source first', () => {
  const installed = (version: string, sourceId: string | null) => ({ version, sourceId });
  assert.equal(fileAppVersionRefusal({ appId: 'notes', version: '1.0.0', installed: null }), null);
  assert.equal(fileAppVersionRefusal({ appId: 'notes', version: '1.1.0', installed: installed('1.0.0', 'file:notes') }), null);
  assert.equal(fileAppVersionRefusal({ appId: 'notes', version: '1.0.0', installed: installed('1.0.0', 'file:notes') })?.code, 'not-newer');
  assert.equal(fileAppVersionRefusal({ appId: 'notes', version: '0.9.0', installed: installed('1.0.0', 'file:notes') })?.code, 'not-newer');
  const market = fileAppVersionRefusal({ appId: 'notes', version: '9.0.0', installed: installed('1.0.0', 'official') });
  assert.equal(market?.code, 'other-source');
  assert.match(market!.message, /youeye app source notes file/);
  assert.equal(fileAppVersionRefusal({ appId: 'notes', version: '9.0.0', installed: installed('1.0.0', 'direct:abc') })?.code, 'other-source');
});

test('adding an upload loads its image and saves the app; a newer file keeps the earlier image digest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'app-file-'));
  const storePath = join(root, 'store.json');
  try {
    const loads: Array<[string, string]> = [];
    const load = async (path: string, expect: string) => {
      loads.push([path, expect]);
      assert.deepEqual(await readFile(path), ociArchive(expect));
      return { digest: expect, fingerprint: 'f'.repeat(64) };
    };
    const first = await staged(root, appFile());
    const entry = await addAppFileUpload(first.token, { load, root, storePath });
    assert.equal(entry.sourceId, 'file:filenotes');
    assert.equal(entry.fileName, 'filenotes-1.0.0.youeye-app');
    assert.equal(entry.image.digest, DIGEST);
    assert.equal(entry.image.sha256, createHash('sha256').update(ociArchive(DIGEST)).digest('hex'));
    assert.deepEqual(loads.map(([, expect]) => expect), [DIGEST]);
    // The upload is gone; the image is marked as the file's, and the picture is inlined.
    assert.deepEqual((await readdir(root)).sort(), ['store.json']);
    const main = entry.manifest.containers[0];
    assert.deepEqual(main.imageFile, { url: 'file:filenotes', sha256: entry.image.sha256, size: entry.image.size });
    assert.equal(entry.manifest.metadata.iconUrl, `data:image/svg+xml;base64,${Buffer.from(ICON).toString('base64')}`);
    const view = fileMarketAppToMarketApp(entry);
    assert.equal(view.sourceName, 'From a file');
    assert.equal(view.catalogKey, 'file:filenotes:app:filenotes');

    const second = await staged(root, appFile({ manifest: manifestYAML({ version: '1.1.0', image: `ghcr.io/example/filenotes@${OTHER}` }), image: ociArchive(OTHER) }));
    const newer = await addAppFileUpload(second.token, { load, root, storePath });
    assert.equal(newer.manifest.version, '1.1.0');
    assert.deepEqual(newer.earlierImages, [DIGEST]);
    assert.equal(newer.addedAt, entry.addedAt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a refused load leaves nothing behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'app-file-'));
  try {
    const upload = await staged(root, appFile());
    const load = async () => { throw Object.assign(new Error('blob checks failed'), { code: 'invalid_archive' }); };
    await assert.rejects(addAppFileUpload(upload.token, { load, root, storePath: join(root, 'store.json') }), /not a usable OCI image archive/);
    assert.deepEqual(await readdir(root), []);
    await assert.rejects(addAppFileUpload('not-a-token', { load, root }), /unknown or has expired/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('old uploads are swept; shown file names are cleaned', async () => {
  const root = await mkdtemp(join(tmpdir(), 'app-file-'));
  try {
    await mkdir(join(root, 'old'));
    assert.equal(await sweepAppFileUploads(root, Date.now() + 2 * 60 * 60 * 1000), 1);
    // An upload still arriving after an hour: its folder is old, its file was written a moment ago. It stays.
    const { utimes } = await import('node:fs/promises');
    const hoursAgo = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await mkdir(join(root, 'arriving'));
    await writeFile(join(root, 'arriving', 'app.youeye-app'), 'part');
    await utimes(join(root, 'arriving'), hoursAgo, hoursAgo);
    assert.equal(await sweepAppFileUploads(root), 0);
    assert.deepEqual(await readdir(root), ['arriving']);
    await utimes(join(root, 'arriving', 'app.youeye-app'), hoursAgo, hoursAgo);
    assert.equal(await sweepAppFileUploads(root), 1, 'once nothing was written for an hour it goes');
    assert.equal(cleanFileName('C:\\Users\\me\\notes-1.0.youeye-app'), 'notes-1.0.youeye-app');
    assert.equal(cleanFileName('<script>.youeye-app'), 'script.youeye-app');
    assert.equal(cleanFileName(''), 'app.youeye-app');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('only the images a file carried are marked; a missing one says to add the file again', async () => {
  const manifest = loadApp({ manifest: manifestYAML({
    sidecars: [{ name: 'db', image: `docker.io/library/postgres@sha256:${'1'.repeat(64)}` }],
  }), setups: {} }, { market: true });
  markFileImages(manifest, 'filenotes', { digest: OTHER, sha256: 'a'.repeat(64), size: 10 }, [DIGEST]);
  const main = manifest.containers.find((container) => container.image.includes('filenotes'))!;
  const db = manifest.containers.find((container) => container.image.includes('postgres'))!;
  assert.deepEqual(main.imageFile, { url: 'file:filenotes', sha256: '', size: 0 });
  assert.equal(db.imageFile, undefined);
  await assert.rejects(stageFileImage({ image: main.image, imageFile: main.imageFile! }, {
    what: 'the image of File Notes',
    deps: { find: async () => null, download: async () => { throw new Error('never'); }, load: async () => { throw new Error('never'); }, root: '/nonexistent' },
  }), /no longer on this box; add the app's file again/);
  // When it is there, it is used as it is.
  const found = await stageFileImage({ image: main.image, imageFile: main.imageFile! }, {
    deps: { find: async () => ({ fingerprint: 'f'.repeat(64), reference: main.image }), download: async () => { throw new Error('never'); },
      load: async () => { throw new Error('never'); }, root: '/nonexistent' },
  });
  assert.equal(found.loaded, false);
});

test('the dashboard icon of an app from a file is the picture it carried', async () => {
  const icon = `data:image/svg+xml;base64,${Buffer.from(ICON).toString('base64')}`;
  const never = async () => { throw new Error('no market read'); };
  assert.equal(await resolveAppIcon({ appId: 'filenotes', iconUrl: icon, lucide: 'box', sourceId: 'file:filenotes' }, never), icon);
  // From anywhere else a data URI in the manifest is not taken.
  assert.equal(await resolveAppIcon({ appId: 'filenotes', iconUrl: icon, lucide: 'box', sourceId: 'direct:abc' }, never), 'box');
});

test('the app list names an app from a file by its installed manifest, as it names a Market app', async () => {
  const route = await readFile(new URL('../src/app/api/apps/unified/route.ts', import.meta.url), 'utf8');
  assert.match(route, /fetchManifest\(meta\.appId\)\.catch\(\(\) => readInstalledAppManifest\(meta\.appId\)\)/);
  assert.match(route, /displayName: manifest\?\.metadata\.name \|\| meta\.appId/);
});
