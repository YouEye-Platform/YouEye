// execCommand (lib/incus/server.ts) runs Incus exec over its websockets: stdin closed at once, stdout and stderr read
// as they come (the last 1 MiB of each), the exit code from the operation. A command past its timeout is cancelled
// (DELETE on its operation, which kills it) instead of being left running, and streams that never connect mean the
// command never started. Here against a fake Incus that answers real WebSocket handshakes on a Unix socket.
// Run: node --import tsx --test tests/incus-exec.spec.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execCommand, ExecNotStartedError, ExecTimeoutError, EXEC_OUTPUT_CAP } from '../src/lib/incus/server';
import { parseFrames } from '../src/lib/incus/websocket';

const root = process.env.CONTROL_PANEL_ROOT || path.join(import.meta.dirname, '..');
const OP = '/1.0/operations/op-1';
const FDS = { '0': 's0', '1': 's1', '2': 's2', control: 'sc' };

function serverFrame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const length = payload.length;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
    : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(length), 2); return h; })();
  return Buffer.concat([head, payload]);
}

type Scenario = {
  stdout?: Buffer[]; stderr?: Buffer[]; exit?: number;
  /** The command never ends by itself: only a cancel ends it. */
  runsForever?: boolean;
  /** The command is not found: Incus ends the operation as a failure that carries exit code 127. */
  notFound?: boolean;
  /** The upgrade is answered with a wrong accept key. */
  badHandshake?: boolean;
  /**
   * As Incus does: the command starts once stdin, stdout and stderr are connected (control is not waited for) and
   * ends at once; a connection to the ended operation is refused.
   */
  quick?: boolean;
};

/** A fake Incus: the exec API (`request`) and its websockets on a Unix socket (`open`). */
async function fakeIncus(scenario: Scenario) {
  const dir = mkdtempSync(path.join(tmpdir(), 'incus-exec-'));
  const socketPath = path.join(dir, 'incus.sock');
  const log: string[] = [];
  const clientCloses = new Set<string>();
  let state: 'running' | 'done' | 'cancelled' = 'running';
  let streamsDone: () => void;
  const outputSent = new Promise<void>((resolve) => { streamsDone = resolve; });
  let sentStreams = 0;
  let stdinClosed: () => void;
  // The command here reads its stdin to the end (as `cat` would): it ends only once the client closed it (2 s at most).
  const stdinEnded = Promise.race([new Promise<void>((resolve) => { stdinClosed = resolve; }),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref())]);
  const sockets: Socket[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    let buffer = Buffer.alloc(0);
    let fd: string | undefined;
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!fd) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString('latin1');
        buffer = buffer.subarray(end + 4);
        const secret = /secret=(\w+)/.exec(head)?.[1];
        fd = Object.entries(FDS).find(([, value]) => value === secret)?.[0] ?? '?';
        if (scenario.quick && ['0', '1', '2'].every((each) => log.includes(`connect ${each}`))) {
          log.push(`refused ${fd}`);
          socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        const key = /Sec-WebSocket-Key: (.+)/i.exec(head)![1].trim();
        const accept = scenario.badHandshake ? 'wrong'
          : createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        log.push(`connect ${fd}`);
        if (fd === '1' || fd === '2') {
          for (const data of (fd === '1' ? scenario.stdout : scenario.stderr) ?? []) socket.write(serverFrame(0x2, data));
          if (!scenario.runsForever) socket.write(serverFrame(0x8));
          if (++sentStreams === 2) setImmediate(() => streamsDone());
        }
      }
      for (const frame of parseFrames(buffer, 1 << 24).frames) {
        if (frame.opcode === 0x8) {
          clientCloses.add(fd!);
          log.push(`close ${fd}${state === 'running' ? ' while running' : ''}`);
          if (fd === '0') stdinClosed();
        }
      }
      buffer = parseFrames(buffer, 1 << 24).rest;
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  const request = async (method: string, url: string, body?: any): Promise<any> => {
    log.push(`${method} ${url}`);
    if (method === 'POST' && url.endsWith('/exec')) {
      assert.equal(body['wait-for-websocket'], true);
      assert.equal(body.interactive, false);
      assert.equal(body['record-output'], undefined);
      return { type: 'async', operation: OP, metadata: { id: 'op-1', metadata: { fds: FDS } } };
    }
    if (method === 'DELETE' && url === OP) {
      state = 'cancelled';
      return { type: 'sync', metadata: {} };
    }
    if (method === 'GET' && url.startsWith(`${OP}/wait`)) {
      if (state === 'cancelled') return { type: 'sync', metadata: { status: 'Cancelled', status_code: 401, err: 'killed' } };
      if (scenario.runsForever) return { type: 'sync', metadata: { status: 'Running', status_code: 103 } };
      await outputSent;
      await stdinEnded;
      // The command still runs a moment after its stdin ended: a control stream closed with stdin shows up here.
      await new Promise((resolve) => setTimeout(resolve, 50));
      state = 'done';
      if (scenario.notFound) return { type: 'sync', metadata: { status: 'Failure', status_code: 400, err: 'Command not found', metadata: { return: 127 } } };
      return { type: 'sync', metadata: { status: 'Success', status_code: 200, metadata: { return: scenario.exit ?? 0 } } };
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  const open = (onReady: () => void) => connect(socketPath, onReady);
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  };
  return { transport: { request, open }, log, clientCloses, close, socketPath };
}

