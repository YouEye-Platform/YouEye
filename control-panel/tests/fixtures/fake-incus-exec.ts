// A fake Incus exec for specs whose fake Incus is an HTTP server on a Unix socket: the POST answers as Incus does
// (an async operation with four websocket secrets), the streams are real WebSocket upgrades on the same server, and
// the operation's wait gives the exit code. The command's result is known when it is started.
import { createHash, randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { Socket } from 'node:net';

/** `notFound`: the command could not be run; Incus ends the operation as a failure carrying exit code 127. */
type ExecResult = { exitCode: number; stdout: string; stderr: string; notFound?: boolean };

function frame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const length = payload.length;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff])
    : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(length), 2); return h; })();
  return Buffer.concat([head, payload]);
}

/**
 * Serve exec on `server`: `start(result)` returns the body for the exec POST; `handle(request, response)` answers
 * an operation's wait (and its cancel) and returns false for any other request.
 */
export function fakeIncusExec(server: http.Server) {
  const operations = new Map<string, { result: ExecResult; secrets: Record<string, string> }>();
  server.on('upgrade', (request: http.IncomingMessage, socket: Socket) => {
    socket.on('error', () => undefined);
    const match = /^\/1\.0\/operations\/([^/]+)\/websocket\?secret=(\w+)/.exec(request.url ?? '');
    const operation = match ? operations.get(match[1]) : undefined;
    const fd = operation && Object.entries(operation.secrets).find(([, secret]) => secret === match![2])?.[0];
    if (!operation || !fd) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    if (fd === '1' || fd === '2') {
      const data = fd === '1' ? operation.result.stdout : operation.result.stderr;
      if (data) socket.write(frame(0x2, Buffer.from(data)));
      socket.write(frame(0x8));
    }
    // The client's frames (its close) need no answer here; its end is answered with ours, as Incus does (the HTTP
    // server keeps a half-open socket otherwise, and never closes).
    socket.on('data', () => undefined);
    socket.on('end', () => socket.end());
  });
  return {
    start(result: ExecResult) {
      const id = randomUUID();
      const secrets = { '0': randomUUID().replace(/-/g, ''), '1': randomUUID().replace(/-/g, ''),
        '2': randomUUID().replace(/-/g, ''), control: randomUUID().replace(/-/g, '') };
      operations.set(id, { result, secrets });
      return { type: 'async', status_code: 100, operation: `/1.0/operations/${id}`,
        metadata: { id, class: 'websocket', status: 'Running', status_code: 103, metadata: { fds: secrets } } };
    },
    handle(request: http.IncomingMessage, response: http.ServerResponse): boolean {
      const match = /^\/1\.0\/operations\/([^/?]+)(\/wait)?/.exec(request.url ?? '');
      const operation = match ? operations.get(match[1]) : undefined;
      if (!match || !operation) return false;
      response.setHeader('content-type', 'application/json');
      if (request.method === 'DELETE') {
        response.end(JSON.stringify({ type: 'sync', status_code: 200, metadata: {} }));
        return true;
      }
      const { notFound, exitCode } = operation.result;
      response.end(JSON.stringify({ type: 'sync', status_code: 200, metadata: notFound
        ? { id: match[1], status: 'Failure', status_code: 400, err: 'Command not found', metadata: { return: 127 } }
        : { id: match[1], status: 'Success', status_code: 200, metadata: { return: exitCode } } }));
      return true;
    },
  };
}
