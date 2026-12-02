/**
 * The TCP peer of a request, as the launcher reports it (dependency-free: the proxy uses it).
 *
 * The launcher (`scripts/bundle-node-runtime.mjs`) sets `x-youeye-peer` to the socket's remote address on every
 * request, replacing whatever the client sent, and sets `YOUEYE_PEER_HEADER=1` in the server's environment. Without
 * the flag (`next dev`) the header is a client's and means nothing.
 */

/** Set by the launcher from the TCP socket on every request; a client's own value never survives it. */
export const PEER_HEADER = 'x-youeye-peer';
/** The launcher sets this in the server's environment; without it (`next dev`) the header is a client's and is ignored. */
export const PEER_HEADER_FLAG = 'YOUEYE_PEER_HEADER';
/** Set by the launcher on every request: `1` when the client sent `X-Forwarded-For` or `-Host` itself, else `0`. */
export const FORWARDED_HEADER = 'x-youeye-forwarded';

/** A lowercased IPv4 or IPv6 address without the IPv4-mapped prefix, or null when it is not one. */
export function normalizeAddress(raw: string | null | undefined): string | null {
  const address = (raw || '').trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
  if (!address || address.length > 45 || !/^[0-9a-f:.]+$/.test(address) || !/[.:]/.test(address)) return null;
  return address;
}

export function isLoopbackAddress(address: string): boolean {
  return address === '::1' || /^127\./.test(address);
}

/**
 * Whether the request came over the container's own loopback: the Control Panel itself, Spine's `port3000` device
 * (host loopback only), a command run inside `youeye-control`. Caddy, the UI, apps and the LAN never do. Under
 * `next dev` (no launcher) there is no peer to read: development counts as loopback, a production server never.
 */
export function isLoopbackPeer(headers: Pick<Headers, 'get'>): boolean {
  if (process.env[PEER_HEADER_FLAG] !== '1') return process.env.NODE_ENV !== 'production';
  const peer = normalizeAddress(headers.get(PEER_HEADER));
  return peer !== null && isLoopbackAddress(peer);
}

/**
 * Whether the request names a forwarded client: it came through one of Caddy's routes (Caddy's `reverse_proxy` always
 * sends `X-Forwarded-For`), not straight over the container network. The request's own `x-forwarded-*` headers can't
 * tell: Next adds them to every request (`base-server.js`, `x-forwarded-for ??= socket.remoteAddress`), so the launcher
 * reports what the client sent before Next saw it. Without the launcher: development is not forwarded, a production
 * server always is (fail closed). Container-network-only endpoints (Caddy's on-demand certificate permission) answer
 * a forwarded request 404.
 */
export function cameThroughProxy(headers: Pick<Headers, 'get'>): boolean {
  if (process.env[PEER_HEADER_FLAG] !== '1') return process.env.NODE_ENV === 'production';
  return headers.get(FORWARDED_HEADER) !== '0';
}
