import { createSocket } from 'node:dgram';
import { randomBytes } from 'node:crypto';

/** A DNS query (A, recursion desired) for `name`, with the 16-bit `id`. */
export function dnsQuery(name: string, id: number): Buffer {
  const labels = name.split('.').filter(Boolean).map((label) => {
    const bytes = Buffer.from(label, 'ascii');
    if (bytes.length > 63) throw new Error('DNS label too long');
    return Buffer.concat([Buffer.from([bytes.length]), bytes]);
  });
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2); // standard query, recursion desired
  header.writeUInt16BE(1, 4); // one question
  return Buffer.concat([header, ...labels, Buffer.from([0, 0, 1, 0, 1])]); // root, type A, class IN
}

/**
 * Whether the DNS server at `address`:`port` answers a query for `name` within `timeoutMs`: a reply to our query
 * with a usable code (no error, or no such name). A server that fails or refuses the query does not count.
 */
export function dnsAnswers(address: string, name: string, timeoutMs = 3_000, port = 53): Promise<boolean> {
  return new Promise((resolve) => {
    const id = randomBytes(2).readUInt16BE(0);
    const socket = createSocket(address.includes(':') ? 'udp6' : 'udp4');
    let done = false;
    const finish = (answered: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      resolve(answered);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.on('error', () => finish(false));
    socket.on('message', (message) => {
      if (message.length < 12 || message.readUInt16BE(0) !== id) return;
      const flags = message.readUInt16BE(2);
      const isReply = (flags & 0x8000) !== 0;
      const code = flags & 0x000f;
      if (isReply) finish(code === 0 || code === 3);
    });
    socket.send(dnsQuery(name, id), port, address, (error) => { if (error) finish(false); });
  });
}
