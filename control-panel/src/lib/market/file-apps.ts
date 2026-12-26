/**
 * Apps installed from a file (`.youeye-app`, app-file.ts): the Market's "Install from a file" and
 * `youeye app install-file`. Each app is one entry, keyed by its source id `file:<app id>`, holding what the owner
 * agreed to: the manifest and setup files of the file, its icon, and the image it carried, loaded into the box's
 * image store by Spine's loader (found again by its digest).
 *
 * An entry stands where an Added app's manifest address stands (direct-apps.ts): the install dialog and
 * `/api/market/install` install it with the same consent, and a newer file of the same app replaces the entry, which
 * puts its version on offer as an ordinary update (with its rollback). Nothing is fetched for such an app: its image
 * is the loaded one (`imageFile` with a `file:` address, which `stageFileImage` never downloads), so a box that lost
 * it says to add the file again. The images entries name are kept by the image pruning (`fileAppImageDigests`).
 *
 * The upload itself is staged in a folder of its own (`stageAppFileUpload`) until the owner agrees or an hour has
 * passed: nothing of a file is used before that.
 *
 * A draft (`saveDraftApp`) is an entry without an image: an app's source an admin's AI agent is writing
 * (`try_app_manifest`), its images pulled from their registries as for an Added app. It stands where a file of the
 * app stands, so it installs and updates the same way (and a newer draft is offered as an update), and it is shown as
 * a draft.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readJSON, writeJSON, statePath } from '@/lib/storage/json-store';
import { manifestToMarketApp } from './catalog';
import { loadApp } from './app-format/compile';
import { compareVersions } from '@/lib/version';
import { AppFileError, copyFileRange, readAppFile, type AppFileContents } from './app-file';
import { AppImageFileError, imageDigest, imageLoadRefusal } from './app-image-file';
import type { AppManifest, MarketApp } from './types';

const STORE_PATH = statePath('file-market-apps.json');
/** Uploads waiting for the owner's answer (below the folder Spine's image loader reads). */
export const APP_FILE_UPLOAD_ROOT = '/var/lib/youeye/cache/app-files';
/** An upload nobody agreed to within this time is removed. */
export const APP_FILE_UPLOAD_TTL_MS = 60 * 60 * 1000;
export const FILE_SOURCE_PREFIX = 'file:';

export function fileSourceIdFor(appId: string): string {
  return `${FILE_SOURCE_PREFIX}${appId}`;
}

export function isFileSourceId(sourceId: string | null | undefined): boolean {
  return typeof sourceId === 'string' && sourceId.startsWith(FILE_SOURCE_PREFIX);
}

export interface FileAppImage {
  /** `sha256:…`, the image manifest digest (`image:` pins it). */
  digest: string;
  /** SHA-256 and size of the image archive the file carried. */
  sha256: string;
  size: number;
}

export interface FileMarketApp {
  sourceId: string;
  appId: string;
  /** The file's name as the owner uploaded it (shown, never used as a path). */
  fileName: string;
  manifestDigest: string;
  manifest: AppManifest;
  /** The image the file carried; none for a draft. */
  image?: FileAppImage;
  /** A draft an admin's AI agent saved (`saveDraftApp`), not a file. */
  draft?: true;
  /** The image digests of the files of this app added before (the newest first, a few): an installed one among them. */
  earlierImages: string[];
  addedAt: string;
  updatedAt: string;
}

const EARLIER_IMAGES_KEPT = 5;

interface StoredFileMarketApp extends Omit<FileMarketApp, 'manifest'> {
  source: { manifest: string; setups: Record<string, string> };
  /** The picture the manifest names (`listing.icon_file`) as a data URI. */
  icon?: string;
}

interface FileMarketAppStore {
  schemaVersion: 1;
  entries: Record<string, StoredFileMarketApp>;
}

async function loadStore(path = STORE_PATH): Promise<FileMarketAppStore> {
  const entries = (await readJSON<Partial<FileMarketAppStore>>(path))?.entries;
  return { schemaVersion: 1, entries: entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {} };
}

/**
 * The model of an app from a file: as its manifest says, with the icon it carried and its image marked as loaded
 * from the file (every container and job running that image takes the loaded one, never a registry's).
 */
export function fileAppManifest(source: { manifest: string; setups: Record<string, string> }, image: FileAppImage | undefined, appId: string, icon?: string,
  earlier: string[] = []): AppManifest {
  const manifest = loadApp(source, { market: true });
  manifest.metadata.iconUrl = icon;
  return markFileImages(manifest, appId, image, earlier);
}

