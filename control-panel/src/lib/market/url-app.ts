/**
 * Apps added by URL: fetch `youeye-app.yaml` and its setup files (relative to the manifest URL)
 * from a public HTTPS server, then parse them with the one app-format parser.
 *
 * Security: HTTPS only, no credentials in the URL, internal host names refused, and the host is
 * resolved first: every address it resolves to must be public (not private, loopback,
 * link-local, CGNAT, unique-local, multicast, reserved or a cloud metadata address). The request
 * connects to that checked address only (no second DNS lookup) and the connected peer address
 * is checked again. An address the owner typed and marked as on their home network (`homeNetwork`)
 * may also be a private home or VPN address, never one of the box's own (`AddressScope`). Redirects are refused, 1 MiB per file, 5 s of silence at most, 20 s per file and 60 s for the
 * whole app (a server that sends a body slowly, or names many setup files, cannot hold a request open).
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import type { IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest, type Agent as HttpsAgent } from 'node:https';
import { isIP } from 'node:net';
import {
  blockedAddress, checkedAddress, homeNetworkBlockedAddress, pinnedLookup, refusedAddress, PUBLIC_ADDRESSES,
  type AddressPolicy, type BoxNetworks, type ResolvedHost,
} from '../../../../shared/public-address';
import { CONTAINER_DOMAIN } from './constants';
import { fetchApp } from './app-format/compile';
import { MAX_DOCUMENT_BYTES } from './app-format/parse';
import type { AppManifest } from './types';

const FETCH_TIMEOUT_MS = 5000;
/** One file, headers to last byte: 1 MiB at 50 kB/s. */
export const URL_APP_FILE_DEADLINE_MS = 20_000;
/** The manifest and every setup file it names, together. */
export const URL_APP_DEADLINE_MS = 60_000;
const TOO_SLOW = 'The app could not be read in time: its server answers too slowly';

const INTERNAL_NAMES = [/^localhost$/i, /\.local$/i, /\.internal$/i, /\.incus$/i, /\.test$/i, /\.localhost$/i];
/** Names of the box itself and of its containers: refused for home-network sources too. */
const BOX_NAMES = [/^localhost$/i, /\.localhost$/i, /\.incus$/i];

/** Host names that are internal by name alone (addresses are checked after resolving). */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host)) return blockedAddress(host) !== null;
  return INTERNAL_NAMES.some((pattern) => pattern.test(host)) || host.endsWith(`.${CONTAINER_DOMAIN}`);
}

/**
 * Host names a home-network source may not have, by name alone: the box's own names and its containers'
 * (`localhost`, `.incus`, the container domain), and literal addresses no home network uses (loopback, link-local,
 * metadata, reserved). A home network's own names (`forge.lan`, `nas.local`, `git.home.arpa`) pass; what they resolve
 * to is checked after resolving, against the box's own networks too.
 */
export function isBoxInternalHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (isIP(host)) return homeNetworkBlockedAddress(host, { addresses: [], subnets: [] }) !== null;
  return BOX_NAMES.some((pattern) => pattern.test(host)) || host === CONTAINER_DOMAIN || host.endsWith(`.${CONTAINER_DOMAIN}`);
}

// ─── Address policy (shared/public-address.ts) ────────────

export { blockedAddress, pinnedLookup };
export type { ResolvedHost };

export type Resolver = (hostname: string) => Promise<string[]>;

export const systemResolver: Resolver = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/**
 * Where an address may point. Public servers only, unless `homeNetwork`: the owner typed the address and said it is on
 * their home network (a market's record or an Added app's remembers it). Never set from an "Add to YouEye" link.
 */
export interface AddressScope {
  homeNetwork?: boolean;
}

/** The box's own networks (`lib/incus/box-networks.ts`); tests replace it. */
export type BoxNetworksReader = () => Promise<BoxNetworks>;

const incusBoxNetworks: BoxNetworksReader = async () => (await import('../incus/box-networks')).readBoxNetworks();

