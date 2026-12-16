/**
 * YouEye AI (Pointer) in its own OCI container (0.8.0 on).
 *
 * The image is the `image.tar` of Pointer's product release (with `image.json`, which names its manifest digest),
 * checked by the release's signed asset list and loaded by Spine's image loader; no registry is read. The image has no
 * shell: what YouEye ran inside the container before (folders, the UI archive copy, the migration) is the image's own
 * start (`bun --env-file=/etc/youeye-pointer/pointer.env start.js`), and YouEye writes only files on the host:
 *
 * - `/var/lib/youeye/pointer/etc` (read-only at /etc/youeye-pointer): `pointer.env` (the managed configuration,
 *   POINTER_MIGRATE_ON_START=pointer among it) and `ca-bundle.crt` (the system roots and Caddy's root, named by
 *   NODE_EXTRA_CA_CERTS in the container's own environment: Bun reads that variable only from there);
 * - `/var/lib/youeye/pointer/runtime` at /var/lib/pointer: the engine's state and the kept UI archives.
 *
 * The container holds no state, so an update is a new container from the new image: the old one is stopped, held
 * (its NIC and autostart taken off, so its DHCP lease is released) and renamed `youeye-pointer-previous`; the new one is created, configured
 * and checked; on success the previous is deleted, on failure the new one is deleted and the previous comes back
 * (`replacePointerRuntime`). An update cut half-way (a restart, a power cut) is settled by `recoverPointerRuntime`.
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OCIManifest } from '../infrastructure/types';
import type { InstalledProductReceipt, VerifiedProductRelease } from '../releases/product-release';
import { productReceipt } from '../releases/product-release';
import { POINTER_STORAGE } from './storage';

export const POINTER_CONTAINER = 'youeye-pointer';
export const POINTER_PREVIOUS = `${POINTER_CONTAINER}-previous`;
/** The host folder of Pointer's configuration, read-only in the container at POINTER_ETC_MOUNT. */
export const POINTER_ETC = '/var/lib/youeye/pointer/etc';
export const POINTER_ETC_MOUNT = '/etc/youeye-pointer';
export const POINTER_ENV_FILE = 'pointer.env';
export const POINTER_TRUST_FILE = 'ca-bundle.crt';
/** The release files the image comes in. */
export const POINTER_IMAGE_ASSET = 'image.tar';
export const POINTER_IMAGE_JSON_ASSET = 'image.json';
/** Where Pointer's image is, in its release's folder (Tools/release/app-release). */
export const POINTER_APP_DIR = '/opt/pointer';

/**
 * The held old container keeps what holding took off here, so a rollback can give it back: its eth0 (JSON; the device
 * is masked meanwhile) and its autostart. HELD_IPV4 is where a container held by an earlier Control Panel kept only
 * its address; it is still given back.
 */
const HELD_NIC = 'user.youeye.held-eth0';
const HELD_IPV4 = 'user.youeye.held-ipv4';
const HELD_AUTOSTART = 'user.youeye.held-autostart';

/** A Pointer image staged in Incus for one verified release. */
export interface StagedPointerImage {
  containerName: typeof POINTER_CONTAINER;
  /** `youeye-pointer@sha256:…`, the reference the image is known by. */
  reference: string;
  digest: string;
  fingerprint: string;
  /** SHA-256 and size of the release's image.tar. */
  imageSHA256: string;
  imageBytes: number;
  tag: string;
  version: string;
  sourceRepo: string;
  releaseSHA256: string;
  productRelease: InstalledProductReceipt;
}

/** The image files of a Pointer release; a release without them (a Pointer before 0.8.0's start) is refused. */
export function pointerImageAssets(selected: VerifiedProductRelease) {
  const image = selected.build.assets.find((asset) => asset.name === POINTER_IMAGE_ASSET);
  const json = selected.build.assets.find((asset) => asset.name === POINTER_IMAGE_JSON_ASSET);
  if (selected.release.product !== 'pointer' || !image || !json) {
    throw new Error(`YouEye AI ${selected.release.version} has no container image; this YouEye needs a newer YouEye AI release`);
  }
  return { image, json };
}

