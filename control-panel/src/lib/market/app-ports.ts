/**
 * App ports on the box's own address: ports an app serves that are not its web page (voice, MQTT, game servers).
 *
 * Each open port is an Incus NAT proxy device on the app's container, `port-<name>-tcp` / `port-<name>-udp`:
 * `listen` on the box's LAN address (never 0.0.0.0: on the Incus the box runs, a wildcard listen DNATs every
 * outgoing connection to that port number as well, from the box and from every app), `connect` to the address the
 * container's eth0 holds, pinned (`ipv4.address`) so Incus never picks another of its NICs. NAT keeps the client's own
 * address, and the System update's ingress gate (an input hook) never sees the traffic.
 *
 * The ports are not behind the YouEye gate: the app's own login protects them (the owner opens them knowingly). The
 * registry is every installed app's open ports (install.json `ports`) plus the ports installs in progress have
 * reserved, read and changed under one lock (`withPortRegistry`), so two apps never take one port.
 */

import { isRecordableHostPort, isReservedHostPort, reservedHostPortReason, reservedOnInstalledBox } from './app-format/reserved-ports';
import { PortName } from './app-format/schema';
import type { AppManifest, AppPortRecord, ContainerSpec, InstallConfig, InstallMetadata, PortSpec, RemoteAccessSpec } from './types';
import { remoteAccessConnected } from './remote-access-state';

const sentence = (reason: string) => reason.charAt(0).toUpperCase() + reason.slice(1);

type Devices = Record<string, Record<string, string>>;
type Protocol = 'tcp' | 'udp';
type IncusEnvelope<T> = { type?: string; status_code?: number; error_code?: number; error?: string; operation?: string; metadata?: T };

export const PORT_DEVICE = /^port-([a-z][a-z0-9-]{0,23})-(tcp|udp)$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** True for a port device YouEye made: its name and its shape (a host-bound NAT proxy). */
export function isPortDevice(name: string, device: Record<string, string> | undefined): boolean {
  return PORT_DEVICE.test(name) && device?.type === 'proxy' && device.nat === 'true' && device.bind === 'host';
}

export function protocolsOf(protocol: AppPortRecord['protocol']): Protocol[] {
  return protocol === 'both' ? ['tcp', 'udp'] : [protocol];
}

// ─── Errors ───────────────────────────────────────────────

/** A port another app holds. `code: 'port-taken'`; the screens and the CLI offer another number. */
export class PortTakenError extends Error {
  readonly code = 'port-taken';
  constructor(
    readonly port: number,
    readonly holder: { appId: string; name: string },
    /** The port of this app that wanted it. */
    readonly portName: string,
  ) {
    super(`Port ${port} is used by ${holder.name}. Choose another port for ${portName} `
      + `(youeye app install … --port ${portName}=<number>), or leave it closed (--port ${portName}=closed).`);
    this.name = 'PortTakenError';
  }
}

/** A choice the owner made that cannot be (a reserved number, an unknown port, a container the app does not have). */
export class PortChoiceError extends Error {
  readonly code: 'port-reserved' | 'port-invalid';
  constructor(message: string, code: 'port-reserved' | 'port-invalid' = 'port-invalid') {
    super(message);
    this.name = 'PortChoiceError';
    this.code = code;
  }
}

// ─── Registry ─────────────────────────────────────────────

export interface HeldPort {
  host: number;
  protocol: Protocol;
  appId: string;
  portName: string;
}

interface RegistryState {
  tail: Promise<void>;
  /** Ports installs and restores in progress hold until their record is written (or they fail). */
  reservations: Map<string, HeldPort[]>;
}

/** On globalThis: Next.js bundles routes and instrumentation apart, and the registry must be one. */
function registry(): RegistryState {
  const key = Symbol.for('youeye.market.app-ports.registry');
  const holder = globalThis as unknown as Record<symbol, RegistryState | undefined>;
  holder[key] ??= { tail: Promise.resolve(), reservations: new Map() };
  return holder[key]!;
}

/** Run `work` alone: every decision about which app holds which port, and the write that makes it so. */
export async function withPortRegistry<T>(work: () => Promise<T>): Promise<T> {
  const state = registry();
  const previous = state.tail;
  let release!: () => void;
  state.tail = new Promise<void>((resolve) => { release = resolve; });
  await previous.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
  }
}

export interface RegistryDeps {
  /** Every installed app's record. */
  installedApps(): Promise<InstallMetadata[]>;
  /** An app's name for people ("Mosquitto"); the id when it has none. */
  appName(appId: string): Promise<string>;
}

/**
 * `strict`: a decision about who may take a port (install, the Ports section) is refused while an app's install record
 * is damaged, since that app may hold ports nobody can read. Lists for people (Settings → Network) show the rest.
 */
async function serverRegistryDeps(options: { strict?: boolean } = { strict: true }): Promise<RegistryDeps> {
  const { scanInstalledApps } = await import('./metadata');
  return {
    installedApps: async () => {
      const { apps, damaged } = await scanInstalledApps();
      if (options.strict && damaged.length) {
        throw new PortSettingsError(409, `The install record of ${damaged.join(', ')} is damaged: the ports it holds cannot be `
          + 'read, so no port is given out until it is fixed (see Health)', 'port-records-damaged');
      }
      return apps;
    },
    appName: async (appId) => {
      try {
        const { readInstalledAppManifest } = await import('./frozen-manifest');
        return (await readInstalledAppManifest(appId)).metadata.name || appId;
      } catch {
        return appId;
      }
    },
  };
}

