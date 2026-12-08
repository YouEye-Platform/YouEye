import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A fake Incus files API that answers as Incus 7.0.2 does: a file or a folder whose parent folder is missing is a 404
 * (there is no header that makes the parents), and making a folder that exists succeeds.
 */
async function fakeIncus() {
  const root = await mkdtemp(path.join(tmpdir(), 'incus-upload-'));
  const socket = path.join(root, 'incus.socket');
  const folders = new Set(['/', '/data']);
  const files = new Map<string, string>();
  const requests: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const target = new URL(req.url ?? '/', 'http://incus').searchParams.get('path') ?? '';
      const type = req.headers['x-incus-type'] === 'directory' ? 'directory' : 'file';
      requests.push(`${type} ${target}`);
      res.setHeader('Content-Type', 'application/json');
      if (!folders.has(path.posix.dirname(target))) {
        res.end(JSON.stringify({ type: 'error', error: 'Not Found', error_code: 404 }));
        return;
      }
      if (type === 'directory') folders.add(target);
      else files.set(target, Buffer.concat(chunks).toString());
      res.end(JSON.stringify({ type: 'sync', status: 'Success', status_code: 200, error_code: 0, error: '' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const before = { socket: process.env.INCUS_SOCKET, https: process.env.INCUS_HTTPS_URL };
  process.env.INCUS_SOCKET = socket;
  delete process.env.INCUS_HTTPS_URL;
  return {
    root, folders, files, requests,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (before.socket === undefined) delete process.env.INCUS_SOCKET; else process.env.INCUS_SOCKET = before.socket;
      if (before.https !== undefined) process.env.INCUS_HTTPS_URL = before.https;
      await rm(root, { recursive: true, force: true });
    },
  };
}

test('an upload with createDirs makes the missing folders one level at a time, then writes the file', async () => {
  const incus = await fakeIncus();
  try {
    const { incusUploadFile } = await import('../src/lib/incus/server');
    await incusUploadFile('app-hub', '/data/pages/one/page.json', Buffer.from('{"title":"One"}'), { createDirs: true });
    assert.equal(incus.files.get('/data/pages/one/page.json'), '{"title":"One"}');
    assert.deepEqual(incus.requests, [
      'file /data/pages/one/page.json',
      'directory /data',
      'directory /data/pages',
      'directory /data/pages/one',
      'file /data/pages/one/page.json',
    ]);

    // Once the folders are there, one request.
    incus.requests.length = 0;
    await incusUploadFile('app-hub', '/data/pages/one/two.json', Buffer.from('2'), { createDirs: true });
    assert.deepEqual(incus.requests, ['file /data/pages/one/two.json']);
  } finally {
    await incus.close();
  }
});

test('a local file is streamed again after its folders are made', async () => {
  const incus = await fakeIncus();
  try {
    const { incusUploadLocalFile } = await import('../src/lib/incus/server');
    const local = path.join(incus.root, 'source.txt');
    await writeFile(local, 'streamed');
    await incusUploadLocalFile('app-hub', '/data/new/source.txt', local, { createDirs: true });
    assert.equal(incus.files.get('/data/new/source.txt'), 'streamed');
  } finally {
    await incus.close();
  }
});

test('without createDirs a missing folder stays an error and nothing is made', async () => {
  const incus = await fakeIncus();
  try {
    const { incusUploadFile } = await import('../src/lib/incus/server');
    await assert.rejects(incusUploadFile('app-hub', '/data/missing/file.json', Buffer.from('x')), /Not Found/);
    assert.deepEqual(incus.requests, ['file /data/missing/file.json']);
    assert.equal(incus.folders.has('/data/missing'), false);
  } finally {
    await incus.close();
  }
});
