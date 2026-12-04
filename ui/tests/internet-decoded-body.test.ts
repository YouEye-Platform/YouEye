import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer as createHttpServer, type IncomingHttpHeaders } from 'node:http';
import { createServer, request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { brotliCompressSync, constants, createGzip, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { requestManagedProxy } from '../../shared/managed-proxy';
import { contentCodings, decodedUpstreamResponse, UPSTREAM_ACCEPT_ENCODING, upstreamAcceptEncoding } from '../src/lib/internet/decoded-body';

// A local HTTPS "upstream" answering the same JSON in every encoding the gateway meets on the internet:
// Wikipedia sends gzip, Open-Meteo zlib-wrapped deflate, some servers raw deflate, many br.
const payload = { title: 'Iron Man', current: { temperature_2m: 21.4 }, text: 'x'.repeat(200_000) };
const plain = Buffer.from(JSON.stringify(payload));
const encoders: Record<string, (bytes: Buffer) => Buffer> = {
  gzip: (bytes) => gzipSync(bytes),
  'x-gzip': (bytes) => gzipSync(bytes),
  deflate: (bytes) => deflateSync(bytes),
  'raw-deflate': (bytes) => deflateRawSync(bytes),
  br: (bytes) => brotliCompressSync(bytes),
  'gzip, br': (bytes) => brotliCompressSync(gzipSync(bytes)),
  identity: (bytes) => bytes,
};

const directory = mkdtempSync(join(tmpdir(), 'youeye-decoded-body-'));
let server: ReturnType<typeof createServer>;
let ca: string;
let port: number;
let seenAcceptEncoding: string | undefined;

function answer(path: string): { status: number; headers: Record<string, string | number>; body?: Buffer } {
  const [, kind] = path.split('/');
  if (kind === 'unknown') return { status: 200, headers: { 'content-encoding': 'compress' }, body: plain };
  if (kind === 'corrupt') return { status: 200, headers: { 'content-encoding': 'gzip' }, body: Buffer.from('not gzip at all') };
  if (kind === 'empty') return { status: 200, headers: { 'content-encoding': 'gzip' }, body: Buffer.alloc(0) };
  if (kind === 'no-content') return { status: 204, headers: { 'content-encoding': 'compress' } };
  if (kind === 'not-modified') return { status: 304, headers: { 'content-encoding': 'gzip', etag: '"a"' } };
  const coding = decodeURIComponent(kind);
  const body = encoders[coding](plain);
  return {
    status: 200,
    headers: { 'content-type': 'application/json', 'content-encoding': coding === 'raw-deflate' ? 'deflate' : coding, 'content-length': body.length },
    body,
  };
}

before(async () => {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=upstream.test', '-addext', 'subjectAltName=DNS:upstream.test',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', join(directory, 'upstream.key'), '-out', join(directory, 'upstream.crt')], { stdio: 'ignore' });
  ca = readFileSync(join(directory, 'upstream.crt'), 'utf8');
  server = createServer({ key: readFileSync(join(directory, 'upstream.key')), cert: ca }, (req, res) => {
    seenAcceptEncoding = req.headers['accept-encoding'];
    const { status, headers, body } = answer(req.url ?? '/');
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(directory, { recursive: true });
});

/** What the internet route does: node:https to the upstream, then decodedUpstreamResponse. */
function internetAnswer(path: string, method = 'GET'): Promise<Response> {
  return new Promise((resolve, reject) => {
    httpsRequest({
      hostname: '127.0.0.1', port, servername: 'upstream.test', path, method, ca, agent: false,
      headers: { 'accept-encoding': UPSTREAM_ACCEPT_ENCODING },
    }, (response) => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers as IncomingHttpHeaders)) {
        if (value === undefined || name === 'connection' || name === 'transfer-encoding') continue;
        for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
      }
      const bodiless = method === 'HEAD' || response.statusCode === 204 || response.statusCode === 304;
      if (bodiless) response.resume();
      resolve(decodedUpstreamResponse({
        status: response.statusCode ?? 502,
        statusText: response.statusMessage,
        headers,
        body: bodiless ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>,
      }, method));
    }).on('error', reject).end();
  });
}

