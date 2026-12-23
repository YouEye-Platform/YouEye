/**
 * App images that come as release files (`image_file:` beside a digest-pinned `image:`; YouEye 0.8.0): YouEye's own
 * apps ship their OCI image as an archive among their release files, checked by SHA-256, and no registry is read.
 *
 * Staging one: when Incus already has the image (an earlier load of the same digest, or the image a container runs),
 * it is used as it is. Otherwise the archive is downloaded by the release-download rules into a folder of its own on
 * the data disk (`/var/lib/youeye/cache/app-images`, which Spine's loader may read), its size and SHA-256 are checked
 * against the manifest, and Spine's image loader imports it when its manifest digest is the one `image:` names. The
 * downloaded file is removed afterwards, whatever happened. An image loaded this way is found again by its digest
 * (`findLocalImage`), and the box's image pruning removes it once no container, snapshot or job needs it.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContainerSpec, NativePackageSpec } from './types';
import type { LocalImage } from '@/lib/incus/snapshot';
import type { OCIImageConfig } from './update-oci';

/** Where image files are downloaded to before Spine loads them (below the folder Spine's loader reads). */
export const APP_IMAGE_FILE_ROOT = '/var/lib/youeye/cache/app-images';

/** What a file image needs: its reference (digest-pinned) and its file. */
export interface FileImageSpec {
  image: string;
  imageFile: NativePackageSpec;
}

/** The container's image file when the image it runs is the one the file holds (not a GPU variant of it). */
export function fileImageOf(spec: Pick<ContainerSpec, 'image' | 'imageFile'>, image: string = spec.image): FileImageSpec | null {
  if (!spec.imageFile || image !== spec.image) return null;
  return { image: spec.image, imageFile: spec.imageFile };
}

/** `sha256:<hex>`, the manifest digest a digest-pinned reference names. */
export function imageDigest(image: string): string {
  const match = /@(sha256:[a-f0-9]{64})$/.exec(image);
  if (!match) throw new Error(`The image file of ${image} needs an image pinned by its digest (@sha256:…)`);
  return match[1];
}

export class AppImageFileError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AppImageFileError';
  }
}

/** A plain sentence for each refusal of Spine's image loader. */
export function imageLoadRefusal(error: unknown, what: string): string {
  const code = (error as { code?: unknown })?.code;
  const detail = error instanceof Error ? error.message : String(error);
  switch (code) {
    case 'digest_mismatch': return `${what} holds another image than the one its manifest names (${detail})`;
    case 'invalid_archive': return `${what} is not a usable OCI image archive (${detail})`;
    case 'no_space': return `There is not enough free space to load ${what} (${detail})`;
    case 'invalid_request': return `${what} could not be handed to the image loader (${detail})`;
    default: return `${what} could not be loaded: ${detail}`;
  }
}

export interface StageFileImageDeps {
  find: (image: string) => Promise<LocalImage | null>;
  download: (url: string, path: string, maximumBytes: number) => Promise<{ bytes: number; sha256: string }>;
  load: (path: string, expect: string) => Promise<{ digest: string; fingerprint: string; reused?: boolean }>;
  root: string;
}

async function defaultDeps(): Promise<StageFileImageDeps> {
  const [{ findLocalImage }, { downloadReleaseFileTo }, { spineClient }] = await Promise.all([
    import('@/lib/incus/snapshot'), import('@/lib/releases/channel-index'), import('@/lib/spine/client'),
  ]);
  return {
    find: findLocalImage,
    download: downloadReleaseFileTo,
    load: (path, expect) => spineClient.loadImage(path, expect),
    root: APP_IMAGE_FILE_ROOT,
  };
}

/**
 * Load a file image into Incus, or find it there: the image a container is created or rebuilt from, with no registry
 * call. A failure changes nothing on the box but the downloaded file, which is removed.
 */
