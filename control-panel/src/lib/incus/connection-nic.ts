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
 */
export const CONNECTION_DNS_TAG = 'ye-connection';
export const CONNECTION_DNS_OPTION = `dhcp-option=tag:${CONNECTION_DNS_TAG},6`;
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
 * no DNS server from it; null when nothing changes. Every other line is kept as it is, in its order. The option line
 * comes with the first client and stays (a tag no client has changes nothing).
 */
export function connectionDnsConfig(
  current: string | undefined,
  change: { add?: string[]; remove?: string[] },
): string | null {
  if (!current || !current.split('\n').some((line) => line.startsWith('server='))) {
    throw new Error('App network has no DNS forwarding policy');
  }
  const lines = current.trimEnd().split('\n');
  const removed = new Set((change.remove ?? []).map(connectionDnsLine));
  const next = lines.filter((line) => !removed.has(line));
  const added = (change.add ?? []).map(connectionDnsLine);
  for (const line of added) if (!next.includes(line)) next.push(line);
  if (added.length > 0 && !next.includes(CONNECTION_DNS_OPTION)) next.push(CONNECTION_DNS_OPTION);
  const result = next.join('\n');
  return result === lines.join('\n') ? null : result;
}
