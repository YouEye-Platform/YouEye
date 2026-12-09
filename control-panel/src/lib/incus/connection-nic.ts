import { createHash } from 'node:crypto';

/**
 * The interface a connection NIC to `peerAppId` gets inside the consumer's container (`grantBridgeAccess`).
 * Linux interface names have at most 15 bytes and app ids need not differ in their first 11 characters, so the
 * name holds a short hash of the id (as Caddy's app NICs do, `planCaddyAppNIC`).
 */
export function connectionInterface(peerAppId: string): string {
  return `eth-${createHash('sha256').update(peerAppId).digest('hex').slice(0, 11)}`;
}

/** The Incus network ACL of the connection NIC that lets `containerName` reach `targetAppId` (`grantBridgeAccess`). */
export function integrationAclName(containerName: string, targetAppId: string): string {
  const safe = `${containerName}-to-${targetAppId}`.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 42);
  return `ye-grant-${safe}`;
}

/**
 * DNS on a container with NICs on several app networks. Incus's DHCP client for OCI containers (Incus 7.0.1,
 * `forknet dhcp`) puts the DNS servers of every NIC's lease into one set and writes /etc/resolv.conf from it in random
 * order, at every start. Each app network's dnsmasq answers only for its own containers' names (and maps id.youeye to
 * its own gateway), so when another network's server comes first the container can't find its own sidecars (Nextcloud
 * lost Valkey: 500 on every page) or YouEye ID. A NIC brought up by YouEye's own DHCP client (a connection or Caddy
 * NIC hot-plugged into a running container) never touches DNS; only the next start does.
 *
 * So an app network hands out no DNS server to the containers that are not its own: every consumer of a connection to
 * it (by the container name its DHCP request carries) and Caddy. They get their address and router as before (Incus's
 * client refuses a lease without a router), and their resolv.conf lists only their own network's server. An empty
 * option 6 is how Incus itself sends no DNS server (`dns.nameservers` without IPv4 ones).
 *
 * The same clients get no default route from it either (`connectionRouteOption`).
 */
export const CONNECTION_DNS_TAG = 'ye-connection';
export const CONNECTION_DNS_OPTION = `dhcp-option=tag:${CONNECTION_DNS_TAG},6`;

/** Every app network's line of `connectionRouteOption`, whatever its gateway. */
const CONNECTION_ROUTE_PREFIX = `dhcp-option=tag:${CONNECTION_DNS_TAG},121,`;

/**
 * The raw.dnsmasq line that keeps a connection consumer's (and Caddy's) default route on its own network.
 *
 * Incus's DHCP client in an OCI container (`forknet dhcp`, Incus 7.0.1 and 7.0.2) puts a default route through every
 * NIC whose lease has a router, so after a start the default could sit on a connection NIC (`default-route-guard.ts`),
 * where the grant's ACL rejects everything but the peer: no internet for the app. The guard repairs that with `ip`
 * inside the container, which an image without a shell or `ip` (Chaptarr) does not have. When a lease carries
 * classless static routes (option 121, RFC 3442), Incus's client adds those instead and no default route at all, as
 * RFC 3442 clients do (dhclient's rfc3442 hook too). So these clients get one: a host route to the network's own
 * gateway, on the link (router 0.0.0.0), which changes nothing (the gateway is on the link already) and is unique per
 * network, so a container with NICs on several app networks (Caddy) adds each without a clash. The NIC's own subnet
 * would clash with the route the kernel adds with the address, and Incus's client gives up on the lease then. The
 * router (option 3) still comes, as Incus's client wants one. YouEye's own clients (the udhcpc hook, networkd's
 * connection file) take no routes anyway.
 */
export function connectionRouteOption(gateway: string): string {
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(gateway);
  if (!octets || octets.slice(1).some((octet) => Number(octet) > 255)) throw new Error('Invalid app network gateway');
  return `${CONNECTION_ROUTE_PREFIX}${gateway}/32,0.0.0.0`;
}
/** Whether an app network's raw.dnsmasq has a `connectionRouteOption` line (for whatever gateway). */
export function hasConnectionRouteOption(rawDnsmasq: string | undefined): boolean {
  return (rawDnsmasq ?? '').split('\n').some((line) => line.startsWith(CONNECTION_ROUTE_PREFIX));
}
/** Caddy has a NIC on every app network (`planCaddyAppNIC`). */
export const CADDY_CONTAINER = 'youeye-caddy';

/** The raw.dnsmasq line that tags `containerName`'s DHCP requests on an app network. */
export function connectionDnsLine(containerName: string): string {
  // One dnsmasq line: never a newline or anything but an Incus instance name.
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(containerName)) throw new Error('Invalid container name for an app network DNS rule');
  return `dhcp-name-match=set:${CONNECTION_DNS_TAG},${containerName}`;
}

