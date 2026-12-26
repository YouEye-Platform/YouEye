/**
 * The download of a large release file (an app's image file, a native app's package, YouEye AI's image) survives a
 * short network hiccup: up to four more tries, after 2, 5, 15 and 30 s, each from nothing.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { sensitivitySafeInstallError } from '../src/lib/market/install-tracker';
import { stageMarketPackage } from '../src/lib/market/native-artifact';
import { stageFileImage } from '../src/lib/market/app-image-file';
import { RELEASE_RETRY_DELAYS_MS, downloadReleaseFileTo } from '../src/lib/releases/channel-index';

const FILE = Buffer.from('the whole file, byte by byte '.repeat(4000));
const SHA = createHash('sha256').update(FILE).digest('hex');
const DELAYS = [...RELEASE_RETRY_DELAYS_MS];
const PUBLIC = 'Downloading the app failed (network/DNS timeout); try again';
// The back-off after 429 is kept per host: every test has its own.
let hosts = 0;
const address = () => `https://downloads-${++hosts}.example.test/demo.tar`;

/** What Node's fetch rejects with when the way to the host failed. */
const failed = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
const whole = () => new Response(new Uint8Array(FILE), { headers: { 'content-length': String(FILE.length) } });
const cutInTheMiddle = () => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new Uint8Array(FILE.subarray(0, 5000))); },
  pull(controller) { controller.error(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })); },
}));

function setup(t: TestContext, answers: Array<() => Response | Error>) {
  t.mock.method(console, 'warn', () => {});
  const folder = mkdtempSync(path.join(tmpdir(), 'youeye-release-retry-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const waits: number[] = [];
  const seen = { tries: 0, waits, now: 0 };
  const fetcher = (async () => {
    const answer = answers[Math.min(seen.tries++, answers.length - 1)]();
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof fetch;
  const clock = { now: () => seen.now, sleep: async (ms: number) => { waits.push(ms); seen.now += ms; } };
  const target = path.join(folder, 'demo.tar');
  const url = address();
  const download = (timeoutMs?: number) => downloadReleaseFileTo(url, target, FILE.length, fetcher, timeoutMs, clock);
  return { folder, target, url, seen, download, fetcher, clock };
}

test('two failed name lookups, then the file: one file on disk, with the right digest', async (t) => {
  const world = setup(t, [() => failed('EAI_AGAIN'), () => failed('ENOTFOUND'), whole]);
  assert.deepEqual(await world.download(), { bytes: FILE.length, sha256: SHA });
  assert.deepEqual(world.seen.waits, [2_000, 5_000]);
  assert.deepEqual(readdirSync(world.folder), ['demo.tar']);
  assert.ok(readFileSync(world.target).equals(FILE));
});

test('cut in the middle, then whole: the part before is dropped', async (t) => {
  const world = setup(t, [cutInTheMiddle, whole]);
  assert.deepEqual(await world.download(), { bytes: FILE.length, sha256: SHA });
  assert.ok(readFileSync(world.target).equals(FILE));
});

test('a server that closes the connection in the middle, over Node\'s own fetch', async (t) => {
  let requests = 0;
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-length': String(FILE.length) });
    if (++requests === 1) { response.write(FILE.subarray(0, 60_000), () => setTimeout(() => response.destroy(), 20)); return; }
    response.end(FILE);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  const world = setup(t, []);
  const local = ((_url: string, init: RequestInit) => fetch(`http://127.0.0.1:${port}/`, init)) as typeof fetch;
  assert.deepEqual(await downloadReleaseFileTo(world.url, world.target, FILE.length, local, 60_000, world.clock), { bytes: FILE.length, sha256: SHA });
  assert.equal(requests, 2);
  assert.deepEqual(world.seen.waits, [2_000]);
});

test('every kind of broken connection and HTTP 502, 503 and 504 get another try', async (t) => {
  for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET', 'ERR_SSL_TLSV1_UNRECOGNIZED_NAME']) {
    const world = setup(t, [() => failed(code), whole]);
    assert.equal((await world.download()).sha256, SHA, code);
    assert.equal(world.seen.tries, 2, code);
  }
  for (const status of [502, 503, 504]) {
    const world = setup(t, [() => new Response('', { status }), whole]);
    assert.equal((await world.download()).sha256, SHA, String(status));
  }
});

test('a network that stays away ends after five tries with its own error', async (t) => {
  const world = setup(t, [() => failed('ENOTFOUND')]);
  await assert.rejects(world.download(), /fetch failed/);
  assert.equal(world.seen.tries, 5);
  assert.deepEqual(world.seen.waits, DELAYS);
});

test('a refusal, a missing file, a wrong certificate and a file too big are final', async (t) => {
  for (const [name, answer] of Object.entries({
    403: () => new Response('', { status: 403 }), 404: () => new Response('', { status: 404 }), 429: () => new Response('', { status: 429 }),
    500: () => new Response('', { status: 500 }),
    certificate: () => failed('ERR_TLS_CERT_ALTNAME_INVALID'), 'self-signed': () => failed('DEPTH_ZERO_SELF_SIGNED_CERT'),
    'time limit': () => new DOMException('The operation was aborted due to timeout', 'TimeoutError') as unknown as Error,
    'too big': () => new Response(new Uint8Array(FILE.length + 1)),
  })) {
    const world = setup(t, [answer]);
    await assert.rejects(world.download(), undefined, name);
    assert.equal(world.seen.tries, 1, name);
  }
});

test('the tries share the time of one download', async (t) => {
  const world = setup(t, [() => failed('ECONNRESET')]);
  await assert.rejects(world.download(10_000), /fetch failed/);
  assert.deepEqual(world.seen.waits, [2_000, 5_000]);
});

test('a file that was there before is refused and left alone', async (t) => {
  const world = setup(t, [() => failed('ECONNRESET'), whole]);
  writeFileSync(world.target, 'someone else\'s');
  await assert.rejects(world.download(), /EEXIST/);
  assert.equal(readFileSync(world.target, 'utf8'), 'someone else\'s');
});

test('an install says that the network failed, for a native package and for an image file', async (t) => {
  const world = setup(t, [() => failed('ENOTFOUND')]);
  const download: typeof downloadReleaseFileTo = (url, target, limit) => downloadReleaseFileTo(url, target, limit, world.fetcher, undefined, world.clock);
  const said = async (run: Promise<unknown>) => sensitivitySafeInstallError(new Error('App installation failed', { cause: await run.then(() => undefined, (error) => error) }));
  assert.equal(await said(stageMarketPackage(world.folder, 'app-demo', { url: world.url, sha256: SHA, size: FILE.length }, '1.0.0', download)), PUBLIC);
  const image = { image: `ghcr.io/example/demo@sha256:${'a'.repeat(64)}`, imageFile: { url: world.url, sha256: SHA, size: FILE.length } };
  const deps = { root: world.folder, download, find: async () => null, load: async () => { throw new Error('never loaded'); } };
  assert.equal(await said(stageFileImage(image as never, { what: 'the image of Demo', deps } as never)), PUBLIC);
  // A missing file is no network failure.
  const missing = setup(t, [() => new Response('', { status: 404 })]);
  const gone: typeof downloadReleaseFileTo = (url, target, limit) => downloadReleaseFileTo(url, target, limit, missing.fetcher, undefined, missing.clock);
  assert.match(await said(stageMarketPackage(missing.folder, 'app-demo', { url: missing.url, sha256: SHA, size: FILE.length }, '1.0.0', gone)), /could not be downloaded/);
});