export async function stageFileImage(file: FileImageSpec, options: {
  /** Shown in messages: "the image of Notes". */
  what?: string;
  deps?: Partial<StageFileImageDeps>;
} = {}): Promise<LocalImage & { loaded: boolean }> {
  const deps = { ...(options.deps?.find && options.deps.download && options.deps.load && options.deps.root
    ? {} : await defaultDeps()), ...options.deps } as StageFileImageDeps;
  const what = options.what ?? `the image ${file.image}`;
  const digest = imageDigest(file.image);
  const found = await deps.find(file.image);
  if (found) return { ...found, loaded: false };
  const { url, sha256, size } = file.imageFile;
  // An app installed from a file has its image only in the image store (loaded when the file was added).
  if (url.startsWith('file:')) {
    throw new AppImageFileError(`${what} is no longer on this box; add the app's file again (Market → Install from a file)`);
  }
  if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size <= 0) {
    throw new AppImageFileError(`${what} is not pinned by size and SHA-256`);
  }
  const folder = join(deps.root, randomUUID());
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    const path = join(folder, 'image.tar');
    let written: { bytes: number; sha256: string };
    try {
      written = await deps.download(url, path, size);
    } catch (error) {
      throw new AppImageFileError(`${what} could not be downloaded from ${url}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (written.bytes !== size || written.sha256 !== sha256) {
      throw new AppImageFileError(`The file ${url} is not the one the manifest names (size or SHA-256 differs)`);
    }
    let result: { digest: string; fingerprint: string };
    try {
      result = await deps.load(path, digest);
    } catch (error) {
      throw new AppImageFileError(imageLoadRefusal(error, what), { cause: error });
    }
    if (result.digest !== digest || !/^[a-f0-9]{64}$/.test(result.fingerprint)) {
      throw new AppImageFileError(`The image loader answered for another image than ${what}`);
    }
    return { fingerprint: result.fingerprint, reference: file.image, loaded: true };
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * The configuration of an image already in Incus's store (`VOLUME`s and `Env`), from the `config.json` of its Incus
 * metadata: what `readOCIImageConfig` reads from a registry, for an image no registry has. `compressedBytes` is 0
 * (nothing is downloaded).
 */
export function imageConfigFromMetadata(configJSON: Buffer): OCIImageConfig {
  const config = JSON.parse(configJSON.toString('utf8')) as {
    process?: { env?: unknown; user?: { uid?: number; gid?: number } };
    mounts?: Array<{ destination?: unknown; type?: unknown; source?: unknown }>;
  };
  const env: Record<string, string> = {};
  for (const entry of Array.isArray(config.process?.env) ? config.process.env : []) {
    if (typeof entry !== 'string') continue;
    const at = entry.indexOf('=');
    const key = at > 0 ? entry.slice(0, at) : '';
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) env[key] = entry.slice(at + 1);
  }
  const volumes = (config.mounts ?? [])
    .filter(mount => mount.type === 'tmpfs' && mount.source === 'none' && typeof mount.destination === 'string')
    .map(mount => mount.destination as string)
    .filter(path => !/^\/(dev|proc|sys)(\/|$)/.test(path))
    .sort();
  const user = config.process?.user;
  return { ...(user?.uid ? { user: `${user.uid}:${user.gid ?? 0}` } : {}), volumes, env, compressedBytes: 0 };
}

/** `imageConfigFromMetadata` of the local image `fingerprint`. */
export async function localImageConfig(fingerprint: string,
  readMetadata?: (fingerprint: string) => Promise<Buffer>): Promise<OCIImageConfig> {
  const read = readMetadata ?? (await import('@/lib/incus/server')).incusImageMetadataFile;
  const { tarFile } = await import('@/lib/incus/oci-image-volumes');
  const file = tarFile(await read(fingerprint), 'config.json');
  if (!file) throw new Error(`The image ${fingerprint.slice(0, 12)} has no OCI configuration`);
  return imageConfigFromMetadata(file);
}

/**
 * An update's frozen image for a file image: the manifest pins it already (`image:`'s digest, the file's SHA-256), so
 * no registry is asked what the reference names. The same shape as `freezeUpdateOCIImage` gives.
 */
export function frozenFileImage(file: FileImageSpec): { image: string; sha256: string } {
  return { image: file.image, sha256: imageDigest(file.image).slice('sha256:'.length) };
}