/** Every port held now, but `exceptApp`'s own: installed apps' open ports and the reservations of installs. */
export async function heldPorts(exceptApp: string | undefined, deps: Pick<RegistryDeps, 'installedApps'>): Promise<HeldPort[]> {
  const held: HeldPort[] = [];
  for (const meta of await deps.installedApps()) {
    if (meta.appId === exceptApp) continue;
    for (const record of parsePortRecords(meta.ports)) {
      for (const protocol of protocolsOf(record.protocol)) held.push({ host: record.host, protocol, appId: meta.appId, portName: record.name });
    }
  }
  for (const [appId, ports] of registry().reservations) if (appId !== exceptApp) held.push(...ports);
  return held;
}

function holderOf(held: HeldPort[], host: number, protocol: AppPortRecord['protocol']): HeldPort | undefined {
  const wanted = protocolsOf(protocol);
  return held.find((item) => item.host === host && wanted.includes(item.protocol));
}

function reserve(appId: string, records: AppPortRecord[]): () => void {
  const held = records.flatMap((record) => protocolsOf(record.protocol).map((protocol) => ({ host: record.host, protocol, appId, portName: record.name })));
  const state = registry();
  state.reservations.set(appId, held);
  return () => {
    if (state.reservations.get(appId) === held) state.reservations.delete(appId);
  };
}

/**
 * Run an install or a restore of `appId`: whatever ports it reserves (planAppPorts) are given up when it ends, written
 * to its record or not.
 */
export async function withPortReservation<T>(appId: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } finally {
    registry().reservations.delete(appId);
  }
}

// ─── Records ──────────────────────────────────────────────

function validPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

/** install.json `ports`, checked: only what is safe to put into an Incus device. Anything else is dropped. */
export function parsePortRecords(raw: unknown): AppPortRecord[] {
  if (!Array.isArray(raw)) return [];
  const result: AppPortRecord[] = [];
  const names = new Set<string>();
  for (const item of raw.slice(0, 64)) {
    if (!item || typeof item !== 'object') continue;
    const value = item as Record<string, unknown>;
    if (typeof value.name !== 'string' || !PortName.safeParse(value.name).success || names.has(value.name)) continue;
    if (typeof value.container !== 'string' || !/^[a-z0-9-]{1,30}$/.test(value.container)) continue;
    if (value.protocol !== 'tcp' && value.protocol !== 'udp' && value.protocol !== 'both') continue;
    if (!validPort(value.containerPort) || !validPort(value.host) || !isRecordableHostPort(value.host)) continue;
    names.add(value.name);
    result.push({
      name: value.name, container: value.container, protocol: value.protocol, containerPort: value.containerPort,
      host: value.host, source: value.source === 'owner' ? 'owner' : 'manifest',
    });
  }
  return result;
}

/** The manifest's ports, with the container each belongs to. */
export function declaredPorts(manifest: Pick<AppManifest, 'containers'>): Array<PortSpec & { container: string }> {
  return manifest.containers.flatMap((container: ContainerSpec) => (container.ports ?? []).map((port) => ({ ...port, container: container.name })));
}

// ─── Install plan ─────────────────────────────────────────

export interface PortPlan {
  /** The ports the install opens (and its record keeps). */
  ports: AppPortRecord[];
  /** For the install's progress: a restored port another app took meanwhile. */
  warnings: string[];
  /** Gives up the reservation: after the record is written, or when the install fails. */
  release(): void;
}

/** The next port up from `from` that no app holds and that is not reserved; null when there is none. */
function nextFree(from: number, protocol: AppPortRecord['protocol'], held: HeldPort[]): number | null {
  for (let port = from + 1; port <= 65535; port++) {
    if (!isReservedHostPort(port) && !holderOf(held, port, protocol)) return port;
  }
  return null;
}

/**
 * The ports an install opens, decided before anything is created, and reserved until the install ends.
 *
 * A new install: every declared port on the manifest's number, or the owner's (`config.ports`: another number, or
 * `closed`). A port another app holds: a `flexible` one moves to the next free port up, a fixed one is refused
 * (`PortTakenError`, naming the holder) unless the owner gave another number. A reinstall from kept data
 * (`config.keptPorts`): a declared port the request chose nothing for opens on its kept number (or stays closed when it
 * was closed), and the ports the owner added open again; one of those another app took meanwhile is a warning and stays
 * closed. A choice in the request still wins, and a chosen number that is taken is refused as on a new install. A
 * restore (`config.restoredPorts`): the backup's ports come back as they were; one another app took meanwhile is a
 * warning and stays closed, as is one the box has kept for itself since.
 */
