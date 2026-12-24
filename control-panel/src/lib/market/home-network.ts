import { randomBytes } from 'node:crypto';
import { gateOnlyReason, type GateOnlyReason } from './public-access';
import { OFFICIAL_MARKET_SOURCE_ID, sourceTakesPublicAccess } from './source';
import type { AppManifest, InstallMetadata } from './types';

/**
 * Apps on the home network: "Join your home network" gives an app's own container a second NIC, `lan0`, on
 * `yelan`, an Incus macvlan network on the box's wired interface. The household router gives it its own address, so
 * the app sees the devices of the home network (mDNS, SSDP, broadcasts) and they see it. People still open the app
 * by its usual name, through Caddy and the app's own network (`eth0`).
 *
 * - `yelan` is created the first time an app asks for it; a box where no app ever did has no such network, and the
 *   host's own networking is never changed (a macvlan child leaves its parent as it is).
 * - Wired boxes only: macvlan on Wi-Fi does not work (an access point drops frames from MAC addresses it did not
 *   associate). A Wi-Fi-only box refuses the switch with Spine's message.
 * - Only apps with their own sign-in: on the home network the app's own address skips the YouEye gate,
 *   so an app the gate protects (`gateOnlyReason`) never gets `lan0`; the Market generator refuses such a manifest.
 * - The host cannot reach a macvlan child (and the child cannot reach the host): the default-route guard gives a LAN
 *   app a route to the box's own LAN address through `eth0` (`default-route-guard.ts`).
 * - `lan0` keeps the MAC address in install.json, so the router keeps giving the app the same address across
 *   restarts, updates, a reinstall and a restore.
 */

export const LAN_NETWORK = 'yelan';
/** The device name and the interface name inside the container. */
export const LAN_DEVICE = 'lan0';
/** `user.youeye.kind` of `yelan`. */
export const LAN_NETWORK_KIND = 'home-network';

type HomeNetworkManifest = Pick<AppManifest, 'lan' | 'sso' | 'credentials' | 'publicAccess' | 'env_mapping' | 'containers'>;

const MAC = /^10:66:6a(:[0-9a-f]{2}){3}$/;

/** A new MAC address for `lan0`, in the range Incus itself gives its NICs (`10:66:6a`). */
export function newLanHwaddr(bytes: (size: number) => Buffer = randomBytes): string {
  return ['10', '66', '6a', ...[...bytes(3)].map((byte) => byte.toString(16).padStart(2, '0'))].join(':');
}

export function isLanHwaddr(value: unknown): value is string {
  return typeof value === 'string' && MAC.test(value);
}

/** The `lan0` device of an app's own container. */
export function lanNicDevice(hwaddr: string): Record<string, string> {
  if (!isLanHwaddr(hwaddr)) throw new Error('Invalid home network MAC address');
  return { type: 'nic', network: LAN_NETWORK, name: LAN_DEVICE, hwaddr };
}

/** True for an instance device that is an app's `lan0` on `yelan`. */
export function isLanNic(deviceName: string, device: Record<string, string> | undefined): boolean {
  return deviceName === LAN_DEVICE && device?.type === 'nic' && device.network === LAN_NETWORK && device.name === LAN_DEVICE;
}

/** Why an app that asks for the home network cannot have it: its only protection is the YouEye gate. */
export function homeNetworkRefusal(
  manifest: HomeNetworkManifest,
  sourceId: string | undefined,
): GateOnlyReason | null {
  if (!manifest.lan) return null;
  return gateOnlyReason(manifest, sourceTakesPublicAccess(sourceId ?? OFFICIAL_MARKET_SOURCE_ID));
}

const HOME_NETWORK_REFUSED = 'This app is protected only by the YouEye sign-in, so it cannot join the home '
  + 'network: its own address there would skip the sign-in.';
const HOME_NETWORK_WIRELESS = 'The box is on Wi-Fi: apps can join the home network only over a network cable.';
const HOME_NETWORK_NONE = 'The box has no wired network connection, so apps cannot join the home network.';
const HOME_NETWORK_UNKNOWN = 'The box could not tell which network it is on; try again in a moment.';

