/**
 * The box's IPv4 setting as Settings asks for it (Settings → System → This machine → Host network → Change): DHCP, or
 * a fixed address with its subnet (a prefix such as 24 or a mask such as 255.255.255.0), gateway and one DNS server.
 * `toSpineIpv4` reads the form into what Spine takes (`address` as `a.b.c.d/nn`); `checkIpv4Draft` also applies
 * Spine's own rules, for the form's quick check. Spine checks again and its answer wins. Used by the browser and the
 * Control Panel's route alike, so it imports nothing.
 */

export type Ipv4Field = 'mode' | 'address' | 'subnet' | 'gateway' | 'dns';

export type Ipv4Problem =
  | 'mode_invalid'
  | 'required'
  | 'address_invalid'
  | 'subnet_invalid'
  | 'subnet_mismatch'
  | 'prefix_range'
  | 'network_address'
  | 'broadcast_address'
  | 'address_reserved'
  | 'gateway_invalid'
  | 'gateway_outside'
  | 'gateway_is_address'
  | 'dns_invalid'
  | 'dns_reserved';

export interface Ipv4Draft {
  mode: 'dhcp' | 'static';
  address: string;
  subnet: string;
  gateway: string;
  dns: string;
}

export type SpineIpv4Body = { mode: 'dhcp' } | { mode: 'static'; address: string; gateway: string; dns: string };

export type Ipv4Check = { ok: true; ipv4: SpineIpv4Body } | { ok: false; field: Ipv4Field; problem: Ipv4Problem };

/** The plain English words for a problem (the route's answer; the form has its own translated words). */
export const IPV4_PROBLEM_TEXT: Record<Ipv4Problem, string> = {
  mode_invalid: 'Choose Automatic (DHCP) or Fixed address.',
  required: 'Fill this in.',
  address_invalid: 'Enter an IPv4 address such as 192.168.1.50.',
  subnet_invalid: 'Enter a prefix such as 24 or a mask such as 255.255.255.0.',
  subnet_mismatch: 'This doesn\'t match the /nn typed after the address. Make them the same, or leave it off the address.',
  prefix_range: 'Use a prefix from 8 to 30 (a mask from 255.0.0.0 to 255.255.255.252).',
  network_address: 'This is the network\'s own address. Pick another one.',
  broadcast_address: 'This is the network\'s broadcast address. Pick another one.',
  address_reserved: 'This address can\'t be used for a device on your network.',
  gateway_invalid: 'Enter your router\'s IPv4 address, such as 192.168.1.1.',
  gateway_outside: 'The gateway must be inside the box\'s subnet.',
  gateway_is_address: 'The gateway can\'t be the box\'s own address.',
  dns_invalid: 'Enter one IPv4 address, such as 192.168.1.1.',
  dns_reserved: 'This address can\'t be used as a DNS server.',
};

/** A dotted IPv4 address as a 32-bit number, or null (no leading zeros, no spaces inside, each part 0–255). */
export function parseIpv4(text: string): number | null {
  const parts = text.trim().split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const byte = Number(part);
    if (byte > 255) return null;
    value = value * 256 + byte;
  }
  return value;
}

export function formatIpv4(value: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join('.');
}

/** A prefix ("24", "/24") or a contiguous mask ("255.255.255.0") as a prefix length 0–32, or null. */
export function subnetPrefix(text: string): number | null {
  const trimmed = text.trim();
  const prefix = /^\/?(\d{1,2})$/.exec(trimmed);
  if (prefix) {
    const length = Number(prefix[1]);
    return length <= 32 ? length : null;
  }
  const mask = parseIpv4(trimmed);
  if (mask === null) return null;
  const bits = mask.toString(2).padStart(32, '0');
  return /^1*0*$/.test(bits) ? bits.indexOf('0') === -1 ? 32 : bits.indexOf('0') : null;
}

/** Loopback, link-local, multicast, the unspecified address and the limited broadcast: never a device's address. */
function reserved(value: number): boolean {
  const first = Math.floor(value / 2 ** 24);
  const second = Math.floor(value / 2 ** 16) % 256;
  return value === 0 || value === 2 ** 32 - 1 || first === 127 || (first === 169 && second === 254) || (first >= 224 && first <= 239);
}