/**
 * Mark the containers of `manifest` that run an image a file of the app carried (`image`, or one of the `earlier`
 * digests): they take it from the image store, where it was loaded, and never from a registry (`imageFile` with a
 * `file:` address). The other images (a database sidecar's, say) come from their registries as for any app.
 */
export function markFileImages(manifest: AppManifest, appId: string, image: FileAppImage | undefined, earlier: string[] = []): AppManifest {
  for (const container of manifest.containers) {
    if (container.type !== 'oci' || !container.image) continue;
    const digest = /@(sha256:[a-f0-9]{64})$/.exec(container.image)?.[1];
    if (!digest || (digest !== image?.digest && !earlier.includes(digest))) continue;
    container.imageFile = image && digest === image.digest
      ? { url: `${FILE_SOURCE_PREFIX}${appId}`, sha256: image.sha256, size: image.size }
      : { url: `${FILE_SOURCE_PREFIX}${appId}`, sha256: '', size: 0 };
  }
  return manifest;
}

function compileEntry(entry: StoredFileMarketApp): FileMarketApp | null {
  try {
    const { source, icon, earlierImages, ...rest } = entry;
    const earlier = Array.isArray(earlierImages) ? earlierImages.filter((digest) => typeof digest === 'string') : [];
    return { ...rest, earlierImages: earlier, manifest: fileAppManifest(source, entry.image, entry.appId, icon, earlier) };
  } catch {
    return null;
  }
}

export async function listFileMarketApps(): Promise<FileMarketApp[]> {
  return Object.values((await loadStore()).entries)
    .map(compileEntry)
    .filter((entry): entry is FileMarketApp => entry !== null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export async function getFileMarketApp(sourceId: string, appId?: string): Promise<FileMarketApp | null> {
  if (!isFileSourceId(sourceId)) return null;
  const stored = (await loadStore()).entries[sourceId];
  const entry = stored ? compileEntry(stored) : null;
  if (entry && appId && entry.appId !== appId) return null;
  return entry;
}

export async function removeFileMarketApp(sourceId: string): Promise<boolean> {
  const store = await loadStore();
  if (!store.entries[sourceId]) return false;
  delete store.entries[sourceId];
  await writeJSON(STORE_PATH, store);
  return true;
}

/** The image digests the entries name: the image pruning keeps them (an app not installed yet, a reinstall). */
export async function fileAppImageDigests(): Promise<string[]> {
  return Object.values((await loadStore()).entries).map((entry) => entry.image?.digest).filter((digest): digest is string => typeof digest === 'string');
}

/**
 * A draft moves an installed app on only to the manifest the person allowed: an agent saves drafts on its own, so a
 * newer one is never offered as an update (Settings, the nightly updates) and an update of a draft runs only with the
 * digest of an allowed request (update_app's request; the job checks it again). An app from a person's own file
 * updates to the newest file they added, as before.
 */
export const DRAFT_NEEDS_REQUEST = {
  code: 'draft-needs-request',
  message: 'A newer draft of this app was saved. It is installed only when its AI agent asks to update it and you allow it on the box (Settings → Keys and access).',
} as const;

export function draftUpdateNeedsRequest(entry: { draft?: boolean; manifestDigest: string } | null | undefined,
  expectManifestDigest?: string): boolean {
  return entry?.draft === true && (!expectManifestDigest || expectManifestDigest !== entry.manifestDigest);
}

/** The source name an entry is shown with: a draft, or a file. */
export function fileAppSourceName(entry: Pick<FileMarketApp, 'draft'>): string {
  return entry.draft ? 'Draft' : 'From a file';
}

export function fileMarketAppToMarketApp(entry: FileMarketApp): MarketApp {
  return {
    ...manifestToMarketApp(entry.manifest),
    // Nobody checked its picture for dark mode.
    iconDarkUrl: 'tile',
    catalogKey: `${entry.sourceId}:app:${entry.appId}`,
    sourceId: entry.sourceId,
    sourceName: fileAppSourceName(entry),
    manifestDigest: entry.manifestDigest,
    images: entry.manifest.containers.filter((container) => container.type === 'oci').flatMap((container) => [
      container.image,
      ...Object.values(container.gpu?.images ?? {}).filter((image): image is string => typeof image === 'string'),
    ]),
  };
}

export async function listFileMarketAppViews(): Promise<MarketApp[]> {
  return (await listFileMarketApps()).map(fileMarketAppToMarketApp);
}

// ─── Drafts ──────────────────────────────────────────────

/** The most a draft's manifest and each of its setup files may hold, and how many setup files it may have. */
export const DRAFT_LIMITS = { text: 256 * 1024, setups: 20 } as const;

export class DraftAppError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DraftAppError';
  }
}