/** The manifest digest image.json names, when it describes exactly the release's image.tar. */
export function pointerImageDigest(imageJSON: Buffer, image: { sha256: string; size_bytes: number }): string {
  let parsed: { schema?: unknown; file?: unknown; digest?: unknown; sha256?: unknown; size?: unknown };
  try { parsed = JSON.parse(imageJSON.toString('utf8')); } catch { throw new Error('YouEye AI image.json is not JSON'); }
  if (parsed.schema !== 'youeye.app-image.v1' || parsed.file !== POINTER_IMAGE_ASSET
    || typeof parsed.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(parsed.digest)) {
    throw new Error('YouEye AI image.json does not name an image');
  }
  if (parsed.sha256 !== image.sha256 || parsed.size !== image.size_bytes) {
    throw new Error('YouEye AI image.json describes another image.tar than its release');
  }
  return parsed.digest;
}

export interface StagePointerImageDeps {
  downloadJSON(selected: VerifiedProductRelease, name: string): Promise<Buffer>;
  downloadTo(selected: VerifiedProductRelease, name: string, path: string, maximumBytes: number): Promise<number>;
  stage: typeof import('../market/app-image-file').stageFileImage;
  receipt(selected: VerifiedProductRelease): InstalledProductReceipt;
}

async function defaultStageDeps(): Promise<StagePointerImageDeps> {
  const [{ downloadProductAsset, downloadProductAssetTo }, { stageFileImage }] = await Promise.all([
    import('../releases/channel-index'), import('../market/app-image-file'),
  ]);
  return { downloadJSON: (selected, name) => downloadProductAsset(selected, name), downloadTo: downloadProductAssetTo, stage: stageFileImage, receipt: productReceipt };
}

/**
 * Load the image of a verified Pointer release into Incus (or find it there already): image.json and image.tar are
 * checked against the release's signed asset list, and the loader takes the archive only when its manifest digest is
 * the one image.json names. Nothing on the box but Incus's image store changes.
 */
export async function stagePointerImage(selected: VerifiedProductRelease, deps?: Partial<StagePointerImageDeps>): Promise<StagedPointerImage> {
  const use = { ...(deps?.downloadJSON && deps.downloadTo && deps.stage && deps.receipt ? {} : await defaultStageDeps()), ...deps } as StagePointerImageDeps;
  const { image, json } = pointerImageAssets(selected);
  const digest = pointerImageDigest(await use.downloadJSON(selected, json.name), image);
  const reference = `${POINTER_CONTAINER}@${digest}`;
  const what = `the image of YouEye AI ${selected.release.version}`;
  const staged = await use.stage({ image: reference, imageFile: { url: `${what} (${POINTER_IMAGE_ASSET})`, sha256: image.sha256, size: image.size_bytes } }, {
    what,
    deps: {
      download: async (_url, path, maximumBytes) => ({ bytes: await use.downloadTo(selected, POINTER_IMAGE_ASSET, path, maximumBytes), sha256: image.sha256 }),
    },
  });
  return {
    containerName: POINTER_CONTAINER, reference, digest, fingerprint: staged.fingerprint,
    imageSHA256: image.sha256, imageBytes: image.size_bytes, tag: selected.release.tag, version: selected.release.version,
    sourceRepo: selected.repository, releaseSHA256: selected.manifestSHA256, productRelease: use.receipt(selected),
  };
}

/**
 * The container of a staged image. It is created stopped and without autostart: it starts once configured
 * (`configurePointerService`), never on a box that has no platform domain yet.
 */
export function pointerManifest(image: Pick<StagedPointerImage, 'reference' | 'fingerprint'>): OCIManifest {
  return {
    name: 'pointer',
    displayName: 'YouEye AI',
    image: image.reference,
    imageFingerprint: image.fingerprint,
    containerName: POINTER_CONTAINER,
    ports: [],
    environment: { NODE_EXTRA_CA_CERTS: `${POINTER_ETC_MOUNT}/${POINTER_TRUST_FILE}` },
    volumes: [
      { kind: 'bind', host: POINTER_STORAGE, container: '/var/lib/pointer' },
      { kind: 'bind', host: POINTER_ETC, container: POINTER_ETC_MOUNT, readOnly: true },
    ],
    autostart: false,
    // Incus restarts it after a crash; its stop drains usage writes on SIGTERM.
    autorestart: true,
  };
}

