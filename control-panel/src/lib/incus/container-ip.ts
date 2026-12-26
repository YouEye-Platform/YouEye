/**
 * Incus Container IP Utility
 *
 * For system containers (postgres, identity, caddy, pihole, ui, control),
 * returns the deterministic static IP computed from the incusbr0 subnet.
 * This avoids an API call and works even when the container is stopped.
 *
 * For every other container the address comes from host-side data only
 * (`hostSideNICAddress`): never from what the container reports about itself.
 */

import { incusRequest } from './server';
import { getSystemStaticIP } from './static-ips';
import { isUsableIPv4 } from './ipv4';
import { safeIncusFailure } from './readiness';

export interface InstanceRecord {
  name?: string;
  status?: string;
  last_used_at?: string;
  config?: Record<string, string>;
  expanded_devices?: Record<string, Record<string, string>>;
}

interface NetworkLease {
  address?: string;
  hwaddr?: string;
  type?: string;
}

export interface HostSideNIC {
  /** The managed network the NIC is attached to. */
  network: string;
  /** The IPv4 address Incus assigned to it, or null while it has none. */
  address: string | null;
}

/**
 * The IPv4 address Incus itself gave `containerName`'s NIC `iface` (the NIC's
 * interface name; eth0 by default), from host-side data only: the NIC's fixed
 * `ipv4.address`, else the bridge's DHCP lease for the NIC's MAC address
 * (`GET /1.0/networks/<bridge>/leases`). Root in a container can add any
 * address to its interface, so the container's own report (`/state`) is never
 * used. App NICs have `security.ipv4_filtering`: Incus reserves one address per
 * NIC in dnsmasq and the filter lets the NIC use only that one, so the lease is
 * authoritative.
 *
 * Null when the instance does not exist, has no such NIC, or (unless
 * `allowStopped`) is not running; a lease outlives a stopped container.
 */
export async function hostSideNICAddress(
  containerName: string,
  iface = 'eth0',
  options: { allowStopped?: boolean } = {},
): Promise<HostSideNIC | null> {
  const response = await incusRequest<InstanceRecord>('GET', `/1.0/instances/${encodeURIComponent(containerName)}`);
  if (response.type === 'error' && (response.status_code === 404 || response.error_code === 404)) return null;
  if (response.type === 'error' || !response.metadata) {
    throw new Error(`Could not read instance ${containerName.replace(/[^a-zA-Z0-9_-]/g, '')}`);
  }
  const instance = response.metadata;
  if (!options.allowStopped && instance.status !== 'Running') return null;
  const nic = nicOfInstance(instance, iface);
  if (!nic) return null;
  if (nic.address || !nic.hwaddr) return { network: nic.network, address: nic.address };
  return { network: nic.network, address: await leasedAddress(containerName, nic.network, nic.hwaddr) };
}

/**
 * The NIC `iface` of an instance record (`GET /1.0/instances/<name>`, or one entry of `?recursion=1`): its network, its
 * fixed `ipv4.address` when it has one, else its MAC address to look its lease up by (`leasedAddress`).
 */
export function nicOfInstance(
  instance: InstanceRecord,
  iface = 'eth0',
): { network: string; address: string | null; hwaddr: string } | null {
  const entry = Object.entries(instance.expanded_devices ?? {})
    .find(([key, device]) => device.type === 'nic' && (device.name || key) === iface);
  if (!entry) return null;
  const [deviceName, device] = entry;
  const network = device.network || device.parent;
  if (!network) return null;
  const hwaddr = (device.hwaddr || instance.config?.[`volatile.${deviceName}.hwaddr`] || '').toLowerCase();
  return { network, address: device['ipv4.address'] || null, hwaddr };
}

/** The IPv4 address `network`'s DHCP lease gives the NIC with MAC `hwaddr` (`GET /1.0/networks/<bridge>/leases`). */
export async function leasedAddress(containerName: string, network: string, hwaddr: string): Promise<string | null> {
  const leases = await incusRequest<NetworkLease[]>('GET', `/1.0/networks/${encodeURIComponent(network)}/leases`);
  if (leases.type === 'error' || !Array.isArray(leases.metadata)) {
    throw new Error(`Could not read the leases of ${network.replace(/[^a-zA-Z0-9_-]/g, '')}`);
  }
  const addresses = [...new Set(leases.metadata
    .filter((lease) => (lease.hwaddr ?? '').toLowerCase() === hwaddr && /^\d{1,3}(\.\d{1,3}){3}$/.test(lease.address ?? ''))
    .map((lease) => lease.address!))];
  if (addresses.length > 1) {
    throw new Error(`${containerName.replace(/[^a-zA-Z0-9_-]/g, '')} has more than one IPv4 lease on ${network.replace(/[^a-zA-Z0-9_-]/g, '')}`);
  }
  return addresses[0] ?? null;
}

/** Leased addresses read for a container's start: key name, start, network and MAC address. */
const keptLeases = new Map<string, { key: string; address: string; at: number }>();
const leaseKey = (instance: InstanceRecord, nic: { network: string; hwaddr: string }) =>
  `${instance.last_used_at ?? ''}\u0000${nic.network}\u0000${nic.hwaddr}`;
