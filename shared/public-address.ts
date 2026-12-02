/**
 * Which addresses a request on an app's or the Market's behalf may connect to (first written for the Market's
 * add-by-URL, `control-panel/src/lib/market/url-app.ts`, which re-exports it), and a DNS lookup pinned to the checked
 * address.
 *
 * A server-side fetch that checks a name's addresses and then lets the fetch resolve it again can be sent anywhere by
 * a DNS answer that changes in between, or by a name with one public and one private answer. So: resolve once, check
 * every answer, connect to the checked one (`pinnedLookup`; TLS still verifies the name), and check the connected
 * peer again.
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
}

/**
 * The address to connect to for a host's resolved `addresses`, or why there is none: every answer must be public
 * (one private answer refuses the name, whichever comes first).
 */
export function checkedAddress(host: string, addresses: readonly string[]): { pinned: ResolvedHost } | { refused: string } {
  if (addresses.length === 0) return { refused: `${host} does not resolve` };
  for (const address of addresses) {
    const reason = blockedAddress(address);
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
