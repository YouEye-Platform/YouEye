import { HASHED_UI_ASSET, type PointerUIManifest } from './ui-manifest';

const KNOWN_ASSET = /^(?:manifest\.json|entry-[a-f0-9]{16}\.js|(?:styles|fonts)-[a-f0-9]{16}\.css|fonts\/[a-f0-9]{16}-[A-Za-z0-9_.-]+\.(?:woff2?|ttf|otf)|icons\/brands-[a-f0-9]{16}\/(?:[A-Za-z0-9-]+\.svg|NOTICE\.txt))$/;

// Keep this independent of identity code: public build assets contain no user state.
/** Pointer's own UI file names; a further hashed file only when the current manifest names it. */
export function allowedPointerAssetPath(path: string, manifest?: Pick<PointerUIManifest, 'assets'> | null) {
  if (KNOWN_ASSET.test(path)) return true;
  return !!manifest && HASHED_UI_ASSET.test(path) && manifest.assets.includes(path);
}

/** Whether only the manifest could allow `path` (the asset route then reads it). */
export function mayBeManifestAsset(path: string) {
  return !KNOWN_ASSET.test(path) && HASHED_UI_ASSET.test(path);
}
