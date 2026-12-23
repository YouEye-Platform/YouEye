import * as lucide from 'lucide-static';
import { installedAppIconData } from './app-icon';

export function installedAppIconImage(icon: string | null | undefined) {
  const image = installedAppIconData(icon);
  if (image) {
    return { contentType: `image/${image[1]}`, bytes: Uint8Array.from(Buffer.from(image[2], 'base64')) };
  }

  if (!icon || !/^[a-z0-9-]{1,60}$/.test(icon)) return null;
  // Match the drawer's Lucide lookup, including aliases such as home.
  const name = icon.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join('');
  const svg = lucide[name as keyof typeof lucide];
  if (typeof svg !== 'string' || !svg.trimStart().startsWith('<svg')) return null;

  // A standalone image cannot inherit the surrounding text color. Slate reads on light and dark surfaces.
  const bytes = new TextEncoder().encode(svg.replace('stroke="currentColor"', 'stroke="#64748b"'));
  return { contentType: 'image/svg+xml', bytes };
}
