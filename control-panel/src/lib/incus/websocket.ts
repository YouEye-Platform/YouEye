import { createHash, randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';

/**
 * The small client side of RFC 6455 the Control Panel needs for Incus's WebSocket endpoints (lifecycle events,
 * exec's stdin, stdout, stderr and control): one handshake over a raw connection to Incus, unmasked server frames
 * (text, binary, continuation, ping, close) and masked client control frames. No `ws` package.
 */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
/** The largest frame accepted by default. */
export const MAX_FRAME = 1 << 20;

export interface WsFrame { fin: boolean; opcode: number; payload: Buffer }

/** Split complete frames off the front of `buffer`; returns them and the incomplete rest. */
export function parseFrames(buffer: Buffer, maxFrame = MAX_FRAME): { frames: WsFrame[]; rest: Buffer } {
  const frames: WsFrame[] = [];
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    let length = second & 0x7f;
    let header = 2;
    if (length === 126) {
      if (buffer.length - offset < 4) break;
      length = buffer.readUInt16BE(offset + 2);
      header = 4;
    } else if (length === 127) {
      if (buffer.length - offset < 10) break;
      const big = buffer.readBigUInt64BE(offset + 2);
      if (big > BigInt(maxFrame)) throw new Error('Incus WebSocket frame is too large');
      length = Number(big);
      header = 10;
    }
    const masked = (second & 0x80) !== 0;
    const maskLength = masked ? 4 : 0;
    if (length > maxFrame) throw new Error('Incus WebSocket frame is too large');
    if (buffer.length - offset < header + maskLength + length) break;
    const payload = Buffer.from(buffer.subarray(offset + header + maskLength, offset + header + maskLength + length));
    if (masked) {
      const mask = buffer.subarray(offset + header, offset + header + 4);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    frames.push({ fin: (first & 0x80) !== 0, opcode: first & 0x0f, payload });
    offset += header + maskLength + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

/** A masked client frame (RFC 6455 requires clients to mask). Control payloads are short. */
export function clientFrame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (payload.length > 125) throw new Error('client frames here carry at most 125 bytes');
  const mask = randomBytes(4);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, masked]);
}

/** The upgrade request for `path`, and the Sec-WebSocket-Accept a real WebSocket server answers it with. */
export function upgradeRequest(path: string): { request: string; expectedAccept: string } {
  const key = randomBytes(16).toString('base64');
  return {
    request: [
      `GET ${path} HTTP/1.1`,
      'Host: localhost',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n'),
    expectedAccept: createHash('sha1').update(key + WS_GUID).digest('base64'),
  };
}

/**
 * Read the upgrade answer from the front of `buffer`: null while it is incomplete, else what follows it (the first
 * frames). Throws when it is not a 101 with the expected accept key (`label` names the stream in the error).
 */
export function readUpgrade(buffer: Buffer, expectedAccept: string, label: string): Buffer | null {
  const end = buffer.indexOf('\r\n\r\n');
  if (end < 0) {
    if (buffer.length > 16_384) throw new Error(`${label} handshake is too long`);
    return null;
  }
  const lines = buffer.subarray(0, end).toString('latin1').split('\r\n');
  const status = Number(lines[0]?.split(' ')[1]);
  const accept = lines.find((line) => /^sec-websocket-accept:/i.test(line))?.split(':')[1]?.trim();
  if (status !== 101 || accept !== expectedAccept) throw new Error(`${label} answered ${lines[0] ?? 'nothing'}`);
  return buffer.subarray(end + 4);
}

export interface WebSocketStream {
  /** Settles once the handshake is done; rejects when it never is. */
  opened: Promise<void>;
  /** Settles when the stream has ended: a close from either side, or the connection gone (never rejects). */
  ended: Promise<void>;
  /** End the stream cleanly: a close frame, then the connection. */
  close(): void;
  /** Drop the connection at once. */
  destroy(): void;
}

/**
 * A WebSocket stream to Incus on a fresh connection (`open` returns it, calling its argument once connected): data
 * frames (text, binary and continuations) go to `onData` as they come, pings are answered, and a close from Incus
 * is answered and ends the stream.
 */
export function connectWebSocket(
  open: (onReady: () => void) => Duplex,
  path: string,
  onData: (payload: Buffer) => void,
  options: { label?: string; maxFrame?: number } = {},
): WebSocketStream {
  const label = options.label ?? 'Incus WebSocket';
  const { request, expectedAccept } = upgradeRequest(path);
  let socket: Duplex | undefined;
  let upgraded = false;
  let closeSent = false;
  let buffer: Buffer = Buffer.alloc(0);
  let resolveOpened!: () => void;
  let rejectOpened!: (error: Error) => void;
  let resolveEnded!: () => void;
  const opened = new Promise<void>((resolve, reject) => { resolveOpened = resolve; rejectOpened = reject; });
  // A rejection nobody waits for (the caller gave up on the stream) is not an unhandled one.
  opened.catch(() => undefined);
  const ended = new Promise<void>((resolve) => { resolveEnded = resolve; });
  const finish = (error?: Error) => {
    if (!upgraded) rejectOpened(error ?? new Error(`${label} closed before it opened`));
    resolveEnded();
  };
  const sendClose = () => {
    if (closeSent || !upgraded || !socket || socket.destroyed) return;
    closeSent = true;
    try { socket.write(clientFrame(0x8)); } catch { /* the connection is gone already */ }
  };
  try {
    socket = open(() => socket?.write(request));
  } catch (error) {
    finish(error instanceof Error ? error : new Error(String(error)));
    return { opened, ended, close: () => undefined, destroy: () => undefined };
  }
  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    try {
      if (!upgraded) {
        const rest = readUpgrade(buffer, expectedAccept, label);
        if (rest === null) return;
        upgraded = true;
        buffer = Buffer.from(rest);
        resolveOpened();
      }
      const { frames, rest } = parseFrames(buffer, options.maxFrame);
      buffer = Buffer.from(rest);
      for (const frame of frames) {
        if (frame.opcode === 0x9) socket!.write(clientFrame(0xa, frame.payload.subarray(0, 125)));
        else if (frame.opcode === 0x8) {
          sendClose();
          socket!.end();
          resolveEnded();
        } else if (frame.opcode <= 0x2 && frame.payload.length > 0) onData(frame.payload);
      }
    } catch (error) {
      socket!.destroy();
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
  socket.on('error', (error: Error) => finish(error));
  socket.on('close', () => finish());
  return {
    opened,
    ended,
    close: () => {
      if (!socket || socket.destroyed) return;
      if (!upgraded) { socket.destroy(); return; }
      sendClose();
      socket.end();
    },
    destroy: () => { socket?.destroy(); },
  };
}