export async function planAppPorts(
  manifest: Pick<AppManifest, 'containers' | 'metadata'>,
  config: Pick<InstallConfig, 'ports' | 'restoredPorts' | 'keptPorts'>,
  deps?: RegistryDeps,
  options: { reserve?: boolean } = {},
): Promise<PortPlan> {
  const keep = (appId: string, ports: AppPortRecord[]) => options.reserve === false ? () => undefined : reserve(appId, ports);
  const appId = manifest.metadata.id;
  const declared = declaredPorts(manifest);
  // An app with no ports (every web app) decides nothing: it never waits for, or is refused by, the registry.
  // A reinstall from kept data: the ports its record kept (open ones only; a port closed then stays closed).
  const kept = config.keptPorts !== undefined ? parsePortRecords(config.keptPorts) : null;
  if (!declared.length && !parsePortRecords(config.restoredPorts).length && !kept?.length) {
    return { ports: [], warnings: [], release: () => undefined };
  }
  const call = deps ?? await serverRegistryDeps();
  return withPortRegistry(async () => {
    const held = await heldPorts(appId, call);
    const ports: AppPortRecord[] = [];
    const warnings: string[] = [];
    const take = (record: AppPortRecord) => {
      ports.push(record);
      for (const protocol of protocolsOf(record.protocol)) held.push({ host: record.host, protocol, appId, portName: record.name });
    };

    // A port from before the box kept it isn't opened anew.
    const keptForBox = (record: AppPortRecord) => `Port ${record.host} (${record.name}) of ${manifest.metadata.name} is kept for the box now: `
      + `it stays closed. Open it on another port in ${manifest.metadata.name}'s Ports section.`;

    if (config.restoredPorts !== undefined) {
      const containers = new Set(manifest.containers.map((container) => container.name));
      for (const record of parsePortRecords(config.restoredPorts)) {
        if (!containers.has(record.container)) continue;
        if (reservedOnInstalledBox(record.host)) { warnings.push(keptForBox(record)); continue; }
        const holder = holderOf(held, record.host, record.protocol);
        if (holder) {
          warnings.push(`Port ${record.host} (${record.name}) of ${manifest.metadata.name} is used by ${await call.appName(holder.appId)} now: `
            + `it stays closed. Open it on another port in ${manifest.metadata.name}'s Ports section.`);
          continue;
        }
        take(record);
      }
      return { ports, warnings, release: keep(appId, ports) };
    }

    // Kept ports another app took meanwhile stay closed, as on a restore: the install goes on and says so.
    const keepIfFree = async (record: AppPortRecord) => {
      if (reservedOnInstalledBox(record.host)) { warnings.push(keptForBox(record)); return; }
      const holder = holderOf(held, record.host, record.protocol);
      if (!holder) { take(record); return; }
      const name = holder.appId === appId ? manifest.metadata.name : await call.appName(holder.appId);
      warnings.push(`Port ${record.host} (${record.name}), open before ${manifest.metadata.name} was removed, is used by ${name} now: `
        + `it stays closed. Open it on another port in ${manifest.metadata.name}'s Ports section.`);
    };

    const choices = checkPortChoices(config.ports, declared);
    for (const port of declared) {
      const choice = choices[port.name];
      if (choice === 'closed') continue;
      if (choice === undefined && kept) {
        // No choice for it in the request: the kept record decides (its number, or closed when it was closed).
        const record = kept.find((item) => item.name === port.name && item.container === port.container);
        if (record) await keepIfFree({ name: port.name, container: port.container, protocol: port.protocol,
          containerPort: port.containerPort, host: record.host, source: 'manifest' });
        continue;
      }
      const chosen = typeof choice === 'number';
      let host = chosen ? choice : port.host;
      const holder = holderOf(held, host, port.protocol);
      if (holder?.appId === appId) throw new PortChoiceError('Two ports of the app cannot use the same port of the box');
      if (holder) {
        const moved = !chosen && port.flexible ? nextFree(host, port.protocol, held) : null;
        if (moved === null) throw new PortTakenError(host, { appId: holder.appId, name: await call.appName(holder.appId) }, port.name);
        host = moved;
      }
      take({ name: port.name, container: port.container, protocol: port.protocol, containerPort: port.containerPort, host, source: 'manifest' });
    }
    // The ports the owner added (Ports section) come back with the data.
    const containers = new Set(manifest.containers.map((container) => container.name));
    for (const record of kept ?? []) {
      if (record.source !== 'owner' || !containers.has(record.container) || ports.some((port) => port.name === record.name)) continue;
      await keepIfFree(record);
    }
    return { ports, warnings, release: keep(appId, ports) };
  });
}

/**
 * The open ports a keep-data removal left in the app's kept record ([] when it had none open), or undefined when there
 * is no kept record or it cannot be read: what a reinstall from kept data opens where the request chose nothing.
 */
