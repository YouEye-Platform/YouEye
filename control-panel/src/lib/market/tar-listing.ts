/**
 * The entries of a tar archive (ustar, pax and GNU long names; plain or gzip), read in the Control Panel itself: its
 * image has no `tar`. Only the headers are read; file contents are skipped. A header that does not add up (its
 * checksum, its size, an archive that ends inside a file) is an error.
 */

import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';

export type TarEntryType = 'file' | 'directory' | 'symlink' | 'hardlink' | 'other';

export interface TarEntry {
  name: string;
  type: TarEntryType;
  /** The header's type flag ('0', '5', '2', …), for messages. */
  flag: string;
  size: number;
  linkname: string;
}

export class TarListingError extends Error {
  override name = 'TarListingError';
}

const BLOCK = 512;

function text(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}

function number(block: Buffer, start: number, length: number): number {
  const field = block.subarray(start, start + length);
  if (field[0] & 0x80) {
    // Base-256 (GNU): a positive big-endian number after the marker bit.
    if (field[0] !== 0x80) throw new TarListingError('tar header holds a size it cannot have');
    let value = 0;
    for (let i = 1; i < field.length; i++) value = value * 256 + field[i];
    if (!Number.isSafeInteger(value)) throw new TarListingError('tar header holds a size it cannot have');
    return value;
  }
  const digits = text(block, start, length).trim();
  if (digits === '') return 0;
  if (!/^[0-7]+$/.test(digits)) throw new TarListingError('tar header holds a number that is not octal');
  return parseInt(digits, 8);
}

function checksumOK(block: Buffer): boolean {
  const stored = number(block, 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
  return sum === stored;
}

/** A pax extended header's records (`<length> <key>=<value>\n`). */
function paxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space < 0) break;
    const length = Number(data.subarray(at, space).toString('ascii'));
    if (!Number.isSafeInteger(length) || length <= space - at || at + length > data.length) {
      throw new TarListingError('tar pax header is malformed');
    }
    const record = data.subarray(space + 1, at + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1);
    at += length;
  }
  return records;
}

function entryType(flag: string): TarEntryType {
  switch (flag) {
    case '0': case '\0': case '': return 'file';
    case '5': return 'directory';
    case '2': return 'symlink';
    case '1': return 'hardlink';
    default: return 'other';
  }
}

/** Meta headers whose data is read (pax, GNU long names); kept small. */
const MAX_META_BYTES = 1024 * 1024;

async function gzipped(path: string): Promise<boolean> {
  const handle = await open(path, 'r');
  try {
    const head = Buffer.alloc(2);
    const { bytesRead } = await handle.read(head, 0, 2, 0);
    return bytesRead === 2 && head[0] === 0x1f && head[1] === 0x8b;
  } finally {
    await handle.close();
  }
}

/** Every entry of the archive at `path`, in order. */
export async function* tarEntries(path: string): AsyncGenerator<TarEntry> {
  const raw = createReadStream(path);
  const stream = (await gzipped(path)) ? raw.pipe(createGunzip()) : raw;
  let pending: Buffer = Buffer.alloc(0);
  let skip = 0; // content bytes (padded) still to pass
  let meta: { flag: string; bytes: number; padded: number; chunks: Buffer[]; got: number } | null = null;
  let pax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};
  let longName: string | null = null;
  let longLink: string | null = null;
  let ended = false;
  let zeroBlocks = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let at = 0;
      while (!ended) {
        if (skip > 0) {
          const take = Math.min(skip, pending.length - at);
          skip -= take;
          at += take;
          if (skip > 0) break;
          continue;
        }
        if (meta) {
          const take = Math.min(meta.padded - meta.got, pending.length - at);
          meta.chunks.push(pending.subarray(at, at + take));
          meta.got += take;
          at += take;
          if (meta.got < meta.padded) break;
          const data = Buffer.concat(meta.chunks).subarray(0, meta.bytes);
          if (meta.flag === 'x') pax = { ...pax, ...paxRecords(data) };
          else if (meta.flag === 'g') globalPax = { ...globalPax, ...paxRecords(data) };
          else if (meta.flag === 'L') longName = text(data, 0, data.length);
          else if (meta.flag === 'K') longLink = text(data, 0, data.length);
          meta = null;
          continue;
        }
        if (pending.length - at < BLOCK) break;
        const block = pending.subarray(at, at + BLOCK);
        at += BLOCK;
        if (block.every((byte) => byte === 0)) {
          if (++zeroBlocks === 2) ended = true;
          continue;
        }
        if (zeroBlocks) throw new TarListingError('tar archive goes on after its end');
        if (!checksumOK(block)) throw new TarListingError('tar header checksum does not match');
        const flag = String.fromCharCode(block[156] || 0x30);
        const headerSize = number(block, 124, 12);
        const padded = Math.ceil(headerSize / BLOCK) * BLOCK;
        if (flag === 'x' || flag === 'g' || flag === 'L' || flag === 'K') {
          if (headerSize > MAX_META_BYTES) throw new TarListingError('tar archive has an extended header that is too large');
          meta = { flag, bytes: headerSize, padded, chunks: [], got: 0 };
          continue;
        }
        const ustar = text(block, 257, 6).startsWith('ustar');
        const prefix = ustar ? text(block, 345, 155) : '';
        const base = text(block, 0, 100);
        const values = { ...globalPax, ...pax };
        const name = values.path ?? longName ?? (prefix ? `${prefix}/${base}` : base);
        const linkname = values.linkpath ?? longLink ?? text(block, 157, 100);
        const size = values.size !== undefined ? Number(values.size) : headerSize;
        if (!Number.isSafeInteger(size) || size < 0) throw new TarListingError('tar header holds a size it cannot have');
        pax = {};
        longName = null;
        longLink = null;
        const type = entryType(flag);
        // A link or a folder carries no content. One whose size says otherwise is read two ways (GNU tar passes that
        // many bytes, other readers take them for the next header), so what this listing shows could differ from
        // what is unpacked: refused.
        if (size > 0 && (type === 'symlink' || type === 'hardlink' || type === 'directory')) {
          throw new TarListingError(`tar archive has a ${type} entry that claims content (${name})`);
        }
        yield { name, type, flag, size, linkname };
        skip = Math.ceil(size / BLOCK) * BLOCK;
      }
      pending = pending.subarray(at);
      if (ended) break;
    }
  } finally {
    raw.destroy();
  }
  // An archive without its two end blocks is read as tar reads it: to its last whole entry.
  if (skip > 0 || meta || pending.length % BLOCK !== 0) throw new TarListingError('tar archive ends inside a file');
}