/**
 * Save an app's draft source (`try_app_manifest`): it must pass the strict parser (as a market's app), and it replaces
 * the app's earlier draft (its images are kept as earlier ones: an installed copy may still run one), never a file
 * a person added (refused). `by`:
 * who saved it, shown as its file name ("Draft from Claude Code"). Nothing is installed here.
 */
export async function saveDraftApp(input: { manifest: string; setups?: Record<string, string>; by: string },
  storePath = STORE_PATH): Promise<FileMarketApp> {
  if (typeof input.manifest !== 'string' || !input.manifest.trim()) throw new DraftAppError('The draft has no manifest');
  const setups = input.setups ?? {};
  if (typeof setups !== 'object' || Array.isArray(setups) || Object.values(setups).some((text) => typeof text !== 'string')) {
    throw new DraftAppError('setups maps setup file names to their text');
  }
  if (Object.keys(setups).length > DRAFT_LIMITS.setups) throw new DraftAppError(`A draft has at most ${DRAFT_LIMITS.setups} setup files`);
  for (const [name, text] of [['youeye-app.yaml', input.manifest], ...Object.entries(setups)] as Array<[string, string]>) {
    if (Buffer.byteLength(text, 'utf8') > DRAFT_LIMITS.text) throw new DraftAppError(`${name} is larger than ${DRAFT_LIMITS.text} bytes`);
  }
  const source = { manifest: input.manifest, setups: { ...setups } };
  const manifest = loadApp(source, { market: true });
  const appId = manifest.metadata.id;
  const store = await loadStore(storePath);
  const sourceId = fileSourceIdFor(appId);
  const existing = store.entries[sourceId];
  // A person's own app file is never replaced by a draft: its image was loaded from the file, which is not kept.
  if (existing && !existing.draft) {
    throw new DraftAppError(`${appId} was added from a file by a person; give the draft another app id`);
  }
  const now = new Date().toISOString();
  const earlierImages = [existing?.image?.digest, ...(existing?.earlierImages ?? [])]
    .filter((digest, index, all): digest is string => typeof digest === 'string' && all.indexOf(digest) === index)
    .slice(0, EARLIER_IMAGES_KEPT);
  const entry: StoredFileMarketApp = {
    sourceId,
    appId,
    fileName: cleanFileName(`Draft from ${input.by || 'an AI agent'}`),
    manifestDigest: manifest.frozen!.digest,
    draft: true,
    earlierImages,
    source,
    addedAt: existing?.addedAt ?? now,
    updatedAt: now,
  };
  store.entries[sourceId] = entry;
  await writeJSON(storePath, store);
  return compileEntry(entry)!;
}

// ─── Uploads ─────────────────────────────────────────────

export interface StagedAppFile {
  token: string;
  fileName: string;
  manifest: AppManifest;
  contents: AppFileContents;
  icon?: string;
}

const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UPLOAD_NAME = 'upload.youeye-app';

/** A shown file name: its last part, printable, at most 120 characters. */
export function cleanFileName(name: string | null | undefined): string {
  const last = (name ?? '').split(/[\\/]/).pop() ?? '';
  const clean = last.replace(/[^\p{L}\p{N} ._()+-]/gu, '').trim().slice(0, 120);
  return clean || 'app.youeye-app';
}

function uploadFolder(token: string, root: string): string {
  if (!TOKEN.test(token)) throw new AppFileError('This upload is unknown or has expired; upload the file again');
  return join(root, token);
}

/** When an upload folder was last written: the folder or a file in it (a file still arriving changes only itself). */
async function lastWritten(folder: string): Promise<number | null> {
  const info = await stat(folder).catch(() => null);
  if (!info) return null;
  let newest = info.mtimeMs;
  for (const name of await readdir(folder).catch(() => [] as string[])) {
    const entry = await stat(join(folder, name)).catch(() => null);
    if (entry && entry.mtimeMs > newest) newest = entry.mtimeMs;
  }
  return newest;
}

/** Remove uploads nobody agreed to in time; an upload still arriving (written in the last hour) stays. */
export async function sweepAppFileUploads(root = APP_FILE_UPLOAD_ROOT, now = Date.now()): Promise<number> {
  let removed = 0;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const folder = join(root, name);
    const written = await lastWritten(folder);
    if (written === null || now - written < APP_FILE_UPLOAD_TTL_MS) continue;
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    removed++;
  }
  return removed;
}