/** What the connection proxy does for a managed transport: requestManagedProxy's raw answer, then decoding. */
async function managedAnswer(path: string, method = 'GET'): Promise<Response> {
  const fixtureRequest = ((options: object, callback: unknown) =>
    httpsRequest({ ...options, hostname: '127.0.0.1', port }, callback as never)) as typeof httpsRequest;
  const upstream = await requestManagedProxy(`https://upstream.test${path}`,
    { schema: 'youeye.managed-proxy.v1', address: '10.1.2.3', hostname: 'upstream.test', ca },
    { method, headers: new Headers({ 'accept-encoding': UPSTREAM_ACCEPT_ENCODING }) }, fixtureRequest);
  const headers = new Headers();
  upstream.headers.forEach((value, name) => {
    if (name !== 'connection' && name !== 'transfer-encoding') headers.append(name, value);
  });
  return decodedUpstreamResponse({ status: upstream.status, statusText: upstream.statusText, headers, body: upstream.body }, method);
}

const paths = Object.keys(encoders).map((coding) => `/${encodeURIComponent(coding)}`);

for (const [name, fetchAnswer] of [['internet route', internetAnswer], ['managed connection', managedAnswer]] as const) {
  test(`${name}: every encoding reaches the app as plain JSON without content-encoding`, async () => {
    for (const path of paths) {
      const response = await fetchAnswer(path);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('content-encoding'), null, path);
      assert.equal(response.headers.get('content-length'), null, path);
      assert.equal(response.headers.get('content-type'), 'application/json', path);
      assert.deepEqual(await response.json(), payload, path);
      assert.equal(seenAcceptEncoding, UPSTREAM_ACCEPT_ENCODING);
    }
  });

  test(`${name}: an encoding the gateway cannot decode, or a corrupt body, answers 502 with a JSON error`, async () => {
    for (const path of ['/unknown', '/corrupt']) {
      const response = await fetchAnswer(path);
      assert.equal(response.status, 502, path);
      assert.equal(typeof (await response.json()).error, 'string', path);
    }
  });

  test(`${name}: HEAD, 204, 304 and an empty encoded body pass without decoding`, async () => {
    const head = await fetchAnswer('/gzip', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers.get('content-encoding'), null);
    const noContent = await fetchAnswer('/no-content');
    assert.equal(noContent.status, 204);
    assert.equal(noContent.body, null);
    const notModified = await fetchAnswer('/not-modified');
    assert.equal(notModified.status, 304);
    assert.equal(notModified.headers.get('etag'), '"a"');
    const empty = await fetchAnswer('/empty');
    assert.equal(empty.status, 200);
    assert.equal(await empty.text(), '');
  });
}

test('content codings are read in order, identity left out', () => {
  assert.deepEqual(contentCodings('gzip, br'), ['gzip', 'br']);
  assert.deepEqual(contentCodings(' X-GZIP '), ['x-gzip']);
  assert.deepEqual(contentCodings('identity'), []);
  assert.deepEqual(contentCodings(null), []);
});

test('the decoded answer streams: the app gets the first bytes before the upstream has finished', async () => {
  const gzip = createGzip({ flush: constants.Z_SYNC_FLUSH });
  gzip.write('{"first":');
  const response = await decodedUpstreamResponse({
    status: 200, headers: new Headers({ 'content-encoding': 'gzip' }),
    body: Readable.toWeb(gzip) as ReadableStream<Uint8Array>,
  }, 'GET');
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), '{"first":');
  gzip.end('1}');
  let rest = '';
  for (let next = await reader.read(); !next.done; next = await reader.read()) rest += new TextDecoder().decode(next.value);
  assert.equal(rest, '1}');
});

