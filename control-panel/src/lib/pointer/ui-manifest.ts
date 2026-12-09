/**
 * Pointer's UI manifest (`/_pointer/ui/manifest.json`, served to the browser at `/api/pointer-ui/manifest.json`).
 * Contract 1 names the module and its stylesheets; since Pointer's shared-screens release it may also list its screens
 * (`sections`) and the management API prefixes they call (`api`), so Settings → AI follows Pointer's own release. Both
 * are optional: without them (an older Pointer) the Control Panel keeps its own lists. Nothing here grants access: the
 * API proxy still needs the session, CSRF and the per-user assertion, and Pointer checks every operation itself.
 * Shared by the server (menu, API proxy, assets) and the browser (the console): no server imports.
 */

export const POINTER_SECTION_ICONS = [
  'box', 'chart', 'clock', 'eye', 'flask', 'key', 'layers', 'plug', 'route', 'search', 'settings', 'shield', 'sparkles', 'star',
] as const;
export type PointerSectionIcon = (typeof POINTER_SECTION_ICONS)[number];
/** Drawn for an icon name this Control Panel does not know. */
export const DEFAULT_SECTION_ICON: PointerSectionIcon = 'sparkles';

/** One Settings → AI menu entry from the manifest. `href` and `also` are Pointer paths (`/models`). */
export type PointerSection = {
  id: string;
  href: string;
  /** Label per interface language; `en` is always there. */
  label: Record<string, string>;
  icon: PointerSectionIcon;
  admin: boolean;
  also: string[];
};

export type PointerUIManifest = {
  contract: 1;
  react: '19';
  entry: string;
  stylesheet: string;
  fonts: string;
  /** Further hashed files the manifest names (served by the asset route). */
  assets: string[];
  /** Null: the manifest lists no screens (an older Pointer); the Control Panel's own menu applies. */
  sections: PointerSection[] | null;
  /** Null: no `api` list; the Control Panel's own prefixes apply. */
  api: string[] | null;
};

export const MAX_SECTIONS = 24;
export const MAX_LABEL_LENGTH = 40;
const MAX_API_PREFIXES = 64;
const SEGMENT = /^\/[a-z0-9][a-z0-9-]{0,31}$/;
/** A content-addressed file of Pointer's UI: a name, a dash and 16 hex digits, optionally in one folder. */
export const HASHED_UI_ASSET = /^(?:[a-z0-9][a-z0-9-]{0,31}\/)?[a-z0-9][a-z0-9-]{0,31}-[a-f0-9]{16}\.(?:js|css|json|svg|woff2?)$/;
const API_PREFIX = /^\/api(?:\/[a-z0-9][a-z0-9-]{0,63}){1,4}$/;
/**
 * Never reachable through the AI proxy, whatever a manifest says: the platform API (the Control Panel's own
 * credential, backups and identity moves), sign-in and identity routes, backups.
 */
export const REFUSED_API_PREFIXES = ['/api/platform', '/api/auth', '/api/oauth', '/api/identity', '/api/backup', '/api/backups'];

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** A manifest API prefix the proxy may allow: `/api/<name>[/…]`, plain segments, never a refused route or above one. */
export function allowedManifestApiPrefix(prefix: unknown): prefix is string {
  return typeof prefix === 'string' && API_PREFIX.test(prefix)
    && !REFUSED_API_PREFIXES.some(refused => under(prefix, refused) || under(refused, prefix));
}

function label(value: unknown): Record<string, string> | null {
  if (!record(value)) return null;
  const labels: Record<string, string> = {};
  for (const [locale, text] of Object.entries(value)) {
    if (!/^[a-z]{2}(?:-[A-Z]{2})?$/.test(locale) || typeof text !== 'string') continue;
    const trimmed = text.replace(/\s+/g, ' ').trim();
    if (trimmed && trimmed.length <= MAX_LABEL_LENGTH) labels[locale] = trimmed;
  }
  return labels.en ? labels : null;
}

function sections(value: unknown): PointerSection[] | null {
  if (!Array.isArray(value)) return null;
  const ids = new Set<string>(), paths = new Set<string>();
  const accepted: Array<PointerSection & { order: number; index: number }> = [];
  value.forEach((raw, index) => {
    if (!record(raw) || accepted.length >= MAX_SECTIONS) return;
    const labels = label(raw.label);
    const also = raw.also === undefined ? [] : raw.also;
    if (typeof raw.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(raw.id) || ids.has(raw.id)
      || typeof raw.path !== 'string' || !SEGMENT.test(raw.path) || !labels
      || !Array.isArray(also) || also.length > 8 || !also.every(path => typeof path === 'string' && SEGMENT.test(path))
      || (raw.admin !== undefined && typeof raw.admin !== 'boolean')
      || (raw.order !== undefined && (typeof raw.order !== 'number' || !Number.isFinite(raw.order)))) return;
    const own = [raw.path, ...(also as string[])];
    if (own.some(path => paths.has(path)) || new Set(own).size !== own.length) return;
    ids.add(raw.id);
    for (const path of own) paths.add(path);
    const icon = (POINTER_SECTION_ICONS as readonly string[]).includes(raw.icon as string)
      ? raw.icon as PointerSectionIcon : DEFAULT_SECTION_ICON;
    accepted.push({ id: raw.id, href: raw.path, label: labels, icon, admin: raw.admin === true, also: also as string[],
      order: typeof raw.order === 'number' ? raw.order : index, index });
  });
  if (!accepted.length) return null;
  return accepted.sort((a, b) => a.order - b.order || a.index - b.index)
    .map(({ id, href, label, icon, admin, also }) => ({ id, href, label, icon, admin, also }));
}

/**
 * The manifest, or null when it is not one this Control Panel can load (contract 1, React 19, hashed file names).
 * Invalid optional entries are left out one by one; a `sections` list with none left is the same as none.
 */
export function parsePointerUIManifest(value: unknown): PointerUIManifest | null {
  if (!record(value) || value.contract !== 1 || value.react !== '19'
    || typeof value.entry !== 'string' || !/^entry-[a-f0-9]{16}\.js$/.test(value.entry)
    || typeof value.stylesheet !== 'string' || !/^styles-[a-f0-9]{16}\.css$/.test(value.stylesheet)
    || typeof value.fonts !== 'string' || !/^fonts-[a-f0-9]{16}\.css$/.test(value.fonts)) return null;
  const assets = Array.isArray(value.assets)
    ? value.assets.filter((name): name is string => typeof name === 'string' && HASHED_UI_ASSET.test(name)).slice(0, 64) : [];
  const api = Array.isArray(value.api)
    ? [...new Set(value.api.slice(0, MAX_API_PREFIXES).filter(allowedManifestApiPrefix))] : null;
  return { contract: 1, react: '19', entry: value.entry, stylesheet: value.stylesheet, fonts: value.fonts, assets,
    sections: sections(value.sections), api };
}

/** The label in `locale` (`de-CH` → `de`), else English. */
export function sectionLabel(section: Pick<PointerSection, 'label'>, locale: string) {
  return section.label[locale] ?? section.label[locale.split('-')[0]] ?? section.label.en;
}