/** The policy for `scope`: the box's own networks are read once, for a home-network address. */
export async function addressPolicy(scope: AddressScope = {}, boxNetworks: BoxNetworksReader = incusBoxNetworks): Promise<AddressPolicy> {
  if (!scope.homeNetwork) return PUBLIC_ADDRESSES;
  try {
    return { kind: 'home-network', box: await boxNetworks() };
  } catch (error) {
    throw new UrlAppError(error instanceof Error ? error.message : "This box's own networks could not be read");
  }
}

/** Resolve `hostname`; every address must be public. Returns the address to connect to. */
export async function resolvePublicHost(hostname: string, resolve: Resolver = systemResolver): Promise<ResolvedHost> {
  return resolveAllowedHost(hostname, PUBLIC_ADDRESSES, resolve);
}

/**
 * Resolve `hostname`; every address must be allowed by `policy`. Returns the address to connect to, carrying the
 * policy so the connected peer is checked by it again.
 */
export async function resolveAllowedHost(hostname: string, policy: AddressPolicy, resolve: Resolver = systemResolver): Promise<ResolvedHost> {
  const host = hostname.replace(/^\[|\]$/g, '');
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await resolve(host);
  } catch {
    throw new UrlAppError(`Could not resolve ${host}`);
  }
  if (addresses.length === 0) throw new UrlAppError(`Could not resolve ${host}`);
  const checked = checkedAddress(host, addresses, policy);
  if ('refused' in checked) {
    throw new UrlAppError(policy.kind === 'home-network'
      ? `URL must point to a server on your home network or a public one: ${checked.refused}`
      : `URL must point to a public server: ${checked.refused}`);
  }
  return policy.kind === 'home-network' ? { ...checked.pinned, policy } : checked.pinned;
}

// ─── Fetch ────────────────────────────────────────────────

/** An error message when `url` may not be fetched (before resolving), or null. */
export function validateAppUrl(url: string, scope: AddressScope = {}): string | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return 'Invalid URL format'; }
  if (parsed.protocol !== 'https:') return 'Only HTTPS URLs are allowed';
  if (scope.homeNetwork) {
    if (isBoxInternalHostname(parsed.hostname)) return 'URL must not point to this box itself or to an address no home network uses';
  } else if (isPrivateHostname(parsed.hostname)) {
    return 'URL must point to a public server (private/internal addresses are blocked; for a server on your home network, say so)';
  }
  if (parsed.username || parsed.password) return 'URLs with embedded credentials are not allowed';
  return null;
}

/**
 * The manifest URL an "add by URL" address stands for. A repository address is read as its `youeye-app.yaml`:
 * `https://github.com/<owner>/<repo>` from raw.githubusercontent.com, `https://<forge>/<owner>/<repo>` (Forgejo, Gitea)
 * from its `main` branch. Anything else, and any address of a `.yaml`/`.yml` file, is used as it is.
 */
export function resolveAppManifestUrl(input: string, scope: AddressScope = {}): string {
  const github = input.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+?)\/?$/);
  if (github && !/\.ya?ml$/i.test(github[2])) {
    return `https://raw.githubusercontent.com/${github[1]}/${github[2]}/main/youeye-app.yaml`;
  }
  try {
    const repository = new URL(input);
    const parts = repository.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/');
    if (repository.protocol === 'https:' && !repository.username && !repository.password &&
        !repository.search && !repository.hash && parts.length === 2 && parts.every(Boolean) &&
        !/\.ya?ml$/i.test(parts[1]) &&
        !(scope.homeNetwork ? isBoxInternalHostname(repository.hostname) : isPrivateHostname(repository.hostname))) {
      return `${repository.origin}/${parts.map(encodeURIComponent).join('/')}/raw/branch/main/youeye-app.yaml`;
    }
  } catch {
    // Not a URL: validateAppUrl says why.
  }
  return input;
}

