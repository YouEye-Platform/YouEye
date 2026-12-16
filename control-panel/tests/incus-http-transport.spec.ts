import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { createServer as createNetServer, type Socket } from 'node:net';
import { createIncusTransport } from '../src/lib/incus/http-transport';

// The deadlines below run on mocked setTimeout (mock.timers): the test moves the clock itself, so a loaded machine
// that stalls this process cannot reorder a deadline and a server event. Waits on real events turn the event loop
// with setImmediate (never mocked) and give up after 20 s of real time.
async function until(what: string, condition: () => boolean) {
  const end = Date.now() + 20_000;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}
async function turns(n = 20) { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); }
function track<T>(promise: Promise<T>) {
  const state = { settled: false, promise };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

test('Unix requests reuse connections, parse chunked UTF-8, and return Incus errors without retry', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'incus-http-'));
  let connections = 0; let writes = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === 'PATCH') { writes++; req.socket.destroy(); return; }
    if (req.url === '/missing') { res.writeHead(404); res.end('{"type":"error","error_code":404}'); return; }
    const data = Buffer.from('{"metadata":"猫"}');
    res.write(data.subarray(0, 14)); res.end(data.subarray(14));
  });
  server.on('connection', () => connections++);
  const socketPath = path.join(root, 'incus.sock');
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  const transport = createIncusTransport(() => ({ tls: false, socketPath }));
  try {
    for (let i = 0; i < 5; i++) assert.equal((await transport.request<{ metadata: string }>('GET', '/')).metadata, '猫');
    assert.equal(connections, 1);
    await Promise.all(Array.from({ length: 16 }, () => transport.request('GET', '/burst')));
    assert.equal(connections, 16);
    await new Promise(resolve => setTimeout(resolve, 50));
    await Promise.all(Array.from({ length: 16 }, () => transport.request('GET', '/burst')));
    assert.equal(connections, 16, 'a full bounded audit burst should reuse its idle connections');
    assert.equal((await transport.request<{ error_code: number }>('GET', '/missing')).error_code, 404);
    await assert.rejects(transport.request('PATCH', '/', { devices: {} }), /Socket error/);
    assert.equal(writes, 1, 'ambiguous write must never be replayed');
    assert.equal((await transport.request<{ metadata: string }>('GET', '/')).metadata, '猫');
  } finally { transport.close(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true }); }
});

test('an idle reused GET reset is retried once, while fresh failures and writes are not replayed', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'incus-reset-'));
  const counts = new Map<string, number>();
  const server = createServer((req, res) => {
    req.resume();
    const key = `${req.method} ${req.url}`;
    const count = (counts.get(key) ?? 0) + 1; counts.set(key, count);
    if (req.url === '/reset' && count === 1 || req.url === '/always-reset' || req.method === 'PATCH') {
      req.socket.destroy(); return;
    }
    res.end('{"metadata":"ok"}');
  });
  const socketPath = path.join(root, 'incus.sock');
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  const transport = createIncusTransport(() => ({ tls: false, socketPath }));
  try {
    await transport.request('GET', '/warm');
    assert.equal((await transport.request<{ metadata: string }>('GET', '/reset')).metadata, 'ok');
    assert.equal(counts.get('GET /reset'), 2);
    await assert.rejects(transport.request('GET', '/always-reset'), /Socket error/);
    assert.equal(counts.get('GET /always-reset'), 2, 'retry is bounded at one even if the second read fails');
    await assert.rejects(transport.request('GET', '/always-reset'), /Socket error/);
    assert.equal(counts.get('GET /always-reset'), 3, 'a fresh connection failure is not replayed');
    await transport.request('GET', '/warm');
    await assert.rejects(transport.request('PATCH', '/write', {}), /Socket error/);
    assert.equal(counts.get('PATCH /write'), 1);
    await transport.request('GET', '/warm');
    await assert.rejects(transport.request('GET', '/always-reset', { unusual: 'body' }), /Socket error/);
    assert.equal(counts.get('GET /always-reset'), 4, 'GET with a body is not eligible for replay');
  } finally { transport.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true }); }
});

