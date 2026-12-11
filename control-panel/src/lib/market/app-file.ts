/**
 * An app as one file: `<id>-<version>.youeye-app`, a tar archive (plain, ustar, GNU or pax) holding
 *
 * - `youeye-app.yaml`, the app's manifest (an `image:` app pinned by digest; `source:` apps are not made this way);
 * - optional `setup/<name>.yaml` files, as in an app repository;
 * - optional pictures the manifest names (`listing.icon_file`), next to the manifest;
 * - `image.tar`, the app's OCI image as an OCI archive (`oci-layout`, `index.json`, `blobs/sha256/…`) whose image
 *   manifest digest is the one `image:` names.
 *
 * The file is read where it lies, without unpacking it: its entries by their offsets, `image.tar`'s own `index.json`
 * inside its byte range. Only `image.tar` is copied out (`copyFileRange`), for Spine's image loader, which checks
 * every blob of it again. Anything else in the archive (another file, a link, a device, a path that climbs out) is
 * refused: the file is what the owner agrees to, and nothing in it is skipped silently.
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { MAX_NATIVE_PACKAGE_BYTES } from './app-format/schema';

/** The largest image a file may carry (as a release file's image: 1 GiB). */
export const MAX_APP_FILE_IMAGE_BYTES = MAX_NATIVE_PACKAGE_BYTES;
/** The largest app file: its image and up to 16 MiB of manifest, setup files, pictures and tar headers. */
export const MAX_APP_FILE_BYTES = MAX_APP_FILE_IMAGE_BYTES + 16 * 1024 * 1024;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_PICTURE_BYTES = 512 * 1024;
const MAX_SETUP_FILES = 32;
const MAX_PICTURES = 8;
const MAX_ENTRIES = 256;
const PICTURE_TYPES: Record<string, string> = { '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg' };

export class AppFileError extends Error {
  constructor(message: string, readonly code: 'not-an-app-file' | 'image-mismatch' | 'too-large' | 'upload-incomplete' = 'not-an-app-file') {
    super(message);
    this.name = 'AppFileError';
  }
}

export interface TarEntry { name: string; type: string; offset: number; size: number }

function field(header: Buffer, start: number, length: number): string {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8');
}

function numberField(header: Buffer, start: number, length: number): number {
  const raw = header.subarray(start, start + length);
  // GNU base-256 for large values: the first byte's high bit set.
  if (raw[0] & 0x80) {
    let value = raw[0] & 0x7f;
    for (const byte of raw.subarray(1)) value = value * 256 + byte;
    return value;
  }
  const text = field(header, start, length).trim();
  if (!/^[0-7]*$/.test(text)) return NaN;
  return text ? parseInt(text, 8) : 0;
}

function checksumOK(header: Buffer): boolean {
  const stored = numberField(header, 148, 8);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
  return stored === sum;
}

/** pax records (`<len> key=value\n`): the `path` and `size` they set for the next entry. */
function paxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space === -1) break;
    const length = Number(data.subarray(at, space).toString('ascii'));
    if (!Number.isSafeInteger(length) || length <= 0 || at + length > data.length) throw new AppFileError('The app file has a damaged pax header');
    const record = data.subarray(space + 1, at + length - 1).toString('utf8');
    const equals = record.indexOf('=');
    if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1);
    at += length;
  }
  return records;
}

/** A name as the archive gives it, without a leading `./`; null for one that is absolute, climbs out or is odd. */
export function cleanEntryName(name: string): string | null {
  const trimmed = name.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!trimmed || trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.includes('\0')) return null;
  if (trimmed.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
  return trimmed;
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw new AppFileError('The app file ends early');
    done += bytesRead;
  }
  return buffer;
}

/**
 * The entries of the tar archive in `[start, start + length)` of `file`: names cleaned, pax and GNU long names
 * applied, their data's offset in the file. A damaged header, a name that climbs out or too many entries are refused.
 */
export async function tarEntries(file: FileHandle, start: number, length: number, maxEntries = MAX_ENTRIES): Promise<TarEntry[]> {
  const entries: TarEntry[] = [];
  let at = start;
  const end = start + length;
  let longName: string | null = null;
  let pax: Record<string, string> = {};
  while (at + 512 <= end) {
    const header = await readAt(file, at, 512);
    if (header.every((byte) => byte === 0)) break;
    if (!checksumOK(header)) throw new AppFileError('The app file is not a tar archive (a header does not check)');
    const type = String.fromCharCode(header[156] || 0x30);
    let size = numberField(header, 124, 12);
    if (pax.size !== undefined) size = Number(pax.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new AppFileError('The app file has an entry of no readable size');
    const dataAt = at + 512;
    if (dataAt + size > end) throw new AppFileError('The app file ends inside an entry');
    at = dataAt + Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'L') {
      if (size > 64 * 1024) throw new AppFileError('The app file has an oversized header');
      const data = await readAt(file, dataAt, size);
      if (type === 'x') pax = paxRecords(data);
      else longName = field(data, 0, data.length);
      continue;
    }
    if (type === 'g') continue;
    const prefix = field(header, 257, 6).startsWith('ustar') ? field(header, 345, 155) : '';
    const rawName = pax.path ?? longName ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    longName = null;
    pax = {};
    const name = cleanEntryName(rawName);
    if (!name) throw new AppFileError(`The app file has an entry with an unsafe name (${JSON.stringify(rawName.slice(0, 80))})`);
    entries.push({ name, type: type === '\0' ? '0' : type, offset: dataAt, size });
    if (entries.length > maxEntries) throw new AppFileError(`The app file has more than ${maxEntries} entries`);
  }
  return entries;
}