export class UrlAppError extends Error {
  /** `cause`: the transport's own error, kept for callers that tell a network hiccup from a refusal (market-fetch.ts). */
  constructor(message: string, readonly details: string[] = [], options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UrlAppError';
  }
}

export interface PinnedResponse {
  status: number;
  contentType: string;
  body: string;
}

/**
 * One HTTPS GET to `url`, connecting only to `pinned` (TLS still verifies the host name). `deadlineMs` is the time
 * the whole request may take (the rest of the app's time when that is less than a file's).
 */
export type PinnedGet = (url: URL, pinned: ResolvedHost, deadlineMs?: number) => Promise<PinnedResponse>;

export interface PinnedRequestOptions {
  headers: Record<string, string>;
  /** The body is refused when it is (or announces itself as) larger; reading stops at the limit. */
  maxBytes: number;
  /** Idle time on the connection. */
  timeoutMs: number;
  /** The whole request, headers to last byte; none when omitted. */
  deadlineMs?: number;
  /** Error texts: what the caller's file is called. */
  messages: { tooLarge: string; timeout: string; failed: string };
  /**
   * A connection pool that is used for this one checked address only (the caller creates it for `pinned` and
   * closes it). Without it every request opens a fresh connection: a pooled socket could belong to another resolution.
   */
  agent?: HttpsAgent;
}

export interface PinnedBytesResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/**
 * One HTTPS GET to `url` that connects only to `pinned` (no second DNS lookup; TLS still verifies the host name),
 * checks the connected peer address again, never follows a redirect and never reads more than `maxBytes`.
 */
export function pinnedHttpsRequest(url: URL, pinned: ResolvedHost, options: PinnedRequestOptions): Promise<PinnedBytesResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | null, value?: PinnedBytesResponse) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      if (error) reject(error); else resolve(value!);
    };
    const request = httpsRequest(url, {
      method: 'GET',
      agent: options.agent ?? false,
      lookup: pinnedLookup(pinned),
      ...(isIP(url.hostname.replace(/^\[|\]$/g, '')) ? {} : { servername: url.hostname }),
      headers: options.headers,
    }, (response) => {
      const peer = response.socket.remoteAddress ?? '';
      if (peer !== pinned.address || refusedAddress(peer, pinned.policy)) {
        request.destroy();
        finish(new UrlAppError('The server connection did not go to the checked address'));
        return;
      }
      const declared = Number(response.headers['content-length'] ?? '0');
      if (declared > options.maxBytes) {
        request.destroy();
        finish(new UrlAppError(options.messages.tooLarge));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > options.maxBytes) {
          request.destroy();
          finish(new UrlAppError(options.messages.tooLarge));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => finish(null, { status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on('error', (error) => finish(error));
    });
    request.setTimeout(options.timeoutMs, () => request.destroy(new UrlAppError(options.messages.timeout)));
    if (options.deadlineMs) deadline = setTimeout(() => request.destroy(new UrlAppError(options.messages.timeout)), options.deadlineMs);
    request.on('error', (error) => finish(error instanceof UrlAppError ? error : new UrlAppError(options.messages.failed, [], { cause: error })));
    request.end();
  });
}

const pinnedHttpsGet: PinnedGet = async (url, pinned, deadlineMs = URL_APP_FILE_DEADLINE_MS) => {
  const response = await pinnedHttpsRequest(url, pinned, {
    headers: { Accept: 'text/yaml, application/yaml, text/plain, */*', 'User-Agent': 'YouEye-Market/1.0' },
    maxBytes: MAX_DOCUMENT_BYTES,
    timeoutMs: FETCH_TIMEOUT_MS,
    deadlineMs: Math.max(1, Math.min(deadlineMs, URL_APP_FILE_DEADLINE_MS)),
    messages: {
      tooLarge: 'A manifest file exceeds the 1 MiB limit',
      timeout: 'Request timed out (the server was silent for 5 s, or the file took longer than 20 s)',
      failed: 'Failed to fetch the app manifest',
    },
  });
  return { status: response.status, contentType: String(response.headers['content-type'] ?? ''), body: response.body.toString('utf8') };
};

