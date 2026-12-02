/**
 * Whether a cookie the dashboard sets in answer to a request gets `Secure`, decided per request as the
 * Control Panel's `secureCookieFor` (control-panel/src/lib/auth/mode.ts) does: a named host always does (the
 * dashboard is served over HTTPS on the box's name); an IP literal, the box's mDNS name (`youeye.local`,
 * `youeye-<N>.local`) or a loopback name follows the scheme Caddy reports in X-Forwarded-Proto, else the request's,
 * so a plain-http visit there keeps its cookies.
 *
 * Spine wrote a fixed `SECURE_COOKIES=false` into the dashboard's environment, which turned `Secure` off on every box;
 * boxes set up before keep that line, so the dashboard no longer reads it.
 */
const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;
const MDNS_SETUP_NAME = /^youeye(?:-[0-9]{1,4})?\.local$/i;

export interface CookieRequest {
  headers: { get(name: string): string | null };
  url?: string;
}

function hostnameOf(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith('[')) return trimmed.slice(0, trimmed.indexOf(']') + 1);
  return trimmed.replace(/:\d{1,5}$/, '');
}

/** An IP literal, the box's mDNS name or a loopback name: an address that may be reached over plain http. */
export function isAddressHost(host: string): boolean {
  const hostname = hostnameOf(host);
  if (!hostname) return false;
  return IPV4_LITERAL.test(hostname) || hostname.startsWith('[') || MDNS_SETUP_NAME.test(hostname)
    || hostname === 'localhost';
}

export function secureCookieFor(request: CookieRequest): boolean {
  if (!isAddressHost(request.headers.get('host') || '')) return true;
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (forwarded) return forwarded !== 'http';
  try {
    return new URL(request.url ?? '').protocol !== 'http:';
  } catch {
    return true;
  }
}

/** `secureCookieFor` for the request being served, where only `next/headers` reaches it (server actions, helpers). */
export async function secureCookieForCurrentRequest(): Promise<boolean> {
  const { headers } = await import('next/headers');
  return secureCookieFor({ headers: await headers() });
}
