import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { parseReleaseVersion } from '../version';
import { SpineAPIError, spineClient } from '../spine/client';
import { releaseCacheFetch } from './cache';
import { canonicalReleaseRepository, releaseAssetURL, uniqueJSON, validReleaseTag } from './core-release';
import { loadProductBlob, productBlobWithinLimit, productAssetURL, verifyProductRelease, type VerifiedProductRelease } from './product-release';
import { ReleaseHostUnavailable, transientDownloadError } from './transient-error';

/**
 * The box's channel index (`youeye.channel.v1`) names the current release of
 * every product on its channel. The Control Panel gets it from Spine (which
 * downloads and caches it) and resolves Pointer through it
 * (the Market is not a product: boxes read it from its own address, see
 * lib/market/market-store.ts). Documents and assets are then plain HTTPS
 * downloads (`releaseAssetURL`: the entry's download base when it names one,
 * else the repository's release-download layout), each checked by SHA-256. No
 * release-listing API is ever called. The index is read leniently, like
 * Spine's: unknown keys and products are ignored (an index may still carry a
 * frozen `market` entry for boxes up to 0.6.10, which neither Spine nor this
 * reader takes), and an invalid entry fails only its own product (`invalid`).
 */

export const RELEASE_CHANNELS = ['dev', 'alpha', 'beta', 'stable'] as const;
export type ReleaseChannelName = (typeof RELEASE_CHANNELS)[number];
export const isReleaseChannel = (value: unknown): value is ReleaseChannelName =>
  typeof value === 'string' && (RELEASE_CHANNELS as readonly string[]).includes(value);

/**
 * The products this reader takes from an index: the System and Pointer. Native apps are Market apps since 0.6.20;
 * their entries, frozen for boxes up to 0.6.19, are skipped like any other product.
 */
export const INDEX_PRODUCTS = ['youeye', 'pointer'] as const;

/**
 * `version` is the release name (display and tag). An entry says nothing
 * about order: releases are ordered by the line and `sequence` of the
 * document it names. A temporary `build` field (for readers up to 0.6.11)
 * is ignored.
 */
export type ChannelEntry = { repository: string; tag: string; version: string; document: string; sha256: string; download_base?: string };
export type ChannelIndex = {
  schema: 'youeye.channel.v1'; channel: ReleaseChannelName; published_at: string; products: Record<string, ChannelEntry>;
  /** Products whose entry this reader could not use, with the reason. */
  invalid: Record<string, string>;
};
export type BoxChannelIndex = { repository: string; channel: ReleaseChannelName; index: ChannelIndex; indexSHA256: string };

const RATE_LIMITED = 'release host refused or rate-limited the request, retrying';

/** HTTP 403/429 from a release host (or Spine's `rate_limited`). Never a network failure. */
export class ReleaseHostRateLimited extends Error {
  override name = 'ReleaseHostRateLimited';
  constructor(detail?: string) { super(detail ? `${RATE_LIMITED} (${detail})` : RATE_LIMITED); }
}
export class ReleaseFileNotFound extends Error { override name = 'ReleaseFileNotFound'; }

/** Classify a non-200 answer from a release host. */
export function releaseHTTPError(status: number, url: string): Error {
  const host = (() => { try { return new URL(url).host; } catch { return url; } })();
  if (status === 403 || status === 429) return new ReleaseHostRateLimited(`HTTP ${status} from ${host}`);
  if (status === 404) return new ReleaseFileNotFound(`Release file not found: ${url}`);
  const message = `Release host ${host} returned HTTP ${status}`;
  return [502, 503, 504].includes(status) ? new ReleaseHostUnavailable(message) : new Error(message);
}

export function isReleaseRateLimited(error: unknown): boolean {
  return error instanceof ReleaseHostRateLimited
    || error instanceof SpineAPIError && error.code === 'rate_limited';
}

/** Short user-facing text for a release lookup failure. */
export function describeReleaseError(error: unknown): string {
  if (isReleaseRateLimited(error)) return RATE_LIMITED;
  return error instanceof Error ? error.message : String(error);
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** HTTPS URL without credentials, query, fragment or trailing slash (matches releasecache.ValidDownloadBase). */
export function validDownloadBase(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512 || value.endsWith('/')) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !!u.host && !u.username && !u.password && !u.search && !u.hash && u.toString().replace(/\/$/, '') === value;
  } catch { return false; }
}

