/**
 * No DHCPv6 wait at an OCI container's start.
 *
 * Incus 7.0.2 runs a DHCP client for every NIC of an OCI container and holds the start until each has its first
 * answer, up to 5 s. A NIC asks for DHCPv6 unless its own `ipv6.address` is `none`, whatever its network has; the
 * box's bridges (incusbr0 and every app bridge) have no IPv6, so that answer never comes: 5 s per start of every app
 * container, Caddy, PostgreSQL and Pi-hole, at boot, in every update, backup and restore. `ipv6.address: none` on the
 * NIC turns the client off.
 *
 * Incus 7.0.1 refuses that setting (it wants IPv6 filtering for it), and refuses to start a container that carries
 * it. A System update's checkpoint does not hold Incus's database, so a NIC written during an update would outlive a
 * rollback to a release with Incus 7.0.1. The setting is therefore written only on Incus 7.0.2 or later and only
 * when no System update is unfinished (the box has committed the release it runs; it never goes back after that).
 * When it may not be written, writers neither add it nor remove it.
 *
 * System containers (the Control Panel, the dashboard, Pointer, native apps) have no such client, and the home
 * network's NIC (macvlan) may get IPv6 from the household network: neither gets the setting.
 */

export const NIC_IPV6_KEY = 'ipv6.address';

/** How long one answer of the gate is used (the 30 s reconcile pass asks once per pass). */
const GATE_TTL_MS = 30_000;
/**
 * How long the networks without IPv6 are reused while the gate stays open. They come from the kept network reads
 * (`kept-networks.ts`: the list of names, and each network read once); the set changes only when a network is made
 * or changed, and an install, which makes its app's bridge, asks with `refresh`. Any other change, the Control
 * Panel's own included, is seen once this period has passed, or at the next install; one made outside the Control
 * Panel (only Spine's `ipv6.address none` on incusbr0 at install, which errs to the safe side) may be seen up to two
 * such periods late. A network that cannot be read closes the gate for that
 * pass (the safe side: nothing is written).
 */
export const NETWORKS_TTL_MS = 10 * 60_000;

export interface NicIpv6Gate {
  /** The setting may be written now. */
  allowed: boolean;
  /** Managed bridges with no IPv6 of their own (only NICs on these get the setting). Empty when not allowed. */
  noIpv6Networks: ReadonlySet<string>;
}

export interface NicIpv6GateDependencies {
  /** Incus's `environment.server_version` (GET /1.0). */
  serverVersion(): Promise<string | undefined>;
  /** True while a System update request is unfinished (Spine's transaction, not complete). */
  coreUpdateUnfinished(): Promise<boolean>;
  /** The managed bridges whose own `ipv6.address` is `none`. */
  noIpv6Networks(): Promise<Set<string>>;
  now(): number;
  log(line: string): void;
}

const CLOSED: NicIpv6Gate = { allowed: false, noIpv6Networks: new Set() };

/** True for Incus 7.0.2 and later: it accepts `ipv6.address: none` on a bridged NIC with no IPv6 filtering. */
export function incusAcceptsNicIpv6None(serverVersion: string | undefined): boolean {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(serverVersion?.trim() ?? '');
  if (!match) return false;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  if (major !== 7) return major > 7;
  if (minor !== 0) return minor > 0;
  return patch >= 2;
}

const defaultDependencies: NicIpv6GateDependencies = {
  serverVersion: async () => {
    const { incusRequest } = await import('./server');
    const info = await incusRequest<{ environment?: { server_version?: string } }>('GET', '/1.0');
    if (info.type === 'error') throw new Error(info.error || 'Incus did not answer');
    return info.metadata?.environment?.server_version;
  },
  coreUpdateUnfinished: async () => {
    const { spineClient } = await import('@/lib/spine/client');
    const status = await spineClient.getCoreUpdateStatus();
    return !!status.transaction && !status.transaction.complete;
  },
  noIpv6Networks: async () => {
    const { readKeptNetworks } = await import('./kept-networks');
    // Kept networks past their time answer as kept and are read again behind (an existing bridge's IPv6 setting
    // changes only by Spine at install); a new bridge is read before the answer.
    const read = await readKeptNetworks(undefined, { expired: 'background' });
    if (!read.complete) throw new Error('a network could not be read');
    return new Set(read.networks
      .filter(network => network.managed && network.type === 'bridge' && network.config['ipv6.address'] === 'none')
      .map(network => network.name));
  },
  now: () => Date.now(),
  log: line => console.log(`[incus] ${line}`),
};

let cached: { at: number; gate: Promise<NicIpv6Gate> } | null = null;
let lastAllowed: boolean | null = null;
let networksRead: { at: number; networks: ReadonlySet<string> } | null = null;
/**
 * Counts the reads of the networks. A read started before the last answer was kept or forgotten (`settledRead`) is
 * used for its own gate only: a slow older read never replaces a newer one's answer (an install's) or a reset.
 */
