import { createHash } from 'node:crypto';
import type { IncusDeviceMap } from './device-merge-patch';
import { withNicIpv6, type NicIpv6Gate } from './nic-ipv6';

/**
 * The ACL on every Caddy NIC on an app bridge. Apps may reach Caddy only on
 * HTTP and HTTPS; everything else (the admin API above all) is rejected. The
 * ACL is stateful, so Caddy's own connections to the app's upstreams and their
 * replies are unaffected, and Incus always admits DHCP on the NIC.
 */
export const CADDY_APP_ACL = 'ye-caddy-app-ingress';
export const CADDY_APP_ACL_DESCRIPTION = 'Apps reach Caddy only on HTTP and HTTPS';
export const CADDY_APP_ACL_INGRESS: Array<Record<string, string>> = [{
  action: 'allow',
  state: 'enabled',
  protocol: 'tcp',
  destination_port: '80,443',
  description: 'app traffic to Caddy HTTP and HTTPS',
}];

const CADDY_APP_NIC_POLICY = {
  'security.acls': CADDY_APP_ACL,
  'security.acls.default.ingress.action': 'reject',
  'security.acls.default.egress.action': 'allow',
};

/**
 * Linux interface names have at most 15 bytes; app IDs need not have unique prefixes. With `ipv6`, the NIC carries
 * `ipv6.address: none` when the gate allows it (Caddy is an OCI container: no DHCPv6 wait at its start), and keeps the
 * key the NIC has whatever the gate says (the comparison is exact, so the policy must name it).
 */
export function planCaddyAppNIC(appId: string, bridgeName: string, devices: IncusDeviceMap,
  ipv6?: { gate: NicIpv6Gate; oci: boolean }) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) throw new Error('Invalid Caddy app identity');
  const deviceName = `net-${appId}`;
  const name = `eth-${createHash('sha256').update(appId).digest('hex').slice(0, 11)}`;
  const current = devices[deviceName];
  // Accept only this app's planned name on its verified bridge, never an arbitrary attachment.
  if (current && (current.type !== 'nic' || current.network !== bridgeName || current.name !== name)) {
    throw new Error('Caddy app NIC does not match its installed network');
  }
  if (Object.entries(devices).some(([key, device]) =>
    key !== deviceName && device.type === 'nic' && device.name === name)) {
    throw new Error('Caddy app NIC interface name is already in use');
  }
  const device: Record<string, string> = { type: 'nic', network: bridgeName, name, ...CADDY_APP_NIC_POLICY };
  return { deviceName, device: ipv6 ? withNicIpv6(device, current, ipv6.gate, ipv6.oci) : device };
}

/** The part of `GET /1.0/instances/<name>/state` that NIC activation reads. */
export interface CaddyInstanceState {
  status?: string;
  network?: Record<string, {
    state?: string;
    addresses?: Array<{ family?: string; address?: string }>;
  }> | null;
}

/** True when Caddy's app interface is up and holds an IPv4 address. */
export function caddyAppNICIsActive(state: CaddyInstanceState, ifName: string): boolean {
  const nic = state.network?.[ifName];
  return nic?.state === 'up' && (nic.addresses ?? []).some(address => address.family === 'inet' && Boolean(address.address));
}

function assertInterfaceName(ifName: string): void {
  if (!/^eth-[a-z0-9-]{1,11}$/.test(ifName)) throw new Error('Invalid Caddy app interface name');
}

/** Caddy's writable scratch directory inside the container (overridable for tests). */
const RUN_DIR = '/tmp';

function dhcpPidFile(ifName: string, runDir: string): string {
  return `${runDir}/youeye-udhcpc-${ifName}.pid`;
}

/**
 * Stop the DHCP client named in "$PID" for "$IF", only if that process still is our udhcpc for that interface. The
 * PID file can outlive a restart of the container (`/tmp` on its root file system), and the number may then belong
 * to one of the app's own processes.
 */
const KILL_OUR_DHCP_CLIENT =
  '[ -f "$PID" ] && pid=$(cat "$PID") && tr \'\\000\' \' \' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "udhcpc -i $IF " && kill "$pid" 2>/dev/null';

/**
 * Bring up a NIC hot-plugged onto the running Caddy (OCI) container.
 *
 * Incus runs its DHCP client for an OCI container only for the NICs present at
 * start, so a NIC added later stays DOWN with no address and Caddy cannot reach
 * the app. This waits for the interface, sets it up and runs busybox udhcpc with
 * a hook that only manages the interface's own address (never routes or DNS).
 * udhcpc stays in the background to renew the lease (`-R` releases it on stop),
 * exactly as Incus's own client does for NICs present at start. Idempotent: an
 * interface that already holds an IPv4 address is only set up.
 */
