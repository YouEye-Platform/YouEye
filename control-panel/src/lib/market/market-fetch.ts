/**
 * Fetching the files of a market (`youeye.market.v1`, market-format.ts) from its HTTPS address.
 *
 * Every market is fetched this way, the official one included. The address rules are those of
 * apps added by URL (url-app.ts, whose resolver and pinned request this module uses): HTTPS only,
 * no credentials, internal host names refused, the host resolved first and every address it
 * resolves to public, the connection made to that checked address only, the peer address checked
 * again, and no redirect ever followed. A market the owner typed and marked as on their home network
 * (`home_network_address` on its source) may also be on a private home or VPN address, never on one of the box's own
 * networks (`AddressScope` in url-app.ts).
 *
 * Bodies are bytes. Each kind of file has its limit (`MARKET_LIMITS`): a larger `content-length`
 * is refused before the body is read, and a body without one is cut at the limit. Only the paths
 * the format defines can be asked for (`marketFileURL`). The caller checks every hash.
 */

import { Agent } from 'node:https';
import { MARKET_LIMITS, MARKET_POINTER_FILE, marketFileURL, normalizeMarketAddress } from './market-format';
import {
  addressPolicy, pinnedHttpsRequest, resolveAllowedHost, systemResolver, validateAppUrl,
  type AddressScope, type BoxNetworksReader, type ResolvedHost, type Resolver,
} from './url-app';

export type MarketFileKind = keyof typeof MARKET_LIMITS;

const IDLE_TIMEOUT_MS = 10_000;
/**
 * Headers to last byte, per file. A picture may be 5 MiB on a slow line. A refresh fetches many files: the time all
 * of them may take together is the store's (`MARKET_REFRESH_DEADLINE_MS`), which closes the session when it is over.
 */
const DEADLINE_MS: Record<MarketFileKind, number> = { pointer: 20_000, index: 60_000, bundle: 30_000, file: 90_000 };
const USER_AGENT = 'YouEye-Market/1.0';
/**
 * The waits before the second and the third try of a name lookup or a file whose connection failed on the way: a DNS
 * failure, a reset connection or a TLS handshake that broke off. A market host can hiccup between good answers; one
 * hiccup should not fail a whole refresh. The reader's deadline still bounds it all: a closed session tries no more.
 */
export const MARKET_RETRY_DELAYS_MS = [1_000, 3_000] as const;

/** Connection failures worth another try. A certificate that does not match or is not trusted is never one. */
const TRANSIENT_CONNECTION_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE']);

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : '';
}

/**
 * Whether a failed GET broke off on the way (reset, or a TLS handshake that failed: `ERR_SSL_…`, such as an
 * "unrecognized name" alert) and may answer on another try. Certificate checks (`ERR_TLS_CERT_…`, `CERT_…`,
 * `UNABLE_TO_VERIFY_…`, self-signed), timeouts, size limits and HTTP answers are final.
 */
export function transientConnectionError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 3; current = (current as { cause?: unknown }).cause, depth++) {
    const code = errorCode(current);
    if (TRANSIENT_CONNECTION_CODES.has(code) || code.startsWith('ERR_SSL_')) return true;
  }
  return false;
}

/** A market file could not be fetched (address refused, network, HTTP status, size). The message is safe to show. */
export class MarketFetchError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'MarketFetchError';
  }
}

export interface MarketGetRequest {
  headers: Record<string, string>;
  maxBytes: number;
  what: string;
  kind: MarketFileKind;
  agent?: Agent;
}

export interface MarketGetResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** One GET of a market file, connecting only to `pinned`. Tests replace it. */
export type MarketGet = (url: URL, pinned: ResolvedHost, request: MarketGetRequest) => Promise<MarketGetResponse>;

export interface MarketFetchDeps {
  resolve?: Resolver;
  get?: MarketGet;
  /** The box's own networks, read for a home-network market (`lib/incus/box-networks.ts` when omitted). */
  boxNetworks?: BoxNetworksReader;
  /** Tests: the wait between tries (`MARKET_RETRY_DELAYS_MS`). */
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref?.(); });

const pinnedMarketGet: MarketGet = (url, pinned, request) => pinnedHttpsRequest(url, pinned, {
  headers: request.headers,
  maxBytes: request.maxBytes,
  timeoutMs: IDLE_TIMEOUT_MS,
  deadlineMs: DEADLINE_MS[request.kind],
  agent: request.agent,
  messages: {
    tooLarge: `${request.what} is larger than the ${request.maxBytes} bytes allowed`,
    timeout: `${request.what}: the market did not answer in time`,
    failed: `${request.what} could not be fetched`,
  },
});

export type MarketFile =
  | { status: 'ok'; bytes: Buffer; etag?: string }
  /** Only for a request that sent `etag`: the market still has that file. */
  | { status: 'not-modified' };

export interface MarketFileRequest {
  /** Sent as `If-None-Match` (market.json only). */
  etag?: string;
  /** A tighter limit than the kind's (the size the pointer or index recorded). */
  maxBytes?: number;
}