export async function keptPortsOf(appId: string): Promise<AppPortRecord[] | undefined> {
  try {
    const { readRetainedInstallMetadata } = await import('./metadata');
    const retained = await readRetainedInstallMetadata(appId);
    return retained ? parsePortRecords(retained.ports) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An install request's port choices, checked against the box before anything is created: null when the install may
 * go on, else the refusal (409 for a number another app holds, naming it, or one kept for the box; 400 for a choice
 * that cannot be). The install decides again under the registry.
 */
export async function installPortRefusal(
  manifest: Pick<AppManifest, 'containers' | 'metadata'>,
  ports: unknown,
  deps?: RegistryDeps,
  options: { keptPorts?: unknown[] } = {},
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  if (ports !== undefined && (!ports || typeof ports !== 'object' || Array.isArray(ports)
    || Object.keys(ports).length > 32
    || Object.values(ports).some((value) => value !== 'closed' && typeof value !== 'number'))) {
    return { status: 400, body: { error: 'Invalid port choice', code: 'port-invalid' } };
  }
  try {
    await planAppPorts(manifest, { ports: ports as InstallConfig['ports'], keptPorts: options.keptPorts }, deps, { reserve: false });
    return null;
  } catch (error) {
    if (error instanceof PortTakenError) {
      return { status: 409, body: { error: error.message, code: error.code, port: error.port, portName: error.portName, holder: error.holder } };
    }
    if (error instanceof PortChoiceError) {
      return { status: error.code === 'port-reserved' ? 409 : 400, body: { error: error.message, code: error.code } };
    }
    if (error instanceof PortSettingsError) return { status: error.status, body: { error: error.message, code: error.code } };
    throw error;
  }
}

/** `config.ports`, checked: names the manifest declares, a number an app may use, or `closed`. */
export function checkPortChoices(raw: unknown, declared: Array<{ name: string }>): Record<string, number | 'closed'> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new PortChoiceError('Invalid port choice');
  const result: Record<string, number | 'closed'> = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 32) throw new PortChoiceError('Invalid port choice');
  for (const [name, value] of entries) {
    if (!declared.some((port) => port.name === name)) throw new PortChoiceError(`This app has no port "${name.slice(0, 24)}"`);
    if (value === 'closed') { result[name] = 'closed'; continue; }
    if (!validPort(value)) throw new PortChoiceError(`Port ${name}: a port is a whole number from 1024 to 65535`);
    const reason = reservedHostPortReason(value);
    if (reason) throw new PortChoiceError(`${sentence(reason)} (${name})`, 'port-reserved');
    result[name] = value;
  }
  const hosts = Object.values(result).filter((value): value is number => typeof value === 'number');
  if (new Set(hosts).size !== hosts.length) throw new PortChoiceError('Two ports of the app cannot use the same port of the box');
  return result;
}

// ─── Devices ──────────────────────────────────────────────

/** The box's LAN address the ports listen on (`HOST_IP`, kept by Spine's address check). */
export function boxAddress(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = (env.HOST_IP ?? '').trim();
  return IPV4.test(value) ? value : null;
}

/** The Incus devices of one container's open ports: one NAT proxy per port and protocol. */
export function portDevicesFor(container: string, records: AppPortRecord[], listen: string, connect: string): Devices {
  const devices: Devices = {};
  for (const record of records) {
    if (record.container !== container) continue;
    for (const protocol of protocolsOf(record.protocol)) {
      devices[`port-${record.name}-${protocol}`] = {
        type: 'proxy',
        nat: 'true',
        bind: 'host',
        listen: `${protocol}:${listen}:${record.host}`,
        connect: `${protocol}:${connect}:${record.containerPort}`,
      };
    }
  }
  return devices;
}

export interface PortDeviceDeps {
  incus<T>(method: string, path: string, body?: unknown): Promise<IncusEnvelope<T>>;
  wait(operation: string): Promise<void>;
  /** The address the container's eth0 holds on its app network (its pinned address, or its DHCP lease). */
  nicAddress(containerName: string): Promise<string | null>;
  /** The box's LAN address. */
  boxAddress(): string | null;
}

async function serverDeviceDeps(): Promise<PortDeviceDeps> {
  const { incusRequest } = await import('@/lib/incus/server');
  const { waitForIncusOperation } = await import('@/lib/incus/operations');
  const { hostSideNICAddress } = await import('@/lib/incus/container-ip');
  return {
    incus: (method, path, body) => incusRequest(method, path, body) as never,
    wait: async (operation) => { await waitForIncusOperation(operation, 120); },
    nicAddress: async (containerName) => (await hostSideNICAddress(containerName, 'eth0', { allowStopped: true }))?.address ?? null,
    boxAddress: () => boxAddress(),
  };
}

function sorted(devices: Devices): Array<[string, Array<[string, string]>]> {
  return Object.keys(devices).sort().map((name) => [name, Object.entries(devices[name]).sort(([a], [b]) => a.localeCompare(b))]);
}

/**
 * Make the container's port devices what `records` say (its own ports among them), leaving every other device as it
 * is: a full PUT (Incus merges a PATCH's devices), then a read-back. With a port, eth0 is pinned to the address it
 * holds, so the proxies' connect address stays the container's. A `port-*` device YouEye did not make is refused.
 * Returns true when something changed.
 */
export async function applyContainerPorts(
  containerName: string,
  container: string,
  records: AppPortRecord[],
  deps?: PortDeviceDeps,
): Promise<boolean> {
  const call = deps ?? await serverDeviceDeps();
  const mine = records.filter((record) => record.container === container);
  const path = `/1.0/instances/${encodeURIComponent(containerName)}`;
  const current = await call.incus<Record<string, unknown> & { devices?: Devices }>('GET', path);
  if (current.type === 'error' || !current.metadata) throw new Error(`${containerName} could not be read: ${current.error || 'Incus refused'}`);
  const before = current.metadata.devices ?? {};
  const devices: Devices = {};
  for (const [name, device] of Object.entries(before)) {
    if (isPortDevice(name, device)) continue;
    if (/^port-/.test(name)) throw new Error(`${containerName} has a device named ${name} that YouEye did not make; it is left as it is`);
    devices[name] = device;
  }
  if (mine.length) {
    const listen = call.boxAddress();
    if (!listen) throw new Error('The box\'s network address is not known yet, so no port can be opened; try again in a minute');
    const eth0 = devices.eth0;
    if (!eth0 || eth0.type !== 'nic') throw new Error(`${containerName} has no app network connection (eth0)`);
    const address = eth0['ipv4.address'] || await call.nicAddress(containerName);
    if (!address || !IPV4.test(address)) throw new Error(`${containerName} has no address on its app network yet; start it, then try again`);
    devices.eth0 = { ...eth0, 'ipv4.address': address };
    Object.assign(devices, portDevicesFor(container, mine, listen, address));
  }
  if (JSON.stringify(sorted(devices)) === JSON.stringify(sorted(before))) return false;
  const put = await call.incus('PUT', path, { ...current.metadata, devices });
  if (put.type === 'error') throw new Error(`The ports of ${containerName} could not be changed: ${put.error || 'Incus refused'}`);
  if (put.type === 'async' && put.operation) await call.wait(put.operation);
  const readBack = await call.incus<{ devices?: Devices }>('GET', path);
  if (readBack.type === 'error' || JSON.stringify(sorted(readBack.metadata?.devices ?? {})) !== JSON.stringify(sorted(devices))) {
    throw new Error(`The ports of ${containerName} did not read back as set`);
  }
  return true;
}