/** A kept lease is read again after this long, whatever else changed: a lease that moved under a running container. */
export const KEPT_LEASE_MS = 10 * 60_000;

/**
 * `getContainerIP` for a running container whose instance record is at hand (one entry of `GET
 * /1.0/instances?recursion=1`), so no instance read: a system container's static address, the NIC's fixed address, else
 * its lease. A lease read is kept while the container keeps the same start (`last_used_at`), network and MAC address,
 * for at most KEPT_LEASE_MS: Incus reserves an app NIC's address for it (see `hostSideNICAddress`). `kept` says the address came from that memory;
 * `fresh` reads the lease again (a check that failed on a kept address asks once more with it).
 */
export async function runningInstanceAddress(
  instance: InstanceRecord & { name: string },
  options: { fresh?: boolean } = {},
): Promise<{ address: string | null; kept: boolean }> {
  const name = instance.name;
  try {
    const staticIP = await getSystemStaticIP(name);
    if (staticIP && isUsableIPv4(staticIP)) return { address: staticIP, kept: false };
  } catch {
    // As getContainerIP: the host-side address below.
  }
  if (instance.status !== 'Running') return { address: null, kept: false };
  const nic = nicOfInstance(instance);
  if (!nic) return { address: null, kept: false };
  if (nic.address || !nic.hwaddr) {
    return { address: nic.address && isUsableIPv4(nic.address) ? nic.address : null, kept: false };
  }
  const key = leaseKey(instance, nic);
  const kept = keptLeases.get(name);
  const now = Date.now();
  if (!options.fresh && kept?.key === key && now - kept.at >= 0 && now - kept.at < KEPT_LEASE_MS) {
    return { address: kept.address, kept: true };
  }
  keptLeases.delete(name);
  let address: string | null = null;
  try {
    address = await leasedAddress(name, nic.network, nic.hwaddr);
  } catch {
    return { address: null, kept: false };
  }
  if (!address || !isUsableIPv4(address)) return { address: null, kept: false };
  if (instance.last_used_at) keptLeases.set(name, { key, address, at: now });
  return { address, kept: false };
}

/** Stopped containers found without a lease: none comes before their next start (the same key as a kept lease's). */
const withoutLease = new Map<string, string>();

/**
 * `hostSideNICAddress` for a container whose instance record is at hand, running or stopped, so no instance read. The
 * lease is kept as `runningInstanceAddress` keeps it; a stopped container's (or that it has none) until it is started
 * again, since nothing gives it another one before that.
 */
export async function listedNICAddress(instance: InstanceRecord & { name: string }): Promise<HostSideNIC | null> {
  const nic = nicOfInstance(instance);
  if (!nic) return null;
  if (nic.address || !nic.hwaddr) return { network: nic.network, address: nic.address };
  if (instance.status === 'Running') {
    withoutLease.delete(instance.name);
    return { network: nic.network, address: (await runningInstanceAddress(instance)).address };
  }
  const key = leaseKey(instance, nic);
  const kept = keptLeases.get(instance.name);
  if (kept?.key === key) return { network: nic.network, address: kept.address };
  if (withoutLease.get(instance.name) === key) return { network: nic.network, address: null };
  const address = await leasedAddress(instance.name, nic.network, nic.hwaddr);
  if (address && isUsableIPv4(address)) keptLeases.set(instance.name, { key, address, at: Date.now() });
  else withoutLease.set(instance.name, key);
  return { network: nic.network, address };
}

/** Kept leases of containers no longer in `names` go (a removed app's). */
export function forgetLeasesExcept(names: ReadonlySet<string>): void {
  for (const kept of [keptLeases, withoutLease]) for (const name of kept.keys()) if (!names.has(name)) kept.delete(name);
}

/**
 * Get a container's IPv4 address.
 * System containers use deterministic static IPs (fast, works when stopped).
 * Other containers: the host-side address of a running container's NIC
 * (`iface`, default eth0); see `hostSideNICAddress`.
 */
export async function getContainerIP(
  containerName: string,
  options: { required?: boolean; iface?: string } = {},
): Promise<string | null> {
  const failures: string[] = [];
  // Fast path: system containers have deterministic static IPs
  if (!options.iface) try {
    const staticIP = await getSystemStaticIP(containerName);
    if (staticIP && isUsableIPv4(staticIP)) return staticIP;
    if (staticIP) failures.push('static: INVALID_IPV4');
  } catch (error) {
    failures.push(`static: ${safeIncusFailure(error)}`);
  }

  try {
    const nic = await hostSideNICAddress(containerName, options.iface ?? 'eth0');
    if (nic?.address && isUsableIPv4(nic.address)) return nic.address;
  } catch (error) {
    failures.push(`host: ${safeIncusFailure(error)}`);
  }
  if (options.required) {
    throw new Error(`Managed container ${containerName.replace(/[^a-zA-Z0-9_-]/g, '')} IPv4 discovery failed (${failures.join('; ') || 'no usable IPv4 lease'}); existing routes retained`);
  }
  return null;
}