function channelEntry(product: string, value: unknown): ChannelEntry {
  if (!isObject(value)) throw new Error(`Channel index entry ${product} is invalid`);
  const entry = value as ChannelEntry;
  let repository = '';
  try { repository = canonicalReleaseRepository(String(entry.repository)); } catch { /* reported below */ }
  if (repository !== entry.repository || typeof entry.version !== 'string' || !parseReleaseVersion(entry.version) || !validReleaseTag(entry.tag) || typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)
    || entry.download_base !== undefined && !validDownloadBase(entry.download_base)) {
    throw new Error(`Channel index entry ${product} is invalid`);
  }
  const [tag, documentName] = product === 'youeye' ? [`youeye-v${entry.version}`, 'core-release.json']
    : [`v${entry.version}`, 'product-release.json'];
  if (entry.tag !== tag || entry.document !== documentName) throw new Error(`Channel index entry ${product} must name ${tag}/${documentName}`);
  return {
    repository: entry.repository, tag: entry.tag, version: entry.version, document: entry.document, sha256: entry.sha256,
    ...(entry.download_base ? { download_base: entry.download_base } : {}),
  };
}

/** Read an index as Spine does (releasecache.ParseChannelIndex). */
export function parseChannelIndex(value: unknown): ChannelIndex {
  if (!isObject(value)) throw new Error('Unsupported channel index');
  if (value.schema !== 'youeye.channel.v1' || !isReleaseChannel(value.channel) || typeof value.published_at !== 'string' || Number.isNaN(Date.parse(value.published_at))) {
    throw new Error('Unsupported channel index');
  }
  const listed = isObject(value.products) ? value.products : {};
  const products: Record<string, ChannelEntry> = {};
  const invalid: Record<string, string> = {};
  for (const product of INDEX_PRODUCTS) {
    if (!(product in listed)) continue;
    try { products[product] = channelEntry(product, listed[product]); }
    catch (error) { invalid[product] = error instanceof Error ? error.message : String(error); }
  }
  return { schema: 'youeye.channel.v1', channel: value.channel, published_at: value.published_at, products, invalid };
}

export function parseChannelIndexBytes(raw: Buffer): ChannelIndex {
  if (!raw.length || raw.length > 256 * 1024) throw new Error('Channel index size is invalid');
  uniqueJSON(raw.toString('utf8'));
  return parseChannelIndex(JSON.parse(raw.toString('utf8')));
}

export interface ReleaseIndexClient {
  getReleaseIndex(): Promise<{ repository: string; channel: string; index: unknown; index_sha256: string }>;
}

/** The index of the box's channel, through Spine. */
export async function readChannelIndex(client: ReleaseIndexClient = spineClient): Promise<BoxChannelIndex> {
  let answer;
  try { answer = await client.getReleaseIndex(); }
  catch (error) {
    if (isReleaseRateLimited(error)) throw new ReleaseHostRateLimited((error as Error).message);
    throw error;
  }
  const index = parseChannelIndex(answer.index);
  if (!isReleaseChannel(answer.channel) || index.channel !== answer.channel) throw new Error('Spine returned an index for another channel');
  if (!/^[0-9a-f]{64}$/.test(answer.index_sha256)) throw new Error('Spine returned no index digest');
  return { repository: canonicalReleaseRepository(answer.repository), channel: answer.channel, index, indexSHA256: answer.index_sha256 };
}

/** Release-listing APIs are never a box path. Refuse them even if a URL is constructed by mistake. */
export function assertReleaseDownloadURL(url: string): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Release downloads must be exact HTTPS URLs');
  if (/^api\./.test(parsed.hostname) || /\/api\/v\d+\/repos\//.test(parsed.pathname)) throw new Error('Release-listing APIs are not used');
  return parsed;
}

/**
 * A release host may redirect a download anywhere over HTTPS: every release
 * file is checked by SHA-256 (and size), so a CDN move or mirror never ends
 * updates. Leaving HTTPS, credentials, fragments and listing APIs are refused.
 */
function redirectAllowed(_from: URL, to: URL): boolean {
  if (to.protocol !== 'https:' || to.username || to.password || to.hash) return false;
  return !/^api\./.test(to.hostname) && !/\/api\/v\d+\/repos\//.test(to.pathname);
}

/**
 * Back-off per release host after 403/429: 30 s, 60 s, 120 s, … capped at
 * 10 minutes. While it lasts, downloads from that host are not attempted and
 * report rate limiting again; the next successful download clears it.
 */