/** A new upload folder: its token and where the file goes. */
export async function newAppFileUpload(root = APP_FILE_UPLOAD_ROOT): Promise<{ token: string; folder: string; path: string }> {
  await sweepAppFileUploads(root);
  const token = randomUUID();
  const folder = join(root, token);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  return { token, folder, path: join(folder, UPLOAD_NAME) };
}

export async function discardAppFileUpload(token: string, root = APP_FILE_UPLOAD_ROOT): Promise<void> {
  await rm(uploadFolder(token, root), { recursive: true, force: true });
}

function pictureDataUri(manifest: AppManifest, contents: AppFileContents): string | undefined {
  const name = manifest.metadata.iconUrl;
  const picture = name ? contents.pictures[name.replace(/^\.\//, '')] : undefined;
  return picture ? `data:${picture.type};base64,${picture.data.toString('base64')}` : undefined;
}

/**
 * What an uploaded file holds, checked: the archive's parts, the manifest (as a market's: an `image:` app pinned by
 * digest), and the image it carries against the digest the manifest names. A file that fails any of it is refused
 * with the reason (`AppFileError`, `AppFormatError`).
 */
export async function inspectAppFileUpload(token: string, fileName: string, root = APP_FILE_UPLOAD_ROOT): Promise<StagedAppFile> {
  const folder = uploadFolder(token, root);
  const contents = await readAppFile(join(folder, UPLOAD_NAME));
  const source = { manifest: contents.manifest, setups: contents.setups };
  const parsed = loadApp(source, { market: true });
  if (parsed.containers.some((container) => container.type === 'lxd')) {
    throw new AppFileError('An app with a source package (source:) cannot come as a file; build it as an image (image:)');
  }
  const main = parsed.containers.find((container) => container.type === 'oci' && container.image);
  if (!main) throw new AppFileError('The app file\'s manifest names no image');
  let digest: string;
  try {
    digest = imageDigest(main.image);
  } catch {
    throw new AppFileError(`The app's image must be pinned by its digest (image: …@sha256:…), not ${main.image}`);
  }
  if (digest !== contents.image.digest) {
    throw new AppFileError(`image.tar holds the image ${contents.image.digest}, not the one the manifest names (${digest})`, 'image-mismatch');
  }
  const icon = pictureDataUri(parsed, contents);
  const manifest = fileAppManifest(source, { digest, sha256: '', size: contents.image.size }, parsed.metadata.id, icon);
  return { token, fileName: cleanFileName(fileName), manifest, contents, icon };
}

/** Whether a file of `appId` at `version` may be added, given what is installed and what an entry holds. */
export function fileAppVersionRefusal(input: {
  appId: string;
  version: string;
  installed: { version: string; sourceId: string | null } | null;
}): { code: 'not-newer' | 'other-source'; message: string } | null {
  const { installed } = input;
  if (!installed) return null;
  if (installed.sourceId !== fileSourceIdFor(input.appId)) {
    return {
      code: 'other-source',
      message: `${input.appId} is installed from ${installed.sourceId?.startsWith('direct:') ? 'an address' : 'a Market'}; `
        + `move it to a file first (youeye app source ${input.appId} file), then add the file`,
    };
  }
  if (compareVersions(input.version, installed.version) <= 0) {
    return { code: 'not-newer', message: `${input.appId} ${installed.version} is installed; this file holds ${input.version}, which is not newer` };
  }
  return null;
}

export interface AddAppFileDeps {
  load: (path: string, expect: string) => Promise<{ digest: string; fingerprint: string }>;
  root: string;
  /** The entries' file (tests). */
  storePath: string;
}

/**
 * Add an uploaded file the owner agreed to: its image is copied out of the file, loaded by Spine's loader (which
 * checks every blob of it and its digest), and the entry saved; the upload is removed, whatever happened.
 */
export async function addAppFileUpload(token: string, deps: Partial<AddAppFileDeps> = {}): Promise<FileMarketApp> {
  const root = deps.root ?? APP_FILE_UPLOAD_ROOT;
  const folder = uploadFolder(token, root);
  try {
    const staged = await inspectAppFileUpload(token, await appFileUploadName(token, root), root).catch((error) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new AppFileError('This upload is unknown or has expired; upload the file again');
      throw error;
    });
    const appId = staged.manifest.metadata.id;
    const imagePath = join(folder, 'image.tar');
    await copyFileRange(join(folder, UPLOAD_NAME), staged.contents.image.offset, staged.contents.image.size, imagePath);
    const sha256 = await fileSHA256(imagePath);
    const load = deps.load ?? (async (path: string, expect: string) => (await import('@/lib/spine/client')).spineClient.loadImage(path, expect));
    let loaded: { digest: string; fingerprint: string };
    try {
      loaded = await load(imagePath, staged.contents.image.digest);
    } catch (error) {
      throw new AppImageFileError(imageLoadRefusal(error, `The image of ${staged.manifest.metadata.name}`), { cause: error });
    }
    if (loaded.digest !== staged.contents.image.digest) throw new AppImageFileError('The image loader answered for another image');
    const storePath = deps.storePath ?? STORE_PATH;
    const store = await loadStore(storePath);
    const sourceId = fileSourceIdFor(appId);
    const existing = store.entries[sourceId];
    const now = new Date().toISOString();
    const image = { digest: staged.contents.image.digest, sha256, size: staged.contents.image.size };
    const earlierImages = [existing?.image?.digest, ...(existing?.earlierImages ?? [])]
      .filter((digest, index, all): digest is string => typeof digest === 'string' && digest !== image.digest && all.indexOf(digest) === index)
      .slice(0, EARLIER_IMAGES_KEPT);
    const entry: StoredFileMarketApp = {
      sourceId,
      appId,
      fileName: staged.fileName,
      manifestDigest: staged.manifest.frozen!.digest,
      image,
      earlierImages,
      source: { manifest: staged.contents.manifest, setups: staged.contents.setups },
      ...(staged.icon ? { icon: staged.icon } : {}),
      addedAt: existing?.addedAt ?? now,
      updatedAt: now,
    };
    store.entries[sourceId] = entry;
    await writeJSON(storePath, store);
    return compileEntry(entry)!;
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function fileSHA256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Write the upload's note (the shown file name) beside it. */
export async function noteAppFileUpload(folder: string, fileName: string): Promise<void> {
  await writeFile(join(folder, 'name'), cleanFileName(fileName), { mode: 0o600 });
}

/** The shown file name of an upload (as noted at upload). */
export async function appFileUploadName(token: string, root = APP_FILE_UPLOAD_ROOT): Promise<string> {
  return cleanFileName(await readFile(join(uploadFolder(token, root), 'name'), 'utf8').catch(() => ''));
}

/** The free space an upload of `bytes` needs: the file, its image copied out, and room for Incus to import it. */
export function uploadSpaceNeeded(bytes: number): number {
  return bytes * 3 + 256 * 1024 * 1024;
}

/**
 * Write a request body to `path`, at most `limit` bytes and exactly `declared` when the request said how many: the
 * body goes to disk as it arrives, never into memory as a whole. A body over the limit or other than declared is
 * refused (`AppFileError` 'too-large', or 'upload-incomplete' when it stalls or is not the length it said).
 */
/** An upload that sends nothing for this long is ended (the server lets a slow one run for hours). */
export const APP_FILE_UPLOAD_IDLE_MS = 2 * 60 * 1000;

export async function writeAppFileUpload(
  body: ReadableStream<Uint8Array>, path: string, limit: number, declared: number | null, idleMs = APP_FILE_UPLOAD_IDLE_MS,
): Promise<number> {
  const { open } = await import('node:fs/promises');
  const file = await open(path, 'wx', 0o600);
  let written = 0;
  const reader = body.getReader();
  let idle: NodeJS.Timeout | undefined;
  const stalled = () => new Promise<never>((_, reject) => {
    idle = setTimeout(() => reject(new AppFileError('The upload stopped: nothing arrived for 2 minutes; add the file again', 'upload-incomplete')), idleMs);
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), stalled()]);
      clearTimeout(idle);
      if (done) break;
      written += value.byteLength;
      if (written > limit) throw new AppFileError('The app file is too large: YouEye takes an app whose image is at most 1 GiB', 'too-large');
      if (declared !== null && written > declared) throw new AppFileError('The upload is longer than it said', 'upload-incomplete');
      let at = 0;
      while (at < value.byteLength) at += (await file.write(value, at, value.byteLength - at)).bytesWritten;
    }
    if (declared !== null && written !== declared) throw new AppFileError('The upload ended before the whole file arrived', 'upload-incomplete');
    return written;
  } catch (error) {
    // Not awaited: the request body's cancel waits for its pending read, which a stalled client never answers.
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(idle);
    await file.close();
  }
}
