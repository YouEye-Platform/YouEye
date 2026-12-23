import { previewDevices } from './preview-cache';
import { incusRequest } from '@/lib/incus/server';
import { waitForIncusOperation } from '@/lib/incus/operations';
import { getSystemStaticIP, writeSystemDnsmasq } from '@/lib/incus/static-ips';
import { nicIpv6Gate, withNicIpv6 } from '@/lib/incus/nic-ipv6';
import { AUTORESTART_KEY } from '@/lib/incus/platform-autorestart';
import {
  DASHBOARD_PORT, DRIVE_ACL, DRIVE_COMMAND, DRIVE_CONTAINER, DRIVE_CONTROL_PORT, DRIVE_DAV_PORT, DRIVE_DOOR_PORT, DRIVE_MEMORY,
  DRIVE_MOUNT_ROOT, DRIVE_SMB_PORT, DRIVE_STATE_DIR, DRIVE_STATE_MOUNT, DRIVE_WEB_PORT, DRIVE_WOPI_SERVICE_PORT,
} from './constants';
import { createHash } from 'crypto';
import { DRIVE_WOPI_PORT } from '@/lib/market/app-format/reserved-ports';
import { IDENTITY_CONTAINER, IDENTITY_PORT } from '@/lib/identity/location';

type Device = Record<string, string>;
type Devices = Record<string, Device>;
interface Instance {
  name: string;
  status?: string;
  config?: Record<string, string>;
  devices?: Devices;
  [key: string]: unknown;
}