/**
 * Why an app can't join the home network, as a code the screens turn into the owner's language. The message is
 * the Control Panel's own English for the CLI and the log; Spine's `detail` is never shown to the owner.
 */
export type HomeNetworkErrorCode = 'home-network-wireless' | 'home-network-none' | 'home-network-unknown' | 'home-network-refused';
export class HomeNetworkUnavailableError extends Error {
  constructor(readonly code: HomeNetworkErrorCode, message: string) {
    super(message);
    this.name = 'HomeNetworkUnavailableError';
  }
}

/**
 * The refusal for a box whose network an app can't join (`parent.kind` is not `wired`): on Wi-Fi, no cable, or Spine
 * could not tell (a passing failure, never shown as "no cable").
 */
export function homeNetworkUnavailable(parent: Pick<LanParent, 'kind'>): HomeNetworkUnavailableError {
  if (parent.kind === 'wireless') return new HomeNetworkUnavailableError('home-network-wireless', HOME_NETWORK_WIRELESS);
  if (parent.kind === 'none') return new HomeNetworkUnavailableError('home-network-none', HOME_NETWORK_NONE);
  return new HomeNetworkUnavailableError('home-network-unknown', HOME_NETWORK_UNKNOWN);
}

/** The refusal for an app the YouEye gate alone protects. */
export function homeNetworkRefused(): HomeNetworkUnavailableError {
  return new HomeNetworkUnavailableError('home-network-refused', HOME_NETWORK_REFUSED);
}

/** The home network code anywhere in an error's cause chain. */
export function homeNetworkErrorCode(error: unknown): HomeNetworkErrorCode | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 8; current = current.cause, depth += 1) {
    if (current instanceof HomeNetworkUnavailableError) return current.code;
  }
  return undefined;
}

/**
 * Whether the install puts the app on the home network: on by default for an app that asks for it, the
 * administrator's switch otherwise; never for an app the gate alone protects.
 */
export function installJoinsHomeNetwork(
  manifest: HomeNetworkManifest,
  config: { joinHomeNetwork?: boolean; sourceId?: string },
): boolean {
  if (!manifest.lan || homeNetworkRefusal(manifest, config.sourceId)) return false;
  return config.joinHomeNetwork ?? true;
}

/** True when the app's record says it is on the home network (with the MAC its `lan0` keeps). */
export function recordJoinsHomeNetwork(meta: Pick<InstallMetadata, 'lan'> | null | undefined): meta is { lan: { enabled: true; hwaddr: string } } {
  return meta?.lan?.enabled === true && isLanHwaddr(meta.lan.hwaddr);
}

export interface LanParent {
  /** `unknown`: Spine could not be read, or gave no usable answer; try again. */
  kind: 'wired' | 'wireless' | 'none' | 'unknown';
  interface?: string;
  address?: string;
  gateway?: string;
  detail?: string;
  /** The wired network cards without a link; absent when there is none (or an older Spine, which doesn't say). */
  withoutLink?: string[];
}

const IFNAME = /^[A-Za-z0-9_.:-]{1,15}$/;
const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

/**
 * The box's wired interface apps join, from Spine; `wireless` or `none` with Spine's reason when there is none;
 * `unknown` when Spine could not be read or gave no usable answer.
 */
export async function readLanParent(read?: () => Promise<unknown>): Promise<LanParent> {
  let raw: unknown;
  try {
    raw = read ? await read() : await (await import('@/lib/spine/client')).spineClient.getLanParent();
  } catch {
    return { kind: 'unknown', detail: HOME_NETWORK_UNKNOWN };
  }
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const kind = value.kind === 'wired' || value.kind === 'wireless' || value.kind === 'none' ? value.kind : 'unknown';
  if (kind === 'unknown') return { kind, detail: HOME_NETWORK_UNKNOWN };
  const detail = typeof value.detail === 'string' && value.detail.length <= 300 ? value.detail : undefined;
  if (kind !== 'wired') return { kind, detail: detail ?? (kind === 'wireless' ? HOME_NETWORK_WIRELESS : HOME_NETWORK_NONE) };
  const iface = typeof value.interface === 'string' && IFNAME.test(value.interface) ? value.interface : undefined;
  if (!iface) return { kind: 'unknown', detail: HOME_NETWORK_UNKNOWN };
  return {
    kind,
    interface: iface,
    address: typeof value.address === 'string' && IPV4.test(value.address) ? value.address : undefined,
    gateway: typeof value.gateway === 'string' && IPV4.test(value.gateway) ? value.gateway : undefined,
    ...(Array.isArray(value.without_link) && value.without_link.length > 0
      ? { withoutLink: value.without_link.filter((name): name is string => typeof name === 'string' && IFNAME.test(name)) } : {}),
  };
}