export function caddyAppNICActivationScript(ifName: string, runDir = RUN_DIR): string {
  assertInterfaceName(ifName);
  const hook = [
    '#!/bin/sh',
    'case "$1" in',
    '  bound) ip -4 addr flush dev "$interface"; ip addr add "$ip/$mask" dev "$interface" ;;',
    '  renew) ip -4 addr show dev "$interface" | grep -q "inet $ip/" || ip addr add "$ip/$mask" dev "$interface" ;;',
    'esac',
    'exit 0',
  ];
  return [
    `IF='${ifName}'; HOOK='${runDir}/youeye-app-nic.udhcpc'; PID='${dhcpPidFile(ifName, runDir)}'`,
    'i=0; while ! ip link show "$IF" >/dev/null 2>&1; do i=$((i+1)); [ "$i" -ge 15 ] && exit 3; sleep 1; done',
    'ip link set "$IF" up || exit 4',
    'ip -4 addr show dev "$IF" | grep -q inet && exit 0',
    `printf '%s\\n' ${hook.map(line => `'${line.replace(/'/g, `'\\''`)}'`).join(' ')} > "$HOOK" && chmod 700 "$HOOK" || exit 5`,
    `${KILL_OUR_DHCP_CLIENT}; rm -f "$PID"`,
    'udhcpc -i "$IF" -s "$HOOK" -p "$PID" -R -n -t 5 -T 2 >/dev/null 2>&1 || exit 6',
    'ip -4 addr show dev "$IF" | grep -q inet || exit 7',
  ].join('\n');
}

/**
 * `connectionNICActivationScript` exits with this when the consumer's image has no DHCP client to bring the NIC up
 * with (neither busybox udhcpc nor `ip` and dhclient). An exec that answers 127 (no `sh` at all) means the same.
 */
export const NO_DHCP_CLIENT_EXIT = 10;

/**
 * Bring up a connection NIC hot-plugged into a running OCI consumer: busybox udhcpc with the address-only hook (as for
 * Caddy's app NICs, `caddyAppNICActivationScript`), else `ip` and dhclient. An image with neither (a .NET or Go image
 * with no network tools) exits `NO_DHCP_CLIENT_EXIT`: Incus's own client brings up every NIC present at an OCI
 * container's start, so the caller restarts the consumer once instead (`grantBridgeAccess`).
 */
export function connectionNICActivationScript(ifName: string, runDir = RUN_DIR): string {
  assertInterfaceName(ifName);
  return [
    'if command -v udhcpc >/dev/null 2>&1; then',
    caddyAppNICActivationScript(ifName, runDir),
    'elif command -v ip >/dev/null 2>&1 && command -v dhclient >/dev/null 2>&1; then',
    `ip link set ${ifName} up && dhclient ${ifName}`,
    `else exit ${NO_DHCP_CLIENT_EXIT}; fi`,
  ].join('\n');
}

/** A NIC whose interface this module or a connection names (`eth-` and 11 hex digits of a sha256). */
const APP_NIC_INTERFACE = /^eth-[0-9a-f]{11}$/;

/** The app NICs and connection NICs of an instance, from its Incus record. */
export function appNICInterfaces(instance: {
  devices?: Record<string, Record<string, string>> | null;
  expanded_devices?: Record<string, Record<string, string>> | null;
}): string[] {
  const devices = { ...instance.expanded_devices, ...instance.devices };
  return [...new Set(Object.values(devices)
    .filter(device => device?.type === 'nic' && APP_NIC_INTERFACE.test(device.name ?? ''))
    .map(device => device.name))].sort();
}

/**
 * Stop the DHCP clients this platform started in a running container for its hot-plugged NICs: busybox udhcpc with
 * our address-only hook and dhclient (images without udhcpc), for the interfaces `ifNames`. With `anyInterface`,
 * every udhcpc with our hook and every `dhclient eth-<11 characters>` goes, whatever its interface: one left behind
 * by a NIC that was removed since too.
 * Such a client is a child of no service in the app; on an image whose PID 1 is Incus's own init it keeps the
 * container Running after a clean stop until the stop times out. udhcpc runs with `-R`, so SIGTERM releases its
 * lease. Whatever is still there after 5 s is killed. Prints how many it stopped; always exits 0.
 */