export interface UrlFetchDeps {
  resolve: Resolver;
  get: PinnedGet;
  /** The box's own networks, read for a home-network address (`lib/incus/box-networks.ts` when omitted). */
  boxNetworks?: BoxNetworksReader;
  /** Tests: other times than `URL_APP_FILE_DEADLINE_MS` and `URL_APP_DEADLINE_MS`. */
  fileDeadlineMs?: number;
  deadlineMs?: number;
}

const defaultDeps: UrlFetchDeps = { resolve: systemResolver, get: pinnedHttpsGet };

/** `work`, or a `UrlAppError` once `ms` have passed (whatever the resolver or the transport does). */
function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  work.catch(() => {});
  if (!(ms > 0)) return Promise.reject(new UrlAppError(TOO_SLOW));
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new UrlAppError(TOO_SLOW)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * One file; null when the server says it does not exist (404). `deadlineAt` is when the whole app must have arrived.
 * `policy` is the app's (`addressPolicy`), read once for all its files.
 */
async function fetchText(
  url: string, required: boolean, deps: UrlFetchDeps, deadlineAt: number, policy: AddressPolicy,
): Promise<string | null> {
  const problem = validateAppUrl(url, { homeNetwork: policy.kind === 'home-network' });
  if (problem) throw new UrlAppError(problem);
  const parsed = new URL(url);
  const left = Math.min(deps.fileDeadlineMs ?? URL_APP_FILE_DEADLINE_MS, deadlineAt - Date.now());
  const response = await inTime((async () => {
    const pinned = await resolveAllowedHost(parsed.hostname, policy, deps.resolve);
    return deps.get(parsed, pinned, left);
  })(), left);
  if (response.status === 404 && !required) return null;
  if (response.status >= 300 && response.status < 400) {
    throw new UrlAppError(`Failed to fetch ${parsed.pathname}: HTTP ${response.status} (redirects are not followed)`);
  }
  if (response.status < 200 || response.status >= 300) throw new UrlAppError(`Failed to fetch ${parsed.pathname}: HTTP ${response.status}`);
  if (response.contentType.toLowerCase().includes('text/html')) {
    throw new UrlAppError('The URL returned an HTML document, not YAML');
  }
  if (Buffer.byteLength(response.body, 'utf8') > MAX_DOCUMENT_BYTES) throw new UrlAppError('A manifest file exceeds the 1 MiB limit');
  return response.body;
}

/**
 * Fetch and strictly parse an app (manifest + setup files) from its manifest URL. `scope.homeNetwork`: the owner typed
 * the address and said it is on their home network (or the Added app remembers that they did).
 */
export async function fetchUrlApp(manifestUrl: string, deps: UrlFetchDeps = defaultDeps, scope: AddressScope = {}): Promise<AppManifest> {
  const deadlineAt = Date.now() + (deps.deadlineMs ?? URL_APP_DEADLINE_MS);
  // Checked by name first: nothing of the box is read for an address that is refused anyway.
  const problem = validateAppUrl(manifestUrl, scope);
  if (problem) throw new UrlAppError(problem);
  const policy = await inTime(addressPolicy(scope, deps.boxNetworks), deadlineAt - Date.now());
  const manifest = await fetchText(manifestUrl, true, deps, deadlineAt, policy);
  if (!manifest) throw new UrlAppError('The app manifest is empty');
  try {
    // Read as a market's manifest: a native app added by URL must pin its package (source.package).
    return await fetchApp(manifest, (name) => fetchText(new URL(name, manifestUrl).toString(), false, deps, deadlineAt, policy), { market: true });
  } catch (error) {
    if (error instanceof UrlAppError) throw error;
    const issues = (error as { issues?: string[] }).issues;
    throw new UrlAppError('Invalid app manifest', issues ?? [error instanceof Error ? error.message : String(error)]);
  }
}