type IncusEnvelope<T> = { type?: string; status_code?: number; error_code?: number; error?: string; operation?: string; metadata?: T };
export type IncusCall = <T>(method: string, path: string, body?: unknown) => Promise<IncusEnvelope<T>>;

async function defaultIncus(): Promise<IncusCall> {
  const { incusRequest } = await import('@/lib/incus/server');
  return (method, path, body) => incusRequest(method, path, body) as never;
}

/**
 * Make sure `yelan` exists on the wired interface `parent` names: created the first time; its parent corrected when
 * the box's wired interface changed (a new adapter). Throws, with a message for the owner, when the box is not wired
 * or Incus refuses.
 */
export async function ensureHomeNetwork(parent: LanParent, incus?: IncusCall): Promise<void> {
  if (parent.kind !== 'wired' || !parent.interface) throw homeNetworkUnavailable(parent);
  const call = incus ?? await defaultIncus();
  const path = `/1.0/networks/${LAN_NETWORK}`;
  const current = await call<{ type?: string; config?: Record<string, string> }>('GET', path);
  const missing = current.type === 'error' && (current.status_code === 404 || current.error_code === 404);
  if (missing) {
    const created = await call('POST', '/1.0/networks', {
      name: LAN_NETWORK,
      type: 'macvlan',
      description: 'YouEye: apps on the home network',
      config: { parent: parent.interface, 'user.youeye.kind': LAN_NETWORK_KIND },
    });
    if (created.type === 'error') throw new Error(`The home network could not be set up: ${created.error || 'Incus refused'}`);
  } else {
    if (current.type === 'error' || !current.metadata) {
      throw new Error(`The home network could not be read: ${current.error || 'Incus refused'}`);
    }
    if (current.metadata.type !== 'macvlan' || current.metadata.config?.['user.youeye.kind'] !== LAN_NETWORK_KIND) {
      throw new Error(`An Incus network named ${LAN_NETWORK} exists that YouEye did not create; apps cannot join the home network.`);
    }
    if (current.metadata.config?.parent !== parent.interface) {
      const patched = await call('PATCH', path, { config: { parent: parent.interface } });
      if (patched.type === 'error') {
        throw new Error(`The home network could not move to ${parent.interface}: ${patched.error || 'Incus refused'}`);
      }
    }
  }
  const readBack = await call<{ type?: string; config?: Record<string, string> }>('GET', path);
  if (readBack.type === 'error' || readBack.metadata?.config?.parent !== parent.interface) {
    throw new Error('The home network did not read back on the wired interface');
  }
}

/** The app's own container in its record (the one `lan0` goes on). */
export function isPrimaryContainer(
  meta: Pick<InstallMetadata, 'containers'>, container: Pick<InstallMetadata['containers'][number], 'containerName' | 'primary'>,
): boolean {
  return container.primary === true || (meta.containers.length === 1 && meta.containers[0].containerName === container.containerName);
}

export interface HomeNetworkRepairDeps {
  incus: IncusCall;
  lanParent(): Promise<LanParent>;
  log(message: string): void;
  /** Ask the app reconciler to start the app: its container on `yelan` could not start while the parent was gone. */
  startApp(appId: string): void;
  /** Ask it to restart the app: a running container keeps its `lan0` on the old interface. */
  restartApp(appId: string): void;
}

export type HomeNetworkRepairOutcome = 'none' | 'ok' | 'moved' | 'unavailable';

