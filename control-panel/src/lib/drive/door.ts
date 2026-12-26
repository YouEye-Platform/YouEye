/**
 * Drive's door into the Control Panel (docs/drive.md, "Apps' own files"): how youeye-drive gets a person's own key for
 * an app whose files it shows (manifest `drive:`), and learns when an office app was last started. Drive holds no vault
 * and no key of its own; it may call only `POST /api/internal/drive/key`, `POST /api/internal/drive/key-refused` and
 * `POST /api/internal/drive/app-started`, and every request must pass all of these:
 *
 * - it came straight over the container network, not through one of Caddy's routes;
 * - from youeye-drive's own address (the launcher's peer, never a header a client sets), the only container whose
 *   network rule lets it reach this port for Drive;
 * - with Drive's key for this door (`drive-door-token`, made once by the keeper; the Control Panel's own copy is read
 *   at each call, Drive's copy is beside its config);
 * - for a person in the config the keeper last wrote, whom the app admits now, and an installed, settled app with a
 *   `drive:` this YouEye reads (`app-started`: for an office app in that config, and no person).
 *
 * Then the person's key (made on first need when `make` is set, as for a connection), the app's address on its own
 * network, the header the key goes in and the declaration with the person's values filled in. Never the vault entry.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cameThroughProxy, normalizeAddress, PEER_HEADER, PEER_HEADER_FLAG } from '@/lib/auth/peer';
import type { DriveDeclaration } from '@/lib/market/app-format/drive';
import type { AppManifest, InstallMetadata } from '@/lib/market/types';
import type { VaultEntry } from '@/lib/vault/store';
import { admittedNow } from './admitted';
import type { DriveConfig } from './config';
import { driveAppContainer, driveAppTarget, renderDriveDeclaration, MissingDriveValueError } from './app-files';
import { readPrivateFile, writePrivateFile } from './client';
import { DRIVE_CONTAINER, DRIVE_DOOR_TOKEN_FILE, DRIVE_DOOR_TOKEN_PATH, DRIVE_STATE_DIR } from './constants';

/** Why Drive gets no key: Drive's pages show each as its own state. */
export type DriveKeyReason =
  /** The person has no key and none was made (make: false): opening the folder makes it. */
  | 'no_key'
  /** None could be made (the person never opened the app), or the app takes only a pasted key: "Add key". */
  | 'add_key'
  /** The app refuses the key the person has: "Make a new one" in Keys and access. */
  | 'refused'
  /** The app is being changed (an update, a restore) or YouEye ID can't be asked now: try again in a moment. */
  | 'busy'
  /** The app is not installed, not settled, has no files in Drive, or does not admit the person. */
  | 'not_installed';

export interface DriveKeyAnswer {
  /** The app's address on its own network (`http://<address>:<port>`). */
  base: string;
  header: { name: string; value: string };
  /** The key's sha256 (hex), which `key-refused` names. */
  key_sha256: string;
  drive: DriveDeclaration;
}

export interface DriveDoorDeps {
  /** The Control Panel's copy of Drive's key for this door; '' when none was made yet. */
  token(): Promise<string>;
  /** youeye-drive's static address. */
  driveAddress(): Promise<string | null>;
  /** The config the keeper last wrote in this process (null before its first pass). */
  config(): DriveConfig | null;
  /** Whether the app admits the person now (null: YouEye ID can't say). */
  admitted(appId: string, personId: string): Promise<boolean | null>;
  /** The installed, settled app with its frozen manifest; null otherwise. */
  app(appId: string): Promise<{ meta: InstallMetadata; manifest: AppManifest } | null>;
  /** The app's main container's address on its network, with its port. */
  base(meta: InstallMetadata, manifest: AppManifest): Promise<string>;
  keyFor(appId: string, personId: string, make: boolean): Promise<{ key: string; entry: VaultEntry; scheme: string }>;
  header(scheme: string, key: string, username: string): Promise<{ name: string; value: string } | null>;
  /** Whether an error says YouEye ID did not answer. */
  identityDown(error: unknown): Promise<boolean>;
  entry(appId: string, personId: string): Promise<VaultEntry | null>;
  refused(appId: string, personId: string, key: string): Promise<string>;
  /** When Incus last started the app's main container; null when that is not known. */
  started(meta: InstallMetadata, manifest: AppManifest): Promise<string | null>;
}

