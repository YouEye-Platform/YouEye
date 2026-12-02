import { isLanNic, LAN_DEVICE } from './home-network';

/**
 * DNS for an app on the home network. Incus 7.0.1's DHCP client for OCI containers (`forknet dhcp`) puts the
 * DNS servers of every NIC's lease into one set and writes /etc/resolv.conf from it in random order, at every start.
 * An app on the home network has two leases: its own app network's (`eth0`, YouEye's dnsmasq, which knows `id.youeye`
 * and the app's sidecars) and the household router's (`lan0`, which YouEye can't filter and which answers NXDOMAIN
 * for those names). A resolver that asks the servers in order (c-ares, glibc) stops at the router's NXDOMAIN, so on
 * about every other start the app could not reach YouEye ID. Incus has no switch for it: a macvlan NIC takes no
 * `ipv4.address`, the only way to keep the client off a NIC.
 *
 * So the app's own container gets an LXC mount hook (in `raw.lxc`). It runs at every start, after Incus has
 * bind-mounted its resolv.conf and before anything in the container runs, and puts a file over /etc/resolv.conf that
 * lists only the app network's server and domain, as an app with `eth0` alone has. The DHCP client still writes its
 * own file (for no one) and `lan0` still takes its address, route and lease renewals from the router; a renewal never
 * brings the router's server back: the client rewrites its file in place (`os.Create`, the same inode), under the
 * hook's mount. (A client that replaced the file by a rename would detach the hook's mount, as Linux detaches mounts
 * on a renamed-over file, and its file would show again: re-check this with a new Incus.) The app network's dnsmasq forwards every other name (to Pi-hole, then the box's
 * resolver), so household names still resolve as they do for the box.
 *
 * The hook runs on the host's tools before the container's root is switched, where the host's files are visible: it
 * never follows a path the app could have changed into a link (the file is removed and made again; a linked /etc is
 * left alone), and it never stops the app from starting: when it can't, Incus's file stays and LXC logs why.
 * `applyContainerDevices` sets it with `lan0` and takes it away with it; `createLanDnsKeeper` brings every app already
 * on the home network to it (installed before this, or its network moved) from its next start.
 */

/** The file in the container's root that the hook writes and puts over /etc/resolv.conf. */
export const LAN_DNS_FILE = '/etc/.youeye-resolv.conf';

