import { createHash } from 'crypto';
import { createReadStream } from 'fs';
import { lstat, readFile } from 'fs/promises';
import path from 'path';
import { Readable } from 'stream';

type CacheObject = { sha256: string; bytes: number };
type CacheIndex = { schema: string; objects: Record<string, CacheObject> };
const cacheRoot = () => process.env.YOUEYE_RELEASE_CACHE || '/var/lib/youeye-state/release-cache';

/**
 * The offline installer's files (the release cache it brought, on the data
 * disk after first deployment; Spine's releasecache.OfflineDataDir). Absent on
 * every other box.
 */
export const offlineDir = () => process.env.YOUEYE_OFFLINE_DIR || '/var/lib/youeye/offline';
const offlineRoot = () => path.join(offlineDir(), 'release-cache');

/** Objects held in memory by cachedReleaseBytes; larger ones are streamed (releaseCacheFetch). */
const MAX_BUFFERED_OBJECT = 512 * 1024 * 1024;

const indexes = new Map<string, { key: string; index: CacheIndex }>();

/** A release cache's index.json (parsed once per change of the file), or null when there is none. */
export async function readIndex(root: string): Promise<CacheIndex | null> {
  const file = path.join(root, 'index.json');
  let raw: Buffer;
  let key: string;
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || (stat.mode & 0o022) || stat.size > 1024 * 1024) throw new Error('Release cache index is not a protected regular file');
    key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const known = indexes.get(root);
    if (known?.key === key) return known.index;
    raw = await readFile(file);
  } catch (error) { if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null; throw error; }
  const index = JSON.parse(raw.toString('utf8')) as CacheIndex;
  if (index.schema !== 'youeye.release-cache.v1' || !index.objects) throw new Error('Invalid release cache index');
  indexes.set(root, { key, index });
  return index;
}

/**
 * The offline installer's release cache, or null on a box without one. Only a folder with its bundle.json is one:
 * Spine renames a folder aside before it removes it, so a folder without it is never read.
 */
async function offlineRootIfPresent(): Promise<string | null> {
  try {
    const stat = await lstat(path.join(offlineDir(), 'bundle.json'));
    return stat.isFile() ? offlineRoot() : null;
  } catch {
    return null;
  }
}

/** The checked file of url in one release cache; null when it has no such entry, an error when the file is wrong. */
/** url's object in one cache root, its index entry and file checked (size, permissions), not yet its bytes. */
async function locatedObject(root: string, url: string): Promise<{ file: string; bytes: number; sha256: string } | null> {
  const index = await readIndex(root);
  const object = index?.objects[url];
  if (!object) return null;
  if (!/^[0-9a-f]{64}$/.test(object.sha256) || !Number.isSafeInteger(object.bytes) || object.bytes <= 0) throw new Error('Invalid release cache object');
  const file = path.join(root, 'objects', object.sha256);
  const stat = await lstat(file);
  if (!stat.isFile() || (stat.mode & 0o022) || stat.size !== object.bytes) throw new Error('Release cache object has invalid size or permissions');
  return { file, ...object };
}

async function checkedObject(root: string, url: string): Promise<{ file: string; bytes: number; sha256: string } | null> {
  const object = await locatedObject(root, url);
  if (!object) return null;
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(object.file)) {
    bytes += (chunk as Buffer).length;
    hash.update(chunk as Buffer);
  }
  if (bytes !== object.bytes || hash.digest('hex') !== object.sha256) throw new Error('Release cache object digest rejected');
  return object;
}

/**
 * The checked file of url: in the box's release cache, else in the offline installer's files. Null when neither
 * has it. Its size and SHA-256 are checked by reading it once before it is used (`check`; `cachedReleaseBytes`
 * checks the bytes it holds instead). The offline files only ever add files: one they can't give whole and unchanged
 * is a miss (logged), and the caller takes the network.
 */
async function cachedObject<T>(url: string, check: (root: string, url: string) => Promise<T | null>): Promise<T | null> {
  const own = await check(cacheRoot(), url);
  if (own) return own;
  const offline = await offlineRootIfPresent();
  if (!offline) return null;
  try {
    return await check(offline, url);
  } catch (error) {
    console.warn(`[release-cache] the offline installer's copy of ${url} is unusable (${(error as Error).message}); using the network`);
    return null;
  }
}

// Transport only: Spine may stage release files it already verified into the
// Control Panel, keyed by their release download URL, and an offline
// installer brings its own. Callers still verify every byte against the
// release document digest. The size limit comes before any read, and the bytes
// are hashed once, as they are held.
export async function cachedReleaseBytes(url: string): Promise<Buffer | null> {
  const held = async (root: string, key: string) => {
    const object = await locatedObject(root, key);
    if (!object) return null;
    if (object.bytes > MAX_BUFFERED_OBJECT) throw new Error('Release cache object is too large to hold in memory');
    const bytes = await readFile(object.file);
    if (bytes.length !== object.bytes || createHash('sha256').update(bytes).digest('hex') !== object.sha256) throw new Error('Release cache object digest rejected');
    return bytes;
  };
  return cachedObject(url, held);
}

export async function releaseCacheFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const method = init?.method || (input instanceof Request ? input.method : 'GET');
  const url = input instanceof Request ? input.url : input.toString();
  if (method.toUpperCase() === 'GET') {
    const cached = await cachedObject(url, checkedObject);
    if (cached) {
      const media = /\.(svg|png|jpe?g|webp)$/.exec(new URL(url).pathname)?.[1];
      const contentType = media === 'svg' ? 'image/svg+xml' : media === 'jpg' || media === 'jpeg' ? 'image/jpeg' : media ? `image/${media}` : null;
      // Streamed: an image file is several hundred MB. The reader checks the
      // bytes it gets against its own pin.
      const body = Readable.toWeb(createReadStream(cached.file)) as ReadableStream<Uint8Array>;
      return new Response(body, { status: 200, headers: { 'Content-Length': String(cached.bytes), 'X-YouEye-Release-Transport': 'verified-local-cache', ...(contentType ? { 'Content-Type': contentType } : {}) } });
    }
  }
  return fetch(input, init);
}