export interface DoorRefusal { status: number; code: string; error: string }

function refuse(status: number, code: string, error: string): { refusal: DoorRefusal } {
  return { refusal: { status, code, error } };
}

function sameKey(given: string, want: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(want)) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(want, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Drive's key for this door, made once (the Control Panel's copy) and copied beside Drive's config (0600). */
export async function ensureDriveDoorToken(path = DRIVE_DOOR_TOKEN_PATH, driveDir = DRIVE_STATE_DIR): Promise<string> {
  let token = (await readPrivateFile(path).catch(() => '')).trim();
  if (!/^[0-9a-f]{64}$/.test(token)) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    token = randomBytes(32).toString('hex');
    await writePrivateFile(path, `${token}\n`);
  }
  const copy = join(driveDir, DRIVE_DOOR_TOKEN_FILE);
  if ((await readPrivateFile(copy).catch(() => '')).trim() !== token) {
    await mkdir(driveDir, { recursive: true, mode: 0o700 });
    await chmod(driveDir, 0o700);
    await writePrivateFile(copy, `${token}\n`);
  }
  return token;
}

/** Whether a door request is Drive's (see the file's note); a refusal says nothing of the door to anyone else. */
export async function openDriveDoor(headers: Pick<Headers, 'get'>, deps: DriveDoorDeps): Promise<{ ok: true } | { refusal: DoorRefusal }> {
  if (cameThroughProxy(headers) || process.env[PEER_HEADER_FLAG] !== '1') return refuse(404, 'not_found', 'Not found');
  const peer = normalizeAddress(headers.get(PEER_HEADER));
  const drive = normalizeAddress(await deps.driveAddress().catch(() => null));
  if (!peer || !drive || peer !== drive) return refuse(404, 'not_found', 'Not found');
  const want = await deps.token().catch(() => '');
  if (!want) return refuse(503, 'door_not_ready', 'Drive\'s door has no key yet');
  const given = /^Bearer ([0-9a-f]{64})$/.exec(headers.get('authorization') ?? '')?.[1] ?? '';
  if (!sameKey(given, want)) return refuse(401, 'door_key', 'Not youeye-drive');
  return { ok: true };
}

const APP_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;
const PERSON_ID = /^[a-z0-9][a-z0-9-]{0,54}$/;

/** What a door call names; null when it is not that. */
export function readDoorRequest(body: unknown): { app: string; person: string; make: boolean; keySha256?: string } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { app, person, make, key_sha256: keySha256 } = body as Record<string, unknown>;
  if (typeof app !== 'string' || !APP_ID.test(app) || typeof person !== 'string' || !PERSON_ID.test(person)) return null;
  if (make !== undefined && typeof make !== 'boolean') return null;
  if (keySha256 !== undefined && (typeof keySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(keySha256))) return null;
  return { app, person, make: make === true, ...(typeof keySha256 === 'string' ? { keySha256 } : {}) };
}

/** What `app-started` names; null when it is not that. */
export function readStartedRequest(body: unknown): { app: string } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const { app } = body as Record<string, unknown>;
  return typeof app === 'string' && APP_ID.test(app) ? { app } : null;
}

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The person as the keeper last wrote them, when the app's files are theirs to see now. */
async function allowed(app: string, person: string, deps: DriveDoorDeps):
  Promise<{ username: string } | { reason: DriveKeyReason }> {
  const config = deps.config();
  if (!config) return { reason: 'busy' };
  const who = config.people.find(entry => entry.id === person);
  const files = config.apps?.find(entry => entry.id === app)?.files;
  if (!who || !files || !files.people.includes(person)) return { reason: 'not_installed' };
  const admitted = await deps.admitted(app, person).catch(() => null);
  if (admitted === null) return { reason: 'busy' };
  if (!admitted) return { reason: 'not_installed' };
  return { username: who.username };
}