export interface AppNetworkDns {
  /** The app network's gateway: its dnsmasq. */
  nameserver: string;
  /** The app network's `dns.domain`. */
  domain: string;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const DOMAIN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const HOOK_PREFIX = 'lxc.hook.mount = ';
const MARK = `"$r${LAN_DNS_FILE}"`;

/**
 * The `raw.lxc` line. LXC runs a hook as `exec <hook>` with `/bin/sh -c`, so the hook is one `sh -c '…'` (no single
 * quote inside), and it always exits 0.
 */
export function lanDnsHook(dns: AppNetworkDns): string {
  if (!IPV4.test(dns.nameserver)) throw new Error('Invalid app network gateway for the home network DNS');
  if (!DOMAIN.test(dns.domain)) throw new Error('Invalid app network domain for the home network DNS');
  const script = [
    'r="$LXC_ROOTFS_MOUNT"',
    `f=${MARK}`,
    'set -C',
    'if [ -n "$r" ] && [ -d "$r/etc" ] && [ ! -L "$r/etc" ] && rm -f "$f"'
      + ` && printf "nameserver ${dns.nameserver}\\ndomain ${dns.domain}\\n" > "$f"`
      + ' && mount --bind "$f" "$r/etc/resolv.conf"; then :;'
      + ' else echo "YouEye: the app network DNS was not put in place; Incus resolv.conf stays" >&2; fi',
  ].join('; ');
  return `${HOOK_PREFIX}/bin/sh -c '${script}'`;
}

/** True for the hook line `lanDnsHook` writes (whatever its server). */
export function isLanDnsHook(line: string): boolean {
  return line.startsWith(`${HOOK_PREFIX}/bin/sh -c 'r="$LXC_ROOTFS_MOUNT"; f=${MARK};`);
}

/**
 * `raw.lxc` with the hook for `dns` (or without it, for null), every other line kept in its order. An empty string is
 * no `raw.lxc` at all.
 */
export function lanDnsRawLxc(current: string | undefined, dns: AppNetworkDns | null): string {
  const lines = (current ?? '').split('\n').filter((line) => !isLanDnsHook(line));
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  if (dns) lines.push(lanDnsHook(dns));
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/** The hook's server and domain in `raw.lxc`, or null when it has none. */
export function lanDnsOf(rawLxc: string | undefined): AppNetworkDns | null {
  const line = (rawLxc ?? '').split('\n').find(isLanDnsHook);
  const match = line?.match(/printf "nameserver ([0-9.]+)\\ndomain ([a-z0-9.-]+)\\n"/);
  return match ? { nameserver: match[1], domain: match[2] } : null;
}

type Devices = Record<string, Record<string, string>>;
type IncusEnvelope<T> = { type?: string; status_code?: number; error_code?: number; error?: string; operation?: string; metadata?: T };
export type DnsIncusCall = <T>(method: string, path: string, body?: unknown) => Promise<IncusEnvelope<T>>;

/**
 * The server and domain of the app network the container's `eth0` is on (its gateway and `dns.domain`, YouEye's
 * default `youeye`), or null when `eth0` is not on a YouEye app network.
 */
export async function appNetworkDns(devices: Devices, incus: DnsIncusCall): Promise<AppNetworkDns | null> {
  const nic = Object.values(devices).find((device) => device.type === 'nic' && device.name === 'eth0' && device.network);
  if (!nic) return null;
  const network = await incus<{ config?: Record<string, string> }>('GET', `/1.0/networks/${encodeURIComponent(nic.network)}`);
  if (network.type === 'error') throw new Error(`The app network ${nic.network} could not be read: ${network.error || 'Incus refused'}`);
  const config = network.metadata?.config ?? {};
  if (config['user.youeye.kind'] !== 'app-network') return null;
  const nameserver = (config['ipv4.address'] ?? '').split('/')[0];
  const domain = config['dns.domain'] || 'incus';
  return IPV4.test(nameserver) && DOMAIN.test(domain) ? { nameserver, domain } : null;
}

export interface LanDnsKeeperDeps {
  incus: DnsIncusCall;
  log(message: string): void;
  /** True while an operation holds the app (an update, an install): its instance is left for the next check. */
  busy?(appId: string): boolean;
}

/**
 * Every app container on the home network gets the hook with its app network's server, and a container no longer on
 * it loses the hook: for apps installed before it existed (from their next start, with no reinstall), an app network
 * that moved, and a switch made by an older Control Panel. Changes only `raw.lxc`; returns how many it changed. Run
 * with the home network check (every minute while a box has `yelan`).
 */
export function createLanDnsKeeper(deps: LanDnsKeeperDeps) {
  const unreadable = new Set<string>();

  async function check(): Promise<number> {
    const list = await deps.incus<Array<{
      name: string; config?: Record<string, string>; expanded_devices?: Devices;
    }>>('GET', '/1.0/instances?recursion=1');
    if (list.type === 'error' || !Array.isArray(list.metadata)) {
      throw new Error(`the apps could not be listed: ${list.error || 'Incus refused'}`);
    }
    let changed = 0;
    for (const instance of list.metadata) {
      const appId = instance.config?.['user.youeye.app_id'];
      if (!appId) continue;
      const devices = instance.expanded_devices ?? {};
      const current = instance.config?.['raw.lxc'];
      const onLan = isLanNic(LAN_DEVICE, devices[LAN_DEVICE]);
      if (!onLan && !lanDnsOf(current)) continue;
      let dns: AppNetworkDns | null = null;
      if (onLan) {
        dns = await appNetworkDns(devices, deps.incus).catch(() => null);
        if (!dns) {
          if (!unreadable.has(instance.name)) deps.log(`${instance.name}: its app network could not be read; its DNS on the home network is left as it is`);
          unreadable.add(instance.name);
          continue;
        }
        unreadable.delete(instance.name);
      }
      const next = lanDnsRawLxc(current, dns);
      if (next === (current ?? '') || deps.busy?.(appId)) continue;
      const patched = await deps.incus('PATCH', `/1.0/instances/${encodeURIComponent(instance.name)}`, { config: { 'raw.lxc': next } });
      if (patched.type === 'error') {
        deps.log(`${instance.name}: its DNS on the home network could not be set: ${patched.error || 'Incus refused'}`);
        continue;
      }
      changed++;
      deps.log(dns
        ? `${instance.name}: lists only its app network's DNS server (${dns.nameserver}) from its next start`
        : `${instance.name}: left the home network; its own DNS hook is gone from its next start`);
    }
    return changed;
  }

  return { check };
}
