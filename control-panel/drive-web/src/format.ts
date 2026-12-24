import { currentLanguage, t } from './i18n';

/** Sizes as people read them: 1,000-based like Finder and phones ("84 KB", "1.2 GB"). */
export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '';
  // The page's language's units ("Ko" in French).
  const units = t('units').split(',');
  let n = value;
  let unit = 0;
  while (n >= 1000 && unit < units.length - 1) {
    n /= 1000;
    unit++;
  }
  const digits = unit === 0 || n >= 100 ? 0 : 1;
  return `${n.toLocaleString(currentLanguage(), { maximumFractionDigits: digits })} ${units[unit]}`;
}

/** When a file changed: "Today, 9:12", "Yesterday", "16 Dec", "16 Dec 2025". */
export function when(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()) || date.getTime() <= 0) return '';
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const lang = currentLanguage();
  const days = Math.round((day(now) - day(date)) / 86400000);
  if (days === 0) return t('today', { time: date.toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit' }) });
  if (days === 1) return t('yesterday');
  const options: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' };
  if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric';
  return date.toLocaleDateString(lang, options);
}

/** The day and the time, always both: "Today, 9:12", "Yesterday, 17:00", "16 Dec, 14:20". */
export function moment(iso: string, now = new Date()): string {
  const day = when(iso, now);
  if (!day || new Date(iso).toDateString() === now.toDateString()) return day;
  return `${day}, ${new Date(iso).toLocaleTimeString(currentLanguage(), { hour: 'numeric', minute: '2-digit' })}`;
}

/** Used out of the limit, or just used. */
export function usage(used: number | null | undefined, limit: number | null | undefined): string {
  if (used === null || used === undefined) return '';
  return limit ? t('used', { used: bytes(used), limit: bytes(limit) }) : t('usedNoLimit', { used: bytes(used) });
}

const documentTypes = new Set(['doc', 'docx', 'odt', 'rtf', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'odp']);
const imageTypes = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp']);

export function extension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function isDocument(name: string) {
  return documentTypes.has(extension(name));
}

export function isImage(name: string) {
  return imageTypes.has(extension(name));
}

export type FileKind = 'folder' | 'image' | 'video' | 'audio' | 'sheet' | 'text' | 'archive' | 'file';

export function kindOf(name: string, dir: boolean): FileKind {
  if (dir) return 'folder';
  const ext = extension(name);
  if (imageTypes.has(ext) || ['heic', 'heif', 'svg', 'tif', 'tiff', 'raw', 'dng'].includes(ext)) return 'image';
  if (['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v'].includes(ext)) return 'video';
  if (['mp3', 'flac', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'm4b'].includes(ext)) return 'audio';
  if (['xls', 'xlsx', 'ods', 'csv', 'numbers'].includes(ext)) return 'sheet';
  if (['doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'log', 'pdf', 'pages', 'ppt', 'pptx', 'odp', 'key'].includes(ext)) return 'text';
  if (['zip', 'tar', 'gz', '7z', 'rar', 'xz', 'zst'].includes(ext)) return 'archive';
  return 'file';
}

/** What a computer leaves beside a person's files, which Drive's lists never show: the Finder's and Windows' own files,
 * and the lock file Office makes beside an open document (as leftBehind in Drive's server). */
export function leftBehind(name: string): boolean {
  return ['.ds_store', 'thumbs.db', 'desktop.ini'].includes(name.toLowerCase()) || name.startsWith('._') || name.startsWith('~$');
}

/** A name someone typed, as Drive takes it (no "/", not hidden, not empty). `dots`: it may start with a dot (in an app
 * whose files keep their names, where Drive shows them). */
export function validName(name: string, dots = false): boolean {
  const trimmed = name.trim();
  return !!trimmed && trimmed !== '.' && trimmed !== '..' && !trimmed.includes('/') && (dots || !trimmed.startsWith('.')) && !leftBehind(trimmed)
    && !/[\u0000-\u001f\u007f]/.test(trimmed) && new TextEncoder().encode(trimmed).length <= 255;
}