test('reused GET retry retains the original absolute deadline and never retries a partial response', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'incus-reset-deadline-'));
  const delayed: IncomingMessage[] = []; let partialReads = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/delayed') { delayed.push(req); return; }
    if (req.url === '/partial') {
      partialReads++; res.write('{"metadata":'); setImmediate(() => req.socket.destroy()); return;
    }
    res.end('{"metadata":"ok"}');
  });
  const socketPath = path.join(root, 'incus.sock');
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  const transport = createIncusTransport(() => ({ tls: false, socketPath }));
  try {
    await transport.request('GET', '/warm');
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const call = track(transport.request('GET', '/delayed', undefined, { deadlineMs: 110 }));
      await until('the first read', () => delayed.length === 1);
      mock.timers.tick(60);
      delayed[0].socket.destroy(); // the reused connection resets before any response: one retry
      await until('the retried read', () => delayed.length === 2);
      mock.timers.tick(49); await turns();
      assert.equal(call.settled, false, 'the deadline has 1 ms left');
      // 110 ms after the call, not after the retry: a retry that armed a new deadline would still be waiting
      mock.timers.tick(1);
      await until('call to end', () => call.settled);
      await assert.rejects(call.promise, /absolute timeout/);
      assert.equal(delayed.length, 2);
    } finally { mock.timers.reset(); }
    await transport.request('GET', '/warm');
    await assert.rejects(transport.request('GET', '/partial'), /response interrupted/);
    assert.equal(partialReads, 1);
  } finally { transport.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true }); }
});

test('a request waiting for a pooled connection still ends at its absolute deadline and connection timeout', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'incus-queued-'));
  const held: IncomingMessage[] = []; let queuedReads = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/hold') { held.push(req); return; }
    if (req.url === '/queued') queuedReads++;
    res.end('{"metadata":"ok"}');
  });
  const socketPath = path.join(root, 'incus.sock');
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  const transport = createIncusTransport(() => ({ tls: false, socketPath }));
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // Every one of the pool's 16 sockets is busy (long Incus operations): further requests queue in the agent, and
    // a queued request gets no socket, so no socket event, until one frees.
    const busy = Array.from({ length: 16 }, () => transport.request('GET', '/hold', undefined, { timeout: 600_000 }).catch(error => error as Error));
    await until('16 held requests', () => held.length === 16);
    const deadline = track(transport.request('GET', '/queued', undefined, { deadlineMs: 200, timeout: 600_000 }));
    const connection = track(transport.request('GET', '/queued', undefined, { timeout: 500 }));
    mock.timers.tick(199); await turns();
    assert.equal(deadline.settled, false);
    mock.timers.tick(1);
    await until('deadline to end', () => deadline.settled);
    await assert.rejects(deadline.promise, /absolute timeout/);
    assert.equal(connection.settled, false);
    mock.timers.tick(300);
    await until('connection to end', () => connection.settled);
    await assert.rejects(connection.promise, /connection timeout/);
    // When the pool frees, the abandoned requests are dropped, never sent, and the transport serves again.
    for (const req of held) req.socket.destroy();
    for (const result of await Promise.all(busy)) assert.match(String(result), /Socket error|response interrupted/);
    assert.equal((await transport.request<{ metadata: string }>('GET', '/after')).metadata, 'ok');
    assert.equal(queuedReads, 0, 'a request abandoned in the queue is never sent');
  } finally { mock.timers.reset(); transport.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true }); }
});

test('a TLS handshake that never completes ends at the absolute deadline and the connection timeout', async () => {
  const sockets: Socket[] = [];
  const server = createNetServer(socket => { sockets.push(socket); }); // accepts, never answers the ClientHello
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const transport = createIncusTransport(() => ({ tls: true, host: '127.0.0.1', port }));
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const deadline = track(transport.request('GET', '/', undefined, { deadlineMs: 200, timeout: 600_000 }));
    await until('the connection', () => sockets.length === 1);
    mock.timers.tick(199); await turns();
    assert.equal(deadline.settled, false);
    mock.timers.tick(1);
    await until('deadline to end', () => deadline.settled);
    await assert.rejects(deadline.promise, /absolute timeout/);
    // `timeout` also arms the socket's own idle timer, which runs on real time: 10 minutes keeps it out of the way,
    // so only the mocked clock below can end the request, however long a loaded machine stalls this process.
    const connection = track(transport.request('GET', '/', undefined, { timeout: 600_000 }));
    await until('the second connection', () => sockets.length === 2);
    mock.timers.tick(599_999); await turns();
    assert.equal(connection.settled, false);
    mock.timers.tick(1);
    await until('connection to end', () => connection.settled);
    await assert.rejects(connection.promise, /connection timeout/);
  } finally { mock.timers.reset(); transport.close(); for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('settled requests give their admission slot back', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'incus-admission-'));
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/reset') { req.socket.destroy(); return; }
    res.end('{"metadata":"ok"}');
  });
  const socketPath = path.join(root, 'incus.sock');
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  const transport = createIncusTransport(() => ({ tls: false, socketPath }));
  try {
    // More calls than the queue's 256 slots, in turn: every answer and error gives its slot back (once its request
    // has closed, a moment after the answer: so the burst after them stays under the limit).
    for (let i = 0; i < 150; i++) {
      await transport.request('GET', '/ok');
      await assert.rejects(transport.request('PATCH', '/reset', {}), /Socket error/);
    }
    await Promise.all(Array.from({ length: 128 }, () => transport.request('GET', '/ok')));
  } finally { transport.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true }); }
});