/**
 * The files of one market over one checked address. The host is resolved once, when the session
 * opens; every request of the session connects to that address and shares a small connection
 * pool, so a refresh costs one TLS handshake instead of one per file. `close()` ends the pool.
 */
export interface MarketSession {
  readonly address: string;
  get(path: string, kind: MarketFileKind, request?: MarketFileRequest): Promise<MarketFile>;
  close(): void;
}

function header(headers: MarketGetResponse['headers'], name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Why a market at `address` (normalised) may not be fetched from, before resolving: an internal host by name or literal address. */
function marketAddressProblem(address: string, scope: AddressScope): string | null {
  if (!validateAppUrl(address, scope)) return null;
  return scope.homeNetwork
    ? 'A market address must not point to this box itself or to an address no home network uses'
    : 'A market address must point to a public server';
}

/**
 * Open a session on the market at `address` (any form `normalizeMarketAddress` accepts). `scope.homeNetwork`: the
 * owner typed the address and marked the market as on their home network. Throws `MarketFetchError`.
 */
export async function openMarketSession(address: string, deps: MarketFetchDeps = {}, scope: AddressScope = {}): Promise<MarketSession> {
  let normalised: string;
  try { normalised = normalizeMarketAddress(address); }
  catch (error) { throw new MarketFetchError(error instanceof Error ? error.message : 'Invalid market address'); }
  const problem = marketAddressProblem(normalised, scope);
  if (problem) throw new MarketFetchError(problem);
  const host = new URL(normalised).hostname;
  const sleep = deps.sleep ?? realSleep;
  // A lookup that fails or finds nothing is tried again; an address the policy refuses is not (it is checked after).
  const lookup = deps.resolve ?? systemResolver;
  const resolve = async (name: string): Promise<string[]> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const addresses = await lookup(name);
        if (addresses.length > 0 || attempt >= MARKET_RETRY_DELAYS_MS.length) return addresses;
      } catch (error) {
        if (attempt >= MARKET_RETRY_DELAYS_MS.length) throw error;
      }
      await sleep(MARKET_RETRY_DELAYS_MS[attempt]);
    }
  };
  let pinned: ResolvedHost;
  try { pinned = await resolveAllowedHost(host, await addressPolicy(scope, deps.boxNetworks), resolve); }
  catch (error) {
    throw new MarketFetchError((error instanceof Error ? error.message : `Could not resolve ${host}`)
      .replace(/^URL must point to a public server/, 'A market must be on a public server')
      .replace(/^URL must point to a server on your home network or a public one/, 'A market must be on your home network or a public server'));
  }
  const get = deps.get ?? pinnedMarketGet;
  // The pool belongs to this one checked address; it is never shared with another resolution.
  const agent = deps.get ? undefined : new Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 4 });
  let closed = false;

  return {
    address: normalised,
    async get(path, kind, request = {}) {
      let url: URL;
      try { url = new URL(marketFileURL(normalised, path)); }
      catch (error) { throw new MarketFetchError(error instanceof Error ? error.message : `Not a market file path: ${path}`); }
      const what = path === MARKET_POINTER_FILE ? MARKET_POINTER_FILE : path;
      const maxBytes = Math.min(MARKET_LIMITS[kind], request.maxBytes ?? MARKET_LIMITS[kind]);
      let response: MarketGetResponse;
      for (let attempt = 0; ; attempt++) {
        try {
          response = await get(url, pinned, {
            headers: {
              Accept: kind === 'file' ? 'image/*, */*' : 'application/json, */*',
              'User-Agent': USER_AGENT,
              ...(request.etag ? { 'If-None-Match': request.etag } : {}),
            },
            maxBytes, what, kind, agent,
          });
          break;
        } catch (error) {
          if (!closed && attempt < MARKET_RETRY_DELAYS_MS.length && transientConnectionError(error)) {
            await sleep(MARKET_RETRY_DELAYS_MS[attempt]);
            if (!closed) continue;
          }
          throw new MarketFetchError(error instanceof Error && error.name === 'UrlAppError' ? error.message : `${what} could not be fetched`);
        }
      }
      if (response.status === 304 && request.etag) return { status: 'not-modified' };
      if (response.status >= 300 && response.status < 400) {
        throw new MarketFetchError(`${what}: HTTP ${response.status} (a market must not redirect)`, response.status);
      }
      if (response.status !== 200) throw new MarketFetchError(`${what}: HTTP ${response.status}`, response.status);
      // The limit is enforced by the transport while reading; checked again for transports that do not.
      const declared = Number(header(response.headers, 'content-length') ?? '0');
      if (declared > maxBytes || response.body.byteLength > maxBytes) {
        throw new MarketFetchError(`${what} is larger than the ${maxBytes} bytes allowed`);
      }
      if (response.body.byteLength === 0) throw new MarketFetchError(`${what} is empty`);
      const etag = header(response.headers, 'etag');
      return { status: 'ok', bytes: response.body, ...(etag && etag.length <= 256 ? { etag } : {}) };
    },
    close() { closed = true; agent?.destroy(); },
  };
}
