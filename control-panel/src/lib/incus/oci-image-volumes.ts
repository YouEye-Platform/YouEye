/**
 * What an OCI image's configuration means for the container Incus runs it in, beyond its files.
 *
 * An image `VOLUME` that holds a mount of the container's own (PostgreSQL 18 images declare `/var/lib/postgresql`;
 * the database volume is mounted at `/var/lib/postgresql/data`).
 *
 * Incus turns each `VOLUME` of an OCI image into a tmpfs, mounted after the container's devices and left out only
 * when a device has that exact path. One above a device's path covers it: the container's start fails on a shifted
 * volume, or the program writes into the tmpfs and loses it at the next stop. Docker mounts the outer one first. So
 * does Incus with a disk device of its own at the `VOLUME`'s path: an empty tmpfs (`source: tmpfs:`), which Incus
 * mounts before the deeper devices and in place of its own. Nothing is kept there, as with Incus's own tmpfs.
 */
import { gunzipSync } from 'node:zlib';
import { readOCIImageConfig, type OCIImageConfig } from '@/lib/market/update-oci';

export const IMAGE_VOLUME_DEVICE_PREFIX = 'image-volume-';
const TMPFS = 'tmpfs:';

type Device = Record<string, string>;

function clean(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

/** A device this module made: its name and its empty tmpfs. */
export function isImageVolumeDevice(name: string, device: Device | undefined): boolean {
  return name.startsWith(IMAGE_VOLUME_DEVICE_PREFIX) && device?.type === 'disk' && device.source === TMPFS && !device.pool;
}

/** Device paths below `/` that sit deeper than one folder: only these can be covered by an image `VOLUME`. */
export function nestedMountPaths(paths: string[]): string[] {
  return [...new Set(paths.map(clean))].filter(path => path.startsWith('/') && path.split('/').length > 2);
}

/** One empty tmpfs device for each image `VOLUME` above one of `mountPaths` and not itself one of them. */
export function imageVolumeDevices(volumes: string[], mountPaths: string[]): Record<string, Device> {
  const mounts = [...new Set(mountPaths.map(clean))];
  const devices: Record<string, Device> = {};
  for (const volume of [...new Set(volumes.map(clean))].sort()) {
    if (!volume.startsWith('/') || volume === '/' || volume.split('/').includes('..') || mounts.includes(volume)) continue;
    if (!mounts.some(path => path.startsWith(`${volume}/`))) continue;
    const name = `${IMAGE_VOLUME_DEVICE_PREFIX}${volume.slice(1).replace(/[^A-Za-z0-9.-]+/g, '-')}`.slice(0, 63);
    devices[name] = { type: 'disk', source: TMPFS, path: volume };
  }
  return devices;
}

const cache = new Map<string, Promise<OCIImageConfig>>();

/** An image's configuration (`readOCIImageConfig`), read once per digest; a failed read is not kept. */
export function imageConfigFor(image: string, read: (image: string) => Promise<OCIImageConfig> = readOCIImageConfig): Promise<OCIImageConfig> {
  const kept = cache.get(image);
  if (kept) return kept;
  const config = read(image);
  if (image.includes('@sha256:')) {
    cache.set(image, config);
    config.catch(() => cache.delete(image));
  }
  return config;
}

/**
 * The tmpfs devices a container of `image` needs over its `mountPaths`. The image's configuration is read from its
 * registry only when a mount sits deeper than one folder (no `VOLUME` can cover `/data`).
 */
export async function imageVolumeDevicesFor(image: string, mountPaths: string[],
  read?: (image: string) => Promise<string[]>): Promise<Record<string, Device>> {
  const nested = nestedMountPaths(mountPaths);
  if (!nested.length) return {};
  const volumes = read ? await read(image) : (await imageConfigFor(image)).volumes;
  return imageVolumeDevices(volumes, nested);
}

/** One file of a tar archive (plain or gzip), by its name without a leading `./`; null when it is not there. */
export function tarFile(archive: Buffer, wanted: string): Buffer | null {
  const tar = archive[0] === 0x1f && archive[1] === 0x8b ? gunzipSync(archive) : archive;
  let longName: string | null = null;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    const field = (start: number, length: number) => header.subarray(start, start + length).toString('utf8').replace(/\0[\s\S]*$/, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('The image metadata is not a readable archive');
    const type = field(156, 1);
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = data.toString('utf8').replace(/\0[\s\S]*$/, ''); continue; }
    if (type === 'x' || type === 'g') continue;
    const prefix = field(257, 6).startsWith('ustar') ? field(345, 155) : '';
    const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = null;
    if ((type === '0' || type === '') && name.replace(/^\.\//, '') === wanted) return Buffer.from(data);
  }
  return null;
}

/**
 * The `VOLUME`s of an OCI image already on the box, from the `config.json` umoci wrote into its Incus metadata: each
 * one is a tmpfs mount with no source there, which Incus mounts when the container starts. An image without that file
 * (not an OCI image) has none.
 */
export function volumesFromImageMetadata(metadata: Buffer): string[] {
  const file = tarFile(metadata, 'config.json');
  if (!file) return [];
  const config = JSON.parse(file.toString('utf8')) as { mounts?: Array<{ destination?: unknown; type?: unknown; source?: unknown }> };
  return (config.mounts ?? [])
    .filter(mount => mount.type === 'tmpfs' && mount.source === 'none' && typeof mount.destination === 'string')
    .map(mount => mount.destination as string)
    .filter(path => !/^\/(dev|proc|sys)(\/|$)/.test(path));
}

/** Stop signals an image may name that end a program cleanly. Anything else (a number we don't know) is TERM. */
const STOP_SIGNALS: Record<string, string> = {
  TERM: 'TERM', INT: 'INT', QUIT: 'QUIT', HUP: 'HUP', USR1: 'USR1', USR2: 'USR2', WINCH: 'WINCH', PWR: 'PWR',
  '15': 'TERM', '2': 'INT', '3': 'QUIT', '1': 'HUP', '10': 'USR1', '12': 'USR2', '28': 'WINCH', '30': 'PWR',
};

/** An image's `STOPSIGNAL` as `kill -s` takes it (`SIGINT` → `INT`); TERM when it names none or one we don't know. */
export function normalStopSignal(value: unknown): string {
  if (typeof value !== 'string') return 'TERM';
  return STOP_SIGNALS[value.trim().toUpperCase().replace(/^SIG/, '')] ?? 'TERM';
}

/**
 * How an OCI image already on the box stops, from the `config.json` umoci wrote into its Incus metadata: its
 * `STOPSIGNAL` (the `org.opencontainers.image.stopSignal` annotation; TERM without one, as Docker) and its entry point.
 */
export function stopFactsFromImageMetadata(metadata: Buffer): { stopSignal: string; entrypoint: string | null } {
  const file = tarFile(metadata, 'config.json');
  if (!file) return { stopSignal: 'TERM', entrypoint: null };
  const config = JSON.parse(file.toString('utf8')) as { annotations?: Record<string, unknown>; process?: { args?: unknown[] } };
  const first = config.process?.args?.[0];
  return {
    stopSignal: normalStopSignal(config.annotations?.['org.opencontainers.image.stopSignal']),
    entrypoint: typeof first === 'string' ? first : null,
  };
}

/** The `VOLUME`s of the local image `fingerprint` (an app backup's runtime image, imported again on restore). */
export async function localImageVolumes(fingerprint: string,
  readMetadata?: (fingerprint: string) => Promise<Buffer>): Promise<string[]> {
  const read = readMetadata ?? (await import('@/lib/incus/server')).incusImageMetadataFile;
  return volumesFromImageMetadata(await read(fingerprint));
}

/** Variables YouEye sets for the trust bundle (`/etc/youeye/trust/…`); an image's own value never replaces them. */
const TRUST_VARIABLES = ['SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS'];

/**
 * A container's environment after a rebuild on a new image. Incus copies an OCI image's `Env` into the instance's
 * environment when it creates it, and a rebuild keeps it: the old image's `PATH` (PostgreSQL 14's bin directory)
 * and versions (`PG_MAJOR=14`) would stay. Each variable the new image declares takes its value, except one the
 * app's manifest declares (`declared`) or YouEye's trust bundle; a variable only the old image had stays.
 */
export function withImageEnvironment(environment: Record<string, string>, imageEnv: Record<string, string>,
  declared: Iterable<string>): Record<string, string> {
  const own = new Set(declared);
  const next = { ...environment };
  for (const [key, value] of Object.entries(imageEnv)) {
    if (own.has(key)) continue;
    if (TRUST_VARIABLES.includes(key) && next[key]?.startsWith('/etc/youeye/trust/')) continue;
    next[key] = value;
  }
  return next;
}

/**
 * A container's devices with the image-volume devices `wanted` in place of the ones it had (the paths of its other
 * disks decide them). Pure: the caller writes the result while the container is stopped.
 */
export function withImageVolumeDevices(devices: Record<string, Device>, wanted: Record<string, Device>): Record<string, Device> {
  const next: Record<string, Device> = {};
  for (const [name, device] of Object.entries(devices)) {
    if (isImageVolumeDevice(name, device)) continue;
    if (name.startsWith(IMAGE_VOLUME_DEVICE_PREFIX)) {
      throw new Error(`The container has a device named ${name} that YouEye did not make`);
    }
    next[name] = device;
  }
  return { ...next, ...wanted };
}

/** The paths of a container's disk devices other than its root and the image-volume devices. */
export function diskMountPaths(devices: Record<string, Device>): string[] {
  return Object.entries(devices)
    .filter(([name, d]) => d.type === 'disk' && d.path && clean(d.path) !== '/' && !isImageVolumeDevice(name, d))
    .map(([, d]) => d.path);
}

type InstanceBody = { devices: Record<string, Device>; expanded_devices?: Record<string, Device> };
type ImageVolumeDeps = {
  get: (name: string) => Promise<InstanceBody>;
  put: (name: string, body: InstanceBody) => Promise<void>;
  read?: (image: string) => Promise<string[]>;
};

async function serverDeps(): Promise<ImageVolumeDeps> {
  const { incusRequest } = await import('@/lib/incus/server');
  const { waitForIncusOperation } = await import('@/lib/incus/operations');
  const url = (name: string) => `/1.0/instances/${encodeURIComponent(name)}`;
  return {
    get: async name => {
      const current = await incusRequest<InstanceBody>('GET', url(name));
      if (current.type === 'error' || !current.metadata) throw new Error(`${name} could not be read: ${current.error || 'Incus refused'}`);
      return current.metadata;
    },
    put: async (name, body) => {
      const result = await incusRequest('PUT', url(name), body);
      if (result.type === 'error') throw new Error(`The image volumes of ${name} could not be set: ${result.error || 'Incus refused'}`);
      if (result.type === 'async' && result.operation) await waitForIncusOperation(result.operation, 300);
    },
  };
}

/**
 * After a rebuild on `image` (the container stopped): its image-volume devices made again for the new image, written
 * only when they change. Returns the devices it set. `deps.read` reads the image's `VOLUME`s another way than from
 * its registry (`localImageVolumes`, with the fingerprint as `image`, for an image loaded from a file).
 */
export async function applyImageVolumeDevices(name: string, image: string,
  deps?: Partial<ImageVolumeDeps>): Promise<Record<string, Device>> {
  const call: ImageVolumeDeps = deps?.get && deps.put ? deps as ImageVolumeDeps : { ...await serverDeps(), ...deps };
  const instance = await call.get(name);
  const wanted = await imageVolumeDevicesFor(image, diskMountPaths(instance.expanded_devices ?? instance.devices), call.read);
  const devices = withImageVolumeDevices(instance.devices, wanted);
  const same = (a: Record<string, Device>, b: Record<string, Device>) =>
    JSON.stringify(Object.keys(a).sort().map(k => [k, a[k]])) === JSON.stringify(Object.keys(b).sort().map(k => [k, b[k]]));
  if (!same(devices, instance.devices)) {
    const body: InstanceBody = { ...instance, devices };
    delete body.expanded_devices;
    await call.put(name, body);
  }
  return wanted;
}
