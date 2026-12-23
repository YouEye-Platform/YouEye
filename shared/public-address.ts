/**
 * Which addresses a request on an app's or the Market's behalf may connect to (first written for the Market's
 * add-by-URL, `control-panel/src/lib/market/url-app.ts`, which re-exports it), and a DNS lookup pinned to the checked
 * address.
 *
 * A server-side fetch that checks a name's addresses and then lets the fetch resolve it again can be sent anywhere by
 * a DNS answer that changes in between, or by a name with one public and one private answer. So: resolve once, check
 * every answer, connect to the checked one (`pinnedLookup`; TLS still verifies the name), and check the connected
 * peer again.
 *
 * Public addresses only, by default. A source the owner typed and marked as on their home network may also be on a
 * private home or VPN address (`homeNetworkBlockedAddress`), never on one of the box's own networks.
 */
import { BlockList, isIP, type LookupFunction } from 'node:net';

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) BLOCKED.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 128], ['::1', 128], ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) BLOCKED.addSubnet(network, prefix, 'ipv6');

/** The IPv4 address inside an IPv4-mapped, -compatible or NAT64 IPv6 address. */
function embeddedIPv4(address: string): string | null {
  const dotted = /^(?:::ffff:|::|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (dotted) return dotted[1];
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (!hex) return null;
  const high = parseInt(hex[1], 16);
  const low = parseInt(hex[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

/** Why `address` may not be connected to, or null for a public unicast address. */
export function blockedAddress(address: string): string | null {
  const family = isIP(address);
  if (family === 0) return 'not an IP address';
  if (family === 6) {
    const inner = embeddedIPv4(address.toLowerCase());
    if (inner) return blockedAddress(inner);
    if (address.toLowerCase().startsWith('fd00:ec2:')) return 'a cloud metadata address';
    return BLOCKED.check(address, 'ipv6') ? 'a private, loopback, link-local or reserved address' : null;
  }
  if (address === '169.254.169.254' || address === '100.100.100.200') return 'a cloud metadata address';
  return BLOCKED.check(address, 'ipv4') ? 'a private, loopback, link-local, CGNAT or reserved address' : null;
}

export interface ResolvedHost {
  address: string;
  family: 4 | 6;
  /** The policy the address was checked by, when not `PUBLIC_ADDRESSES`: the connected peer is checked by it again. */
  policy?: AddressPolicy;
}

// ─── Home-network sources ───────────────────────────────────

/**
 * The ranges a home network or a VPN uses: private IPv4, CGNAT (VPNs such as Tailscale) and unique-local IPv6. A
 * source the owner typed and marked as on their home network may be on one of them (`homeNetworkBlockedAddress`);
 * nothing else of `BLOCKED` ever is.
 */
const HOME_RANGES = new BlockList();
for (const [network, prefix] of [['10.0.0.0', 8], ['100.64.0.0', 10], ['172.16.0.0', 12], ['192.168.0.0', 16]] as const) {
  HOME_RANGES.addSubnet(network, prefix, 'ipv4');
}
HOME_RANGES.addSubnet('fc00::', 7, 'ipv6');

/**
 * The box's own networks, which a home-network source may never be on: every address of the host (its home network
 * address included) and the subnet of each of its own bridges (the core containers' bridge and every app's).
 */
export interface BoxNetworks {
  /** Single addresses: the host's own. */
  addresses: readonly string[];
  /** CIDR subnets: the box's bridges (`10.0.3.1/24` reads as `10.0.3.0/24`). */
  subnets: readonly string[];
}

/** A canonical form of `address` for comparing (IPv6 lower case; an IPv4-mapped IPv6 address as its IPv4). */
function comparable(address: string): string {
  const lower = address.toLowerCase().replace(/%.*$/, '');
  return isIP(lower) === 6 ? (embeddedIPv4(lower) ?? lower) : lower;
}

function boxNetworkList(box: BoxNetworks): { list: BlockList; addresses: Set<string> } {
  const list = new BlockList();
  for (const subnet of box.subnets) {
    const [network, prefixText] = subnet.split('/');
    const family = isIP(network ?? '');
    const prefix = Number(prefixText);
    if (!family || !Number.isInteger(prefix)) continue;
    try { list.addSubnet(network, prefix, family === 6 ? 'ipv6' : 'ipv4'); } catch { /* not a subnet: nothing to add */ }
  }
  return { list, addresses: new Set(box.addresses.map(comparable)) };
}

/** Whether `address` is one of the box's own: a host address, or on one of its bridges (the core containers' or an app's). */
export function isBoxOwnAddress(address: string, box: BoxNetworks): boolean {
  const family = isIP(address.replace(/%.*$/, ''));
  if (family === 0) return false;
  const inner = family === 6 ? embeddedIPv4(address.toLowerCase()) : null;
  if (inner) return isBoxOwnAddress(inner, box);
  const own = boxNetworkList(box);
  const plain = comparable(address);
  return own.addresses.has(plain) || own.list.check(plain, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Why `address` may not be connected to for a source the owner typed and marked as on their home network, or null.
 * A public address may; so may a private home or VPN address (`HOME_RANGES`), unless it is one of the box's own
 * (`box`): the host's addresses and its bridges' subnets. Loopback, link-local, cloud metadata, multicast and reserved
 * addresses never may.
 */
export function homeNetworkBlockedAddress(address: string, box: BoxNetworks): string | null {
  const family = isIP(address);
  if (family === 0) return 'not an IP address';
  const inner = family === 6 ? embeddedIPv4(address.toLowerCase()) : null;
  if (inner) return homeNetworkBlockedAddress(inner, box);
  const own = boxNetworkList(box);
  const plain = comparable(address);
  if (own.addresses.has(plain) || own.list.check(plain, family === 6 ? 'ipv6' : 'ipv4')) return "one of this box's own addresses";
  const reason = blockedAddress(address);
  if (!reason || reason === 'a cloud metadata address') return reason;
  return HOME_RANGES.check(plain, family === 6 ? 'ipv6' : 'ipv4') ? null : reason;
}

/**
 * Which addresses a fetch may connect to: `public` (the default: public unicast only), or `home-network` for a source
 * the owner typed and marked as on their home network (`homeNetworkBlockedAddress`, with the box's own networks).
 */
export type AddressPolicy = { kind: 'public' } | { kind: 'home-network'; box: BoxNetworks };

export const PUBLIC_ADDRESSES: AddressPolicy = { kind: 'public' };

/** Why `address` may not be connected to under `policy`, or null. */
export function refusedAddress(address: string, policy: AddressPolicy = PUBLIC_ADDRESSES): string | null {
  return policy.kind === 'home-network' ? homeNetworkBlockedAddress(address, policy.box) : blockedAddress(address);
}

/**
 * The address to connect to for a host's resolved `addresses`, or why there is none: every answer must be allowed by
 * `policy` (public ones by default; one refused answer refuses the name, whichever comes first).
 */
export function checkedAddress(
  host: string, addresses: readonly string[], policy: AddressPolicy = PUBLIC_ADDRESSES,
): { pinned: ResolvedHost } | { refused: string } {
  if (addresses.length === 0) return { refused: `${host} does not resolve` };
  for (const address of addresses) {
    const reason = refusedAddress(address, policy);
    if (reason) return { refused: `${host} resolves to ${address}, ${reason}` };
  }
  return { pinned: { address: addresses[0], family: isIP(addresses[0]) as 4 | 6 } };
}

/** A DNS lookup that always answers with the already checked address. */
export function pinnedLookup(pinned: ResolvedHost): LookupFunction {
  return ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    if (options?.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
    else callback(null, pinned.address, pinned.family);
  }) as LookupFunction;
}
