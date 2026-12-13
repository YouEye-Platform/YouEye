/**
 * User Assets Upload API
 *
 * POST /api/user-assets/upload — Upload a user asset (icon, avatar, the person's wallpaper photo)
 *
 * Form data:
 *   file: image binary
 *   type: "app-icon" | "avatar" | "wallpaper"
 *
 * A wallpaper is a JPEG, PNG or WebP up to 20 MB (its kind read from its first bytes); a new one replaces
 * the person's earlier one, unless their saved wallpaper still shows it (lib/wallpaper-upload.ts).
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { createUserAsset } from "@/lib/db/queries/user-assets";
import { writeFile, mkdir } from "fs/promises";
import { join } from "path";
import { randomUUID } from "crypto";

import { USER_ASSET_DIR as ASSET_DIR, imageExtension } from '@/lib/persistent-assets';
import { WALLPAPER_ASSET_TYPE, WALLPAPER_MAX_BYTES, storeWallpaper, wallpaperInUse } from "@/lib/wallpaper-upload";
import { wallpaperStore } from "@/lib/wallpaper-store";
import { getUserBackground } from "@/lib/db/queries/settings";

async function uploadWallpaper(userId: string, file: File) {
  // The photo the saved wallpaper shows stays until another wallpaper is saved.
  const inUse = wallpaperInUse(await getUserBackground(userId), userId);
  const result = await storeWallpaper(
    userId,
    { name: file.name, size: file.size, bytes: async () => new Uint8Array(await file.arrayBuffer()) },
    wallpaperStore(userId),
    inUse,
  );
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  return NextResponse.json({ id: result.id, url: result.url }, { status: 201 });
}
/** Room for the form's own parts around the file. */
const FORM_OVERHEAD_BYTES = 64 * 1024;
const MAX_SIZE = 2 * 1024 * 1024; // 2MB
const ALLOWED_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
  "image/gif",
];

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // A body over the limit would reach here cut short (the proxy's 21 MB): refuse it by its declared size.
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > WALLPAPER_MAX_BYTES + FORM_OVERHEAD_BYTES) {
    return NextResponse.json({ error: "The photo is larger than 20 MB" }, { status: 413 });
  }

  try {
    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    const type = formData.get("type") as string | null;

    if (!file || !type) {
      return NextResponse.json(
        { error: "Missing file or type" },
        { status: 400 }
      );
    }

    if (type === WALLPAPER_ASSET_TYPE) return await uploadWallpaper(session.userId, file);

    if (!["app-icon", "avatar"].includes(type)) {
      return NextResponse.json(
        { error: "Invalid type (app-icon|avatar|wallpaper)" },
        { status: 400 }
      );
    }

    if (!ALLOWED_TYPES.includes(file.type)) {
      return NextResponse.json(
        { error: "Invalid file type" },
        { status: 400 }
      );
    }

    if (file.size > MAX_SIZE) {
      return NextResponse.json(
        { error: "File too large. Max 2MB" },
        { status: 400 }
      );
    }

    const userDir = join(ASSET_DIR, session.userId);
    await mkdir(userDir, { recursive: true });

    const ext = imageExtension(file.type);
    const filename = `${type}-${randomUUID()}.${ext}`;
    const filepath = join(userDir, filename);
    const bytes = await file.arrayBuffer();
    await writeFile(filepath, Buffer.from(bytes));

    const storagePath = `/user-assets/${session.userId}/${filename}`;
    const asset = await createUserAsset({
      userId: session.userId,
      assetType: type,
      filename: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      storagePath,
    });

    return NextResponse.json(
      { id: asset.id, url: storagePath },
      { status: 201 }
    );
  } catch {
    return NextResponse.json({ error: "Upload failed" }, { status: 500 });
  }
}
