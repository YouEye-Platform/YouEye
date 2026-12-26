import { createHash } from 'node:crypto';

import { readJSON, writeJSON, statePath } from '@/lib/storage/json-store';
import { manifestToMarketApp } from './catalog';
import { loadApp } from './app-format/compile';
import { fetchUrlApp, type AddressScope } from './url-app';
import type { AppManifest, FrozenAppSource, MarketApp } from './types';

const STORE_PATH = statePath('direct-market-apps.json');

export interface DirectMarketApp {
  sourceId: string;
  manifestUrl: string;
  /**
   * The owner typed the address and said it is on their home network (or VPN): its manifest may be read from a private
   * address, never from one of the box's own networks (`AddressScope` in url-app.ts). Updates read it the same way.
   * Entries without it (all from before it existed) are read from public servers only.
   */
  homeNetworkAddress?: true;
  manifestDigest: string;
  manifest: AppManifest;
  addedAt: string;
  updatedAt: string;
}

/** Stored entries keep the app source; the model is compiled from it on every read. */
interface StoredDirectMarketApp extends Omit<DirectMarketApp, 'manifest'> {
  source: Pick<FrozenAppSource, 'manifest' | 'setups'>;
}

interface DirectMarketAppStore {
  schemaVersion: 1;
  entries: Record<string, StoredDirectMarketApp>;
}

function compileEntry(entry: StoredDirectMarketApp): DirectMarketApp | null {
  try {
    const { source, homeNetworkAddress, ...rest } = entry;
    // Only `true` counts (a hand-edited or later value reads as public-only).
    return { ...rest, ...(homeNetworkAddress === true ? { homeNetworkAddress } : {}), manifest: loadApp(source, { market: true }) };
  } catch {
    return null;
  }
}

function sourceIdFor(url: string): string {
  return `direct:${createHash('sha256').update(url).digest('hex').slice(0, 24)}`;
}

/** The source id an app added from this manifest URL has (or would have): `direct:` plus a hash of the URL. */
export function directSourceIdFor(manifestUrl: string): string {
  return sourceIdFor(new URL(manifestUrl).toString());
}

/** The stored apps; a file without an `entries` object (an empty `{}`, say) holds none rather than failing every read. */
async function loadStore(): Promise<DirectMarketAppStore> {
  const entries = (await readJSON<Partial<DirectMarketAppStore>>(STORE_PATH))?.entries;
  return { schemaVersion: 1, entries: entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {} };
}

/** Where an Added app's manifest may be read from: its home-network mark. */
export function directAppScope(entry: Pick<DirectMarketApp, 'homeNetworkAddress'> | null | undefined): AddressScope {
  return entry?.homeNetworkAddress === true ? { homeNetwork: true } : {};
}

/**
 * Save an Added app (what the owner agreed to). `homeNetworkAddress`: whether the address was read as on the home
 * network (`true` or `false` sets it; omitted keeps what the entry had).
 */
export async function saveDirectMarketApp(input: {
  manifestUrl: string;
  manifest: AppManifest;
  homeNetworkAddress?: boolean;
}): Promise<DirectMarketApp> {
  const manifestUrl = new URL(input.manifestUrl).toString();
  const frozen = input.manifest.frozen;
  if (!frozen) throw new Error('Added app has no manifest source');
  const sourceId = sourceIdFor(manifestUrl);
  const store = await loadStore();
  const existing = store.entries[sourceId];
  const now = new Date().toISOString();
  const homeNetwork = input.homeNetworkAddress ?? existing?.homeNetworkAddress === true;
  const entry: StoredDirectMarketApp = {
    sourceId,
    manifestUrl,
    ...(homeNetwork ? { homeNetworkAddress: true as const } : {}),
    manifestDigest: frozen.digest,
    source: { manifest: frozen.manifest, setups: frozen.setups },
    addedAt: existing?.addedAt ?? now,
    updatedAt: now,
  };
  store.entries[sourceId] = entry;
  await writeJSON(STORE_PATH, store);
  const { source: _source, ...rest } = entry;
  return { ...rest, manifest: input.manifest };
}

export async function listDirectMarketApps(): Promise<DirectMarketApp[]> {
  const store = await loadStore();
  return Object.values(store.entries)
    .map(compileEntry)
    .filter((entry): entry is DirectMarketApp => entry !== null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export async function getDirectMarketApp(sourceId: string, appId?: string): Promise<DirectMarketApp | null> {
  if (!sourceId.startsWith('direct:')) return null;
  const stored = (await loadStore()).entries[sourceId];
  const entry = stored ? compileEntry(stored) : null;
  if (entry && appId && entry.manifest.metadata.id !== appId) return null;
  return entry;
}

export async function removeDirectMarketApp(sourceId: string): Promise<boolean> {
  const store = await loadStore();
  if (!store.entries[sourceId]) return false;
  delete store.entries[sourceId];
  await writeJSON(STORE_PATH, store);
  return true;
}

/**
 * The current manifest at an Added app's URL, checked but NOT saved: an update asks again before it runs changed
 * setup files, so the stored copy (what the owner agreed to) is replaced only after the update (`saveDirectMarketApp`).
 */
export async function fetchDirectMarketAppUpdate(sourceId: string): Promise<{ entry: DirectMarketApp; manifest: AppManifest }> {
  const entry = await getDirectMarketApp(sourceId);
  if (!entry) throw new Error('Added app source no longer exists');
  let manifest: AppManifest;
  try {
    manifest = await fetchUrlApp(entry.manifestUrl, undefined, directAppScope(entry));
  } catch (error) {
    throw new Error(`Added app manifest no longer validates: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (manifest.metadata.id !== entry.manifest.metadata.id) {
    throw new Error('Added app source changed its app identity');
  }
  return { entry, manifest };
}

export function directMarketAppToMarketApp(entry: DirectMarketApp): MarketApp {
  return {
    ...manifestToMarketApp(entry.manifest),
    // Nobody checked its picture for dark mode.
    iconDarkUrl: 'tile',
    catalogKey: `${entry.sourceId}:app:${entry.manifest.metadata.id}`,
    sourceId: entry.sourceId,
    sourceName: 'Added',
    sourceRepoUrl: entry.manifestUrl,
    ...(entry.homeNetworkAddress ? { sourceOnHomeNetwork: true } : {}),
    manifestPath: entry.manifestUrl,
    manifestDigest: entry.manifestDigest,
    // The one install confirmation names where the app comes from and what it runs: a sidecar's image for a GPU too
    // (`gpu.images`), which it runs on a box with that GPU.
    images: entry.manifest.containers.filter((container) => container.type === 'oci').flatMap((container) => [
      container.image,
      ...Object.values(container.gpu?.images ?? {}).filter((image): image is string => typeof image === 'string'),
    ]),
  };
}

export async function listDirectMarketAppViews(): Promise<MarketApp[]> {
  return (await listDirectMarketApps()).map(directMarketAppToMarketApp);
}
