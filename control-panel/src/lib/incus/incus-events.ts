import type { Duplex } from 'node:stream';
import { clientFrame, parseFrames, readUpgrade, upgradeRequest } from './websocket';

/**
 * Incus lifecycle events (`GET /1.0/events?type=lifecycle`), which Incus serves only over a WebSocket (the client
 * side of RFC 6455 is in ./websocket): unmasked server frames (text, continuation, ping, close) and masked pong and
 * close replies.
 */

export interface LifecycleEvent {
  action: string;
  source: string;
  project?: string;
  /**
   * Whether a client asked for it (the event names a requestor). Incus's own actions name none: a `boot.autorestart`
   * restart after a crash is `instance-restarted` with no requestor, an API or CLI restart names its client.
   */
  requested: boolean;
}

const MAX_MESSAGE = 1 << 20;

export { clientFrame, parseFrames, type WsFrame } from './websocket';

/** The lifecycle event in one Incus event message, or undefined for anything else. */
export function lifecycleEventOf(message: string): LifecycleEvent | undefined {
  try {
    const event = JSON.parse(message) as { type?: string; project?: string; metadata?: { action?: unknown; source?: unknown; requestor?: unknown } };
    if (event.type !== 'lifecycle' || typeof event.metadata?.action !== 'string' || typeof event.metadata.source !== 'string') return undefined;
    const requestor = event.metadata.requestor;
    return { action: event.metadata.action, source: event.metadata.source, project: event.project,
      requested: !!requestor && typeof requestor === 'object' && Object.keys(requestor).length > 0 };
  } catch {
    return undefined;
  }
}

/** The instance name of an event source such as `/1.0/instances/app-sonarr?project=default`. */
export function instanceOfSource(source: string): string | undefined {
  const match = /^\/1\.0\/instances\/([^/?]+)(\?|$)/.exec(source);
  return match ? decodeURIComponent(match[1]) : undefined;
}

/**
 * Open the lifecycle event stream on a fresh connection (`open` returns it, calling its argument once connected).
 * `onOpen` runs once the handshake succeeded; `closed` settles when the stream ends, with an error when it never
 * opened.
 */
export function watchLifecycleEvents(
  open: (onReady: () => void) => Duplex,
  onEvent: (event: LifecycleEvent) => void,
  onOpen: () => void,
  idle: { pingAfterMs: number; answerWithinMs: number } = { pingAfterMs: 300_000, answerWithinMs: 60_000 },
): { close(): void; closed: Promise<void> } {
  const { request, expectedAccept } = upgradeRequest('/1.0/events?type=lifecycle');
  let socket: Duplex;
  let opened = false;
  let buffer = Buffer.alloc(0);
  let message: Buffer[] = [];
  let messageLength = 0;
  // A stream quiet for `pingAfterMs` gets a ping; Incus answers pings, so no data within `answerWithinMs` means the
  // connection is gone without a close (a half-open socket). Then the stream fails and the watch reconnects.
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let answerTimer: ReturnType<typeof setTimeout> | undefined;
  const stopTimers = () => {
    clearTimeout(idleTimer);
    clearTimeout(answerTimer);
  };
  const closed = new Promise<void>((resolve, reject) => {
    const armIdle = () => {
      stopTimers();
      idleTimer = setTimeout(() => {
        socket.write(clientFrame(0x9));
        answerTimer = setTimeout(() => fail(new Error('Incus event stream stopped answering')), idle.answerWithinMs);
        answerTimer.unref?.();
      }, idle.pingAfterMs);
      idleTimer.unref?.();
    };
    const fail = (error: Error) => {
      stopTimers();
      socket.destroy();
      if (opened) resolve(); else reject(error);
    };
    socket = open(() => {
      socket.write(request);
    });
    const keepAlive = (socket as Duplex & { setKeepAlive?: (on: boolean, delay: number) => void }).setKeepAlive;
    keepAlive?.call(socket, true, 30_000);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (opened) armIdle();
      try {
        if (!opened) {
          const rest = readUpgrade(buffer, expectedAccept, 'Incus events');
          if (rest === null) return;
          opened = true;
          buffer = Buffer.from(rest);
          armIdle();
          onOpen();
        }
        const { frames, rest } = parseFrames(buffer);
        buffer = Buffer.from(rest);
        for (const frame of frames) {
          if (frame.opcode === 0x9) {
            socket.write(clientFrame(0xa, frame.payload));
          } else if (frame.opcode === 0x8) {
            socket.write(clientFrame(0x8));
            socket.end();
          } else if (frame.opcode === 0x1 || frame.opcode === 0x0) {
            message.push(frame.payload);
            messageLength += frame.payload.length;
            if (messageLength > MAX_MESSAGE) throw new Error('Incus event message is too large');
            if (frame.fin) {
              const event = lifecycleEventOf(Buffer.concat(message).toString('utf8'));
              message = [];
              messageLength = 0;
              if (event) onEvent(event);
            }
          }
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.on('error', (error: Error) => fail(error));
    socket.on('close', () => {
      stopTimers();
      if (opened) resolve(); else reject(new Error('Incus closed the event stream before it opened'));
    });
  });
  // `open` may throw before it returns a socket (then `closed` rejects): close() has nothing to destroy.
  return { close: () => { stopTimers(); (socket as Duplex | undefined)?.destroy(); }, closed };
}
