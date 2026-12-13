import { USER_ASSET_DIR, persistentAssetResponse } from '@/lib/persistent-assets';
import { getSession } from '@/lib/auth';
import { WALLPAPER_MAX_BYTES, isWallpaperFile } from '@/lib/wallpaper-upload';

export const runtime = 'nodejs';
export async function GET(_request: Request, context: { params: Promise<{ userId: string; filename: string }> }) {
  const { userId, filename } = await context.params;
  if (isWallpaperFile(filename)) {
    // A wallpaper photo is the person's own: nobody else gets it, not even its address answers.
    const session = await getSession();
    if (!session || session.userId !== userId) return new Response(null, { status: 404 });
    return persistentAssetResponse(USER_ASSET_DIR, [userId, filename], {
      maxBytes: WALLPAPER_MAX_BYTES,
      cacheControl: 'private, max-age=3600',
    });
  }
  return persistentAssetResponse(USER_ASSET_DIR, [userId, filename]);
}