const errorCode = (error: unknown) => (error as { code?: unknown })?.code;
/** An app being changed (an update, a restore, a removal): its lifecycle is not to be had now. */
const BUSY_ERRORS = new Set(['AppLifecycleBusyError', 'AppLifecycleAdmissionError', 'PlatformUpdateRefusalError',
  'AppLifecycleWaitCancelledError']);

/** `POST /api/internal/drive/key`: the person's key for the app and what Drive needs to use it, or why not. */
export async function driveKey(request: { app: string; person: string; make: boolean }, deps: DriveDoorDeps):
  Promise<{ answer: DriveKeyAnswer } | { reason: DriveKeyReason; hint?: string }> {
  const who = await allowed(request.app, request.person, deps);
  if ('reason' in who) return who;
  let app: Awaited<ReturnType<DriveDoorDeps['app']>>;
  try {
    app = await deps.app(request.app);
  } catch (error) {
    // Its record or manifest can't be read now (the database starting): it is not gone, and Drive asks again soon.
    console.warn(`[drive] ${request.app}: it could not be read for its folder in Drive: ${error instanceof Error ? error.message : error}`);
    return { reason: 'busy' };
  }
  if (!app?.manifest.drive) return { reason: 'not_installed' };
  let made: { key: string; entry: VaultEntry; scheme: string };
  try {
    made = await deps.keyFor(request.app, request.person, request.make);
  } catch (error) {
    const code = errorCode(error);
    const hint = (error as { hint?: unknown }).hint;
    const withHint = typeof hint === 'string' ? { hint } : {};
    if (code === 'add_key') {
      const entry = await deps.entry(request.app, request.person).catch(() => null);
      if (entry?.refused_at) return { reason: 'refused', ...withHint };
      // `make: false` and none made yet, for an app that makes keys: opening the folder makes it.
      const auth = app.manifest.api?.auth?.find(item => item.id === app.manifest.drive!.auth);
      if (!request.make && !entry && auth?.provision === 'setup') return { reason: 'no_key', ...withHint };
      return { reason: 'add_key', ...withHint };
    }
    if (code === 'refused') return { reason: 'refused', ...withHint };
    if (code === 'not_installed' || code === 'no_person_keys' || code === 'no_person') return { reason: 'not_installed' };
    if (code === 'failed' || (error instanceof Error && BUSY_ERRORS.has(error.name)) || await deps.identityDown(error)) return { reason: 'busy' };
    throw error;
  }
  const auth = app.manifest.api?.auth?.find(item => item.id === app.manifest.drive!.auth);
  if (!auth || auth.scheme !== made.scheme) return { reason: 'not_installed' };
  let drive: DriveDeclaration;
  try {
    drive = renderDriveDeclaration(app.manifest.drive, { sub: request.person, username: who.username }, made.entry.kept ?? {});
  } catch (error) {
    if (error instanceof MissingDriveValueError) return { reason: 'refused' };
    throw error;
  }
  const username = drive.webdav?.user ?? who.username;
  const header = await deps.header(made.scheme, made.key, username);
  if (!header) return { reason: 'not_installed' };
  return { answer: { base: await deps.base(app.meta, app.manifest), header, key_sha256: sha256(made.key), drive } };
}

/**
 * `POST /api/internal/drive/key-refused`: the app answered 401 or 403 to the key whose sha256 Drive names. Only the
 * key the person has now counts (a report about one replaced meanwhile is ignored); then as for a connection.
 */
