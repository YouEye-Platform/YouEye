/**
 * The box's own networks, read from Incus, for sources the owner marked as on their home network
 * (`homeNetworkBlockedAddress` in shared/public-address.ts): such a source may be on a private address, but never on
 * one of these.
 *
 * - Every network Incus manages (the core containers' bridge `incusbr0` and every app's own bridge `yeapp<N>`): its
 *   whole subnet, IPv4 and IPv6 (from `ipv4.address` / `ipv6.address`).
 * - Every other interface of the host (its home network interface among them): the host's own addresses on it, not
 *   its subnet (that is the home network the source is on).
 * - `HOST_IP` and loopback, always.
 *
 * Read fresh for each source fetch: an app's bridge appears when the app is installed. A box whose network list
 * cannot be read refuses home-network sources (`BoxNetworksUnreadable`) instead of guessing.
 */
import { incusRequest } from './server';
import type { BoxNetworks } from '../../../../shared/public-address';

type Request = <T>(method: string, path: string, body?: unknown, options?: { timeout?: number }) => Promise<{
  type?: string; error?: string; status_code?: number; metadata: T;
}>;

const TIMEOUT_MS = 5_000;
const CONCURRENCY = 8;

export class BoxNetworksUnreadable extends Error {
  constructor(detail: string) {
    super(`This box's own networks could not be read (${detail}), so an address on the home network cannot be checked`);
    this.name = 'BoxNetworksUnreadable';
  }
}

interface IncusNetwork {
  name?: string;
  managed?: boolean;
  config?: Record<string, string>;
}

interface IncusNetworkState {
  addresses?: Array<{ address?: unknown }>;
}

/** A bridge's `ipv4.address` / `ipv6.address` (`10.0.3.1/24`) as a subnet, or null (`none`, `auto`, empty). */
function subnetOf(value: string | undefined): string | null {
  if (!value || !value.includes('/')) return null;
  const [address, prefix] = value.split('/');
  return address && /^\d{1,3}$/.test(prefix) ? `${address}/${prefix}` : null;
}

/** Run `work` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

export async function readBoxNetworks(request: Request = incusRequest as unknown as Request): Promise<BoxNetworks> {
  const addresses = new Set<string>(['127.0.0.1', '::1']);
  if (process.env.HOST_IP?.trim()) addresses.add(process.env.HOST_IP.trim());
  const subnets = new Set<string>();

  let list: { type?: string; error?: string; metadata: string[] };
  try { list = await request<string[]>('GET', '/1.0/networks', undefined, { timeout: TIMEOUT_MS }); }
  catch (error) { throw new BoxNetworksUnreadable(error instanceof Error ? error.message : 'Incus did not answer'); }
  if (list.type === 'error' || !Array.isArray(list.metadata)) throw new BoxNetworksUnreadable(list.error || 'no network list');
  const names = list.metadata.map((url) => decodeURIComponent(String(url).split('/').pop() || '')).filter(Boolean);

  await eachLimited(names, CONCURRENCY, async (name) => {
    const path = `/1.0/networks/${encodeURIComponent(name)}`;
    let network: IncusNetwork;
    try {
      const answer = await request<IncusNetwork>('GET', path, undefined, { timeout: TIMEOUT_MS });
      if (answer.type === 'error') throw new Error(answer.error || 'error');
      network = answer.metadata ?? {};
    } catch (error) {
      // An interface that went away between the list and this read has no address left to refuse.
      if (/not found/i.test(error instanceof Error ? error.message : '')) return;
      throw new BoxNetworksUnreadable(`${name}: ${error instanceof Error ? error.message : 'no answer'}`);
    }
    if (network.managed) {
      for (const key of ['ipv4.address', 'ipv6.address']) {
        const subnet = subnetOf(network.config?.[key]);
        if (subnet) subnets.add(subnet);
      }
      return;
    }
    let state: IncusNetworkState;
    try {
      const answer = await request<IncusNetworkState>('GET', `${path}/state`, undefined, { timeout: TIMEOUT_MS });
      if (answer.type === 'error') throw new Error(answer.error || 'error');
      state = answer.metadata ?? {};
    } catch (error) {
      if (/not found/i.test(error instanceof Error ? error.message : '')) return;
      throw new BoxNetworksUnreadable(`${name}: ${error instanceof Error ? error.message : 'no answer'}`);
    }
    for (const entry of state.addresses ?? []) {
      if (typeof entry?.address === 'string' && entry.address) addresses.add(entry.address.replace(/%.*$/, ''));
    }
  });
  return { addresses: [...addresses], subnets: [...subnets] };
}