export interface AppFileContents {
  manifest: string;
  setups: Record<string, string>;
  pictures: Record<string, { type: string; data: Buffer }>;
  image: { offset: number; size: number; digest: string };
}

/** The manifest digest (`sha256:…`) of the one image in an OCI archive lying at `[offset, offset + size)` of `file`. */
export async function ociArchiveDigest(file: FileHandle, offset: number, size: number): Promise<string> {
  const entries = await tarEntries(file, offset, size, 100_000);
  const index = entries.find((entry) => entry.name === 'index.json' && entry.type === '0');
  if (!entries.some((entry) => entry.name === 'oci-layout') || !index) {
    throw new AppFileError('image.tar is not an OCI image archive (no oci-layout or index.json)');
  }
  if (index.size > MAX_TEXT_BYTES) throw new AppFileError('image.tar has an oversized index.json');
  let parsed: { manifests?: Array<{ digest?: unknown; mediaType?: unknown }> };
  try {
    parsed = JSON.parse((await readAt(file, index.offset, index.size)).toString('utf8'));
  } catch {
    throw new AppFileError('image.tar has an unreadable index.json');
  }
  const manifests = Array.isArray(parsed.manifests) ? parsed.manifests : [];
  if (manifests.length !== 1 || typeof manifests[0].digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(manifests[0].digest)) {
    throw new AppFileError('image.tar must hold exactly one image, named by its sha256 digest');
  }
  return manifests[0].digest;
}

/**
 * What an app file holds, read without unpacking it. Each part is checked for its kind and size here; the manifest
 * itself is checked by the app-format parser, and the image's digest against the manifest by the caller.
 */
export async function readAppFile(path: string): Promise<AppFileContents> {
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    if (size > MAX_APP_FILE_BYTES) throw new AppFileError('The app file is too large: YouEye takes an app whose image is at most 1 GiB', 'too-large');
    if (size < 1024) throw new AppFileError('This is not a YouEye app file (.youeye-app)');
    const entries = await tarEntries(file, 0, size);
    const seen = new Set<string>();
    const contents: Partial<AppFileContents> & Pick<AppFileContents, 'setups' | 'pictures'> = { setups: {}, pictures: {} };
    let image: TarEntry | null = null;
    for (const entry of entries) {
      if (entry.type === '5') {
        if (entry.name !== 'setup') throw new AppFileError(`The app file has a folder YouEye does not take: ${entry.name}`);
        continue;
      }
      if (entry.type !== '0' && entry.type !== '7') {
        throw new AppFileError(`The app file has an entry that is not a plain file: ${entry.name}`);
      }
      if (seen.has(entry.name)) throw new AppFileError(`The app file has ${entry.name} twice`);
      seen.add(entry.name);
      const extension = entry.name.includes('.') ? entry.name.slice(entry.name.lastIndexOf('.')).toLowerCase() : '';
      if (entry.name === 'youeye-app.yaml') {
        if (entry.size > MAX_TEXT_BYTES) throw new AppFileError('youeye-app.yaml is larger than 1 MiB');
        contents.manifest = (await readAt(file, entry.offset, entry.size)).toString('utf8');
      } else if (/^setup\/[^/]+\.yaml$/.test(entry.name)) {
        if (entry.size > MAX_TEXT_BYTES) throw new AppFileError(`${entry.name} is larger than 1 MiB`);
        if (Object.keys(contents.setups).length >= MAX_SETUP_FILES) throw new AppFileError(`The app file has more than ${MAX_SETUP_FILES} setup files`);
        contents.setups[entry.name] = (await readAt(file, entry.offset, entry.size)).toString('utf8');
      } else if (entry.name === 'image.tar') {
        if (entry.size > MAX_APP_FILE_IMAGE_BYTES) throw new AppFileError('image.tar is larger than 1 GiB', 'too-large');
        image = entry;
      } else if (!entry.name.includes('/') && PICTURE_TYPES[extension]) {
        if (entry.size > MAX_PICTURE_BYTES) throw new AppFileError(`${entry.name} is larger than 512 KiB`);
        if (Object.keys(contents.pictures).length >= MAX_PICTURES) throw new AppFileError(`The app file has more than ${MAX_PICTURES} pictures`);
        contents.pictures[entry.name] = { type: PICTURE_TYPES[extension], data: await readAt(file, entry.offset, entry.size) };
      } else {
        throw new AppFileError(`The app file has a file YouEye does not take: ${entry.name} (only youeye-app.yaml, setup/*.yaml, pictures and image.tar)`);
      }
    }
    if (contents.manifest === undefined) throw new AppFileError('The app file has no youeye-app.yaml');
    if (!image) throw new AppFileError('The app file has no image.tar');
    const digest = await ociArchiveDigest(file, image.offset, image.size);
    return { manifest: contents.manifest, setups: contents.setups, pictures: contents.pictures, image: { offset: image.offset, size: image.size, digest } };
  } finally {
    await file.close();
  }
}

/** Copy `[offset, offset + size)` of `source` into a new file `target`. */
export async function copyFileRange(source: string, offset: number, size: number, target: string): Promise<void> {
  if (size === 0) throw new AppFileError('image.tar is empty');
  await pipeline(createReadStream(source, { start: offset, end: offset + size - 1 }), createWriteStream(target, { flags: 'wx', mode: 0o600 }));
}