export async function driveKeyRefused(request: { app: string; person: string; keySha256: string }, deps: DriveDoorDeps):
  Promise<{ outcome: string }> {
  const who = await allowed(request.app, request.person, deps);
  if ('reason' in who) return { outcome: 'ignored' };
  const entry = await deps.entry(request.app, request.person).catch(() => null);
  if (!entry?.key || entry.refused_at || !sameKey(sha256(entry.key), request.keySha256)) return { outcome: 'ignored' };
  return { outcome: await deps.refused(request.app, request.person, entry.key) };
}

/**
 * `POST /api/internal/drive/app-started`: when an office app in Drive's config was last started, so that Drive knows a
 * lock the app can't have any more (it forgets its locks when it stops). `started` is null while that is not known (the
 * app is being changed, Incus does not answer): Drive then goes by what it knows itself. Undefined for any other app.
 */
export async function driveAppStarted(request: { app: string }, deps: DriveDoorDeps): Promise<{ started: string | null } | undefined> {
  const config = deps.config();
  if (!config) return { started: null };
  if (!config.handlers?.some(handler => handler.app === request.app && handler.wopi)) return undefined;
  try {
    const app = await deps.app(request.app);
    return { started: app ? await deps.started(app.meta, app.manifest) : null };
  } catch (error) {
    console.warn(`[drive] ${request.app}: when it was started could not be read: ${error instanceof Error ? error.message : error}`);
    return { started: null };
  }
}

/** Installed and settled: an install under way or a removal pending gives no key. */
function settled(app: Pick<InstallMetadata, 'lifecycleState' | 'cleanupPending'>) {
  return (app.lifecycleState ?? 'active') === 'active' && !app.cleanupPending;
}

/** The config the keeper last wrote, kept by it in this process (keeper.ts). */
const CONFIG = Symbol.for('youeye.drive-door-config');
const holder = globalThis as typeof globalThis & { [CONFIG]?: DriveConfig | null };
export function rememberDriveConfig(config: DriveConfig): void {
  holder[CONFIG] = config;
}
export function lastDriveConfig(): DriveConfig | null {
  return holder[CONFIG] ?? null;
}

export const driveDoorDeps: DriveDoorDeps = {
  token: async () => (await readPrivateFile(DRIVE_DOOR_TOKEN_PATH).catch(() => '')).trim(),
  driveAddress: async () => (await import('@/lib/incus/static-ips')).getSystemStaticIP(DRIVE_CONTAINER),
  config: lastDriveConfig,
  async admitted(appId, personId) {
    return (await admittedNow()).get(appId)?.includes(personId) ?? false;
  },
  async app(appId) {
    const [{ readInstallMetadata }, { readFrozenUpdateManifest }] = await Promise.all([
      import('@/lib/market/metadata'), import('@/lib/market/frozen-manifest')]);
    const meta = await readInstallMetadata(appId);
    if (!meta || !settled(meta)) return null;
    return { meta, manifest: await readFrozenUpdateManifest(appId, meta.installedVersion) };
  },
  async base(meta, manifest) {
    const target = await driveAppTarget(meta, manifest);
    if (!target) throw new Error(`${meta.appId} has no web port`);
    return `http://${target.address}:${target.port}`;
  },
  async keyFor(appId, personId, make) {
    const keys = await import('@/lib/vault/keys');
    return keys.personKeyFor(appId, personId, 'Drive', { make, pauseMs: keys.DRIVE_FIRST_NEED_PAUSE_MS });
  },
  async header(scheme, key, username) {
    return (await import('@/lib/vault/keys')).personKeyHeader(scheme, key, username);
  },
  async identityDown(error) {
    return (await import('@/lib/identity/internal-api')).isIdentityUnavailable(error);
  },
  async entry(appId, personId) {
    return (await import('@/lib/vault/store')).vaultStore().read(appId, personId);
  },
  async refused(appId, personId, key) {
    return (await import('@/lib/vault/keys')).personKeyRefused(appId, personId, key);
  },
  async started(meta, manifest) {
    const main = await driveAppContainer(meta, manifest);
    return main ? (await import('@/lib/incus/server')).instanceLastStart(main.container) : null;
  },
};
