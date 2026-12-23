/**
 * The official Market on a box set up from an offline installer, before it has been online.
 *
 * The offline installer carries a copy of the official Market as it was when the installer was packed (`market.json`,
 * its index, the app bundles and pictures, keyed by their Market URLs among the installer's files; lib/releases/
 * offline.ts). While this box's copy of that Market is empty and the Market can't be reached (no name lookup, no
 * connection: never an HTTP answer), a file the network can't give is read from there. The store accepts it the usual
 * way (every hash, the sequence floor), and the first refresh with internet replaces it with the Market's newer state.
 * Every other market, and every refresh once this box holds a copy, reads only the network.
 */
import { MARKET_LIMITS, marketFileURL, normalizeMarketAddress } from './market-format';
import { MarketFetchError, openMarketSession, type MarketFetchDeps, type MarketFileKind, type MarketSession } from './market-fetch';
import type { AddressScope } from './url-app';

export interface OfflineMarketDeps {
  /** The offline installer's description (lib/releases/offline.ts). */
  bundle: () => Promise<{ market?: { address: string } } | null>;
  /** A file of the installer's release cache by URL, checked by size and SHA-256; null when it has none. */
  file: (url: string) => Promise<Buffer | null>;
}

async function defaultDeps(): Promise<OfflineMarketDeps> {
  const [{ readOfflineBundle }, { cachedReleaseBytes }] = await Promise.all([
    import('@/lib/releases/offline'), import('@/lib/releases/cache'),
  ]);
  return { bundle: () => readOfflineBundle(), file: cachedReleaseBytes };
}

/** Did the network give no answer at all (an HTTP answer is the Market's own and is never replaced)? */
function unreachable(error: unknown): boolean {
  return error instanceof MarketFetchError && error.status === undefined;
}

/** The offline installer's copy of the market at address, or null when it carries none. */
async function offlineCopy(address: string, deps: OfflineMarketDeps): Promise<((path: string, kind: MarketFileKind, maxBytes?: number) => Promise<Buffer | null>) | null> {
  const market = (await deps.bundle().catch(() => null))?.market;
  let carried: string;
  try { carried = normalizeMarketAddress(market?.address ?? ''); } catch { return null; }
  if (carried !== address) return null;
  return async (path, kind, maxBytes) => {
    let url: string;
    try { url = marketFileURL(address, path); }
    catch (error) { throw new MarketFetchError(error instanceof Error ? error.message : `Not a market file path: ${path}`); }
    const bytes = await deps.file(url).catch(() => null);
    if (!bytes) return null;
    if (bytes.byteLength > Math.min(MARKET_LIMITS[kind], maxBytes ?? MARKET_LIMITS[kind])) {
      throw new MarketFetchError(`${path} is larger than the ${MARKET_LIMITS[kind]} bytes allowed`);
    }
    return bytes;
  };
}

/**
 * `openMarketSession`, falling back to the offline installer's copy of the market when `allowOffline` (the official
 * Market, and this box holds no copy of it yet) and the network gives no answer.
 */
export async function openMarketSessionOrOffline(address: string, deps: MarketFetchDeps | undefined, scope: AddressScope,
  allowOffline: boolean, offlineDeps?: OfflineMarketDeps): Promise<MarketSession> {
  if (!allowOffline) return openMarketSession(address, deps, scope);
  const normalised = normalizeMarketAddress(address);
  const local = async () => offlineCopy(normalised, offlineDeps ?? await defaultDeps());
  let network: MarketSession | null = null;
  try {
    network = await openMarketSession(address, deps, scope);
  } catch (error) {
    if (!unreachable(error) || !await local()) throw error;
    console.log(`[market] ${normalised} can't be reached; reading the offline installer's copy of it`);
  }
  return {
    address: normalised,
    async get(path, kind, request = {}) {
      if (network) {
        try { return await network.get(path, kind, request); }
        catch (error) {
          if (!unreachable(error)) throw error;
          const read = await local();
          const bytes = read ? await read(path, kind, request.maxBytes) : null;
          if (!bytes) throw error;
          return { status: 'ok', bytes };
        }
      }
      const read = await local();
      const bytes = read ? await read(path, kind, request.maxBytes) : null;
      if (!bytes) throw new MarketFetchError(`${path} could not be fetched (no internet, and the offline installer's copy of the Market has no such file)`);
      return { status: 'ok', bytes };
    },
    close() { network?.close(); },
  };
}