export function appNICDhcpStopScript(ifNames: string[], options: { anyInterface?: boolean; runDir?: string } = {}): string {
  ifNames.forEach(assertInterfaceName);
  const runDir = options.runDir ?? RUN_DIR;
  const pidFiles = options.anyInterface
    ? `'${runDir}'/youeye-udhcpc-eth-*.pid`
    : ifNames.map(ifName => `'${dhcpPidFile(ifName, runDir)}'`).join(' ');
  // The names are read from variables, so this script's own command line never matches a pattern.
  return [
    `HOOK='${runDir}/youeye-app-nic.udhcpc'; NICS='${ifNames.join(' ')}'; ANY='${options.anyInterface ? 1 : ''}'; DH=dhclient`,
    "pids=''",
    'for d in /proc/[0-9]*; do',
    '  p=${d#/proc/}; [ "$p" = "$$" ] && continue',
    '  cmd=$(tr \'\\000\' \' \' 2>/dev/null < "$d/cmdline") || continue',
    "  hit=''",
    '  [ -n "$ANY" ] && case "$cmd" in "udhcpc -i eth-"*" -s $HOOK "*|"$DH eth-"???????????" "*|/*"/$DH eth-"???????????" "*) hit=1 ;; esac',
    '  for IF in $NICS; do',
    '    case "$cmd" in "udhcpc -i $IF -s $HOOK "*|"$DH $IF "*|/*"/$DH $IF "*) hit=1 ;; esac',
    '  done',
    '  [ -n "$hit" ] && kill "$p" 2>/dev/null && pids="$pids $p"',
    'done',
    `rm -f ${pidFiles}`,
    'alive() { for p in $pids; do [ -n "$(tr -d \'\\000\' 2>/dev/null < "/proc/$p/cmdline")" ] && return 0; done; return 1; }',
    'i=0; while alive && [ "$i" -lt 5 ]; do sleep 1; i=$((i+1)); done',
    'alive && for p in $pids; do kill -9 "$p" 2>/dev/null; done',
    'set -- $pids; echo "stopped $#"',
    'exit 0',
  ].join('\n');
}

/** What `stopConnectionDhcpClients` needs from Incus (`./server`), passed in so this module stays free of I/O. */
export interface AppNICDhcpStopIO {
  incusRequest(method: string, path: string): Promise<{ type?: string; metadata?: unknown }>;
  execShell(container: string, script: string, options: { timeout: number }): Promise<{ exitCode: number; stdout: string }>;
}

/**
 * End the DHCP clients of a running container's hot-plugged NICs (`appNICDhcpStopScript`): before a stop or a restart
 * every one of them, so the clean stop is not held up (a stop of a connected app timed out after 60 s, failing its
 * update and its rollback), boxes where an older release started the client included; with `only`, those of these
 * interfaces (a connection that is removed while the app runs). No exec when the instance has no such NIC or does
 * not run; a container without a shell, an exec that fails or Incus not answering is no error: the stop goes ahead
 * as before. Never throws.
 */
export async function stopConnectionDhcpClients(container: string, io: AppNICDhcpStopIO, only?: string[]): Promise<void> {
  try {
    const instance = await io.incusRequest('GET', `/1.0/instances/${encodeURIComponent(container)}`);
    const metadata = instance.type === 'error' ? undefined : instance.metadata as {
      status?: string;
      devices?: Record<string, Record<string, string>>;
      expanded_devices?: Record<string, Record<string, string>>;
    } | undefined;
    if (metadata?.status !== 'Running') return;
    const ifNames = appNICInterfaces(metadata).filter(ifName => !only || only.includes(ifName));
    if (ifNames.length === 0) return;
    const script = appNICDhcpStopScript(ifNames, { anyInterface: !only });
    // The script takes 6 s at most (5 s for the clients to go, then the kill): 8 s keeps a stop's whole wait known.
    const result = await io.execShell(container, script, { timeout: 8_000 });
    const stopped = Number(/stopped (\d+)/.exec(result.stdout ?? '')?.[1] ?? 0);
    if (result.exitCode === 0 && stopped > 0) {
      console.log(`[incus] ${container}: stopped ${stopped} DHCP client(s) of its hot-plugged NICs`);
    }
  } catch (error) {
    console.warn(`[incus] ${container}: could not stop the DHCP clients of its hot-plugged NICs:`,
      error instanceof Error ? error.message : error);
  }
}

/** Stop the background DHCP client started for an app interface (releasing its lease). */
export function caddyAppNICReleaseScript(ifName: string, runDir = RUN_DIR): string {
  assertInterfaceName(ifName);
  return [
    `IF='${ifName}'; PID='${dhcpPidFile(ifName, runDir)}'`,
    KILL_OUR_DHCP_CLIENT,
    'rm -f "$PID"',
    'exit 0',
  ].join('\n');
}
