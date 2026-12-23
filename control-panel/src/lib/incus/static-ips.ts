/**
 * Static IP management for system containers on incusbr0.
 *
 * System containers get deterministic IPs in the .10–.29 range of whatever
 * /24 subnet Incus auto-assigns to incusbr0. This eliminates the failure
 * mode where proxy devices (baked at install time with a system container's
 * DHCP IP) break silently when the system container restarts with a new IP.
 *
 * These offsets MUST match spine/internal/incus/static_ips.go.
 */

import { incusRequest } from './server';
import { IncusOperationError, waitForIncusOperation } from './operations';
import { isUsableIPv4 } from './ipv4';
import { isOciInstance, nicIpv6Gate, withNicIpv6, NIC_IPV6_KEY } from './nic-ipv6';

/** Static IP offsets within the incusbr0 /24 subnet. */
export const SYSTEM_IP_OFFSETS: Record<string, number> = {
  'youeye-postgres': 10,
  'youeye-caddy': 13,
  'youeye-pihole': 14,
  'youeye-ui': 15,
  'youeye-control': 16,
  'youeye-pointer': 17,
  'youeye-id': 18,
  'youeye-api': 19,
  'youeye-drive': 20,
};

/** Cached subnet base to avoid repeated API calls. */
let cachedSubnetBase: string | null = null;

/**
 * Read the incusbr0 bridge configuration and extract the subnet base
 * (e.g., "10.75.26" from "10.75.26.1/24").
 */
export async function getSubnetBase(): Promise<string> {
  if (cachedSubnetBase) return cachedSubnetBase;

  const resp = await incusRequest<{
    config: Record<string, string>;
  }>('GET', '/1.0/networks/incusbr0');

  const addr = resp.metadata?.config?.['ipv4.address'];
  if (!addr) throw new Error('Cannot read incusbr0 ipv4.address');

  // Parse "10.75.26.1/24" → "10.75.26"
  const ip = addr.split('/')[0];
  const parts = ip.split('.');
  if (!isUsableIPv4(ip) || addr.split('/')[1] !== '24') {
    throw new Error('Invalid incusbr0 IPv4 subnet for static address discovery');
  }

  cachedSubnetBase = parts.slice(0, 3).join('.');
  return cachedSubnetBase;
}

/**
 * Get the static IP for a system container.
 * Returns null if the container is not a known system container.
 */
export async function getSystemStaticIP(containerName: string): Promise<string | null> {
  const offset = SYSTEM_IP_OFFSETS[containerName];
  if (offset === undefined) return null;

  const base = await getSubnetBase();
  return `${base}.${offset}`;
}

/**
 * Apply a static IP device override to a system container via the Incus API.
 * Must be called AFTER container creation but BEFORE starting it.
 * The container inherits eth0 from the default profile; this override
 * adds ipv4.address to pin it to a deterministic IP.
 */
async function applyVerifiedPatch(route: string, body: unknown): Promise<void> {
  const response = await incusRequest('PATCH', route, body);
  if (response.type === 'error' || response.error) {
    throw new Error(`Static network configuration rejected: ${response.error || 'Incus error'}`);
  }
  if (response.type === 'async') {
    if (!response.operation) throw new Error('Static network configuration has no operation receipt');
    try {
      await waitForIncusOperation(response, 60, 'Static network configuration');
    } catch (error) {
      const reason = error instanceof IncusOperationError ? error.reason || error.message : String(error);
      throw new Error(`Static network configuration rejected: ${reason}`);
    }
  }
}

/**
 * `oci`: the container is an OCI container (Caddy, PostgreSQL, Pi-hole): its eth0 carries ipv6.address=none when the
 * gate allows it, and keeps the key it has whatever the gate says (nic-ipv6.ts); eth0 is written whole.
 */
export async function applyStaticIP(containerName: string, options: { oci?: boolean } = {}): Promise<void> {
  const ip = await getSystemStaticIP(containerName);
  if (!ip) return; // Not a system container — no static IP needed

  const eth0: Record<string, string> = {
    type: 'nic',
    network: 'incusbr0',
    name: 'eth0',
    'ipv4.address': ip,
  };
  let current: Record<string, string> | undefined;
  if (options.oci) {
    const instance = await incusRequest<{ devices?: Record<string, Record<string, string>> }>(
      'GET', `/1.0/instances/${containerName}`);
    current = instance.type === 'error' ? undefined : instance.metadata?.devices?.eth0;
  }
  await applyVerifiedPatch(`/1.0/instances/${containerName}`, {
    devices: {
      eth0: options.oci ? withNicIpv6(eth0, current, await nicIpv6Gate(), true) : eth0,
    },
  });

  // Static leases do not create dnsmasq lease records. Reconcile explicit
  // system host records here as well as in Spine so a newly introduced core
  // service is resolvable immediately on an existing appliance update.
  await writeSystemDnsmasq();

  console.log(`[static-ips] Assigned ${ip} to ${containerName}`);
}