const backoff = new Map<string, { until: number; delay: number }>();
const FIRST_BACKOFF_MS = 30_000, MAX_BACKOFF_MS = 10 * 60_000;
export function resetReleaseHostBackoff(): void { backoff.clear(); }
function rateLimited(host: string, status: number): Error {
  const delay = Math.min((backoff.get(host)?.delay ?? FIRST_BACKOFF_MS / 2) * 2, MAX_BACKOFF_MS);
  backoff.set(host, { until: Date.now() + delay, delay });
  return new ReleaseHostRateLimited(`HTTP ${status} from ${host}; next attempt in ${Math.round(delay / 1000)} s`);
}

/**
 * Download one release file with a size limit. 403/429 → ReleaseHostRateLimited
 * (with back-off), 404 → ReleaseFileNotFound. The caller verifies the digest.
 */
async function openReleaseDownload(url: string, maximumBytes: number, fetchImpl: typeof fetch, timeoutMs: number): Promise<ReadableStream<Uint8Array>> {
  const initial = assertReleaseDownloadURL(url);
  const waiting = backoff.get(initial.host);
  if (waiting && Date.now() < waiting.until) {
    throw new ReleaseHostRateLimited(`${initial.host}; next attempt in ${Math.ceil((waiting.until - Date.now()) / 1000)} s`);
  }
  let current = initial;
  let response: Response | null = null;
  for (let redirects = 0; ; redirects += 1) {
    response = await fetchImpl(current.toString(), {
      headers: { Accept: 'application/octet-stream', 'User-Agent': 'youeye-control' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location || redirects >= 5) throw new Error('Release download redirect chain is invalid');
    const next = new URL(location, current);
    if (!redirectAllowed(initial, next)) throw new Error('Release download redirect left HTTPS or points at a listing API');
    current = next;
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 403 || response.status === 429) throw rateLimited(initial.host, response.status);
    throw releaseHTTPError(response.status, url);
  }
  backoff.delete(initial.host);
  if ((response.headers.get('content-type') || '').toLowerCase().includes('text/html')) throw new Error(`Release file ${url} returned an HTML page`);
  const declared = Number(response.headers.get('content-length') || '0');
  if (declared > maximumBytes) throw new Error(`Release file ${url} exceeds ${maximumBytes} bytes`);
  if (!response.body) throw new Error(`Release file ${url} has no body`);
  return response.body;
}

export async function downloadReleaseFile(url: string, maximumBytes: number, fetchImpl: typeof fetch = releaseCacheFetch, timeoutMs = 120_000): Promise<Buffer> {
  const body = await openReleaseDownload(url, maximumBytes, fetchImpl, timeoutMs);
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) { await reader.cancel(); throw new Error(`Release file ${url} exceeds ${maximumBytes} bytes`); }
    chunks.push(Buffer.from(value));
  }
  if (!total) throw new Error(`Release file ${url} is empty`);
  return Buffer.concat(chunks, total);
}

export function channelEntryDocumentURL(entry: ChannelEntry): string {
  return releaseAssetURL(entry.repository, entry.tag, { name: entry.document }, entry.download_base);
}

export type ProductResolver = {
  index?: () => Promise<BoxChannelIndex>;
  fetch?: typeof fetch;
};

/**
 * The entry of a product in the box's channel index. Null when the channel
 * has no release of this product yet; throws when its entry is unusable.
 */
export async function channelProductEntry(product: string, options: ProductResolver = {}): Promise<ChannelEntry | null> {
  if (product === 'youeye' || !(INDEX_PRODUCTS as readonly string[]).includes(product)) throw new Error(`${product} is not a channel product`);
  let box: BoxChannelIndex;
  try {
    box = await (options.index ?? readChannelIndex)();
  } catch (error) {
    // No internet on a box set up from an offline installer: the release it brought, when Spine could not get the
    // index from the release host (`unavailable`: no answer, or no index there). A refusal or rate limit, an index
    // Spine or this reader refused, or Spine itself not answering is reported as it is. An older release than the
    // box holds is refused later anyway (the product's sequence floor).
    if (!options.index && error instanceof SpineAPIError && error.code === 'unavailable') {
      const { offlineChannelEntry } = await import('./offline');
      const offline = await offlineChannelEntry(product).catch(() => null);
      if (offline) return offline;
    }
    throw error;
  }
  const entry = box.index.products[product];
  if (!entry) {
    if (box.index.invalid[product]) throw new Error(box.index.invalid[product]);
    return null;
  }
  return entry;
}

/**
 * The release an index entry names: download its release document, check
 * the index digest, then parse and bind it to the entry's repository and tag.
 */
export async function resolveChannelEntry(product: string, entry: ChannelEntry, fetchImpl?: typeof fetch): Promise<VerifiedProductRelease> {
  const raw = await downloadReleaseFile(channelEntryDocumentURL(entry), 1024 * 1024, fetchImpl);
  return verifyChannelEntryDocument(product, entry, raw);
}