/** Every container of the app that has (or had) port devices gets the record's ports. */
export async function applyAppPorts(
  meta: Pick<InstallMetadata, 'containers'>,
  records: AppPortRecord[],
  options: { only?: 'with-ports' | 'all' } = {},
  deps?: PortDeviceDeps,
): Promise<void> {
  const call = deps ?? await serverDeviceDeps();
  for (const container of meta.containers) {
    if (options.only !== 'all' && !records.some((record) => record.container === container.name)) continue;
    await applyContainerPorts(container.containerName, container.name, records, call);
  }
}

// ─── Updates ──────────────────────────────────────────────

/**
 * An app update: the rebuild keeps the containers' devices, so the ports stay open while their container (and, for a
 * manifest port, its name) is still in the release. A manifest port follows the release's container port, and never
 * gains a protocol it did not have; one the release dropped closes, as do ports of a container it dropped. Ports a
 * release adds stay closed: nothing opens by itself on an installed box. The owner's own ports stay.
 */
export function updatedAppPorts(
  meta: Pick<InstallMetadata, 'ports'>,
  manifest: Pick<AppManifest, 'containers'> & Partial<Pick<AppManifest, 'lan'>>,
): AppPortRecord[] {
  // A release that may join the home network takes no ports on its own container (the format refuses them).
  const containers = new Set(manifest.containers.map((container) => container.name).filter((name) => !(manifest.lan && name === 'main')));
  const declared = declaredPorts(manifest);
  const result: AppPortRecord[] = [];
  const records = parsePortRecords(meta.ports);
  const taken = new Set([...declared.map((port) => port.name), ...records.map((record) => record.name)]);
  for (const record of records) {
    if (!containers.has(record.container)) continue;
    if (record.source === 'owner') {
      // A port the owner opened keeps its number; when the release declares a port of that name, the owner's is
      // renamed (its devices follow the name) so both can be told apart.
      if (!declared.some((port) => port.name === record.name)) { result.push(record); continue; }
      let name = `${record.name.slice(0, 19)}-own`;
      for (let n = 2; taken.has(name); n++) name = `${record.name.slice(0, 18 - String(n).length)}-own${n}`;
      taken.add(name);
      result.push({ ...record, name });
      continue;
    }
    const port = declared.find((candidate) => candidate.name === record.name && candidate.container === record.container);
    if (!port) continue;
    const kept = protocolsOf(record.protocol).filter((protocol) => protocolsOf(port.protocol).includes(protocol));
    if (!kept.length) continue;
    result.push({ ...record, containerPort: port.containerPort, protocol: kept.length === 2 ? 'both' : kept[0] });
  }
  return result;
}

// ─── The app's Ports section ──────────────────────────────

export interface AppPortStatus {
  name: string;
  description?: string;
  container: string;
  protocol: AppPortRecord['protocol'];
  containerPort: number;
  /** The box's port: the open one, or (closed) the manifest's. */
  host: number;
  open: boolean;
  source: 'manifest' | 'owner';
  flexible?: boolean;
}

export interface AppPortsStatus {
  appId: string;
  /** The box's LAN address (null while it is not known). */
  boxAddress: string | null;
  /** `<subdomain>.<domain>`: also the box's address, for people. */
  hostname: string | null;
  /** The app has no web page: closing its last port leaves nobody a way in. */
  noWebAddress: boolean;
  /** The app's containers, for "Open another port". */
  containers: string[];
  ports: AppPortStatus[];
}

export function portsStatus(
  meta: Pick<InstallMetadata, 'appId' | 'ports' | 'containers' | 'subdomain' | 'domain' | 'noWebAddress'>,
  manifest: Pick<AppManifest, 'containers'> & Partial<Pick<AppManifest, 'lan'>>,
  address: string | null,
): AppPortsStatus {
  const open = parsePortRecords(meta.ports);
  const ports: AppPortStatus[] = [];
  for (const port of declaredPorts(manifest)) {
    const record = open.find((candidate) => candidate.name === port.name && candidate.source === 'manifest');
    ports.push({
      name: port.name, ...(port.description ? { description: port.description } : {}), container: port.container,
      protocol: record?.protocol ?? port.protocol, containerPort: port.containerPort, host: record?.host ?? port.host,
      open: Boolean(record), source: 'manifest', ...(port.flexible ? { flexible: true } : {}),
    });
  }
  for (const record of open) {
    if (ports.some((port) => port.name === record.name)) continue;
    ports.push({ name: record.name, container: record.container, protocol: record.protocol, containerPort: record.containerPort,
      host: record.host, open: true, source: record.source });
  }
  return {
    appId: meta.appId,
    boxAddress: address,
    hostname: meta.subdomain && meta.domain ? `${meta.subdomain}.${meta.domain}` : null,
    noWebAddress: meta.noWebAddress === true,
    // An app that may join the home network is reached there by its own container: only its sidecars take ports.
    containers: (meta.containers ?? []).map((container) => container.name).filter((name) => !(manifest.lan && name === 'main')),
    ports,
  };
}

