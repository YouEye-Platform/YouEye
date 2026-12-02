/**
 * Where the apps' internet proxy (`/api/apps/v1/internet`) may connect, and the one request it makes.
 *
 * Before 0.6.21 the proxy resolved the name for its private-address check and then let `fetch` resolve it again, and
 * its own address list let `::ffff:`-mapped private addresses and 100.64.0.0/10 (CGNAT) through. Now it resolves
 * once, checks every answer with the Market's address policy (`shared/public-address.ts`), and connects only to the
 * checked address (TLS still verifies the name), checking the connected peer again.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { blockedAddress, checkedAddress, pinnedLookup, type ResolvedHost } from "../../../../shared/public-address";

export type Resolver = (hostname: string) => Promise<string[]>;

const systemResolver: Resolver = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** Names that are internal by name alone, whatever they resolve to. */
const INTERNAL_NAMES = [/^localhost$/, /\.localhost$/, /\.youeye$/, /\.incus$/, /\.local$/, /\.internal$/, /\.home\.arpa$/];

/** The checked address for `hostname`, or null when any of its answers is not public (or it does not resolve). */
export async function resolvePublicTarget(hostname: string, resolve: Resolver = systemResolver): Promise<ResolvedHost | null> {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (!host) return null;
  if (!isIP(host) && INTERNAL_NAMES.some((pattern) => pattern.test(host))) return null;
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await resolve(host);
  } catch {
    return null;
  }
  const checked = checkedAddress(host, addresses);
  return "pinned" in checked ? checked.pinned : null;
}

export interface PinnedProxyResponse {
  status: number;
  statusText: string;
  headers: IncomingHttpHeaders;
  /** The upstream bytes as sent (still content-encoded); null for HEAD and bodiless answers. */
  body: ReadableStream<Uint8Array> | null;
}

/** Idle time on the upstream connection before the proxy gives up. */
const IDLE_TIMEOUT_MS = 60_000;

export class PinnedConnectionError extends Error {}

/**
 * One HTTPS request to `url` that connects only to `pinned` (no second DNS lookup, no pooled socket from another
 * resolution), checks the connected peer again and never follows a redirect.
 */
export function pinnedProxyRequest(
  url: URL,
  pinned: ResolvedHost,
  init: { method: string; headers: Record<string, string>; body?: Buffer },
): Promise<PinnedProxyResponse> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: init.method,
      agent: false,
      lookup: pinnedLookup(pinned),
      ...(isIP(url.hostname.replace(/^\[|\]$/g, "")) ? {} : { servername: url.hostname }),
      headers: init.headers,
    }, (response) => {
      const peer = response.socket.remoteAddress ?? "";
      if (peer !== pinned.address || blockedAddress(peer)) {
        request.destroy();
        reject(new PinnedConnectionError("The upstream connection did not go to the checked address"));
        return;
      }
      response.setTimeout(IDLE_TIMEOUT_MS, () => response.destroy(new PinnedConnectionError("Upstream timed out")));
      const bodiless = init.method === "HEAD" || response.statusCode === 204 || response.statusCode === 304;
      if (bodiless) response.resume();
      resolve({
        status: response.statusCode ?? 502,
        statusText: response.statusMessage ?? "",
        headers: response.headers,
        body: bodiless ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>),
      });
    });
    request.setTimeout(IDLE_TIMEOUT_MS, () => request.destroy(new PinnedConnectionError("Upstream timed out")));
    request.on("error", (error) => reject(error instanceof PinnedConnectionError ? error : new PinnedConnectionError("Upstream request failed")));
    request.end(init.body);
  });
}
