/**
 * An offline installer's files on the box (the folder Spine moves to the data disk at first deployment; Spine's
 * releasecache.OfflineDataDir): what this release needs to set itself up with no internet. Every reader here falls
 * back to the network as before when the folder or the file is not there, and every file is checked against the
 * pin its own reader already has (a digest, a size), so the folder adds files but never trust.
 */
import { lstat, readFile } from 'fs/promises';
import path from 'path';
import { offlineDir, readIndex } from './cache';
import { canonicalReleaseRepository } from './core-release';
import type { ChannelEntry } from './channel-index';

/** bundle.json (youeye.offline-bundle.v1), the parts the Control Panel reads. */
export interface OfflineBundle {
  schema: 'youeye.offline-bundle.v1';
  repository: string;
  channel: string;
  youeye: ChannelEntry;
  /** The channel's YouEye AI release when it was packed. */
  pointer?: ChannelEntry;
  system_images?: string[];
  /** The Market whose snapshot the files hold (market.json, its index and app files). */
  market?: { address: string };
}

/** The offline installer's description, or null on a box installed otherwise (or after it was removed). */
export async function readOfflineBundle(dir: string = offlineDir()): Promise<OfflineBundle | null> {
  const file = path.join(dir, 'bundle.json');
  let raw: Buffer;
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || (stat.mode & 0o022) || stat.size > 1024 * 1024) return null;
    raw = await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
  const bundle = JSON.parse(raw.toString('utf8')) as OfflineBundle;
  if (bundle?.schema !== 'youeye.offline-bundle.v1' || typeof bundle.channel !== 'string' || typeof bundle.repository !== 'string') return null;
  return bundle;
}

/**
 * The release of a product the offline installer brought (YouEye AI), for when the box's channel index can't be
 * read, and only while the box still follows the channel and repository it was packed for (a box switched to another
 * channel gets nothing from it). Its document is still checked against this entry's digest, and its files against the
 * document. `source` is the box's release source (Spine's local policy, no network).
 */
export async function offlineChannelEntry(
  product: string,
  source: () => Promise<{ repository: string; channel: string }> = async () => (await import('@/lib/spine/client')).spineClient.getReleaseChannel(),
  dir?: string,
): Promise<ChannelEntry | null> {
  if (product !== 'pointer') return null;
  const bundle = await readOfflineBundle(dir);
  if (!bundle?.pointer) return null;
  const current = await source();
  if (current.channel !== bundle.channel || !sameRepository(current.repository, bundle.repository)) return null;
  return bundle.pointer;
}

function sameRepository(left: string, right: string): boolean {
  try { return canonicalReleaseRepository(left) === canonicalReleaseRepository(right); } catch { return false; }
}

const PINNED_IMAGE = /^([a-z0-9.-]+\.[a-z]{2,}(?::[0-9]+)?)\/([a-z0-9]+(?:[._/-][a-z0-9]+)*)@sha256:([0-9a-f]{64})$/;

/**
 * The release-cache key under which an offline installer carries a registry image's OCI archive (Spine's
 * releasecache.OfflineImageKey). Only a lookup key: nothing is downloaded from it. Null for an image not pinned by
 * digest.
 */
export function offlineImageKey(image: string): string | null {
  const match = PINNED_IMAGE.exec(image);
  return match ? `https://${match[1]}/v2/${match[2]}/oci-archive/sha256:${match[3]}` : null;
}

export interface OfflineImageDeps {
  dir: string;
  load: (file: string, expect: string) => Promise<{ digest: string; fingerprint: string }>;
}

/**
 * Load a registry image from the offline installer's files into Incus, and return its fingerprint; null when the
 * files don't carry it. Spine's loader checks the archive is the pinned image (the digest names the image, its
 * layers their own digests) before it writes anything, and reuses an image it loaded before.
 */
export async function offlineImageFingerprint(image: string, deps: Partial<OfflineImageDeps> = {}): Promise<string | null> {
  const key = offlineImageKey(image);
  if (!key) return null;
  const dir = deps.dir ?? offlineDir();
  // Only a folder with its bundle.json is the installer's (Spine renames a folder aside before removing it).
  if (!(await lstat(path.join(dir, 'bundle.json')).then(stat => stat.isFile(), () => false))) return null;
  const root = path.join(dir, 'release-cache');
  const index = await readIndex(root);
  const sha256 = index?.objects[key]?.sha256;
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  const load = deps.load ?? (async (file: string, expect: string) => (await import('@/lib/spine/client')).spineClient.loadImage(file, expect));
  const result = await load(path.join(root, 'objects', sha256), image.slice(image.lastIndexOf('@') + 1));
  if (!/^[a-f0-9]{64}$/.test(result.fingerprint)) throw new Error(`The image loader gave no image for ${image}`);
  return result.fingerprint;
}
