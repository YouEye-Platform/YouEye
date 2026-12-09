import { POINTER_MANAGEMENT_BASE } from './client';
import { parsePointerUIManifest, type PointerUIManifest } from './ui-manifest';

/**
 * The running Pointer's UI manifest, read from its management listener and kept for a short while: Settings → AI's
 * menu, the AI proxy's prefixes and the asset route read it. Null while Pointer is unreachable or names no manifest
 * this Control Panel can load; callers then use their own lists. A Pointer update shows within `FRESH_MS`, and a
 * caller that finds a path missing may ask for a fresh read (`refresh`, at most once per `REFRESH_MS`).
 */
const FRESH_MS = 30_000;
const UNREACHABLE_MS = 5_000;
const REFRESH_MS = 5_000;
const TIMEOUT_MS = 2_000;
const MAX_BYTES = 256 * 1024;

type Entry = { value: PointerUIManifest | null; readAt: number; pending?: Promise<PointerUIManifest | null> };
// Shared by every copy of this module in the process (Next bundles routes and layouts separately).
const CACHE = Symbol.for('youeye.pointer-ui-manifest');
const holder = globalThis as typeof globalThis & { [CACHE]?: { entry?: Entry } };
const cache = holder[CACHE] ??= {};

async function read(fetcher: typeof fetch): Promise<PointerUIManifest | null> {
  const response = await fetcher(`${POINTER_MANAGEMENT_BASE}/_pointer/ui/manifest.json`, {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) return null;
  const text = await response.text();
  if (text.length > MAX_BYTES) return null;
  return parsePointerUIManifest(JSON.parse(text));
}

export async function currentPointerUIManifest(options: { refresh?: boolean; fetcher?: typeof fetch; now?: number } = {}) {
  const now = options.now ?? Date.now();
  const entry = cache.entry;
  if (entry?.pending) return entry.pending;
  const age = entry ? now - entry.readAt : Infinity;
  const fresh = entry && age < (entry.value ? FRESH_MS : UNREACHABLE_MS) && !(options.refresh && age >= REFRESH_MS);
  if (fresh) return entry.value;
  const pending = read(options.fetcher ?? fetch).catch(() => null);
  cache.entry = { value: entry?.value ?? null, readAt: entry?.readAt ?? 0, pending };
  const value = await pending;
  cache.entry = { value, readAt: now };
  return value;
}

/** Forget the cached manifest (tests). */
export function resetPointerUIManifestCache() {
  delete cache.entry;
}

/**
 * The manifest's sections for a page render, or null (the fallback menu) when they are not known within `budgetMs`:
 * a slow or stopped Pointer never holds Settings up. The read goes on and fills the cache for the next render.
 */
export async function pointerSectionsForRender(budgetMs = 400) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), budgetMs); });
  try {
    return await Promise.race([currentPointerUIManifest().then(manifest => manifest?.sections ?? null), late]);
  } finally {
    clearTimeout(timer);
  }
}