/**
 * `yelan` keeps the interface it was made on (`parent`). It moves to the box's wired interface (Spine) when
 * - that interface is gone from the box (a new network card, the disk moved to another machine: `enp1s0` is now
 *   `enp2s0`), where Incus can start no app on the home network; or
 * - the box uses another wired interface and that one has no link in two checks in a row (the network cable is in
 *   another port now). An interface that still has a link stays, and so does one that lost it for a moment.
 * It says so, asks for a start of every app whose container on `yelan` is not running (Incus's own start at boot
 * failed) and for a restart of the running ones. Run before each default-route sweep: at Control Panel start (after a
 * reboot), and every minute after. Changes nothing on a box where no app ever joined (no `yelan`); a box with no wired
 * interface is said once and checked again.
 */
export function createHomeNetworkRepair(deps: HomeNetworkRepairDeps) {
  let unavailableSaid: string | undefined;
  /** The interface the last check found without a link while the box used another one. */
  let unlinked: string | undefined;

  async function check(): Promise<HomeNetworkRepairOutcome> {
    const path = `/1.0/networks/${LAN_NETWORK}`;
    const current = await deps.incus<{ type?: string; config?: Record<string, string> }>('GET', path);
    if (current.type === 'error') {
      if (current.status_code === 404 || current.error_code === 404) return 'none';
      throw new Error(`the home network could not be read: ${current.error || 'Incus refused'}`);
    }
    if (current.metadata?.type !== 'macvlan' || current.metadata.config?.['user.youeye.kind'] !== LAN_NETWORK_KIND) return 'none';
    const was = current.metadata.config?.parent ?? '';
    let present = false;
    if (IFNAME.test(was)) {
      // Incus lists the host's own interfaces as unmanaged networks: a 404 is an interface the box no longer has.
      const host = await deps.incus('GET', `/1.0/networks/${encodeURIComponent(was)}`);
      if (host.type !== 'error') present = true;
      else if (host.status_code !== 404 && host.error_code !== 404) {
        throw new Error(`the interface ${was} could not be read: ${host.error || 'Incus refused'}`);
      }
    }
    const parent = await deps.lanParent();
    const elsewhere = parent.kind === 'wired' && Boolean(parent.interface) && parent.interface !== was;
    if (present) {
      unavailableSaid = undefined;
      const before = unlinked;
      unlinked = elsewhere && parent.withoutLink?.includes(was) ? was : undefined;
      if (!unlinked || before !== was) return 'ok';
    } else if (!elsewhere) {
      const said = `${was}\0${parent.kind}`;
      if (unavailableSaid !== said) {
        unavailableSaid = said;
        deps.log(`the home network's interface ${was || '(none)'} is gone and the box has no other wired interface; `
          + `apps on the home network cannot start until it has one (${parent.detail ?? parent.kind})`);
      }
      return 'unavailable';
    }
    await ensureHomeNetwork(parent, deps.incus);
    unavailableSaid = undefined;
    unlinked = undefined;
    deps.log(`the home network moved from ${was || '(none)'}, which ${present ? 'has no cable' : 'is gone'}, `
      + `to the box's wired interface ${parent.interface}`);
    const list = await deps.incus<Array<{
      name: string; status?: string; config?: Record<string, string>; expanded_devices?: Record<string, Record<string, string>>;
    }>>('GET', '/1.0/instances?recursion=1');
    const apps = new Map<string, boolean>();
    for (const instance of list.type === 'error' || !Array.isArray(list.metadata) ? [] : list.metadata) {
      const appId = instance.config?.['user.youeye.app_id'];
      if (!appId || !isLanNic(LAN_DEVICE, instance.expanded_devices?.[LAN_DEVICE])) continue;
      apps.set(appId, instance.status === 'Running');
    }
    for (const [appId, running] of apps) {
      deps.log(`${appId}: asked to ${running ? 'restart' : 'start again'} on the home network`);
      if (running) deps.restartApp(appId);
      else deps.startApp(appId);
    }
    return 'moved';
  }

  return { check };
}