/** The image youeye-drive runs: the Control Panel's own (Drive is youeye-api's `drive` mode, Samba is in it too). */
export async function controlImageFingerprint(): Promise<string> {
  const control = await incusRequest<Instance>('GET', '/1.0/instances/youeye-control');
  const fingerprint = control.type === 'error' ? undefined : control.metadata?.config?.['volatile.base_image'];
  if (!fingerprint || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("The Control Panel's image could not be read");
  return fingerprint;
}

export async function readDriveInstance(): Promise<Instance | null> {
  const response = await incusRequest<Instance>('GET', `/1.0/instances/${DRIVE_CONTAINER}`);
  if (response.type === 'error' && (response.error_code === 404 || response.status_code === 404)) return null;
  if (response.type === 'error' || !response.metadata) throw new Error(`${DRIVE_CONTAINER} could not be read`);
  return response.metadata;
}

/** An app whose own files Drive reads: its main container's address on its network, and its web port. */
export interface DriveAppTarget { app: string; address: string; port: number }

/**
 * An office app Drive serves over WOPI: the gateway of its network, where Drive's doorway listens, and the app's own
 * addresses (its lease), the only ones let in through it.
 */
export interface DriveWopiDoor { app: string; gateway: string; clients: string }

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** One app network's addresses, never a wider range. */
function isAppNetwork(cidr: string): boolean {
  const [address, bits, more] = cidr.split('/');
  return more === undefined && IPV4.test(address) && /^(1[6-9]|2\d|3[0-2])$/.test(bits ?? '');
}

const WOPI_DEVICE_PREFIX = 'ye-drive-wopi-';

/** The doorway's device name. A device name has at most 64 characters: a long app id is cut, with a hash of it whole. */
export function wopiDoorDevice(app: string): string {
  const id = app.length <= 48 ? app : `${app.slice(0, 35)}-${createHash('sha256').update(app).digest('hex').slice(0, 12)}`;
  return `${WOPI_DEVICE_PREFIX}${id}`;
}

export function isWopiDoorDevice(name: string): boolean {
  return name.startsWith(WOPI_DEVICE_PREFIX);
}

/**
 * The doorways of the office apps: on each app network's gateway, a kernel forward to Drive's WOPI port, as the apps'
 * doorways to the other system services are. Drive's own network rules decide who comes through.
 */
export function wopiDoorDevices(doors: readonly DriveWopiDoor[], address: string): Devices {
  const devices: Devices = {};
  for (const door of doors) {
    if (!IPV4.test(door.gateway) || !isAppNetwork(door.clients)) continue;
    devices[wopiDoorDevice(door.app)] = {
      type: 'proxy', bind: 'host', nat: 'true',
      listen: `tcp:${door.gateway}:${DRIVE_WOPI_PORT}`, connect: `tcp:${address}:${DRIVE_WOPI_SERVICE_PORT}`,
    };
  }
  return devices;
}

/**
 * The network rules of Drive's NIC: WebDAV and the pages from Caddy, Drive's API from the Control Panel; out only to
 * YouEye ID's port (the pages exchange a sign-in's code there and read who signed in), the dashboard's (the pages'
 * header: a person's theme, name and unread count, with Drive's own key), the Control Panel's door (the person's app
 * keys) and, for each app whose own files Drive shows and each office app, that app's main container at its web port.
 * An office app comes in to Drive's WOPI port, from its own network only. Nothing else in or out.
 */
export function driveAclRules(caddy: string, control: string, identity: string, dashboard: string, apps: DriveAppTarget[] = [],
  doors: DriveWopiDoor[] = []) {
  const targets = [...new Map(apps.filter(app => IPV4.test(app.address) && Number.isInteger(app.port) && app.port > 0 && app.port < 65536)
    .map(app => [`${app.address}:${app.port}`, app] as const)).values()].sort((a, b) => a.app.localeCompare(b.app) || a.port - b.port);
  const offices = doors.filter(door => isAppNetwork(door.clients)).sort((a, b) => a.app.localeCompare(b.app));
  return {
    description: 'youeye-drive: WebDAV and its pages in from Caddy, its API in from the Control Panel, WOPI in from the office apps, out only to YouEye ID, the dashboard, the Control Panel\'s door, the apps whose files it shows and the office apps',
    ingress: [
      { action: 'allow', state: 'enabled', protocol: 'tcp', source: `${caddy}/32`, destination_port: String(DRIVE_DAV_PORT), description: 'WebDAV through Caddy' },
      { action: 'allow', state: 'enabled', protocol: 'tcp', source: `${caddy}/32`, destination_port: String(DRIVE_WEB_PORT), description: 'Drive pages through Caddy' },
      { action: 'allow', state: 'enabled', protocol: 'tcp', source: `${control}/32`, destination_port: String(DRIVE_CONTROL_PORT), description: 'the Control Panel' },
      ...offices.map(door => ({ action: 'allow', state: 'enabled', protocol: 'tcp', source: door.clients,
        destination_port: String(DRIVE_WOPI_SERVICE_PORT), description: `${door.app}: the files opened in it` })),
    ] as Device[],
    egress: [
      { action: 'allow', state: 'enabled', protocol: 'tcp', destination: `${identity}/32`, destination_port: String(IDENTITY_PORT), description: 'YouEye ID sign-in' },
      { action: 'allow', state: 'enabled', protocol: 'tcp', destination: `${dashboard}/32`, destination_port: String(DASHBOARD_PORT), description: 'the dashboard (the header)' },
      { action: 'allow', state: 'enabled', protocol: 'tcp', destination: `${control}/32`, destination_port: String(DRIVE_DOOR_PORT), description: 'the Control Panel\'s door' },
      ...targets.map(target => ({ action: 'allow', state: 'enabled', protocol: 'tcp', destination: `${target.address}/32`,
        destination_port: String(target.port), description: `${target.app}: its own web port` })),
    ] as Device[],
    config: {},
  };
}

function ruleKey(rules: unknown): string {
  return JSON.stringify((Array.isArray(rules) ? rules : []).map((rule: Device) =>
    [rule.action, rule.state, rule.protocol, rule.source ?? '', rule.destination ?? '', rule.destination_port ?? '', rule.description ?? ''].join('|')));
}

/** The apps Drive's network rules let it reach now, as they were written. */
export async function allowedAppTargets(): Promise<DriveAppTarget[]> {
  const have = await incusRequest<{ egress?: Device[] }>('GET', `/1.0/network-acls/${DRIVE_ACL}`);
  return have.type === 'error' ? [] : appTargetsIn(have.metadata?.egress);
}

/** The apps in Drive's outgoing rules (driveAclRules). */
export function appTargetsIn(egress: readonly Device[] | undefined): DriveAppTarget[] {
  return (egress ?? []).flatMap(rule => {
    const app = /^([a-z0-9][a-z0-9-]*): its own web port$/.exec(rule.description ?? '')?.[1];
    const address = /^([0-9.]+)\/32$/.exec(rule.destination ?? '')?.[1];
    const port = Number(rule.destination_port);
    return app && address && IPV4.test(address) && Number.isInteger(port) && port > 0 && port < 65536 ? [{ app, address, port }] : [];
  });
}

/** The apps the last rules written let Drive reach (the keeper passes them at each pass; a new container keeps them). */
let lastAppTargets: DriveAppTarget[] = [];
/** The office apps with a doorway to Drive, kept in the same way. */
let lastWopiDoors: DriveWopiDoor[] = [];

export async function ensureDriveAcl(apps: DriveAppTarget[] = lastAppTargets, doors: DriveWopiDoor[] = lastWopiDoors): Promise<void> {
  // Kept before anything can fail: a later call in the same pass must write today's apps, not the ones before.
  lastAppTargets = apps;
  lastWopiDoors = doors;
  const [caddy, control, identity, dashboard] = await Promise.all([getSystemStaticIP('youeye-caddy'),
    getSystemStaticIP('youeye-control'), getSystemStaticIP(IDENTITY_CONTAINER), getSystemStaticIP('youeye-ui')]);
  if (!caddy || !control || !identity || !dashboard) throw new Error('The system addresses could not be read');
  const want = driveAclRules(caddy, control, identity, dashboard, apps, doors);
  const have = await incusRequest<{ description?: string; ingress?: unknown; egress?: unknown }>('GET', `/1.0/network-acls/${DRIVE_ACL}`);
  if (have.type !== 'error' && have.metadata && have.metadata.description === want.description
    && ruleKey(have.metadata.ingress) === ruleKey(want.ingress) && ruleKey(have.metadata.egress) === ruleKey(want.egress)) return;
  const written = have.type === 'error'
    ? await incusRequest('POST', '/1.0/network-acls', { name: DRIVE_ACL, ...want })
    : await incusRequest('PUT', `/1.0/network-acls/${DRIVE_ACL}`, want);
  if (written.type === 'error') throw new Error(`Drive's network rules could not be written: ${written.error || 'Incus refused'}`);
}

/**
 * The devices youeye-drive always has: its NIC (static address, its rules), SMB on the box's port 445, its folder, a
 * doorway for each office app (from the last network rules written), and /dev/fuse, for the apps folder Drive mounts for
 * SMB (not required: a host without it starts Drive with no apps share). Adding it to a running container needs no
 * restart: Drive mounts the folder once the device is there. The thumbnails' cache too, unless it can't be had: that is
 * told to `problem` and Drive runs without it.
 */
export async function driveBaseDevices(current?: Devices, problem?: (text: string) => void): Promise<Devices> {
  const ip = await getSystemStaticIP(DRIVE_CONTAINER);
  if (!ip) throw new Error(`${DRIVE_CONTAINER} has no system address`);
  const eth0 = withNicIpv6({
    type: 'nic', network: 'incusbr0', name: 'eth0', 'ipv4.address': ip,
    'security.acls': DRIVE_ACL,
    'security.acls.default.ingress.action': 'reject',
    'security.acls.default.egress.action': 'reject',
  }, current?.eth0, await nicIpv6Gate(), true);
  return {
    eth0,
    smb: { type: 'proxy', listen: `tcp:0.0.0.0:${DRIVE_SMB_PORT}`, connect: `tcp:127.0.0.1:${DRIVE_SMB_PORT}` },
    ...(await previewDevices(problem)),
    state: { type: 'disk', source: DRIVE_STATE_DIR, path: DRIVE_STATE_MOUNT, shift: 'true' },
    fuse: { type: 'unix-char', source: '/dev/fuse', path: '/dev/fuse', required: 'false' },
    ...wopiDoorDevices(lastWopiDoors, ip),
  };
}

/** A Home or shared folder mount: `home-<person>` or `shared-<group>` at /drive/home/<person> or /drive/shared/<group>. */
export function volumeDevice(kind: 'home' | 'shared', id: string, pool: string, volume: string): Device {
  return { type: 'disk', pool, source: volume, path: `${DRIVE_MOUNT_ROOT}/${kind}/${id}` };
}

/** A device the keeper's folders own: a Home, a shared folder, or Spine's folder of older versions (`versions`). */
export function isFolderDevice(name: string): boolean {
  return name.startsWith('timemachine-') || name.startsWith('home-') || name.startsWith('shared-') || name === 'versions';
}

function sameDevice(a: Device | undefined, b: Device): boolean {
  return !!a && Object.keys(a).length === Object.keys(b).length && Object.entries(b).every(([key, value]) => a[key] === value);
}

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/**
 * Make youeye-drive from `fingerprint` with these folder devices, stopped. `hwaddr` keeps the replaced container's
 * MAC: its address stays the same, and with a new MAC the bridge's neighbours (Caddy, the Control Panel) would go on
 * sending to the old one until their entry for it times out (WebDAV answering 502 for half a minute).
 */
export async function createDrive(fingerprint: string, folders: Devices, hwaddr?: string): Promise<void> {
  await ensureDriveAcl();
  const created = await incusRequest('POST', '/1.0/instances', {
    name: DRIVE_CONTAINER,
    source: { type: 'image', fingerprint },
    config: {
      'boot.autostart': 'true',
      [AUTORESTART_KEY]: 'true',
      'security.privileged': 'false',
      'security.nesting': 'false',
      'oci.entrypoint': DRIVE_COMMAND,
      'limits.memory': DRIVE_MEMORY,
      'limits.cpu.priority': '5',
      ...(hwaddr && MAC.test(hwaddr) ? { 'volatile.eth0.hwaddr': hwaddr } : {}),
    },
    devices: { ...(await driveBaseDevices()), ...folders },
    profiles: ['default'],
  }, { timeout: 660_000 });
  if (created.type === 'error') throw new Error(`${DRIVE_CONTAINER} could not be made: ${created.error || 'Incus refused'}`);
  await waitForIncusOperation(created, 600, `Making ${DRIVE_CONTAINER}`);
  // Its name resolves on the system bridge (<name>.youeye), as every system container's.
  await writeSystemDnsmasq().catch(error => console.warn(`[drive] the system names could not be written: ${(error as Error).message}`));
}

/**
 * Start youeye-drive through the shared start helper (it repairs the container's default route after the start). The
 * first start of a container just made can be slow on a slow disk: 120 s. A stopped Drive's start in a pass runs
 * under Drive's lock, so a change waits for it that long at most.
 */
export async function startDrive(): Promise<void> {
  const { startContainer } = await import('@/lib/incus/snapshot');
  await startContainer(DRIVE_CONTAINER, { reason: 'drive', waitSec: 120 });
}

/** Stop (cleanly, then forced) and delete youeye-drive. Its Homes and shared folders stay: they are volumes. */
export async function deleteDrive(): Promise<void> {
  const current = await readDriveInstance();
  if (!current) return;
  if (current.status === 'Running') {
    // A clean stop (Drive ends its connections), forced after 30 s, through the shared stop helper.
    const { stopContainerOrForce } = await import('@/lib/incus/snapshot');
    await stopContainerOrForce(DRIVE_CONTAINER, { timeoutSec: 30 });
  }
  const deleted = await incusRequest('DELETE', `/1.0/instances/${DRIVE_CONTAINER}`);
  if (deleted.type === 'error') throw new Error(`${DRIVE_CONTAINER} could not be deleted: ${deleted.error || 'Incus refused'}`);
  await waitForIncusOperation(deleted, 120, `Deleting ${DRIVE_CONTAINER}`);
}

/**
 * youeye-drive's devices as they should be: `base` plus `folders`. A folder or a doorway that is in neither goes (its
 * app was removed or turned off); a device that is none of these is left.
 */
export function wantedDriveDevices(current: Devices, base: Devices, folders: Devices): Devices {
  const others = Object.entries(current).filter(([name]) => !isFolderDevice(name) && !isWopiDoorDevice(name) && !(name in base));
  return { ...Object.fromEntries(others), ...base, ...folders };
}

/** Bring youeye-drive's devices to `base` plus `folders`. Returns whether anything changed. */
export async function setDriveDevices(base: Devices, folders: Devices): Promise<boolean> {
  const current = await readDriveInstance();
  if (!current) throw new Error(`${DRIVE_CONTAINER} is not there`);
  const before = current.devices ?? {};
  const devices = wantedDriveDevices(before, base, folders);
  const changed = Object.keys(before).length !== Object.keys(devices).length
    || Object.entries(devices).some(([name, device]) => !sameDevice(before[name], device));
  if (!changed) return false;
  const body: Record<string, unknown> = { ...current, devices };
  for (const key of ['expanded_devices', 'expanded_config', 'status', 'status_code', 'state']) delete body[key];
  const put = await incusRequest('PUT', `/1.0/instances/${DRIVE_CONTAINER}`, body);
  if (put.type === 'error') throw new Error(`The folders of ${DRIVE_CONTAINER} could not be set: ${put.error || 'Incus refused'}`);
  await waitForIncusOperation(put, 120, `The folders of ${DRIVE_CONTAINER}`);
  const after = await readDriveInstance();
  if (!after || Object.entries(devices).some(([name, device]) => !sameDevice(after.devices?.[name], device))) {
    throw new Error(`The folders of ${DRIVE_CONTAINER} did not read back as set`);
  }
  return true;
}