/** Reads the form into Spine's body: the address and its subnet become `a.b.c.d/nn`. Only the shape is checked. */
export function toSpineIpv4(draft: Partial<Ipv4Draft> | null | undefined): Ipv4Check {
  if (draft?.mode === 'dhcp') return { ok: true, ipv4: { mode: 'dhcp' } };
  if (draft?.mode !== 'static') return { ok: false, field: 'mode', problem: 'mode_invalid' };
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  let address = text(draft.address);
  let subnet = text(draft.subnet);
  // "192.168.1.50/24" in the address field is the address and its prefix. With Subnet filled in too, both must say
  // the same prefix: neither silently wins over the other.
  const slash = address.indexOf('/');
  if (slash >= 0) {
    const typed = address.slice(slash + 1).trim();
    address = address.slice(0, slash).trim();
    if (!subnet) subnet = typed;
    else {
      const typedPrefix = subnetPrefix(typed);
      if (typedPrefix === null) return { ok: false, field: 'address', problem: 'address_invalid' };
      const subnetValue = subnetPrefix(subnet);
      if (subnetValue !== null && subnetValue !== typedPrefix) return { ok: false, field: 'subnet', problem: 'subnet_mismatch' };
    }
  }
  const gateway = text(draft.gateway);
  const dns = text(draft.dns);
  if (!address) return { ok: false, field: 'address', problem: 'required' };
  if (parseIpv4(address) === null) return { ok: false, field: 'address', problem: 'address_invalid' };
  if (!subnet) return { ok: false, field: 'subnet', problem: 'required' };
  const prefix = subnetPrefix(subnet);
  if (prefix === null) return { ok: false, field: 'subnet', problem: 'subnet_invalid' };
  if (!gateway) return { ok: false, field: 'gateway', problem: 'required' };
  if (parseIpv4(gateway) === null) return { ok: false, field: 'gateway', problem: 'gateway_invalid' };
  if (!dns) return { ok: false, field: 'dns', problem: 'required' };
  if (parseIpv4(dns) === null) return { ok: false, field: 'dns', problem: 'dns_invalid' };
  return {
    ok: true,
    ipv4: { mode: 'static', address: `${formatIpv4(parseIpv4(address)!)}/${prefix}`, gateway: formatIpv4(parseIpv4(gateway)!), dns: formatIpv4(parseIpv4(dns)!) },
  };
}

/**
 * The form's quick check: the shape, then Spine's rules (prefix 8–30; the address not the network or broadcast
 * address, not loopback, link-local, multicast or unspecified; the gateway inside the subnet, not its network or
 * broadcast address and not the box's own address; one usable DNS server).
 */
export function checkIpv4Draft(draft: Partial<Ipv4Draft>): Ipv4Check {
  const shaped = toSpineIpv4(draft);
  if (!shaped.ok || shaped.ipv4.mode === 'dhcp') return shaped;
  const [addressText, prefixText] = shaped.ipv4.address.split('/');
  const prefix = Number(prefixText);
  if (prefix < 8 || prefix > 30) return { ok: false, field: 'subnet', problem: 'prefix_range' };
  const address = parseIpv4(addressText)!;
  const size = 2 ** (32 - prefix);
  const network = address - (address % size);
  const broadcast = network + size - 1;
  if (reserved(address)) return { ok: false, field: 'address', problem: 'address_reserved' };
  if (address === network) return { ok: false, field: 'address', problem: 'network_address' };
  if (address === broadcast) return { ok: false, field: 'address', problem: 'broadcast_address' };
  const gateway = parseIpv4(shaped.ipv4.gateway)!;
  if (gateway === address) return { ok: false, field: 'gateway', problem: 'gateway_is_address' };
  if (gateway < network || gateway > broadcast) return { ok: false, field: 'gateway', problem: 'gateway_outside' };
  if (gateway === network) return { ok: false, field: 'gateway', problem: 'network_address' };
  if (gateway === broadcast) return { ok: false, field: 'gateway', problem: 'broadcast_address' };
  if (reserved(gateway)) return { ok: false, field: 'gateway', problem: 'address_reserved' };
  if (reserved(parseIpv4(shaped.ipv4.dns)!)) return { ok: false, field: 'dns', problem: 'dns_reserved' };
  return shaped;
}

/** The address part of `a.b.c.d/nn` (or the address as it is). */
export function addressOnly(address: string | undefined): string {
  return (address ?? '').split('/')[0];
}