export class PortSettingsError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, readonly holder?: { appId: string; name: string }) {
    super(message);
    this.name = 'PortSettingsError';
  }
}

/** One change from the Ports section or the CLI. */
export type PortChange =
  | { action: 'open'; name: string; host?: number }
  | { action: 'close'; name: string }
  | { action: 'add'; container: string; protocol: AppPortRecord['protocol']; containerPort: number; host: number; name?: string };

/** The request body, checked (400 on anything else). */
export function parsePortChange(raw: unknown): PortChange {
  const bad = (message = 'Invalid port change') => new PortSettingsError(400, message);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad();
  const body = raw as Record<string, unknown>;
  const name = body.name === undefined ? undefined : typeof body.name === 'string' && PortName.safeParse(body.name).success ? body.name : null;
  if (name === null) throw bad('A port name is 1–24 characters of a-z, 0-9 and -, and starts with a letter');
  const host = body.host === undefined ? undefined : validPort(body.host) ? body.host : null;
  if (host === null) throw bad('A port is a whole number from 1024 to 65535');
  if (body.action === 'open' || body.action === 'close') {
    if (!name) throw bad('Name the port');
    return body.action === 'open' ? { action: 'open', name, ...(host !== undefined ? { host } : {}) } : { action: 'close', name };
  }
  if (body.action === 'add') {
    if (typeof body.container !== 'string' || !/^[a-z0-9-]{1,30}$/.test(body.container)) throw bad('Name the container (main, or one of the app\'s others)');
    if (body.protocol !== 'tcp' && body.protocol !== 'udp' && body.protocol !== 'both') throw bad('The protocol is tcp, udp or both');
    if (!validPort(body.containerPort)) throw bad('The app\'s port is a whole number from 1 to 65535');
    if (host === undefined) throw bad('Give the box\'s port');
    return { action: 'add', container: body.container, protocol: body.protocol, containerPort: body.containerPort, host, ...(name ? { name } : {}) };
  }
  throw bad();
}

export interface PortSettingsDeps extends RegistryDeps {
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  saveMetadata(meta: InstallMetadata): Promise<void>;
  readManifest(appId: string): Promise<AppManifest>;
  applyPorts(meta: InstallMetadata, records: AppPortRecord[]): Promise<void>;
  boxAddress(): string | null;
  /** The dashboard's "How to connect" card follows the change; a failure is logged, never the change's. */
  publish?(appId: string, manifest: AppManifest, records: AppPortRecord[]): Promise<void>;
}

async function serverSettingsDeps(): Promise<PortSettingsDeps> {
  const { readInstallMetadata, saveInstallMetadata } = await import('./metadata');
  const { readInstalledAppManifest } = await import('./frozen-manifest');
  return {
    ...await serverRegistryDeps(),
    readMetadata: readInstallMetadata,
    saveMetadata: saveInstallMetadata,
    readManifest: readInstalledAppManifest,
    applyPorts: (meta, records) => applyAppPorts(meta, records, { only: 'all' }),
    boxAddress: () => boxAddress(),
    publish: async (appId, manifest, records) => {
      const { syncAppManifestObjectToUI } = await import('./ui-manifest-sync');
      await syncAppManifestObjectToUI(appId, manifest as unknown as Record<string, unknown>, records);
    },
  };
}

export async function appPortsStatus(appId: string, deps?: PortSettingsDeps): Promise<AppPortsStatus> {
  const call = deps ?? await serverSettingsDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new PortSettingsError(404, 'Installed app not found');
  return portsStatus(meta, await call.readManifest(appId), call.boxAddress());
}

/**
 * The owner's change, applied at once: the record and the devices together, under the registry lock. The caller holds
 * the app (`withAppLifecycle`). A device change that fails leaves the record as it was.
 */