let networkReads = 0;
let settledRead = 0;

async function decide(dependencies: NicIpv6GateDependencies, refresh: boolean): Promise<NicIpv6Gate> {
  let allowed = false;
  let why = '';
  try {
    const version = await dependencies.serverVersion();
    if (!incusAcceptsNicIpv6None(version)) {
      why = `Incus ${version ?? '(version unknown)'} refuses it`;
    } else if (await dependencies.coreUpdateUnfinished()) {
      why = 'a System update is unfinished';
    } else {
      allowed = true;
    }
  } catch (error) {
    why = `its conditions could not be read (${error instanceof Error ? error.message : String(error)})`;
  }
  let gate = CLOSED;
  if (allowed) {
    try {
      const at = dependencies.now();
      const kept = networksRead;
      const reuse = !refresh && lastAllowed === true && kept !== null && at - kept.at >= 0 && at - kept.at < NETWORKS_TTL_MS;
      const read = reuse ? 0 : ++networkReads;
      const networks = reuse && kept ? kept.networks : await dependencies.noIpv6Networks();
      if (!reuse && read > settledRead) {
        networksRead = { at, networks };
        settledRead = read;
      }
      gate = { allowed: true, noIpv6Networks: networks };
    } catch (error) {
      networksRead = null;
      settledRead = networkReads;
      allowed = false;
      why = `the networks could not be read (${error instanceof Error ? error.message : String(error)})`;
    }
  }
  if (!allowed) {
    networksRead = null;
    settledRead = networkReads;
  }
  if (allowed !== lastAllowed) {
    dependencies.log(allowed
      ? 'OCI container NICs on networks without IPv6: no DHCPv6 from now on (ipv6.address=none)'
      : `OCI container NICs: ipv6.address is left as it is: ${why}`);
    lastAllowed = allowed;
  }
  return gate;
}

/**
 * Whether `ipv6.address: none` may be written now, and on which networks. Answers are reused for 30 s, the networks
 * for NETWORKS_TTL_MS while the gate stays open; `refresh` asks both again (an install, whose app bridge is new).
 */
export function nicIpv6Gate(
  options: { refresh?: boolean } = {},
  dependencies: NicIpv6GateDependencies = defaultDependencies,
): Promise<NicIpv6Gate> {
  const now = dependencies.now();
  if (!options.refresh && cached && now - cached.at >= 0 && now - cached.at < GATE_TTL_MS) return cached.gate;
  const gate = decide(dependencies, Boolean(options.refresh));
  cached = { at: now, gate };
  return gate;
}

/** Forget the cached answer (tests; nothing else needs it). */
export function resetNicIpv6Gate(): void {
  cached = null;
  lastAllowed = null;
  networksRead = null;
  settledRead = networkReads;
}

/** True for a NIC device on a managed bridge (not macvlan, not a NIC with a host parent). */
function bridgedNic(device: Record<string, string>): boolean {
  return device.type === 'nic' && Boolean(device.network) && (!device.nictype || device.nictype === 'bridged');
}

/**
 * The NIC device to write: `wanted` with `ipv6.address` as the instance's current NIC has it, else `none` when the
 * gate allows it, the instance is an OCI container and the NIC is on a bridge with no IPv6. Never removes the key.
 */
export function withNicIpv6(
  wanted: Record<string, string>,
  current: Record<string, string> | undefined,
  gate: NicIpv6Gate,
  oci: boolean,
): Record<string, string> {
  const existing = current?.[NIC_IPV6_KEY];
  if (existing) return { ...wanted, [NIC_IPV6_KEY]: existing };
  if (gate.allowed && oci && bridgedNic(wanted) && gate.noIpv6Networks.has(wanted.network)) {
    return { ...wanted, [NIC_IPV6_KEY]: 'none' };
  }
  return wanted;
}

/** Every NIC of a device map passed through `withNicIpv6` (other devices as they are). */
export function devicesWithNicIpv6(
  devices: Record<string, Record<string, string>>,
  current: Record<string, Record<string, string>> | undefined,
  gate: NicIpv6Gate,
  oci: boolean,
): Record<string, Record<string, string>> {
  return Object.fromEntries(Object.entries(devices).map(([name, device]) =>
    [name, device?.type === 'nic' ? withNicIpv6(device, current?.[name], gate, oci) : device]));
}

/** An instance Incus runs as an OCI container (set at its first start). */
export function isOciInstance(instance: { config?: Record<string, string> | null } | null | undefined): boolean {
  return instance?.config?.['volatile.container.oci'] === 'true';
}