test('a command\'s output and exit code come back; stdin is closed at once, control only after the operation ended', async () => {
  const f = await fakeIncus({ stdout: [Buffer.from('hello '), Buffer.from('world\n')], stderr: [Buffer.from('warn\n')], exit: 0 });
  try {
    const result = await execCommand('app-memos', ['echo', 'hello'], { timeout: 10_000 }, f.transport as any);
    assert.deepEqual(result, { exitCode: 0, stdout: 'hello world\n', stderr: 'warn\n' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(f.log.includes('close 0 while running'), 'stdin ends before the command does: ' + f.log.join(' / '));
    assert.ok(f.log.includes('close control'), 'control is closed');
    assert.ok(!f.log.includes('close control while running'), 'never while the command runs: Incus would kill it: ' + f.log.join(' / '));
    assert.ok(!f.log.some((line) => line.startsWith('DELETE')), 'nothing cancelled');
  } finally { await f.close(); }
});

test('a quick command: control connects before the streams that start it, so its result is never lost', async () => {
  const f = await fakeIncus({ stdout: [Buffer.from('1\n')], exit: 0, quick: true });
  try {
    const result = await execCommand('youeye-postgres', ['psql', '-c', 'INSERT'], { timeout: 10_000 }, f.transport as any);
    assert.deepEqual(result, { exitCode: 0, stdout: '1\n', stderr: '' });
    const connects = f.log.filter((line) => line.startsWith('connect ') || line.startsWith('refused '));
    assert.equal(connects[0], 'connect control', connects.join(' / '));
    assert.ok(!f.log.some((line) => line.startsWith('DELETE')), 'nothing cancelled');
  } finally { await f.close(); }
});

test('a non-zero exit is a result, not an error', async () => {
  const f = await fakeIncus({ stderr: [Buffer.from('no such table\n')], exit: 3 });
  try {
    assert.deepEqual(await execCommand('youeye-postgres', ['psql'], {}, f.transport as any), { exitCode: 3, stdout: '', stderr: 'no such table\n' });
  } finally { await f.close(); }
});

test('a command that is not found answers 127, as a shell would (Incus ends that operation as a failure)', async () => {
  const f = await fakeIncus({ notFound: true });
  try {
    assert.deepEqual(await execCommand('app-x', ['no-such-command'], {}, f.transport as any), { exitCode: 127, stdout: '', stderr: '' });
  } finally { await f.close(); }
});

test('large output keeps its last 1 MiB, marked as cut', async () => {
  const chunk = Buffer.alloc(64 * 1024, 'a');
  const chunks = Array.from({ length: 47 }, () => chunk);
  chunks.push(Buffer.from('THE END'));
  const f = await fakeIncus({ stdout: chunks, exit: 0 });
  try {
    const result = await execCommand('app-x', ['cat', 'big'], {}, f.transport as any);
    const total = 47 * chunk.length + 7;
    const marker = `[output truncated: the first ${total - EXEC_OUTPUT_CAP} bytes were dropped]\n`;
    assert.ok(result.stdout.startsWith(marker), result.stdout.slice(0, 80));
    assert.equal(result.stdout.length, marker.length + EXEC_OUTPUT_CAP);
    assert.ok(result.stdout.endsWith('THE END'));
  } finally { await f.close(); }
});

test('stdout read as data (a dump, rows) comes back whole; its stderr still keeps only the last 1 MiB', async () => {
  const chunk = Buffer.alloc(64 * 1024, 'd');
  const stdout = [Buffer.from('BEGIN\n'), ...Array.from({ length: 47 }, () => chunk), Buffer.from('END')];
  const f = await fakeIncus({ stdout, stderr: Array.from({ length: 20 }, () => Buffer.alloc(64 * 1024, 'e')), exit: 0 });
  try {
    const result = await execCommand('youeye-postgres', ['pg_dump'], { wholeStdout: true }, f.transport as any);
    assert.equal(result.stdout.length, 6 + 47 * chunk.length + 3);
    assert.ok(result.stdout.startsWith('BEGIN\n') && result.stdout.endsWith('END'));
    assert.ok(result.stderr.startsWith('[output truncated: '));
  } finally { await f.close(); }
});

test('the callers that read stdout as data ask for all of it', () => {
  const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
  assert.match(read('src/lib/backup/postgres.ts'), /execCommand\(container, command, \{ timeout, wholeStdout: true \}\)/);
  assert.match(read('src/lib/market/frozen-manifest.ts'), /SELECT manifest::text FROM apps WHERE id='\$\{appId\}'`,\n  \], \{ timeout: 10_000, wholeStdout: true \}\)/);
  assert.match(read('src/lib/market/reconciler.ts'), /FROM apps"\],\n    \{ timeout: 10_000, wholeStdout: true \}/);
  assert.match(read('src/lib/backup/core-backup.ts'), /'cat \/etc\/pihole\/pihole.toml',\n        \{ timeout: 10000, wholeStdout: true \}/);
});

test('a command past its timeout is cancelled (DELETE, which kills it) and the call says the command was stopped', async () => {
  const f = await fakeIncus({ stdout: [Buffer.from('working…\n')], runsForever: true });
  try {
    await assert.rejects(execCommand('app-x', ['sleep', '600'], { timeout: 2_000 }, f.transport as any), (error: Error) => {
      assert.ok(error instanceof ExecTimeoutError);
      assert.equal(error.message, 'Exec operation timed out; the command was stopped');
      return true;
    });
    const deleteAt = f.log.indexOf(`DELETE ${OP}`);
    assert.ok(deleteAt > 0, f.log.join('\n'));
    // After the cancel, its end is waited for.
    assert.ok(f.log.slice(deleteAt).some((line) => line.startsWith(`GET ${OP}/wait`)));
  } finally { await f.close(); }
});

test('streams that cannot connect: the command did not start, and the exec is cancelled', async () => {
  const f = await fakeIncus({ exit: 0 });
  const refused = { request: f.transport.request, open: (onReady: () => void) => connect(path.join(path.dirname(f.socketPath), 'nothing.sock'), onReady) };
  try {
    await assert.rejects(execCommand('app-x', ['true'], {}, refused as any), (error: Error) => {
      assert.ok(error instanceof ExecNotStartedError);
      assert.match(error.message, /^Incus exec in app-x did not start: /);
      return true;
    });
    assert.ok(f.log.includes(`DELETE ${OP}`));
  } finally { await f.close(); }
  const bad = await fakeIncus({ exit: 0, badHandshake: true });
  try {
    await assert.rejects(execCommand('app-x', ['true'], {}, bad.transport as any),
      (error: Error) => error instanceof ExecNotStartedError && /did not start: Incus exec .* answered HTTP\/1\.1 101/.test(error.message));
  } finally { await bad.close(); }
});

test('an exec Incus refuses says why; a missing exit code is still an error', async () => {
  const refused = { request: async () => ({ type: 'error', error: 'Instance is not running' }), open: () => { throw new Error('no'); } };
  await assert.rejects(execCommand('app-x', ['true'], {}, refused as any), /Incus exec request failed for app-x: Instance is not running/);
  const f = await fakeIncus({});
  const noCode = { ...f.transport, request: async (method: string, url: string, body?: any) => {
    const answer = await f.transport.request(method, url, body);
    if (url.includes('/wait')) delete answer.metadata.metadata.return;
    return answer;
  } };
  try {
    await assert.rejects(execCommand('app-x', ['true'], {}, noCode as any), /Incus exec in app-x reported no exit code/);
  } finally { await f.close(); }
});

test('nothing is recorded on the host any more', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(name)) files.push(full);
    }
  };
  walk(path.join(root, 'src'));
  const found = files.filter((file) => /record-output|exec-output/.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(root, file));
  assert.deepEqual(found, []);
});