export async function changeAppPorts(appId: string, change: PortChange, deps?: PortSettingsDeps): Promise<AppPortsStatus> {
  const call = deps ?? await serverSettingsDeps();
  let changed: { manifest: AppManifest; records: AppPortRecord[] } | null = null;
  const status = await withPortRegistry(async () => {
    const meta = await call.readMetadata(appId);
    if (!meta) throw new PortSettingsError(404, 'Installed app not found');
    if (meta.lifecycleState === 'installing') throw new PortSettingsError(409, 'The app is still being installed');
    const manifest = await call.readManifest(appId);
    const declared = declaredPorts(manifest);
    let records = parsePortRecords(meta.ports);
    // Who holds which port is read only to give one out: closing takes none, so a damaged record of another app
    // (which stops every decision about giving ports out) never keeps the owner from closing one.
    let held: Awaited<ReturnType<typeof heldPorts>> | null = null;
    const holders = async () => (held ??= await heldPorts(appId, call));
    const checkHost = async (host: number, protocol: AppPortRecord['protocol'], except?: string) => {
      const reason = reservedHostPortReason(host);
      if (reason) throw new PortSettingsError(409, sentence(reason), 'port-reserved');
      const holder = holderOf(await holders(), host, protocol);
      if (holder) {
        const name = await call.appName(holder.appId);
        throw new PortSettingsError(409, `Port ${host} is used by ${name}`, 'port-taken', { appId: holder.appId, name });
      }
      const own = records.find((record) => record.name !== except && record.host === host
        && protocolsOf(record.protocol).some((item) => protocolsOf(protocol).includes(item)));
      if (own) throw new PortSettingsError(409, `Port ${host} is already open for ${own.name}`, 'port-taken', { appId, name: own.name });
    };

    if (change.action === 'close') {
      if (!records.some((record) => record.name === change.name)) {
        if (declared.some((port) => port.name === change.name)) return portsStatus(meta, manifest, call.boxAddress());
        throw new PortSettingsError(404, `This app has no port "${change.name}"`);
      }
      records = records.filter((record) => record.name !== change.name);
    } else if (change.action === 'open') {
      const existing = records.find((record) => record.name === change.name);
      const port = declared.find((candidate) => candidate.name === change.name);
      if (!existing && !port) throw new PortSettingsError(404, `This app has no port "${change.name}"`);
      const protocol = existing?.protocol ?? port!.protocol;
      let host = change.host ?? existing?.host ?? port!.host;
      if (existing && host === existing.host) return portsStatus(meta, manifest, call.boxAddress());
      // A flexible port the owner opens without a number moves on from a taken default, as at install.
      if (change.host === undefined && !existing && port!.flexible && holderOf(await holders(), host, protocol)) {
        host = nextFree(host, protocol, await holders()) ?? host;
      }
      await checkHost(host, protocol, change.name);
      const record: AppPortRecord = existing ? { ...existing, host }
        : { name: port!.name, container: port!.container, protocol, containerPort: port!.containerPort, host, source: 'manifest' };
      records = [...records.filter((item) => item.name !== change.name), record];
    } else {
      if (!meta.containers.some((container) => container.name === change.container)) {
        throw new PortSettingsError(400, `This app has no container "${change.container}"`);
      }
      if (manifest.lan && change.container === 'main') {
        throw new PortSettingsError(409, 'This app joins your home network at its own address: devices connect to it there, '
          + 'so its own container takes no ports on the box (a sidecar can)', 'port-home-network');
      }
      const name = change.name ?? `${change.protocol}-${change.containerPort}`;
      if (records.some((record) => record.name === name) || declared.some((port) => port.name === name)) {
        throw new PortSettingsError(409, `This app already has a port named ${name}`, 'port-name-taken');
      }
      if (records.length >= 32) throw new PortSettingsError(409, 'This app has as many open ports as it may have');
      await checkHost(change.host, change.protocol);
      records = [...records, { name, container: change.container, protocol: change.protocol, containerPort: change.containerPort,
        host: change.host, source: 'owner' }];
    }

    try {
      await call.applyPorts(meta, records);
    } catch (error) {
      // One container may have changed before another failed: put the devices back to what the record says.
      await call.applyPorts(meta, parsePortRecords(meta.ports)).catch((undo) =>
        console.warn(`[ports] ${appId}: the devices could not be put back after a failed change (the next start does):`, undo));
      throw error;
    }
    if (records.length) meta.ports = records;
    else delete meta.ports;
    await call.saveMetadata(meta);
    changed = { manifest, records };
    return portsStatus(meta, manifest, call.boxAddress());
  });
  const done = changed as { manifest: AppManifest; records: AppPortRecord[] } | null;
  if (done && call.publish) {
    await call.publish(appId, done.manifest, done.records)
      .catch((error) => console.warn(`[ports] ${appId}: the dashboard's connect card did not update:`, error));
  }
  return status;
}

/** Settings → Network and the install dialog: every port an app holds on the box, with the app's name. */
export interface BoxOpenPorts {
  boxAddress: string | null;
  apps: Array<{ appId: string; name: string; hostname: string | null; ports: Array<Pick<AppPortRecord, 'name' | 'protocol' | 'host' | 'containerPort'>> }>;
}

export async function boxOpenPorts(deps?: RegistryDeps & { boxAddress(): string | null }): Promise<BoxOpenPorts> {
  const call = deps ?? { ...await serverRegistryDeps({ strict: false }), boxAddress: () => boxAddress() };
  const apps: BoxOpenPorts['apps'] = [];
  for (const meta of await call.installedApps()) {
    const records = parsePortRecords(meta.ports);
    if (!records.length) continue;
    apps.push({
      appId: meta.appId,
      name: await call.appName(meta.appId),
      hostname: meta.subdomain && meta.domain ? `${meta.subdomain}.${meta.domain}` : null,
      ports: records.map(({ name, protocol, host, containerPort }) => ({ name, protocol, host, containerPort }))
        .sort((a, b) => a.host - b.host),
    });
  }
  apps.sort((a, b) => a.name.localeCompare(b.name));
  return { boxAddress: call.boxAddress(), apps };
}

// ─── The box's address changed ────────────────────────────