/** Check a release document against the index entry that names it (digest, repository, tag, version). */
export function verifyChannelEntryDocument(product: string, entry: ChannelEntry, raw: Buffer): VerifiedProductRelease {
  if (createHash('sha256').update(raw).digest('hex') !== entry.sha256) throw new Error(`${entry.document} of ${entry.tag} differs from the channel index digest`);
  const selected = verifyProductRelease(raw, { product, repository: entry.repository, tag: entry.tag, downloadBase: entry.download_base });
  if (selected.release.version !== entry.version) throw new Error(`${product} release differs from its channel index version`);
  return selected;
}

/**
 * Resolve a product of the box's channel (`channelProductEntry`, then
 * `resolveChannelEntry`). Null when the channel has no release of it yet.
 */
export async function resolveChannelProduct(product: string, options: ProductResolver = {}): Promise<VerifiedProductRelease | null> {
  const entry = await channelProductEntry(product, options);
  return entry ? resolveChannelEntry(product, entry, options.fetch) : null;
}

/** The waits before each further try of a file whose download broke off on the way (`transientDownloadError`). */
export const RELEASE_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000] as const;

/** Tests: the clock of the tries. */
export interface ReleaseRetryClock { sleep: (ms: number) => Promise<void>; now: () => number }
const realClock: ReleaseRetryClock = { sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now: Date.now };

/**
 * Stream one release file to a new local file, counting and hashing on the way,
 * so memory use stays bounded whatever the file's size. The caller checks the
 * returned size and digest. A large file gets time in proportion to its size
 * (at least 256 KiB/s) on top of the usual two minutes. A download that broke
 * off on the way starts again from nothing, up to four times and within that
 * same time.
 */
export async function downloadReleaseFileTo(url: string, path: string, maximumBytes: number,
  fetchImpl: typeof fetch = releaseCacheFetch,
  timeoutMs = 120_000 + Math.ceil(maximumBytes / (256 * 1024)) * 1000,
  clock: ReleaseRetryClock = realClock): Promise<{ bytes: number; sha256: string }> {
  const deadline = clock.now() + timeoutMs;
  for (let attempt = 0; ; attempt += 1) {
    let writing = false;
    try {
      const body = await openReleaseDownload(url, maximumBytes, fetchImpl, Math.max(1, deadline - clock.now()));
      writing = true;
      return await writeReleaseFile(url, body, path, maximumBytes);
    } catch (error) {
      const delay = RELEASE_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !transientDownloadError(error) || clock.now() + delay >= deadline) throw error;
      // Only what this try wrote: a file that was there before is refused (`wx`), and that is no broken download.
      if (writing) await rm(path, { force: true });
      console.warn(`[releases] The download of ${url} broke off (${describeCode(error)}); trying again in ${delay / 1000} s`);
      await clock.sleep(delay);
    }
  }
}

function describeCode(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } }).cause;
  return String((error as { code?: unknown }).code ?? cause?.code ?? 'connection lost');
}

async function writeReleaseFile(url: string, body: ReadableStream<Uint8Array>, path: string, maximumBytes: number): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let total = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.byteLength;
      if (total > maximumBytes) { done(new Error(`Release file ${url} exceeds ${maximumBytes} bytes`)); return; }
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(body as NodeReadableStream<Uint8Array>), counted, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
  if (!total) throw new Error(`Release file ${url} is empty`);
  return { bytes: total, sha256: hash.digest('hex') };
}

/** Download one asset of a verified product release (digest and size checked). */
export function downloadProductAsset(selected: VerifiedProductRelease, name: string, maximumBytes = 1024 * 1024, fetchImpl?: typeof fetch): Promise<Buffer> {
  return loadProductBlob(selected, name, (url, max) => downloadReleaseFile(url, max, fetchImpl), maximumBytes);
}

/**
 * Download one large asset of a verified product release straight to `path`
 * (a new file), checking its size and digest without holding it in memory.
 */
export async function downloadProductAssetTo(selected: VerifiedProductRelease, name: string, path: string, maximumBytes: number, fetchImpl?: typeof fetch): Promise<number> {
  const blob = productBlobWithinLimit(selected, name, maximumBytes);
  const written = await downloadReleaseFileTo(productAssetURL(selected, blob), path, blob.size_bytes, fetchImpl);
  if (written.bytes !== blob.size_bytes || written.sha256 !== blob.sha256) throw new Error('Product artifact differs from its original build digest');
  return written.bytes;
}