test("through Next's own sendResponse the app's res.json() succeeds (the header Next drops no longer matters)", async () => {
  const requireFromUi = createRequire(join(import.meta.dirname, '..', 'package.json'));
  const { sendResponse } = requireFromUi('next/dist/server/send-response.js');
  const { NodeNextRequest, NodeNextResponse } = requireFromUi('next/dist/server/base-http/node.js');
  const gateway = createHttpServer(async (req, res) => {
    const response = await internetAnswer(req.url ?? '/');
    await sendResponse(new NodeNextRequest(req), new NodeNextResponse(res), response);
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  try {
    const { port: gatewayPort } = gateway.address() as AddressInfo;
    for (const path of ['/gzip', '/deflate', '/br']) {
      // The app's fetch, as the native apps' internetFetch makes it.
      const response = await fetch(`http://127.0.0.1:${gatewayPort}${path}`, { headers: { 'accept-encoding': 'gzip, deflate, br' } });
      assert.equal(response.status, 200, path);
      assert.deepEqual(await response.json(), payload, path);
    }
  } finally {
    gateway.closeAllConnections();
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
  }
});

test('a Range request asks for no encoding (a part of an encoded body cannot be decoded from its middle)', () => {
  assert.equal(upstreamAcceptEncoding(true), 'identity');
  assert.equal(upstreamAcceptEncoding(false), UPSTREAM_ACCEPT_ENCODING);
});

/** An upstream body that sends `bytes` in 64 KiB chunks, as fast as it is read, counting what was read. */
function chunkedBody(bytes: Buffer) {
  const state = { sent: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.sent >= bytes.length) return controller.close();
      const chunk = bytes.subarray(state.sent, state.sent + 65536);
      state.sent += chunk.length;
      controller.enqueue(new Uint8Array(chunk));
    },
  }, { highWaterMark: 0 });
  return { body, state };
}

test('a slow app holds back a highly compressed body: deflate, gzip and br are decoded only as fast as it reads', async () => {
  const huge = Buffer.alloc(64 * 1024 * 1024, 'a');
  for (const [coding, encoded] of [['deflate', deflateSync(huge)], ['deflate', deflateRawSync(huge)], ['gzip', gzipSync(huge)], ['br', brotliCompressSync(huge)]] as const) {
    const { body } = chunkedBody(encoded);
    const before = process.memoryUsage().arrayBuffers;
    const response = await decodedUpstreamResponse({ status: 200, headers: new Headers({ 'content-encoding': coding }), body }, 'GET');
    const reader = response.body!.getReader();
    await reader.read();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const held = process.memoryUsage().arrayBuffers - before;
    assert.ok(held < 16 * 1024 * 1024, `${coding}: ${Math.round(held / 1048576)} MiB held for an app that read one chunk`);
    await reader.cancel();
  }
});

test('a body that breaks after its first bytes ends the answer with an error; an app that hangs up stops the upstream', async () => {
  const good = gzipSync(plain);
  const broken = Buffer.concat([good.subarray(0, 4096), Buffer.alloc(4096, 0xff)]);
  const response = await decodedUpstreamResponse({ status: 200, headers: new Headers({ 'content-encoding': 'gzip' }), body: chunkedBody(broken).body }, 'GET');
  assert.equal(response.status, 200);
  await assert.rejects(response.text());

  // The app hangs up while the gateway waits for the first decoded byte: the upstream body is cancelled, 502.
  let cancelled = false;
  const pending = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined), cancel: () => { cancelled = true; } });
  const controller = new AbortController();
  const answer = decodedUpstreamResponse({ status: 200, headers: new Headers({ 'content-encoding': 'gzip' }), body: pending }, 'GET', controller.signal);
  setTimeout(() => controller.abort(), 20);
  assert.equal((await answer).status, 502);
  assert.equal(cancelled, true);
});