/**
 * Keep every open port on the box's current address (Spine restarts the Control Panel with the new `HOST_IP` when
 * the box's address changes, then calls the host-IP migration): each app with ports whose devices listen elsewhere
 * gets them again. Returns the apps it could not fix (busy or failed), for a later try.
 */
export async function keepPortsOnBoxAddress(deps?: {
  installedApps(): Promise<InstallMetadata[]>;
  readApp(appId: string): Promise<InstallMetadata | null>;
  withApp<T>(appId: string, work: () => Promise<T>): Promise<T>;
  apply(meta: InstallMetadata, records: AppPortRecord[]): Promise<void>;
  /** The dashboard's How to connect card names the box's address: it is sent again with the app's manifest. */
  publish?(meta: InstallMetadata, records: AppPortRecord[]): Promise<void>;
}): Promise<string[]> {
  const call = deps ?? await (async () => {
    const { scanInstalledApps, readInstallMetadata } = await import('./metadata');
    const { withAppLifecycle } = await import('./update-admission');
    return {
      installedApps: async () => (await scanInstalledApps()).apps,
      readApp: (appId: string) => readInstallMetadata(appId),
      withApp: <T>(appId: string, work: () => Promise<T>) => withAppLifecycle(appId, work),
      apply: (meta: InstallMetadata, records: AppPortRecord[]) => applyAppPorts(meta, records),
      publish: async (meta: InstallMetadata, records: AppPortRecord[]) => {
        const { readInstalledAppManifest } = await import('./frozen-manifest');
        const { syncAppManifestObjectToUI } = await import('./ui-manifest-sync');
        await syncAppManifestObjectToUI(meta.appId, await readInstalledAppManifest(meta.appId) as unknown as Record<string, unknown>, records);
      },
    };
  })();
  const failed: string[] = [];
  for (const listed of await call.installedApps()) {
    if (!parsePortRecords(listed.ports).length || listed.lifecycleState === 'installing') continue;
    try {
      // Read again under the app's lock: the owner may have closed a port meanwhile. applyContainerPorts writes only
      // what differs, so an app already on the address is left alone.
      await call.withApp(listed.appId, async () => {
        const meta = await call.readApp(listed.appId);
        const records = parsePortRecords(meta?.ports);
        if (meta && records.length && meta.lifecycleState !== 'installing') {
          await call.apply(meta, records);
          await call.publish?.(meta, records);
        }
      });
    } catch (error) {
      console.warn(`[app-ports] the ports of ${listed.appId} could not be moved to the box's address, or the dashboard not told: ${error instanceof Error ? error.message : String(error)}`);
      failed.push(listed.appId);
    }
  }
  return failed;
}

/** At start: once Incus answers, then again for the apps that were busy (up to 10 tries, a minute apart). */
export function startPortAddressKeeper(): void {
  const state = globalThis as unknown as { __youeyePortKeeper?: boolean };
  if (state.__youeyePortKeeper) return;
  state.__youeyePortKeeper = true;
  let tries = 0;
  const run = async () => {
    tries++;
    const failed = await keepPortsOnBoxAddress().catch((error) => {
      console.warn(`[app-ports] keeping ports on the box's address failed: ${error instanceof Error ? error.message : String(error)}`);
      return ['*'];
    });
    if (failed.length && tries < 10) setTimeout(() => { void run(); }, 60_000).unref?.();
  };
  setTimeout(() => { void run(); }, 20_000).unref?.();
}

// ─── Dashboard ────────────────────────────────────────────

/**
 * The dashboard's "How to connect" card: the ports the app has open now (the record's, not the manifest's defaults)
 * and the box's LAN address, beside the manifest the dashboard keeps. Only for an app with ports or no web page.
 */
export function withConnect(
  manifest: Record<string, unknown>,
  meta: (Pick<InstallMetadata, 'ports' | 'subdomain' | 'domain'> & Partial<Pick<InstallMetadata, 'appId' | 'remoteAccess'>>) | null | undefined,
  ports: unknown = meta?.ports,
): Record<string, unknown> {
  const open = parsePortRecords(ports);
  if (!open.length && manifest.noWebAddress !== true && manifest.webPage !== false) return manifest;
  const declared = new Map((Array.isArray(manifest.containers) ? manifest.containers : [])
    .flatMap((container: { ports?: Array<{ name: string; description?: string }> }) => container.ports ?? [])
    .map((port) => [port.name, port.description] as const));
  const remote = (manifest.capabilities as { remote_access?: RemoteAccessSpec } | undefined)?.remote_access;
  const connected = remote && meta?.appId ? remoteAccessConnected(meta.appId) : undefined;
  return {
    ...manifest,
    connect: {
      boxAddress: boxAddress(),
      hostname: meta?.subdomain && meta.domain ? `${meta.subdomain}.${meta.domain}` : null,
      ports: open.map((record) => ({ name: record.name, protocol: record.protocol, port: record.host,
        ...(declared.get(record.name) ? { description: declared.get(record.name) } : {}) })),
      // An away-from-home app: the dashboard says how to reach the box with it, and whether it is connected now
      // (null before the Control Panel's first read).
      ...(remote ? { remoteAccess: {
        network: remote.network,
        routes: remote.routes,
        connected: connected ?? null,
        homeNetwork: meta?.remoteAccess?.homeNetwork === true,
        ...(remote.getApp ? { getApp: remote.getApp } : {}),
      } } : {}),
    },
  };
}