test('HTTPS requests reuse TLS connections and honor inactivity and explicit absolute deadlines', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'incus-tls-'));
  const key = path.join(root, 'key.pem'); const cert = path.join(root, 'cert.pem');
  // P-256 rather than RSA-2048: 16 handshakes at once stay cheap on a busy build machine.
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-days', '1'], { stdio: 'ignore' });
  const credentials = { key: await readFile(key), cert: await readFile(cert) };
  let connections = 0; let resetReads = 0; let openStreams = 0;
  const server = createHttpsServer({ ...credentials, ca: credentials.cert, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    req.resume();
    if (req.url === '/reset' && ++resetReads === 1) { req.socket.destroy(); return; }
    if (req.url === '/burst') { setTimeout(() => res.end('{"metadata":"ok"}'), 100); return; }
    if (req.url === '/stall') return;
    if (req.url === '/open') { res.write('{"metadata":"'); openStreams++; return; }
    if (req.url === '/stream') {
      // 20 writes 100 ms apart: 2 s in all, each gap far inside the 1.5 s inactivity timeout below
      res.write('{"metadata":"');
      let count = 0;
      const timer = setInterval(() => { if (++count === 20) { clearInterval(timer); res.end('"}'); } else res.write('a'); }, 100);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.end('{"metadata":"ok"}');
  });
  server.on('secureConnection', () => connections++);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const transport = createIncusTransport(() => ({ tls: true, host: '127.0.0.1', port: address.port, ...credentials }));
  try {
    for (let i = 0; i < 4; i++) await transport.request('GET', '/');
    assert.equal(connections, 1);
    await Promise.all(Array.from({ length: 16 }, () => transport.request('GET', '/burst')));
    assert.equal(connections, 16);
    await new Promise(resolve => setTimeout(resolve, 50));
    await Promise.all(Array.from({ length: 16 }, () => transport.request('GET', '/burst')));
    assert.equal(connections, 16, 'a full bounded audit burst should reuse its idle connections');
    assert.equal((await transport.request<{ metadata: string }>('GET', '/reset')).metadata, 'ok');
    assert.equal(resetReads, 2, 'TLS reused-connection reads have the same bounded recovery');
    // The inactivity timeout (1.5 s) is shorter than the whole stream (2 s) but 15x each gap: a stream that keeps
    // writing outlives it; a silent request trips it.
    assert.equal((await transport.request<{ metadata: string }>('GET', '/stream', undefined, { timeout: 1500 })).metadata, 'a'.repeat(19));
    // An explicit absolute deadline ends a response that has started and stays open, at its own time (mocked clock).
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const open = track(transport.request('GET', '/open', undefined, { deadlineMs: 300 }));
      await until('the open response', () => openStreams === 1); await turns();
      mock.timers.tick(299); await turns();
      assert.equal(open.settled, false);
      mock.timers.tick(1);
      await until('open to end', () => open.settled);
      await assert.rejects(open.promise, /absolute timeout/);
    } finally { mock.timers.reset(); }
    await assert.rejects(transport.request('GET', '/stall', undefined, { timeout: 500 }), /Socket timeout/);
    assert.equal((await transport.request<{ metadata: string }>('GET', '/')).metadata, 'ok');
  } finally { transport.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true }); }
});

test('a read can carry its ETag, and a write sends If-Match; other answers stay as Incus sent them', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'incus-etag-'));
  const seen: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    req.resume();
    seen.push(req.headers['if-match']);
    res.writeHead(200, { ETag: '"abc"', 'Content-Type': 'application/json' });
    res.end('{"type":"sync","metadata":{}}');
  });
  const socketPath = path.join(root, 'incus.sock');
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  const transport = createIncusTransport(() => ({ tls: false, socketPath }));
  try {
    assert.deepEqual(await transport.request('GET', '/1.0/instances/a', undefined, { etag: true }), { type: 'sync', metadata: {}, etag: '"abc"' });
    assert.deepEqual(await transport.request('GET', '/1.0/instances/a'), { type: 'sync', metadata: {} });
    await transport.request('PUT', '/1.0/instances/a', { devices: {} }, { ifMatch: '"abc"' });
    assert.deepEqual(seen, [undefined, undefined, '"abc"']);
  } finally { transport.close(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(root, { recursive: true }); }
});