/** Values Bun's env file reads as they are: `$` is escaped (Bun expands it even in quotes); quotes, backslashes and line breaks are refused. */
export function pointerEnvironmentFile(values: Record<string, string>): string {
  return Object.entries(values).map(([key, value]) => {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`Invalid YouEye AI setting name ${key}`);
    if (/["\\\r\n\0]/.test(value)) throw new Error(`The YouEye AI setting ${key} has a character its file can't hold`);
    return `${key}="${value.replace(/\$/g, '\\$')}"\n`;
  }).join('');
}

export interface PointerSettings {
  databaseUrl: string;
  jwtSecret: string;
  encryptionSecret: string;
  issuer: string;
  jwksUrl: string;
  audience: string;
  subject: string;
  /** From the release's release-manifest.json: the build the readiness check reports. */
  build: Record<string, unknown>;
}

/** The managed configuration of YouEye AI, in its file's order. */
export function pointerEnvironment(settings: PointerSettings): Record<string, string> {
  const buildFields: Record<string, unknown> = {
    POINTER_COMPONENT_VERSION: settings.build.version,
    POINTER_BUILD_REPOSITORY: settings.build.repository,
    POINTER_BUILD_BRANCH: settings.build.branch,
    POINTER_BUILD_COMMIT: settings.build.commit,
  };
  const build = Object.fromEntries(Object.entries(buildFields).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && /^[A-Za-z0-9:/._-]+$/.test(entry[1]),
  ));
  return {
    DATABASE_URL: settings.databaseUrl,
    JWT_SECRET: settings.jwtSecret,
    ENCRYPTION_SECRET: settings.encryptionSecret,
    POINTER_DEPLOYMENT_MODE: 'managed',
    POINTER_BACKGROUND_JOBS_ENABLED: 'true',
    MANAGEMENT_BIND: '0.0.0.0',
    MANAGEMENT_PORT: '4001',
    INFERENCE_BIND: '0.0.0.0',
    INFERENCE_PORT: '4002',
    PLATFORM_ISSUER: settings.issuer,
    PLATFORM_AUDIENCE: settings.audience,
    PLATFORM_SUBJECT: settings.subject,
    PLATFORM_INTEGRATION_ID: 'youeye-native',
    PLATFORM_JWKS_URL: settings.jwksUrl,
    PLATFORM_SIGNING_ALGORITHMS: 'RS256',
    MANAGED_SERVICE_PRINCIPAL_NAME: 'YouEye managed applications',
    POINTER_PROVIDERS_DIR: `${POINTER_APP_DIR}/providers.d`,
    POINTER_MIGRATIONS_DIR: `${POINTER_APP_DIR}/drizzle`,
    POINTER_ENGINE_STATE_DIR: '/var/lib/pointer/engine',
    POINTER_UI_DIR: `${POINTER_APP_DIR}/ui`,
    POINTER_UI_ARCHIVE_DIRS: '/var/lib/pointer/ui',
    POINTER_MIGRATE_ON_START: 'pointer',
    ...build,
  };
}

/** Write one file of Pointer's folder whole: a new file renamed over the old one. */
export async function writePointerFile(name: string, text: string, mode: number, root = POINTER_ETC): Promise<boolean> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const path = join(root, name);
  const current = await readFile(path, 'utf8').catch(() => null);
  if (current === text) {
    await chmod(path, mode);
    return false;
  }
  const staged = `${path}.${process.pid}.${Date.now()}`;
  await writeFile(staged, text, { mode, flag: 'wx' });
  await chmod(staged, mode);
  await rename(staged, path);
  return true;
}

// ─── The container ────────────────────────────────────────────────────────────

type Instance = { config: Record<string, string>; devices: Record<string, Record<string, string>>; [key: string]: unknown };

export interface PointerIncus {
  read(name: string): Promise<Instance | null>;
  put(name: string, instance: Instance): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(name: string): Promise<void>;
  stop(name: string): Promise<void>;
  start(name: string): Promise<void>;
  state(name: string): Promise<string>;
}

