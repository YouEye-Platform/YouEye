/**
 * The person's own photo wallpaper (POST /api/v1/user-assets/upload with type "wallpaper"): a JPEG, PNG or
 * WebP up to 20 MB, its kind read from the file's first bytes (never from its name or the browser's word).
 * A person keeps their newest upload (the gallery's "Your photo") and the photo their saved wallpaper shows;
 * any other goes when a photo is uploaded or a wallpaper saved, so a photo uploaded and then cancelled never
 * takes away the one on the home. Stored with the other user assets, so it is in backups, and served only
 * to its owner (user-assets route).
 */

export const WALLPAPER_ASSET_TYPE = "wallpaper";
export const WALLPAPER_MAX_BYTES = 20 * 1024 * 1024;

export type WallpaperImageType = "image/jpeg" | "image/png" | "image/webp";

const EXTENSIONS: Record<WallpaperImageType, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** The image kind the bytes start with, or null for anything else. */
export function sniffWallpaperImage(head: Uint8Array): WallpaperImageType | null {
  const at = (i: number) => head[i];
  if (head.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "image/jpeg";
  if (head.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => at(i) === b)) return "image/png";
  if (
    head.length >= 12
    && at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 // RIFF
    && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50 // WEBP
  ) return "image/webp";
  return null;
}

/** Whether a stored file name is a wallpaper (only its owner may fetch it). */
export const isWallpaperFile = (filename: string) => filename.startsWith(`${WALLPAPER_ASSET_TYPE}-`);

export interface StoredWallpaper {
  id: string;
  storagePath: string;
  createdAt: Date | null;
}

/** The newest of a person's photos (the gallery's "Your photo"), or null. */
export function newestWallpaper<T extends StoredWallpaper>(rows: readonly T[]): T | null {
  let best: T | null = null;
  for (const row of rows) {
    if (!best || (row.createdAt?.getTime() ?? 0) > (best.createdAt?.getTime() ?? 0)) best = row;
  }
  return best;
}

/** The photos to remove: all but the newest and the one the saved wallpaper shows (`inUse`, its address). */
export function wallpapersToRemove<T extends StoredWallpaper>(rows: readonly T[], inUse: string | null): T[] {
  const newest = newestWallpaper(rows);
  return rows.filter((row) => row !== newest && row.storagePath !== inUse);
}

/** The address of the photo a saved wallpaper shows, when it is one of the person's own. */
export function wallpaperInUse(background: { type: string; settings: { imageUrl?: string } }, userId: string): string | null {
  const url = background.type === "image" ? background.settings.imageUrl : undefined;
  return url && url.startsWith(`/user-assets/${userId}/${WALLPAPER_ASSET_TYPE}-`) ? url : null;
}

export interface WallpaperStore {
  /** The person's wallpaper rows. */
  list(userId: string): Promise<StoredWallpaper[]>;
  write(userId: string, filename: string, bytes: Uint8Array): Promise<void>;
  /** Removes a stored file (its storage path); a missing file is not an error. */
  unlink(storagePath: string): Promise<void>;
  create(row: { userId: string; assetType: string; filename: string; mimeType: string; sizeBytes: number; storagePath: string }): Promise<{ id: string }>;
  remove(id: string, userId: string): Promise<void>;
  newId(): string;
}

export type WallpaperUploadResult =
  | { ok: true; id: string; url: string }
  | { ok: false; status: 400 | 413; error: string };

/** Removes the person's photos other than the newest and the one in use (rows first, then files). */
export async function pruneWallpapers(userId: string, inUse: string | null, store: WallpaperStore): Promise<void> {
  for (const old of wallpapersToRemove(await store.list(userId), inUse)) {
    await store.remove(old.id, userId);
    await store.unlink(old.storagePath);
  }
}

export async function storeWallpaper(
  userId: string,
  file: { name: string; size: number; bytes(): Promise<Uint8Array> },
  store: WallpaperStore,
  /** The photo the saved wallpaper shows: kept until another wallpaper is saved. */
  inUse: string | null = null,
): Promise<WallpaperUploadResult> {
  if (file.size > WALLPAPER_MAX_BYTES) return { ok: false, status: 413, error: "The photo is larger than 20 MB" };
  const bytes = await file.bytes();
  if (bytes.length > WALLPAPER_MAX_BYTES) return { ok: false, status: 413, error: "The photo is larger than 20 MB" };
  const type = sniffWallpaperImage(bytes.subarray(0, 16));
  if (!type) return { ok: false, status: 400, error: "Choose a photo: JPEG, PNG or WebP" };

  const before = await store.list(userId);
  const filename = `${WALLPAPER_ASSET_TYPE}-${store.newId()}.${EXTENSIONS[type]}`;
  const storagePath = `/user-assets/${userId}/${filename}`;
  await store.write(userId, filename, bytes);
  const row = await store.create({
    userId,
    assetType: WALLPAPER_ASSET_TYPE,
    filename: file.name.slice(0, 255),
    mimeType: type,
    sizeBytes: bytes.length,
    storagePath,
  });
  // Only once the new photo is in place does the one before go, unless the home still shows it.
  for (const old of before) {
    if (old.storagePath === inUse) continue;
    await store.remove(old.id, userId);
    await store.unlink(old.storagePath);
  }
  return { ok: true, id: row.id, url: storagePath };
}