const SYSTEM_DNS_DOMAIN = 'youeye';
const HOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * incusbr0's raw.dnsmasq: a host-record for each system container (`<name>.youeye`, from SYSTEM_IP_OFFSETS), and the
 * identity record: the public name of YouEye ID (`identityHost`) at Caddy's address, so YouEye AI reaches YouEye ID's
 * keys through the box's own Caddy under its public name and certificate (its image has no /etc/hosts to write: Incus
 * makes that file at every start). `identityHost` undefined keeps the identity record `current` has (pointed at Caddy's
 * address of this subnet); null removes it. Other lines of `current` stay as they are. Spine writes the same system
 * records at install and keeps the rest (spine/internal/incus/static_ips.go).
 */
export function systemDnsmasq(current: string | undefined, base: string, identityHost?: string | null): string {
  const lines = (current ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  const records = lines.filter((line) => line.startsWith('host-record='));
  const kept = lines.filter((line) => !line.startsWith('host-record='));
  let identity: string[];
  if (identityHost === undefined) {
    identity = records
      .map((line) => line.slice('host-record='.length).split(',')[0])
      .filter((name) => !name.endsWith(`.${SYSTEM_DNS_DOMAIN}`) && HOST_NAME.test(name));
  } else if (identityHost === null) {
    identity = [];
  } else {
    const host = identityHost.toLowerCase();
    if (!HOST_NAME.test(host) || host.length > 253 || host.endsWith(`.${SYSTEM_DNS_DOMAIN}`)) {
      throw new Error('Invalid identity host for the system bridge');
    }
    identity = [host];
  }
  const system = Object.entries(SYSTEM_IP_OFFSETS)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, offset]) => `host-record=${name}.${SYSTEM_DNS_DOMAIN},${base}.${offset}`);
  const caddy = `${base}.${SYSTEM_IP_OFFSETS['youeye-caddy']}`;
  return [...system, ...[...new Set(identity)].map((name) => `host-record=${name},${caddy}`), ...kept].join('\n');
}

let dnsmasqWrites: Promise<unknown> = Promise.resolve();

/** Write incusbr0's raw.dnsmasq (`systemDnsmasq`) when it differs, one write at a time in this process. */
export function writeSystemDnsmasq(identityHost?: string | null): Promise<void> {
  const write = dnsmasqWrites.then(async () => {
    const base = await getSubnetBase();
    const network = await incusRequest<{ config?: Record<string, string> }>('GET', '/1.0/networks/incusbr0');
    if (network.type === 'error' || !network.metadata) throw new Error('The system bridge could not be read');
    const current = network.metadata.config?.['raw.dnsmasq'];
    const next = systemDnsmasq(current, base, identityHost);
    if (next === current) return;
    await applyVerifiedPatch('/1.0/networks/incusbr0', { config: { 'raw.dnsmasq': next } });
  });
  dnsmasqWrites = write.catch(() => undefined);
  return write;
}

/** The platform's OCI containers on incusbr0, whose eth0 `applyStaticIP` writes whole. */
export const PLATFORM_OCI_CONTAINERS = ['youeye-postgres', 'youeye-caddy', 'youeye-pihole'] as const;

/**
 * The platform OCI containers' eth0 gets ipv6.address=none once the gate allows it (after a System update has
 * committed, on Incus 7.0.2 or later): live on a running container, which bounces its host-side link once. Called by
 * the start-up reconciliation and the 30 s pass; returns the containers it wrote. A container that is missing, not
 * (yet) an OCI container or not on a network without IPv6 is left as it is.
 */
export async function reconcilePlatformNicIpv6(): Promise<string[]> {
  const gate = await nicIpv6Gate();
  if (!gate.allowed) return [];
  const written: string[] = [];
  for (const name of PLATFORM_OCI_CONTAINERS) {
    const instance = await incusRequest<{ config?: Record<string, string>; devices?: Record<string, Record<string, string>> }>(
      'GET', `/1.0/instances/${name}`);
    if (instance.type === 'error' || !instance.metadata) continue;
    const eth0 = instance.metadata.devices?.eth0;
    if (!eth0 || !isOciInstance(instance.metadata)) continue;
    const wanted = withNicIpv6(eth0, eth0, gate, true);
    if (wanted[NIC_IPV6_KEY] === eth0[NIC_IPV6_KEY]) continue;
    await applyVerifiedPatch(`/1.0/instances/${name}`, { devices: { eth0: wanted } });
    const readBack = await incusRequest<{ devices?: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${name}`);
    if (readBack.type === 'error' || readBack.metadata?.devices?.eth0?.[NIC_IPV6_KEY] !== wanted[NIC_IPV6_KEY]) {
      throw new Error(`${name}: eth0 did not read back with ${NIC_IPV6_KEY}=${wanted[NIC_IPV6_KEY]}`);
    }
    console.log(`[static-ips] ${name}: no DHCPv6 on eth0 (ipv6.address=none)`);
    written.push(name);
  }
  return written;
}