async function defaultIncus(): Promise<PointerIncus> {
  const [{ incusRequest }, { removePlatformInstance, startOCIContainer }, { containerState, stopContainerOrForce }, { waitForIncusOperation }] = await Promise.all([
    import('../incus/server'), import('../infrastructure/oci-deployer'), import('../incus/snapshot'), import('../incus/operations'),
  ]);
  const settle = async (result: { type?: string; error?: string; operation?: string }, what: string) => {
    if (result.type === 'error' || result.error) throw new Error(`${what}: ${result.error || 'Incus refused'}`);
    await waitForIncusOperation(result, 120, what);
  };
  return {
    read: async (name) => {
      const result = await incusRequest<Instance>('GET', `/1.0/instances/${name}`);
      if (result.error_code === 404 || result.status_code === 404) return null;
      if (result.type === 'error' || !result.metadata) throw new Error(`${name} could not be read: ${result.error || 'Incus refused'}`);
      return result.metadata;
    },
    put: async (name, instance) => {
      const { config, devices, profiles, description, ephemeral, architecture, stateful } = instance as Instance & Record<string, unknown>;
      await settle(await incusRequest('PUT', `/1.0/instances/${name}`, { config, devices, profiles, description, ephemeral, architecture, stateful }), `${name} could not be changed`);
    },
    rename: async (from, to) => settle(await incusRequest('POST', `/1.0/instances/${from}`, { name: to }), `${from} could not be renamed to ${to}`),
    remove: (name) => removePlatformInstance(name),
    stop: (name) => stopContainerOrForce(name, { timeoutSec: 60 }),
    start: (name) => startOCIContainer(name, 90, 'pointer'),
    state: containerState,
  };
}

/**
 * Take the stopped old container's network and autostart off, kept in its config for `releaseHeld`. Its eth0 is masked
 * (type none, so the default profile's NIC does not take its place): Incus then removes the NIC and releases its DHCP
 * lease. With the address alone taken off, the lease stays with the old MAC and the bridge's DHCP gives the new
 * container a dynamic address instead of its static one.
 */
async function hold(incus: PointerIncus, name: string): Promise<void> {
  const instance = await incus.read(name);
  if (!instance) throw new Error(`${name} is gone`);
  let changed = false;
  const eth0 = instance.devices.eth0;
  if (!(HELD_NIC in instance.config) && eth0 && eth0.type !== 'none') {
    instance.config[HELD_NIC] = JSON.stringify(eth0);
    instance.devices.eth0 = { type: 'none' };
    changed = true;
  }
  if (!(HELD_AUTOSTART in instance.config)) {
    instance.config[HELD_AUTOSTART] = instance.config['boot.autostart'] ?? '';
    instance.config['boot.autostart'] = 'false';
    changed = true;
  }
  if (changed) await incus.put(name, instance);
}

/** Give a held container back what `hold` took. */
async function releaseHeld(incus: PointerIncus, name: string): Promise<void> {
  const instance = await incus.read(name);
  if (!instance) throw new Error(`${name} is gone`);
  let changed = false;
  if (HELD_NIC in instance.config) {
    let eth0: unknown;
    try { eth0 = JSON.parse(instance.config[HELD_NIC]); } catch { eth0 = null; }
    if (!eth0 || typeof eth0 !== 'object' || Array.isArray(eth0)) throw new Error(`${name}: the kept eth0 is unreadable`);
    instance.devices.eth0 = eth0 as Record<string, string>;
    delete instance.config[HELD_NIC];
    changed = true;
  }
  if (HELD_IPV4 in instance.config) {
    const eth0 = instance.devices.eth0 ?? (instance.devices.eth0 = { type: 'nic', network: 'incusbr0', name: 'eth0' });
    eth0['ipv4.address'] = instance.config[HELD_IPV4];
    delete instance.config[HELD_IPV4];
    changed = true;
  }
  if (HELD_AUTOSTART in instance.config) {
    const autostart = instance.config[HELD_AUTOSTART];
    if (autostart) instance.config['boot.autostart'] = autostart; else delete instance.config['boot.autostart'];
    delete instance.config[HELD_AUTOSTART];
    changed = true;
  }
  if (changed) await incus.put(name, instance);
}

/** Put the previous container back in place of a replacement that failed (or was cut): it runs again when it ran before. */
async function restorePrevious(incus: PointerIncus): Promise<void> {
  if (await incus.read(POINTER_CONTAINER)) await incus.remove(POINTER_CONTAINER);
  await incus.rename(POINTER_PREVIOUS, POINTER_CONTAINER);
  await releaseHeld(incus, POINTER_CONTAINER);
  const restored = await incus.read(POINTER_CONTAINER);
  if (restored?.config['boot.autostart'] === 'true') await incus.start(POINTER_CONTAINER);
}

/**
 * Why a replacement failed, for a caller that acts on it (the automatic updates at night, auto-update/system-parts.ts):
 * `pointer-update-refused`, refused before the old container was touched; `pointer-not-put-back`, the new one failed
 * and the old one could not be put back (YouEye AI may not run until someone looks).
 */
export type PointerReplacementCode = 'pointer-update-refused' | 'pointer-not-put-back';

