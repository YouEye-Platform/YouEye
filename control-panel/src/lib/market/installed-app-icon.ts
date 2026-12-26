import * as lucide from 'lucide-static';
import { appTileColor, appTileSvg } from '@youeye/branding/app-icon-face';
import { installedAppIconData } from './app-icon';

/**
 * An installed app's icon as a picture file, for the surfaces that carry no icon set of their own (Drive's pages, YouEye
 * AI): the app's own picture, or its symbol in white on the filled tile that the shared app icon draws. Null when it
 * is neither. `app` gives the tile its colour.
 */
export function installedAppIconImage(icon: string | null | undefined, app: { id?: string; category?: string | null } = {}) {
  const image = installedAppIconData(icon);
  if (image) {
    return { contentType: `image/${image[1]}`, bytes: Uint8Array.from(Buffer.from(image[2], 'base64')) };
  }

  if (!icon || !/^[a-z0-9-]{1,60}$/.test(icon)) return null;
  // Match the drawer's Lucide lookup, including aliases such as home.
  const name = icon.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join('');
  const svg = lucide[name as keyof typeof lucide];
  if (typeof svg !== 'string' || !svg.trimStart().startsWith('<svg')) return null;

  const bytes = new TextEncoder().encode(appTileSvg(svg, appTileColor(app.id, app.category)));
  return { contentType: 'image/svg+xml', bytes };
}
