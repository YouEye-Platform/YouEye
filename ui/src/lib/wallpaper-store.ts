/**
 * The person's wallpaper photos on disk and in `user_assets` (server only): the store
 * lib/wallpaper-upload.ts works on, for the upload route and the wallpaper's save.
 */

import { mkdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { randomUUID } from "crypto";
import { createUserAsset, deleteUserAsset, getUserAssets } from "@/lib/db/queries/user-assets";
import { USER_ASSET_DIR } from "@/lib/persistent-assets";
import { WALLPAPER_ASSET_TYPE, type WallpaperStore } from "@/lib/wallpaper-upload";

export function wallpaperStore(userId: string): WallpaperStore {
  return {
    list: async (id) => (await getUserAssets(id, WALLPAPER_ASSET_TYPE))
      .map((a) => ({ id: a.id, storagePath: a.storagePath, createdAt: a.createdAt ?? null })),
    write: async (id, filename, bytes) => {
      await mkdir(join(USER_ASSET_DIR, id), { recursive: true });
      await writeFile(join(USER_ASSET_DIR, id, filename), bytes);
    },
    unlink: async (storagePath) => {
      const m = /^\/user-assets\/([A-Za-z0-9_.-]+)\/(wallpaper-[A-Za-z0-9_.-]+)$/.exec(storagePath);
      if (m && m[1] === userId) await rm(join(USER_ASSET_DIR, m[1], m[2]), { force: true });
    },
    create: (row) => createUserAsset(row),
    remove: async (id, owner) => { await deleteUserAsset(id, owner); },
    newId: () => randomUUID(),
  };
}