export class PointerReplacementError extends Error {
  constructor(message: string, readonly code: PointerReplacementCode, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PointerReplacementError';
  }
}

/**
 * Replace the running Pointer container with one from `create` (which makes `youeye-pointer` from the new image),
 * then run `accept` (configure, check, record). The old container waits stopped as `youeye-pointer-previous` until
 * `accept` has finished, and comes back when anything fails; the failure is thrown.
 */
export async function replacePointerRuntime(create: () => Promise<void>, accept: () => Promise<void>, deps?: { incus?: PointerIncus }): Promise<void> {
  const incus = deps?.incus ?? await defaultIncus();
  if (await incus.read(POINTER_PREVIOUS)) {
    throw new PointerReplacementError('An earlier YouEye AI update is not settled yet (youeye-pointer-previous exists)', 'pointer-update-refused');
  }
  if (!await incus.read(POINTER_CONTAINER)) throw new PointerReplacementError('YouEye AI has no container to update', 'pointer-update-refused');
  await incus.stop(POINTER_CONTAINER);
  await hold(incus, POINTER_CONTAINER);
  await incus.rename(POINTER_CONTAINER, POINTER_PREVIOUS);
  try {
    await create();
    await accept();
  } catch (error) {
    try {
      await restorePrevious(incus);
    } catch (restoreError) {
      console.error('[pointer] the previous YouEye AI could not be put back:', restoreError);
      throw new PointerReplacementError(`${error instanceof Error ? error.message : String(error)}; the previous YouEye AI could not be put back: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`, 'pointer-not-put-back', { cause: error });
    }
    throw error;
  }
  await incus.remove(POINTER_PREVIOUS).catch((error) => {
    console.warn('[pointer] the previous YouEye AI container stays until the next update:', error);
  });
}

/** What settling a cut replacement did. */
export type PointerSettlement = 'none' | 'kept-new' | 'restored-previous' | 'released-held';

/**
 * Settle a replacement that was cut (the Control Panel restarted during an update): when `youeye-pointer-previous`
 * exists, the new container is kept only when the installed record names it (the update was accepted); otherwise the
 * previous comes back. Without a previous, a `youeye-pointer` that still carries what `hold` took (the update was cut
 * after holding it and before the rename, or a putting back was cut after its rename) gets it back and runs again
 * when it ran before. Returns what it did.
 */
export async function recoverPointerRuntime(acceptedRuntime: () => Promise<string | null>, deps?: { incus?: PointerIncus }): Promise<PointerSettlement> {
  const incus = deps?.incus ?? await defaultIncus();
  if (!await incus.read(POINTER_PREVIOUS)) {
    const current = await incus.read(POINTER_CONTAINER);
    if (!current || !(HELD_NIC in current.config || HELD_IPV4 in current.config || HELD_AUTOSTART in current.config)) return 'none';
    await releaseHeld(incus, POINTER_CONTAINER);
    const released = await incus.read(POINTER_CONTAINER);
    if (released?.config['boot.autostart'] === 'true' && await incus.state(POINTER_CONTAINER) !== 'Running') await incus.start(POINTER_CONTAINER);
    return 'released-held';
  }
  const current = await incus.read(POINTER_CONTAINER);
  const accepted = await acceptedRuntime();
  if (current && accepted && current.config['volatile.uuid'] === accepted) {
    await incus.remove(POINTER_PREVIOUS);
    return 'kept-new';
  }
  await restorePrevious(incus);
  return 'restored-previous';
}

/** Turn autostart on or off and read it back. */
export async function setPointerAutostart(on: boolean, deps?: { incus?: PointerIncus }): Promise<void> {
  const incus = deps?.incus ?? await defaultIncus();
  const instance = await incus.read(POINTER_CONTAINER);
  if (!instance) throw new Error('YouEye AI has no container');
  const wanted = on ? 'true' : 'false';
  if (instance.config['boot.autostart'] === wanted) return;
  instance.config['boot.autostart'] = wanted;
  await incus.put(POINTER_CONTAINER, instance);
  if ((await incus.read(POINTER_CONTAINER))?.config['boot.autostart'] !== wanted) throw new Error('YouEye AI autostart did not read back');
}

export { defaultIncus as pointerIncus };

/**
 * Create the container of a staged image, stopped (`pointerManifest`), with its host folders in place and the
 * platform's resource policy. An existing
 * `youeye-pointer` is replaced only when `replaceExisting` (an unproven runtime of an interrupted first install).
 */