/**
 * An app network's raw.dnsmasq with the containers in `add` among, and those in `remove` out of, the clients that get
 * no DNS server and no default route from it; null when nothing changes. Every other line is kept as it is, in its
 * order. The option lines come with the first client and stay (a tag no client has changes nothing); the route line
 * (`connectionRouteOption`) follows `gateway` and comes on a network that has the DNS option line from before it.
 */
export function connectionDnsConfig(
  current: string | undefined,
  change: { add?: string[]; remove?: string[] },
  gateway: string,
): string | null {
  if (!current || !current.split('\n').some((line) => line.startsWith('server='))) {
    throw new Error('App network has no DNS forwarding policy');
  }
  const route = connectionRouteOption(gateway);
  const lines = current.trimEnd().split('\n');
  const removed = new Set((change.remove ?? []).map(connectionDnsLine));
  const next = lines.filter((line) => !removed.has(line) && (!line.startsWith(CONNECTION_ROUTE_PREFIX) || line === route));
  const added = (change.add ?? []).map(connectionDnsLine);
  for (const line of added) if (!next.includes(line)) next.push(line);
  if (added.length > 0 && !next.includes(CONNECTION_DNS_OPTION)) next.push(CONNECTION_DNS_OPTION);
  if (next.includes(CONNECTION_DNS_OPTION) && !next.includes(route)) next.push(route);
  const result = next.join('\n');
  return result === lines.join('\n') ? null : result;
}

/**
 * Native apps (Debian containers run by systemd) configure only `eth0` (the image's own `eth0.network`), so after any
 * restart a connection NIC (`eth-…`, `connectionInterface`) would stay without an address. This systemd-networkd file
 * gives every `eth-…` interface its DHCP address, and only the address, as the udhcpc hook does in OCI consumers: no
 * route, no gateway, no DNS, no IPv6. `eth-*` never matches `eth0`. networkd also configures a NIC that appears later,
 * so a connection made while the app runs needs no DHCP client of its own.
 */
export const CONNECTION_NETWORKD_PATH = '/etc/systemd/network/50-youeye-connections.network';
export const CONNECTION_NETWORKD_FILE = [
  '# Written by YouEye: connection NICs take an address from the peer app\'s network, and nothing else.',
  '[Match]',
  'Name=eth-*',
  '',
  '[Network]',
  'DHCP=ipv4',
  'LinkLocalAddressing=no',
  'IPv6AcceptRA=no',
  '',
  '[DHCPv4]',
  'ClientIdentifier=mac',
  'UseDNS=false',
  'UseRoutes=false',
  'UseGateway=false',
  'UseDomains=false',
  'UseHostname=false',
].join('\n');

/** `nativeConnectionNetworkScript` exits with this when systemd-networkd does not run in the container. */
export const NO_NETWORKD_EXIT = 9;

/**
 * A shell script for a native app container: writes `CONNECTION_NETWORKD_FILE` when it is missing or differs (and then
 * has systemd-networkd read its files again), and with `ifName` also has networkd configure that interface again (a
 * connection NIC with no address). Prints `written` when it wrote the file. Exits `NO_NETWORKD_EXIT` when networkd
 * does not run (the file is written all the same), 5 when the file could not be written, 8 when networkctl failed.
 */
export function nativeConnectionNetworkScript(ifName?: string): string {
  if (ifName !== undefined && !/^eth-[0-9a-f]{11}$/.test(ifName)) throw new Error('Invalid connection interface name');
  const lines = CONNECTION_NETWORKD_FILE.split('\n').map((line) => `'${line.replace(/'/g, `'\\''`)}'`).join(' ');
  return [
    `F='${CONNECTION_NETWORKD_PATH}'; IF='${ifName ?? ''}'; changed=''`,
    `W=$(printf '%s\\n' ${lines})`,
    'if [ "$(cat "$F" 2>/dev/null)" != "$W" ]; then',
    '  mkdir -p "${F%/*}" && printf \'%s\\n\' "$W" > "$F.tmp" && mv -f "$F.tmp" "$F" || exit 5',
    '  changed=1; echo written',
    'fi',
    `command -v networkctl >/dev/null 2>&1 && systemctl is-active --quiet systemd-networkd || exit ${NO_NETWORKD_EXIT}`,
    'if [ -n "$changed" ]; then networkctl reload || exit 8; fi',
    'if [ -n "$IF" ]; then networkctl reconfigure "$IF" || exit 8; fi',
    'exit 0',
  ].join('\n');
}
