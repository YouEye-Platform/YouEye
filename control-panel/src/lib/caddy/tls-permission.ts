/**
 * Which names Caddy may make an on-demand certificate for.
 *
 * Caddy's `:443` server makes a certificate on demand for a name it has none for (the box IP, `youeye.local`, a name
 * its wildcard does not cover), after asking `on_demand.permission`: an HTTP GET of `<endpoint>?domain=<name>`, 200
 * meaning yes. The endpoint is `/api/setup/config`, as every release has written it. Before 0.6.21 that route answered
 * 200 to anyone, so any LAN client that sent a made-up name (`curl --resolve other.example:443:<box-ip>`) got a
 * certificate made and stored for it.
 *
 * Now `/api/setup/config` answers Caddy's ask (a `domain` parameter, over the container network, not through a Caddy
 * route) with 200 only for the box's own names:
 * - the platform domain and a name one DNS label below it (the apps, `control`, `id`; the wildcard covers them, so
 *   Caddy rarely asks), never deeper;
 * - the mDNS setup name (`youeye.local`, `youeye-<N>.local`);
 * - the box's own addresses: loopback, `HOST_IP` and the host's interface addresses as Incus reports them (a client
 *   without SNI is asked for by the address it connected to).
 *
 * The endpoint stays the one every release answers: Caddy keeps its live config across an update's recovery,
 * so a 0.6.21 development build that rewrote it to `/api/internal/tls-permission` left a box recovered to 0.6.20
 * asking a route 0.6.20 answers 401, and the box IP and `youeye.local` lost HTTPS until the next update. That path is
 * written back here, and still answered for a box that has it.
 *
 * The decision is dependency-free; `tls-permission-answer.ts` feeds it the domain and addresses.
 */
import { isMdnsSetupName } from '../auth/setup-names';
import { normalizeAddress } from '../auth/peer';

/** The permission endpoint's path on the Control Panel (port 3000, the container network); every release answers it. */
export const TLS_PERMISSION_PATH = '/api/setup/config';
/** The path the 0.6.21 development and alpha builds wrote; the start-up code writes `TLS_PERMISSION_PATH` back. */
export const INTERNAL_TLS_PERMISSION_PATH = '/api/internal/tls-permission';

export function tlsPermissionEndpoint(controlDial: string): string {
  return `http://${controlDial}${TLS_PERMISSION_PATH}`;
}

export interface BoxNames {
  /** The platform domain, lowercased; empty before setup names one. */
  domain: string;
  /** The box's own addresses, normalized (`normalizeAddress`). */
  addresses: ReadonlySet<string>;
}

const DNS_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** The name Caddy asks about, lowercased, without a trailing dot or IPv6 brackets; null when it is no host name. */
export function normalizeAskedName(raw: string | null | undefined): string | null {
  const name = (raw || '').trim().toLowerCase().replace(/\.$/, '').replace(/^\[(.*)\]$/, '$1');
  if (!name || name.length > 253) return null;
  return name;
}

/** Whether `name` is an IP literal (v4 or v6). */
function isAddressLiteral(name: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(name) || (name.includes(':') && /^[0-9a-f:.]+$/.test(name));
}

/** Whether Caddy may make a certificate for `name`. */
export function mayIssueCertificateFor(rawName: string | null | undefined, box: BoxNames): boolean {
  const name = normalizeAskedName(rawName);
  if (!name) return false;
  if (isAddressLiteral(name)) {
    const address = normalizeAddress(name);
    return address !== null && box.addresses.has(address);
  }
  if (isMdnsSetupName(name)) return true;
  const domain = normalizeAskedName(box.domain);
  if (!domain) return false;
  if (name === domain) return true;
  if (!name.endsWith(`.${domain}`)) return false;
  return DNS_LABEL.test(name.slice(0, -(domain.length + 1)));
}

/** Loopback, always among the box's own addresses: a client inside the box, or a proxy device without its header. */
export const LOOPBACK_ADDRESSES = ['127.0.0.1', '::1'];

/** The addresses in an Incus network state (`/1.0/networks/<name>/state`), normalized. */
export function networkStateAddresses(state: unknown): string[] {
  const addresses = (state as { addresses?: Array<{ address?: unknown }> } | null)?.addresses;
  if (!Array.isArray(addresses)) return [];
  return addresses
    .map((entry) => normalizeAddress(typeof entry?.address === 'string' ? entry.address : null))
    .filter((address): address is string => address !== null);
}

interface PermissionHolder {
  apps?: { tls?: { automation?: { on_demand?: { permission?: { module?: string; endpoint?: string } } } } };
}

/**
 * Point Caddy's on-demand permission at this endpoint on `controlDial`. Sets it when absent, and rewrites the one the
 * 0.6.21 development builds wrote (`/api/internal/tls-permission`) and this one on another dial (the Control Panel's
 * address changed); leaves any other endpoint alone. Returns whether it changed the config.
 */
export function applyTlsPermission(config: PermissionHolder, controlDial: string): boolean {
  config.apps ??= {};
  config.apps.tls ??= {};
  config.apps.tls.automation ??= {};
  const wanted = tlsPermissionEndpoint(controlDial);
  const current = config.apps.tls.automation.on_demand?.permission?.endpoint;
  if (current === wanted) return false;
  if (current !== undefined && ![TLS_PERMISSION_PATH, INTERNAL_TLS_PERMISSION_PATH].includes(endpointPath(current))) return false;
  config.apps.tls.automation.on_demand = {
    ...config.apps.tls.automation.on_demand,
    permission: { module: 'http', endpoint: wanted },
  };
  return true;
}

/** Whether the config has no on-demand permission, or the one the 0.6.21 development builds wrote. */
export function tlsPermissionOutdated(config: PermissionHolder): boolean {
  const current = config.apps?.tls?.automation?.on_demand?.permission?.endpoint;
  return current === undefined || endpointPath(current) === INTERNAL_TLS_PERMISSION_PATH;
}

function endpointPath(endpoint: string): string {
  try {
    return new URL(endpoint).pathname;
  } catch {
    return '';
  }
}