export async function deployPointerContainer(staged: Pick<StagedPointerImage, 'reference' | 'fingerprint'>, replaceExisting: boolean): Promise<void> {
  const [{ containerExists, deployOCIContainer }, { preparePointerStorage }] = await Promise.all([
    import('../infrastructure/oci-deployer'), import('./storage'),
  ]);
  if (!replaceExisting && await containerExists(POINTER_CONTAINER)) throw new Error('Pointer runtime appeared during installation');
  await preparePointerStorage();
  await mkdir(POINTER_ETC, { recursive: true, mode: 0o700 });
  await chmod(POINTER_ETC, 0o700);
  await deployOCIContainer(pointerManifest(staged), '', undefined, { start: false });
  // Every new container (install, update, an unproven runtime made again) gets the platform's CPU priority.
  const { applyResourcePolicy } = await import('../infrastructure/resource-policy');
  await applyResourcePolicy(POINTER_CONTAINER, 'critical');
}

/** The runtime the Pointer record accepts (installed, or built at first boot); null without one. */
export async function recordedPointerRuntime(): Promise<string | null> {
  const { readPointerReleaseState } = await import('./release-metadata');
  const state = await readPointerReleaseState();
  return state.installed?.runtimeUUID ?? state.built?.runtimeUUID ?? null;
}

/**
 * `recoverPointerRuntime` under YouEye AI's lifecycle lock, so it never runs during an update (which holds it).
 * Returns what it did.
 */
export async function settlePointerReplacement(): Promise<PointerSettlement> {
  const { withAppLifecycle } = await import('../market/update-admission');
  const settled = await withAppLifecycle('pointer', () => recoverPointerRuntime(recordedPointerRuntime));
  if (settled !== 'none') console.log(`[pointer] an unfinished YouEye AI update was settled: ${settled}`);
  return settled;
}

/** How often the settle looks again once it succeeded: a leftover can also come from a removal that failed. */
export const POINTER_SETTLE_POLL_MS = 15 * 60_000;
const POINTER_SETTLE_RETRY_MS = 30_000;
const POINTER_SETTLE_RETRY_MAX_MS = 30 * 60_000;

/** Wait before the next settle after `failures` failed ones in a row: 30 s, doubling, at most 30 minutes. */
export function pointerSettleRetryDelay(failures: number): number {
  return Math.min(POINTER_SETTLE_RETRY_MS * 2 ** Math.max(0, failures - 1), POINTER_SETTLE_RETRY_MAX_MS);
}

type PointerSettleLoop = { failures: number; timer: ReturnType<typeof setTimeout> | null };
const SETTLE_LOOP = Symbol.for('youeye.pointer-settle-loop');
const settleHolder = globalThis as typeof globalThis & { [SETTLE_LOOP]?: PointerSettleLoop };
const settleLoop = settleHolder[SETTLE_LOOP] ??= { failures: 0, timer: null };

/**
 * One pass: settle, and say when to look again. A leftover `youeye-pointer-previous` refuses the next YouEye AI update
 * and, running, a System update; one that cannot be settled now (YouEye AI or a System update holds the lifecycle,
 * Incus does not answer) is tried again soon.
 */
export async function settlePointerPass(settle: () => Promise<PointerSettlement> = settlePointerReplacement): Promise<number> {
  try {
    await settle();
    settleLoop.failures = 0;
    return POINTER_SETTLE_POLL_MS;
  } catch (error) {
    settleLoop.failures += 1;
    const delay = pointerSettleRetryDelay(settleLoop.failures);
    console.warn(`[pointer] an unfinished YouEye AI update could not be settled; trying again in ${Math.round(delay / 1000)} s:`, error);
    return delay;
  }
}

/** Settle at start and keep settling: called once, by instrumentation.ts, before anything it may fail on. */
export function startPointerSettle(settle?: () => Promise<PointerSettlement>): void {
  if (settleLoop.timer) return;
  const schedule = (delayMs: number) => {
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      void settlePointerPass(settle).then((next) => { if (settleLoop.timer === timer) schedule(next); });
    }, delayMs);
    timer.unref?.();
    settleLoop.timer = timer;
  };
  schedule(0);
}

/** Stop the loop (tests). */
export function stopPointerSettle(): void {
  if (settleLoop.timer) clearTimeout(settleLoop.timer);
  settleLoop.timer = null;
  settleLoop.failures = 0;
}
