/**
 * Per-App Bridge Network Manager
 *
 * Each app gets its own Incus bridge with an opaque yeapp<N> identity and a
 * reusable /27 lease. Direct routing to every other configured application
 * pool is rejected on the primary NIC. Explicit integrations use a separately
 * filtered secondary NIC on the target bridge.
 *
 * System services (postgres, UI API) are exposed to app containers
 * via Incus proxy devices at localhost:{port} — no shared bridge needed.
 *
 * Caddy joins every app bridge (Docker/Traefik model) so reverse proxy routes
 * keep working with DNS names.
 *
 * DNS: bridge dnsmasq → pihole (via raw.dnsmasq server= directive) → LAN DNS.
 */

import { describeErrorChainForLog } from '@/lib/market/install-tracker';
import type { InstallMetadata } from '@/lib/market/types';
import { incusRequest as providerIncusRequest, execShell } from './server';
import { IncusOperationError, unfinishedInstanceOperations, waitForIncusOperation } from './operations';
import { AsyncLocalStorage } from 'node:async_hooks';
import { sameIncusFields, sameIncusAcl } from './config-equality';
import { getContainerIP, hostSideNICAddress, listedNICAddress } from './container-ip';
import { instanceInRound, listInstancesByName, type InstanceRound } from './instance-round';
import { forgetKeptReads, incusEventsLive, keptIncusAnswer, keptIncusRead, readAndKeep } from './kept-reads';
import { isOciInstance, nicIpv6Gate, withNicIpv6, NIC_IPV6_KEY } from './nic-ipv6';
import { getSubnetBase, getSystemStaticIP } from './static-ips';
import {
  caddyAppNICActivationScript,
  caddyAppNICAddresses,
  caddyAppNICIsActive,
  caddyAppNICReleaseScript,
  chooseCaddyAppAddress,
  connectionNICActivationScript,
  heldByAnother,
  leasedTo,
  planCaddyAppNIC,
  NO_DHCP_CLIENT_EXIT,
  stopConnectionDhcpClients,
  CADDY_APP_ACL,
  CADDY_APP_ACL_DESCRIPTION,
  CADDY_APP_ACL_INGRESS,
  type BridgeLease,
  type CaddyInstanceState,
} from './app-network-caddy-nic';
import {
  CADDY_CONTAINER,
  CONNECTION_DNS_OPTION,
  connectionDnsConfig,
  connectionDnsLine,
  connectionRouteOption,
  hasConnectionRouteOption,
  connectionInterface,
  integrationAclName,
  nativeConnectionNetworkScript,
  NO_NETWORKD_EXIT,
} from './connection-nic';
import { stopContainerOrForce, stopTimeoutSec } from './snapshot';
import { readFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { parse as parseYaml } from 'yaml';
import { assertNoCriticalIssues, INSTALL_GATE_IGNORED_ISSUES, observeIssue, resolveIssue } from '@/lib/health/issues';
import { spineClient } from '@/lib/spine/client';
import { AppLifecycleAdmissionError, isUserOperationWaiting, withAppLifecycle } from '@/lib/market/update-admission';
import { CONTROL_CONTAINER, IDENTITY_CONTAINER, IDENTITY_PORT, identityContainer } from '@/lib/identity/location';
import { DRIVE_CONTAINER, DRIVE_WOPI_SERVICE_PORT } from '@/lib/drive/constants';
import { containerTargets, orderContainers } from '@/lib/apps/container-order';
import {
  applyIncusDeviceMergePatch,
  type IncusDeviceMap,
  type IncusDeviceMergePatch,
} from './device-merge-patch';
import {
  APP_NETWORK_IPAM_SCHEMA,
  APP_NETWORK_POOL_CANDIDATES,
  DEFAULT_APP_NETWORK_POOLS,
  DEFAULT_APP_NETWORK_PREFIX,
  AppNetworkOperationConflictError,
  AppNetworkCapacityError,
  AppNetworkStateError,
  checkAppAddress,
  cidrComplement,
  cidrContains,
  cidrOverlaps,
  cidrSubtract,
  cidrUsableAddresses,
  formatIPv4,
  mutateIpamState,
  parseCIDR,
  parseIPv4,
  parseProcNetRoute,
  readIpamState,
  releaseLease,
  reserveLease,
  selectAppNetworkPools,
  transitionLease,
  validateAppNetworkConfig,
  withAppNetworkOperationLock,
  writeIpamStateAtomic,
  type AppNetworkConfig,
  type AppNetworkIpamState,
  type AppNetworkLease,
} from './app-network-ipam';

// A pass-local audit can prove that no action is needed. It can never authorize
// an effect: the first attempted write aborts the audit before reaching Incus.
// Repairs run outside this context after fresh observation under both locks.
const readOnlyAudit = new AsyncLocalStorage<Map<string, Promise<unknown>>>();
async function incusRequest<T = unknown>(...args: Parameters<typeof providerIncusRequest>) {
  const reads = readOnlyAudit.getStore();
  if (!reads) return providerIncusRequest<T>(...args);
  const [method, path] = args;
  if (method !== 'GET') throw new Error('Network audit requires a fresh admitted repair');
  let response = reads.get(path);
  if (!response) {
    response = auditRead(reads, path, () => providerIncusRequest(...args));
    reads.set(path, response);
  }
  // Helpers may construct writable maps from a response. Never let one helper
  // alter the shared observation used by another app in the same pass.
  return structuredClone(await response) as Awaited<ReturnType<typeof providerIncusRequest<T>>>;
}

/** Where an audit's reads keep the pass's one list of every container. */
const AUDIT_INSTANCES = '/1.0/instances?recursion=1';

/**
 * One read of the audit: a container out of one list for the whole pass, a bridge or an ACL as Incus last answered it
 * while its events say it has not changed (`kept-reads.ts`), anything else (and what the list does not show) on its own.
 * So another running app adds no request to a pass that finds everything in place.
 */
async function auditRead(reads: Map<string, Promise<unknown>>, path: string, read: () => Promise<unknown>): Promise<unknown> {
  const instance = /^\/1\.0\/instances\/([^/?]+)$/.exec(path)?.[1];
  if (!instance) return keptIncusRead(path, read);
  let list = reads.get(AUDIT_INSTANCES);
  if (!list) {
    list = listInstancesByName();
    reads.set(AUDIT_INSTANCES, list);
  }
  const listed = (await list as Awaited<ReturnType<typeof listInstancesByName>>)?.get(decodeURIComponent(instance));
  return listed ? { type: 'sync', status_code: 200, metadata: listed } : read();
}

// ─── Constants ──────────────────────────────────────────────

/**
 * Bridge naming: `yeapp{N}` where N is the lowest free opaque bridge ID.
 * Linux network interface names are limited to 15 characters.
 * `ye-appnet-{appId}` would exceed this for most app IDs.
 * The IPAM store maps app ID, bridge ID, and CIDR independently.
 * The bridge description stores the appId for human readability.
 */
const BRIDGE_PREFIX = 'yeapp';

const NETWORK_CONFIG_PATH = '/var/lib/youeye/config/youeye.yaml';
const NETWORK_ISSUE_PREFIX = 'market.app-network';
const PLATFORM_PART_ISSUE_PREFIX = 'market.app-network-part';
const OWNERSHIP_KIND_KEY = 'user.youeye.kind';
const OWNERSHIP_APP_KEY = 'user.youeye.app_id';
const OWNERSHIP_CIDR_KEY = 'user.youeye.cidr';
const OWNERSHIP_OPERATION_KEY = 'user.youeye.operation_id';
const OWNERSHIP_INSTALLATION_KEY = 'user.youeye.installation_id';
const OWNERSHIP_KIND = 'app-network';
/**
 * The address Caddy keeps on this app bridge, for an app that uses `${app.proxy_address}` (`reserveAppProxyAddress`).
 * On the bridge, not in the allocator's file: a Control Panel from before it drops fields of that file it does not
 * know, but leaves other tags of a bridge alone, so the address outlives a System rollback. It goes with the bridge.
 */
const PROXY_ADDRESS_KEY = 'user.youeye.proxy_address';
const NETWORK_OBJECT_TIMEOUT_MS = 120_000;
const NETWORK_INVENTORY_CONCURRENCY = 16;

/** System containers that live on incusbr0 (never moved to per-app bridges) */
const SYSTEM_CONTAINERS = [
  'youeye-control', 'youeye-ui', 'youeye-caddy',
  'youeye-postgres',
  'youeye-pihole',
  'youeye-pointer',
];

interface IncusNetwork {
  name: string;
  description?: string;
  type?: string;
  managed?: boolean;
  config?: Record<string, string>;
  used_by?: string[];
}

interface IncusInstanceWritable {
  architecture: string;
  config: Record<string, string>;
  description: string;
  devices: IncusDeviceMap;
  ephemeral: boolean;
  profiles: string[];
  stateful: boolean;
}

/**
 * How long Incus gets to take devices off a running core container: on a box with many apps a NIC leaves Caddy only
 * after more than a minute. (Attaching keeps the usual minute: an install that waits longer is stuck.)
 */
const DETACH_WAIT_SECONDS = 180;

/** How often a core container is read again when something else changed it between the read and the write. */
const DEVICE_WRITE_TRIES = 5;

async function applyInstanceDeviceMergePatch(
  instance: string,
  devicePatch: IncusDeviceMergePatch,
  operation: string,
  waitSeconds = 60,
): Promise<void> {
  // Incus 7.2's instance PATCH decoder cannot preserve nested nulls. Apply the
  // RFC 7396 device patch locally and submit only InstancePut's writable fields.
  // The write replaces every device, so it holds only for the instance as it was read (If-Match): another app that
  // got its own device on the same core container meanwhile keeps it.
  let updated: Awaited<ReturnType<typeof incusRequest>>;
  for (let attempt = 1; ; attempt++) {
    const read = await incusRequest<IncusInstanceWritable>('GET', `/1.0/instances/${instance}`, undefined, { etag: true });
    const metadata = assertIncusSuccess(read, `${operation}: read ${instance}`);
    updated = await incusRequest('PUT', `/1.0/instances/${instance}`, {
      architecture: metadata.architecture,
      config: metadata.config,
      description: metadata.description,
      devices: applyIncusDeviceMergePatch(metadata.devices, devicePatch),
      ephemeral: metadata.ephemeral,
      profiles: metadata.profiles,
      stateful: metadata.stateful,
    }, { ifMatch: read.etag });
    const changed = updated.type === 'error' && (updated.error_code === 412 || updated.status_code === 412);
    if (!changed || attempt >= DEVICE_WRITE_TRIES) break;
  }
  try {
    await waitForIncusOperation(updated, waitSeconds, operation);
  } catch (error) {
    // The wait is over, not Incus's work: devices that are gone are removed, whatever it still tidies up.
    if (!(error instanceof IncusOperationError) || error.outcome !== 'timeout') throw error;
    const removed = Object.entries(devicePatch).filter(([, device]) => device === null).map(([name]) => name);
    const now = await incusRequest<IncusInstanceWritable>('GET', `/1.0/instances/${instance}`);
    if (removed.length < Object.keys(devicePatch).length || now.type === 'error' || !now.metadata?.devices
      || removed.some((name) => name in now.metadata.devices)) throw error;
    console.warn(`[app-network] ${operation} took longer than ${waitSeconds} s; the devices are gone`);
  }
}

function assertIncusSuccess<T>(
  response: Awaited<ReturnType<typeof incusRequest<T>>>,
  operation: string,
): T {
  if (response.type === 'error' || response.status_code >= 400) {
    throw new Error(`${operation} failed: ${response.error || response.status || `HTTP ${response.status_code}`}`);
  }
  return response.metadata;
}

const STOPPED_APP_AUDIT_MS = 10 * 60 * 1000;

/** Whether something kept at `at` is younger than `ms`. A time in the future (the box's clock went back) is not. */
function keptWithin(at: number, ms: number): boolean {
  const age = Date.now() - at;
  return age >= 0 && age < ms;
}

/** When each stopped app's network was last audited clean (per process). */
function stoppedNetworkAudits(): Map<string, number> {
  const registry = globalThis as typeof globalThis & { __youeyeStoppedNetworkAudits?: Map<string, number> };
  return registry.__youeyeStoppedNetworkAudits ??= new Map();
}

function safeNetworkFailure(error: unknown): string {
  if (error instanceof AppNetworkStateError || error instanceof AppNetworkOperationConflictError) {
    return error.message;
  }
  console.error(`[app-network] Incus network operation or read-back failed: ${describeErrorChainForLog(error)}`);
  return 'Incus network operation or exact read-back failed';
}


let testNetworkSnapshot: { expiresAt: number; networks: IncusNetwork[] } | null = null;
let testNetworkSnapshotRequest: Promise<IncusNetwork[]> | null = null;

/** The bridge objects the network pass read, by name, and when (per process): see `quietStoppedBridge`. */
function keptBridgeReads(): Map<string, { network: IncusNetwork; at: number }> {
  const registry = globalThis as typeof globalThis & { __youeyeKeptBridgeReads?: Map<string, { network: IncusNetwork; at: number }> };
  return registry.__youeyeKeptBridgeReads ??= new Map();
}

/**
 * Whether the network pass may use a bridge object it read less than STOPPED_APP_AUDIT_MS ago instead of reading it
 * again: each read makes Incus work out which instances use the bridge, and with many apps installed that was most of
 * an idle box's work. Only an app bridge whose app is stopped on purpose and whose audit is not due within the next
 * minute; its audit (every STOPPED_APP_AUDIT_MS, as before) and every locked repair read it fresh, as does a pass whose
 * kept reads do not match the allocator.
 */
async function quietStoppedBridge(network: IncusNetwork): Promise<boolean> {
  if (!isOwnedAppNetwork(network)) return false;
  const appId = network.config?.[OWNERSHIP_APP_KEY];
  if (!appId || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) return false;
  const audited = stoppedNetworkAudits().get(appId);
  if (audited === undefined || !keptWithin(audited, STOPPED_APP_AUDIT_MS - 60_000)) return false;
  const { readInstallMetadata } = await import('../market/metadata');
  const metadata = await readInstallMetadata(appId).catch(() => null);
  if (!metadata || metadata.lifecycleState === 'installing') return false;
  const { shouldSuppressAppRecovery } = await import('../market/app-prober');
  return shouldSuppressAppRecovery(metadata);
}

async function fetchIncusNetworks(reuse?: (network: IncusNetwork) => Promise<boolean>): Promise<IncusNetwork[]> {
  // Incus builds a recursive network response before sending any bytes. At
  // bridge-per-app scale that creates a single long, silent socket interval
  // even though the daemon and exact object reads remain healthy. Inventory
  // names first, then retain the same fail-closed ownership/CIDR checks by
  // reading every object with bounded concurrency.
  const inventory = await incusRequest<string[]>(
    'GET',
    '/1.0/networks',
    undefined,
    { timeout: 120_000 },
  );
  const urls = assertIncusSuccess(inventory, 'List Incus network names') ?? [];
  const networks = new Array<IncusNetwork>(urls.length);
  const kept = keptBridgeReads();
  const listed = new Set(urls.map((url) => decodeURIComponent(String(url).split('/').pop() ?? '')));
  for (const name of [...kept.keys()]) if (!listed.has(name)) kept.delete(name);
  // While Incus's events are watched they say which bridge to read again, a stopped app's too.
  const watched = incusEventsLive();
  let next = 0;
  await Promise.all(Array.from(
    { length: Math.min(NETWORK_INVENTORY_CONCURRENCY, urls.length) },
    async () => {
      while (next < urls.length) {
        const index = next;
        next += 1;
        const url = urls[index];
        if (!/^\/1\.0\/networks\/[^/]+$/.test(url)) {
          throw new AppNetworkStateError('Incus returned an invalid network inventory entry');
        }
        const name = decodeURIComponent(url.split('/').pop() ?? '');
        // Incus's events say it has not changed since it was read (`kept-reads.ts`).
        const unchanged = reuse && keptIncusAnswer<Awaited<ReturnType<typeof incusRequest<IncusNetwork>>>>(url);
        if (unchanged) {
          networks[index] = assertIncusSuccess(unchanged, `Read Incus network ${url}`);
          continue;
        }
        const previous = kept.get(name);
        if (reuse && !watched && previous && keptWithin(previous.at, STOPPED_APP_AUDIT_MS) && await reuse(previous.network)) {
          networks[index] = structuredClone(previous.network);
          continue;
        }
        const response = await readAndKeep(url, () => incusRequest<IncusNetwork>(
          'GET',
          url,
          undefined,
          { timeout: NETWORK_OBJECT_TIMEOUT_MS },
        ));
        // Another app's removal deleted it after the list was answered: it is not there, its range is free.
        if (response.type === 'error' && (response.error_code === 404 || response.status_code === 404)) {
          kept.delete(name);
          continue;
        }
        networks[index] = assertIncusSuccess(response, `Read Incus network ${url}`);
        kept.set(name, { network: structuredClone(networks[index]), at: Date.now() });
      }
    },
  ));
  return networks.filter(Boolean);
}

async function listIncusNetworks(reuse?: (network: IncusNetwork) => Promise<boolean>): Promise<IncusNetwork[]> {
  const testTtlMs = Number(process.env.YOUEYE_TEST_NETWORK_SNAPSHOT_TTL_MS ?? 0);
  if (!Number.isInteger(testTtlMs) || testTtlMs < 0 || testTtlMs > 1_800_000) {
    throw new AppNetworkStateError('YOUEYE_TEST_NETWORK_SNAPSHOT_TTL_MS must be an integer from 0 through 1800000');
  }
  if (testTtlMs === 0) return fetchIncusNetworks(reuse);
  if (testNetworkSnapshot && testNetworkSnapshot.expiresAt > Date.now()) {
    return testNetworkSnapshot.networks;
  }
  if (!testNetworkSnapshotRequest) testNetworkSnapshotRequest = fetchIncusNetworks();
  try {
    const networks = await testNetworkSnapshotRequest;
    testNetworkSnapshot = { expiresAt: Date.now() + testTtlMs, networks };
    return networks;
  } finally {
    testNetworkSnapshotRequest = null;
  }
}

/** Force a fresh inventory only for the guarded live Session harness. */
export function clearAppNetworkTestSnapshot(): void {
  if (Number(process.env.YOUEYE_TEST_NETWORK_SNAPSHOT_TTL_MS ?? 0) === 0) {
    throw new AppNetworkStateError('App network test snapshot caching is not enabled');
  }
  if (testNetworkSnapshotRequest) {
    throw new AppNetworkStateError('Cannot clear an in-flight app network test snapshot');
  }
  testNetworkSnapshot = null;
}

function networkCIDR(network: IncusNetwork): string | null {
  const address = network.config?.['ipv4.address'];
  if (!address || address === 'none' || !address.includes('/')) return null;
  try {
    const [gateway, prefix] = address.split('/');
    const prefixNumber = Number(prefix);
    const size = 2 ** (32 - prefixNumber);
    const networkAddress = Math.floor(parseIPv4(gateway) / size) * size;
    return parseCIDR(`${formatIPv4(networkAddress)}/${prefixNumber}`).cidr;
  } catch {
    throw new AppNetworkStateError(`Incus network ${network.name} has invalid ipv4.address ${address}`);
  }
}

function isOwnedAppNetwork(network: IncusNetwork): boolean {
  return network.config?.[OWNERSHIP_KIND_KEY] === OWNERSHIP_KIND;
}

function assertOwnedNetworkMatchesLease(network: IncusNetwork, lease: AppNetworkLease): void {
  const config = network.config ?? {};
  const expectedAddress = `${lease.gateway}/${parseCIDR(lease.cidr).prefix}`;
  const mismatches = [
    network.name === lease.bridgeName ? null : `name=${network.name}`,
    config['ipv4.address'] === expectedAddress ? null : `ipv4.address=${config['ipv4.address'] ?? 'missing'}`,
    config[OWNERSHIP_KIND_KEY] === OWNERSHIP_KIND ? null : `${OWNERSHIP_KIND_KEY}=${config[OWNERSHIP_KIND_KEY] ?? 'missing'}`,
    config[OWNERSHIP_APP_KEY] === lease.appId ? null : `${OWNERSHIP_APP_KEY}=${config[OWNERSHIP_APP_KEY] ?? 'missing'}`,
    config[OWNERSHIP_CIDR_KEY] === lease.cidr ? null : `${OWNERSHIP_CIDR_KEY}=${config[OWNERSHIP_CIDR_KEY] ?? 'missing'}`,
    config[OWNERSHIP_OPERATION_KEY] === lease.operationId ? null : `${OWNERSHIP_OPERATION_KEY}=${config[OWNERSHIP_OPERATION_KEY] ?? 'missing'}`,
  ].filter(Boolean);
  if (mismatches.length > 0) {
    throw new AppNetworkStateError(
      `Managed bridge ${lease.bridgeName} does not match lease ${lease.appId}: ${mismatches.join(', ')}`,
    );
  }
}

interface LoadedAppNetworkConfig {
  config: AppNetworkConfig;
  explicitPools: boolean;
}

/** The last `youeye.yaml` parsed: a pass asks for it once per running app, and it is the same text nearly always. */
let parsedConfig: { text: string; value: unknown } | null = null;

async function loadAppNetworkConfigState(): Promise<LoadedAppNetworkConfig> {
  let fileConfig: unknown = {};
  try {
    const text = await readFile(process.env.YOUEYE_CONFIG_PATH ?? NETWORK_CONFIG_PATH, 'utf8');
    if (parsedConfig?.text !== text) parsedConfig = { text, value: parseYaml(text) ?? {} };
    fileConfig = parsedConfig.value; // only read below
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AppNetworkStateError('Cannot read or parse app network configuration');
    }
  }
  const section = fileConfig && typeof fileConfig === 'object'
    ? (fileConfig as Record<string, unknown>).app_network
    : undefined;
  const appNetwork = section && typeof section === 'object' && !Array.isArray(section)
    ? section as Record<string, unknown>
    : {};
  const environmentPools = process.env.YOUEYE_APP_NETWORK_POOLS
    ?.split(',').map((pool) => pool.trim()).filter(Boolean);
  const environmentExcludedCIDRs = process.env.YOUEYE_APP_NETWORK_EXCLUDED_CIDRS
    ?.split(',').map((cidr) => cidr.trim()).filter(Boolean);
  const filePools = Array.isArray(appNetwork.pools) ? appNetwork.pools.map(String) : [];
  const filePoolsConfigured = filePools.length > 0;
  const pools = environmentPools?.length
    ? environmentPools
    : filePoolsConfigured
      ? filePools
      : [...DEFAULT_APP_NETWORK_POOLS];
  const configuredPrefix = process.env.YOUEYE_APP_NETWORK_PREFIX ?? appNetwork.allocation_prefix;
  return {
    config: validateAppNetworkConfig({
      pools,
      allocationPrefix: configuredPrefix === undefined ? DEFAULT_APP_NETWORK_PREFIX : Number(configuredPrefix),
      excludedCIDRs: environmentExcludedCIDRs?.length
        ? environmentExcludedCIDRs
        : Array.isArray(appNetwork.excluded_cidrs)
          ? appNetwork.excluded_cidrs.map(String)
          : [],
    }),
    explicitPools: Boolean(environmentPools?.length || filePoolsConfigured),
  };
}

async function loadAppNetworkConfig(): Promise<AppNetworkConfig> {
  return (await loadAppNetworkConfigState()).config;
}

const HOST_ROUTE_DEVICE = 'youeye-host-ipv4-routes';
const HOST_ROUTE_PATH = '/host/proc/net/route';
/** The Control Panel's view of the host's IPv4 routes, exactly; Spine creates the container with it (`ControlSpec`). */
export const HOST_ROUTE_VIEW: Readonly<Record<string, string>> = Object.freeze({
  type: 'disk',
  source: '/proc/net/route',
  path: HOST_ROUTE_PATH,
  readonly: 'true',
});

async function hostRouteCIDRs(): Promise<string[]> {
  // The live Session harness runs this production module on the appliance host,
  // where the same host route file is already available at /proc/net/route.
  // Deployed CP never sets this test-only override and uses the owned read-only
  // mount below.
  const routeReadPath = process.env.YOUEYE_TEST_HOST_ROUTE_PATH || HOST_ROUTE_PATH;
  const expectedDevice = { ...HOST_ROUTE_VIEW };
  const response = await incusRequest<{ devices?: Record<string, Record<string, string>> }>(
    'GET',
    '/1.0/instances/youeye-control',
  );
  const instance = assertIncusSuccess(response, 'Read Control Panel host-route view');
  const devices = { ...(instance.devices ?? {}) };
  const existing = devices[HOST_ROUTE_DEVICE];
  if (existing && Object.entries(expectedDevice).some(([key, value]) => existing[key] !== value)) {
    throw new AppNetworkStateError(`Control Panel device ${HOST_ROUTE_DEVICE} is not the owned read-only host route view`);
  }
  if (!existing) {
    devices[HOST_ROUTE_DEVICE] = expectedDevice;
    const patched = await incusRequest('PATCH', '/1.0/instances/youeye-control', { devices });
    await waitForIncusOperation(patched, 60, 'Attach read-only host IPv4 route view');
    const readBack = await incusRequest<{ devices?: Record<string, Record<string, string>> }>(
      'GET',
      '/1.0/instances/youeye-control',
    );
    const observed = assertIncusSuccess(readBack, 'Read back Control Panel host-route view')
      .devices?.[HOST_ROUTE_DEVICE];
    if (!observed || Object.entries(expectedDevice).some(([key, value]) => observed[key] !== value)) {
      throw new AppNetworkStateError('Read-only host IPv4 route view did not read back exactly');
    }
  }
  try {
    return parseProcNetRoute(await readFile(routeReadPath, 'utf8'));
  } catch {
    throw new AppNetworkStateError('Cannot inspect host IPv4 routes');
  }
}

export interface AppNetworkBootstrapResult {
  eligible: boolean;
  changed: boolean;
  selectedPools: string[];
  reason: string;
}

interface AppNetworkBootstrapAssessment extends AppNetworkBootstrapResult {
  desiredConfig?: AppNetworkConfig;
  existingState?: AppNetworkIpamState | null;
}

function externalNetworkCIDRs(networks: IncusNetwork[], routes: string[], excludedCIDRs: string[]): string[] {
  const external = new Set<string>([...routes, ...excludedCIDRs]);
  for (const network of networks) {
    const cidr = networkCIDR(network);
    if (cidr) external.add(cidr);
  }
  return [...external].sort((left, right) => parseCIDR(left).network - parseCIDR(right).network);
}

async function assessEmptyAppNetworkBootstrap(): Promise<AppNetworkBootstrapAssessment> {
  const loaded = await loadAppNetworkConfigState();
  if (loaded.explicitPools) {
    return {
      eligible: false,
      changed: false,
      selectedPools: loaded.config.pools,
      reason: 'An administrator-selected app network pool is already authoritative',
    };
  }

  const [networks, routes, metadataModule, trackerModule] = await Promise.all([
    listIncusNetworks(),
    hostRouteCIDRs(),
    import('../market/metadata'),
    import('../market/install-tracker'),
  ]);
  if (networks.some((network) => isOwnedAppNetwork(network) || /^yeapp\d+$/.test(network.name))) {
    return {
      eligible: false,
      changed: false,
      selectedPools: loaded.config.pools,
      reason: 'An existing app bridge makes automatic pool selection unsafe',
    };
  }

  let existingState: AppNetworkIpamState | null = null;
  try {
    existingState = await readIpamState({ allowInitialize: false });
  } catch (error) {
    if (!(error instanceof AppNetworkStateError)
      || !error.message.startsWith('App network IPAM store is missing')) {
      throw error;
    }
  }
  if ((existingState?.leases.length ?? 0) > 0) {
    return {
      eligible: false,
      changed: false,
      selectedPools: loaded.config.pools,
      reason: 'Durable app network leases already exist',
    };
  }

  const [installedApps, activeInstalls] = await Promise.all([
    metadataModule.listInstalledApps(),
    Promise.resolve(trackerModule.getAllActiveInstalls()),
  ]);
  if (installedApps.length > 0 || activeInstalls.length > 0) {
    return {
      eligible: false,
      changed: false,
      selectedPools: loaded.config.pools,
      reason: 'Installed or active application state makes automatic pool selection unsafe',
    };
  }

  const selectedPools = selectAppNetworkPools(
    APP_NETWORK_POOL_CANDIDATES,
    externalNetworkCIDRs(networks, routes, loaded.config.excludedCIDRs ?? []),
  );
  return {
    eligible: true,
    changed: true,
    selectedPools,
    reason: selectedPools[0] === DEFAULT_APP_NETWORK_POOLS[0]
      ? 'The preferred app network pool is free and will be made durable'
      : `The preferred pool overlaps the host; ${selectedPools[0]} is the first safe bounded candidate`,
    desiredConfig: validateAppNetworkConfig({
      pools: selectedPools,
      allocationPrefix: loaded.config.allocationPrefix,
      excludedCIDRs: loaded.config.excludedCIDRs,
    }),
    existingState,
  };
}

/** Read-only eligibility check used to expose exactly one guarded Health repair. */
export async function canRepairEmptyAppNetworkBootstrap(): Promise<AppNetworkBootstrapResult> {
  const assessment = await assessEmptyAppNetworkBootstrap();
  const { desiredConfig: _, existingState: __, ...result } = assessment;
  void _;
  void __;
  return result;
}

/**
 * Persist a deterministic, collision-free pool before first app-network
 * reconciliation. Mutation is permitted only when every durable/runtime
 * source proves that the app-network installation is empty.
 */
export async function ensureAppNetworkBootstrapConfig(): Promise<AppNetworkBootstrapResult> {
  return withAppNetworkOperationLock('network-bootstrap', 'bootstrap-pool', async () => {
    const assessment = await assessEmptyAppNetworkBootstrap();
    if (!assessment.eligible || !assessment.desiredConfig) {
      const { desiredConfig: _, existingState: __, ...result } = assessment;
      void _;
      void __;
      return result;
    }

    const desired = assessment.desiredConfig;
    const response = await spineClient.patchConfig({
      app_network: {
        pools: desired.pools,
        allocation_prefix: desired.allocationPrefix,
        excluded_cidrs: desired.excludedCIDRs ?? [],
      },
    });
    const stored = (response.config as Record<string, unknown>).app_network;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      throw new AppNetworkStateError('Spine did not read back the persisted app network bootstrap plan');
    }
    const verifiedConfig = await loadAppNetworkConfig();
    if (!sameStringSet(verifiedConfig.pools, desired.pools)
      || verifiedConfig.allocationPrefix !== desired.allocationPrefix) {
      throw new AppNetworkStateError('Persisted app network bootstrap plan does not match the selected pool');
    }

    const nextState = assessment.existingState ?? {
      schema: APP_NETWORK_IPAM_SCHEMA,
      allocationPrefix: desired.allocationPrefix,
      pools: desired.pools,
      leases: [],
      updatedAt: new Date().toISOString(),
    };
    nextState.pools = desired.pools;
    nextState.allocationPrefix = desired.allocationPrefix;
    nextState.updatedAt = new Date().toISOString();
    await writeIpamStateAtomic(nextState);
    await observeAppNetworkState();

    return {
      eligible: true,
      changed: true,
      selectedPools: desired.pools,
      reason: assessment.reason,
    };
  });
}

export async function repairEmptyAppNetworkBootstrap(): Promise<AppNetworkBootstrapResult> {
  return ensureAppNetworkBootstrapConfig();
}

function sameStringSet(left: Iterable<string>, right: Iterable<string>): boolean {
  const a = [...left].sort();
  const b = [...right].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

interface AppNetworkObservation {
  config: AppNetworkConfig;
  state: AppNetworkIpamState;
  networks: IncusNetwork[];
  externalCIDRs: string[];
}

/**
 * Every app's bridge checked against its lease. Each app changes its own bridge under its own lock, so a look while
 * another app is installed or removed can catch a bridge without its lease; what contradicts is looked at once more
 * before anything is refused. (The periodic pass has its own second look, reconcileAppNetworks.)
 */
async function observeAppNetworkState(): Promise<AppNetworkObservation> {
  try {
    return await lookAtAppNetworks();
  } catch (error) {
    if (!(error instanceof AppNetworkStateError)) throw error;
    await new Promise((resolve) => setTimeout(resolve, APP_NETWORK_LOOK_AGAIN_MS));
    return lookAtAppNetworks();
  }
}

/** The wait before that second look: longer than a removal needs between deleting a bridge and giving its lease back. */
const APP_NETWORK_LOOK_AGAIN_MS = 1_500;

async function lookAtAppNetworks(
  options: { reuse?: (network: IncusNetwork) => Promise<boolean> } = {},
): Promise<AppNetworkObservation> {
  const [config, networks, routes] = await Promise.all([
    loadAppNetworkConfig(),
    listIncusNetworks(options.reuse),
    hostRouteCIDRs(),
  ]);
  const managed = networks.filter(isOwnedAppNetwork);
  const state = await readIpamState({
    config,
    allowInitialize: managed.length === 0,
  });
  const leasesByBridge = new Map(state.leases.map((lease) => [lease.bridgeName, lease]));

  for (const network of managed) {
    const lease = leasesByBridge.get(network.name);
    if (!lease) {
      throw new AppNetworkStateError(
        `Managed Incus bridge ${network.name} has no durable ${APP_NETWORK_IPAM_SCHEMA} lease; refusing automatic adoption`,
      );
    }
    assertOwnedNetworkMatchesLease(network, lease);
  }
  for (const network of networks) {
    if (/^yeapp\d+$/.test(network.name) && !isOwnedAppNetwork(network)) {
      throw new AppNetworkStateError(
        `Unowned Incus network name collision ${network.name}; remove or rename it explicitly before app network allocation`,
      );
    }
  }

  const externalCIDRs = new Set<string>();
  for (const network of networks) {
    const cidr = networkCIDR(network);
    if (!cidr) continue;
    const matchingLease = leasesByBridge.get(network.name);
    if (matchingLease && isOwnedAppNetwork(network) && matchingLease.cidr === cidr) continue;
    externalCIDRs.add(cidr);
  }
  for (const route of routes) {
    if (state.leases.some((lease) => lease.cidr === route)) continue;
    externalCIDRs.add(route);
  }
  for (const excludedCIDR of config.excludedCIDRs ?? []) externalCIDRs.add(excludedCIDR);
  for (const pool of config.pools) {
    const overlap = [...externalCIDRs].find((cidr) => cidrOverlaps(pool, cidr));
    if (overlap) {
      throw new AppNetworkStateError(
        `Configured app network pool ${pool} overlaps current route or Incus network ${overlap}`,
      );
    }
  }
  return { config, state, networks, externalCIDRs: [...externalCIDRs] };
}

// ─── Bridge Name Helpers ────────────────────────────────────

/**
 * Get the Incus bridge name for an app.
 * Uses the opaque bridge ID from the IPAM store: `yeapp{N}`.
 * Returns null if the app has no allocated subnet.
 */
export async function getAppBridgeName(appId: string): Promise<string | null> {
  const observation = await observeAppNetworkState();
  return observation.state.leases.find((lease) => lease.appId === appId)?.bridgeName ?? null;
}

/** The app's gateway: its recorded bridge, checked against that lease. Only this bridge is read, not every app's. */
export async function getAppBridgeGatewayIP(appId: string): Promise<string | null> {
  const lease = await readRecordedAppNetworkLease(appId);
  if (!lease) return null;

  const res = await incusRequest<IncusNetwork>('GET', `/1.0/networks/${lease.bridgeName}`);
  const network = assertIncusSuccess(res, `Read app bridge ${lease.bridgeName}`);
  assertOwnedNetworkMatchesLease(network, lease);
  const address = network.config?.['ipv4.address'];
  if (!address || address === 'none') return null;
  return address.split('/')[0] || null;
}

/** Add the logical ID host to a proved, owned bridge without replacing its DNS policy. */
export function appIdentityDnsConfig(current: string | undefined, gateway: string): string | null {
  if (!current || !current.split('\n').some((line) => line.startsWith('server='))) {
    throw new AppNetworkStateError('App bridge has no DNS forwarding policy');
  }
  const lines = current.trimEnd().split('\n');
  const mappings = lines.filter((line) => line.startsWith('address=/id.youeye/'));
  const local = 'local=/id.youeye/';
  const locals = lines.filter((line) => line === local);
  const expected = `address=/id.youeye/${gateway}`;
  if (mappings.length > 1 || locals.length > 1) {
    throw new AppNetworkStateError('App bridge has multiple id.youeye DNS mappings');
  }
  if (mappings.length === 1 && mappings[0] === expected && locals.length === 1) return null;
  const next = lines.map((line) => line === mappings[0] ? expected : line);
  if (mappings.length === 0) next.push(expected);
  // dnsmasq2.86+ forwards unmatched RR types unless this domain is local.
  // An upstream AAAA NXDOMAIN makes musl reject even our valid A answer.
  if (locals.length === 0) next.push(local);
  return next.join('\n');
}

/**
 * One of the box's own names (its domain, the identity host) and the address Pi-hole gives it. `local`: an app bridge
 * answers every type of the name itself (the identity host); without it only the name's A (the domain).
 */
export interface BoxName { name: string; ip: string; local?: boolean }

/**
 * Each write of new box names to the bridges (`writeBoxNamesToAppBridges`) counts here first, so a health pass that
 * read the names before it (`PassBoxNames.read`) leaves them as that write made them instead of putting the old ones
 * back. On `globalThis`: one count per process, however many copies of this module Next.js loads.
 */
const boxNamesWritesKey = Symbol.for('youeye.box-names-writes');
const boxNamesWrites = (globalThis as typeof globalThis & { [boxNamesWritesKey]?: { count: number } })[boxNamesWritesKey] ??= { count: 0 };

/** The box's names a health pass read, and how many box-name writes there had been when it read them. */
interface PassBoxNames { names: readonly BoxName[]; read: number }

const BOX_DNS_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** A box-name line of an app bridge: every `address=` and `local=` line but the ID host's (`appIdentityDnsConfig`). */
function isBoxNameLine(line: string): boolean {
  const match = /^(?:address|local)=\/([^/]*)\//.exec(line);
  return match !== null && match[1] !== 'id.youeye';
}

/**
 * An app bridge's raw.dnsmasq answering the box's own names itself: `address=/<name>/<ip>` for each (the name and
 * every name under it), and `local=/<name>/` for the identity host. dnsmasq 2.86+ sends the AAAA question of an
 * `address=` name upstream, which answers NXDOMAIN for a name outside public DNS (a `.test` or LAN-only domain), and
 * a musl app (Alpine) then gives up on the name; `local=` answers it here with no data, so an app always reaches
 * YouEye ID by name. The domain gets no `local=`: that would answer its MX, TXT and NS empty inside every app (an
 * app checking mail addresses of the owner's own domain, a mail app's own checks); its other questions go to
 * Pi-hole, which answers the AAAA of the box's app addresses with no data itself (its host records,
 * `box-names-dns.ts`). Only app containers ask this dnsmasq, so the household's DNS is not changed. These lines own
 * every `address=`/`local=` line but the ID host's: a renamed domain or a new address replaces the old lines; every
 * other line is kept, in its order. Null when nothing changes.
 */
export function appBoxNamesDnsConfig(current: string | undefined, names: readonly BoxName[]): string | null {
  if (!current || !current.split('\n').some((line) => line.startsWith('server='))) {
    throw new AppNetworkStateError('App bridge has no DNS forwarding policy');
  }
  const wanted: string[] = [];
  const seen = new Set<string>();
  for (const { name, ip, local } of names) {
    if (!BOX_DNS_NAME.test(name) || name === 'id.youeye' || !IPV4.test(ip)) {
      throw new AppNetworkStateError(`Invalid box name for an app bridge: ${name}`);
    }
    if (seen.has(name)) continue;
    seen.add(name);
    wanted.push(`address=/${name}/${ip}`);
    if (local) wanted.push(`local=/${name}/`);
  }
  const lines = current.trimEnd().split('\n');
  const present = lines.filter(isBoxNameLine);
  if (present.length === wanted.length && present.every((line, index) => line === wanted[index])) return null;
  return [...lines.filter((line) => !isBoxNameLine(line)), ...wanted].join('\n');
}

/** A container of an app as its record (or manifest) names it, for its short names on the app's bridge. */
export interface ShortNameContainer {
  /** The manifest name: `main`, or the sidecar's name. */
  name: string;
  /** The Incus instance (`app-<id>-<name>`). */
  containerName: string;
  /** Manifest `aliases:`. */
  aliases?: readonly string[];
}

const SHORT_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The `cname=` lines that let an app's containers reach each other by their manifest names (`redis`, `db`, `main`) and
 * aliases, inside the app only: they live in the app's own bridge's dnsmasq, which answers only its own containers
 * (consumers of a connection and Caddy get no DNS server from it, `connectionDnsConfig`). A name and `<name>.youeye`
 * each point at the container's DHCP name, so they follow its address. An app with one container gets none; `id`
 * (id.youeye is YouEye ID), `localhost`, a box container's name (app-…, youeye-…) or a name given twice never.
 */
export function appShortNameLines(containers: readonly ShortNameContainer[]): string[] {
  if (containers.length < 2) return [];
  const full = new Set(containers.map((container) => container.containerName));
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const container of containers) {
    if (!SHORT_NAME.test(container.containerName)) continue;
    for (const short of [container.name, ...(container.aliases ?? [])]) {
      if (!SHORT_NAME.test(short) || short === 'id' || short === 'localhost' || /^(app|youeye)-/.test(short)
        || full.has(short) || seen.has(short)) continue;
      seen.add(short);
      lines.push(`cname=${short},${container.containerName}`, `cname=${short}.youeye,${container.containerName}.youeye`);
    }
  }
  return lines;
}

/**
 * An app bridge's raw.dnsmasq with its short names (`appShortNameLines`); null when they are already there. These own
 * every `cname=` line of the bridge; every other line is kept as it is, in its order.
 */
export function appNameDnsConfig(current: string | undefined, containers: readonly ShortNameContainer[]): string | null {
  if (!current || !current.split('\n').some((line) => line.startsWith('server='))) {
    throw new AppNetworkStateError('App bridge has no DNS forwarding policy');
  }
  const lines = current.trimEnd().split('\n');
  const wanted = appShortNameLines(containers);
  const present = lines.filter((line) => line.startsWith('cname='));
  if (present.length === wanted.length && present.every((line, index) => line === wanted[index])) return null;
  return [...lines.filter((line) => !line.startsWith('cname=')), ...wanted].join('\n');
}

/**
 * This process's raw.dnsmasq writes, one at a time per bridge (each reads, changes, writes and reads back). One queue
 * per process, on `globalThis`: Next.js can load this module more than once (instrumentation and each route
 * bundle), and two module-local queues let two writers on one bridge drop each other's line.
 */
const bridgeDnsWritesKey = Symbol.for('youeye.bridge-dns-writes');
const bridgeDnsWritesGlobal = globalThis as typeof globalThis & { [bridgeDnsWritesKey]?: Map<string, Promise<unknown>> };
const bridgeDnsWrites = bridgeDnsWritesGlobal[bridgeDnsWritesKey] ??= new Map<string, Promise<unknown>>();

async function withBridgeDnsLock<T>(bridgeName: string, work: () => Promise<T>): Promise<T> {
  const run = (bridgeDnsWrites.get(bridgeName) ?? Promise.resolve()).catch(() => undefined).then(work);
  const tail = run.catch(() => undefined);
  bridgeDnsWrites.set(bridgeName, tail);
  try {
    return await run;
  } finally {
    if (bridgeDnsWrites.get(bridgeName) === tail) bridgeDnsWrites.delete(bridgeName);
  }
}

/**
 * Change a proved, owned app bridge's raw.dnsmasq (`change` returns null for no change). A `known` snapshot that needs
 * no change costs no request; otherwise the bridge is read again under the lock, so writes of this process never lose
 * each other's lines. Incus restarts the bridge's dnsmasq on a change (leases are kept). Returns true when it wrote.
 */
async function updateAppBridgeDns(
  lease: AppNetworkLease,
  change: (current: string | undefined) => string | null,
  what: string,
  known?: IncusNetwork,
): Promise<boolean> {
  if (known) {
    assertOwnedNetworkMatchesLease(known, lease);
    if (change(known.config?.['raw.dnsmasq']) === null) return false;
  }
  return withBridgeDnsLock(lease.bridgeName, async () => {
    const read = async (label: string) => {
      const network = assertIncusSuccess(
        await incusRequest<IncusNetwork>('GET', `/1.0/networks/${lease.bridgeName}`, undefined, { timeout: NETWORK_OBJECT_TIMEOUT_MS }),
        `${label} ${what} on ${lease.bridgeName}`,
      );
      assertOwnedNetworkMatchesLease(network, lease);
      return network.config?.['raw.dnsmasq'];
    };
    const next = change(await read('Read'));
    if (next === null) return false;
    const patched = await incusRequest('PATCH', `/1.0/networks/${lease.bridgeName}`, {
      config: { 'raw.dnsmasq': next },
    }, { timeout: NETWORK_OBJECT_TIMEOUT_MS });
    await waitForIncusOperation(patched, 60, `${what} on ${lease.bridgeName}`);
    if (await read('Read back') !== next) {
      throw new AppNetworkStateError(`App bridge ${lease.bridgeName} DNS read-back mismatch (${what})`);
    }
    return true;
  });
}

/**
 * The ID host, Caddy's DNS and route rules (see `connectionDnsConfig`), the app's short names (`appShortNameLines`,
 * from its record) and the box's names (`appBoxNamesDnsConfig`, as Pi-hole had them at the start of the pass, unless
 * new ones were written to the bridges since) on an
 * app bridge that predates any of them. A bridge that gets its route line now (the first pass
 * after the update to 0.6.24) has its running consumers' routes checked once, in the background
 * (`checkConnectionRoutes`): Incus started them before the line was there.
 */
async function reconcileAppBridgeDns(
  network: IncusNetwork,
  lease: AppNetworkLease,
  containers: readonly ShortNameContainer[],
  boxNames: PassBoxNames | null,
): Promise<void> {
  const hadRouteOption = hasConnectionRouteOption(network.config?.['raw.dnsmasq']);
  const wrote = await updateAppBridgeDns(lease, (current) => {
    const identity = appIdentityDnsConfig(current, lease.gateway);
    const connection = connectionDnsConfig(identity ?? current, { add: [CADDY_CONTAINER] }, lease.gateway) ?? identity;
    const named = appNameDnsConfig(connection ?? current, containers) ?? connection;
    // Pi-hole unreadable this pass (null), or new names written since the pass read them: the box's names stay as the
    // bridge has them.
    const fresh = boxNames && boxNames.read === boxNamesWrites.count ? boxNames.names : null;
    return (fresh ? appBoxNamesDnsConfig(named ?? current, fresh) : null) ?? named;
  }, 'App network DNS', network);
  if (wrote && !hadRouteOption) {
    const own = containers.map((container) => container.containerName);
    void checkConnectionRoutes(lease, own).catch((error) => {
      console.warn(`[app-network] The routes of the apps connected to ${lease.appId} could not be checked: ${describeErrorChainForLog(error)}`);
    });
  }
}

/**
 * The consumers of `lease`'s network that run now (every instance on it but the app's own containers): each took its
 * connection NIC's lease before the network gave connection NICs no default route (`connectionRouteOption`), so that
 * NIC may hold its default route. Each gets the default-route repair once (`checkRoute`); an app whose image has no
 * `ip` and whose replies don't come back is restarted once, when nobody holds it (`scheduleAppRouteRestart`). Caddy is
 * repaired, never restarted. Returns the containers checked.
 */
export async function checkConnectionRoutes(lease: Pick<AppNetworkLease, 'appId' | 'bridgeName'>, own: readonly string[]): Promise<string[]> {
  const network = await incusRequest<IncusNetwork>('GET', `/1.0/networks/${lease.bridgeName}`, undefined, { timeout: NETWORK_OBJECT_TIMEOUT_MS });
  if (network.type === 'error') throw new Error(`Read app network ${lease.bridgeName} failed: ${network.error || network.status}`);
  const names = [...new Set((network.metadata?.used_by ?? []).map(instanceNameFromUsedBy).filter((name): name is string => Boolean(name)))]
    .filter((name) => !own.includes(name));
  const checked: string[] = [];
  const { defaultRouteGuard } = await import('./default-route-watch');
  const guard = await defaultRouteGuard();
  for (const name of names) {
    const read = await incusRequest<{ status?: string; config?: Record<string, string> }>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
    if (read.type === 'error' || read.metadata?.status !== 'Running') continue;
    checked.push(name);
    const outcome = await guard.checkRoute(name, `${lease.appId}'s network gives connections no default route now`);
    const appId = read.metadata?.config?.['user.youeye.app_id'];
    if (outcome === 'needs-restart' && appId && name !== CADDY_CONTAINER) {
      const { scheduleAppRouteRestart } = await import('../bridges/dns-repair');
      scheduleAppRouteRestart(appId, name, lease.appId);
    }
  }
  return checked;
}

/**
 * Write the app's short names on its bridge: `containers` (an update, before it starts the new release), else from its
 * record (after an update, which may have rolled back). The health pass does the same for every app from its record.
 * No active network: nothing to do. Returns true when the bridge changed.
 */
export async function writeAppShortNames(appId: string, containers?: readonly ShortNameContainer[]): Promise<boolean> {
  const lease = await readRecordedAppNetworkLease(appId);
  if (!lease || lease.state !== 'active') return false;
  let wanted = containers;
  if (!wanted) {
    const { readInstallMetadata } = await import('../market/metadata');
    wanted = (await readInstallMetadata(appId))?.containers;
  }
  if (!wanted?.length) return false;
  const names = wanted;
  return updateAppBridgeDns(lease, (current) => appNameDnsConfig(current, names), 'App short names');
}

/**
 * The box's names (`appBoxNamesDnsConfig`) on every active app bridge, after Pi-hole's lines for them changed (a new
 * domain, a new address). Each bridge is written under its app's lifecycle and network lock, its lease read again
 * there, as the health pass's repairs are; an app busy with its own work (an update, a removal) is not waited for,
 * also when the caller is a user operation that waits for busy apps (`noWait`: a domain change is not held up). A
 * bridge that fails or is busy is named in `failed` and left for the health pass, which writes the same lines.
 * Returns the bridges changed and those that failed.
 */
export async function writeBoxNamesToAppBridges(names: readonly BoxName[]): Promise<{ changed: string[]; failed: string[] }> {
  boxNamesWrites.count += 1;
  const observation = await observeAppNetworkState();
  const changed: string[] = [];
  const failed: string[] = [];
  for (const lease of observation.state.leases) {
    if (lease.state !== 'active') continue;
    try {
      const wrote = await withAppLifecycle(lease.appId, () => withAppNetworkOperationLock(lease.appId, 'box-names', async () => {
        const state = await readIpamState({ config: await loadAppNetworkConfig(), allowInitialize: false });
        const current = state.leases.find((candidate) => candidate.appId === lease.appId);
        if (!current || current.state !== 'active' || current.operationId !== lease.operationId
          || current.bridgeName !== lease.bridgeName || current.cidr !== lease.cidr) return false;
        return updateAppBridgeDns(current, (raw) => appBoxNamesDnsConfig(raw, names), 'Box names DNS');
      }), { automatic: true, noWait: true });
      if (wrote) changed.push(lease.appId);
    } catch (error) {
      failed.push(lease.appId);
      console.warn(`[app-network] The box's names on ${lease.bridgeName} (${lease.appId}): ${describeErrorChainForLog(error)}`);
    }
  }
  return { changed, failed };
}

/**
 * Make `targetAppId`'s network hand out (`withheld` false) or withhold (true) its DNS server to the consumer of a
 * connection to it (`connectionDnsConfig`). Withholding needs the target's active lease; without one there is
 * no network to change, and nothing is done. Returns true when the bridge changed.
 */
async function setConnectionDns(consumerContainer: string, targetAppId: string, withheld: boolean): Promise<boolean> {
  const lease = await readRecordedAppNetworkLease(targetAppId);
  if (!lease || (withheld && lease.state !== 'active')) return false;
  const change = withheld ? { add: [consumerContainer] } : { remove: [consumerContainer] };
  return updateAppBridgeDns(
    lease,
    (current) => connectionDnsConfig(current, change, lease.gateway),
    `${withheld ? 'Withhold' : 'Hand out'} DNS ${withheld ? 'from' : 'to'} ${consumerContainer}`,
  );
}

/** Check if a bridge exists. */
async function bridgeExists(name: string): Promise<boolean> {
  const res = await incusRequest('GET', `/1.0/networks/${name}`, undefined, { timeout: NETWORK_OBJECT_TIMEOUT_MS });
  if (res.type === 'error' || res.status_code >= 400) {
    if (res.error_code === 404 || res.status_code === 404) return false;
    throw new Error(`Observe Incus bridge ${name} failed: ${res.error || res.status}`);
  }
  return true;
}

// ─── Core Bridge Operations ─────────────────────────────────

/**
 * Create a per-app bridge network.
 *
 * Creates an Incus managed bridge with:
 * - Unique /27 subnet from one or more configured private pools
 * - DNS domain "youeye" (same as incusbr0 — container names are globally unique)
 * - DNS forwarding to pihole via raw.dnsmasq
 * - Optional NAT for internet access
 */
export async function createAppNetwork(
  appId: string,
  options: {
    nat?: boolean; operationId?: string; requiredAddresses?: number; installationId?: string;
    /** A restore checked the install gate before it changed anything (`RestoreOptions.criticalIssuesChecked`). */
    criticalIssuesChecked?: boolean;
    /** The app's containers, for their short names (`appShortNameLines`). */
    containers?: readonly ShortNameContainer[];
  } = {},
): Promise<{ bridgeName: string; subnet: number; subnetCIDR: string }> {
  if (!options.criticalIssuesChecked) await assertNoCriticalIssues(`Install ${appId}`, appId, INSTALL_GATE_IGNORED_ISSUES);
  const observation = await observeAppNetworkState();

  // Use static IP for pihole DNS forwarding (deterministic, survives restarts)
  const piholeIP = await getSystemStaticIP('youeye-pihole') || await getContainerIP('youeye-pihole');
  if (!piholeIP) {
    throw new Error(
      'Cannot create app network: Pi-Hole IP was not found, so app DNS forwarding cannot be configured'
    );
  }

  const operationId = options.operationId ?? `app-network-${appId}-${randomUUID()}`;
  const requiredAddresses = options.requiredAddresses ?? 8;
  const observedBridgeNames = observation.networks.map((network) => network.name);
  const lease = await mutateIpamState(
    { config: observation.config, allowInitialize: observation.state.leases.length === 0 },
    (state) => reserveLease(state, {
      appId,
      operationId,
      requiredAddresses,
      observedBridgeNames,
      excludedCIDRs: observation.externalCIDRs,
    }),
  );
  const prefix = parseCIDR(lease.cidr).prefix;
  const gatewayIP = `${lease.gateway}/${prefix}`;

  const config: Record<string, string> = {
    'ipv4.address': gatewayIP,
    'ipv4.dhcp': 'true',
    'ipv4.nat': options.nat ? 'true' : 'false',
    'ipv6.address': 'none',
    'dns.domain': 'youeye',
    [OWNERSHIP_KIND_KEY]: OWNERSHIP_KIND,
    [OWNERSHIP_APP_KEY]: appId,
    [OWNERSHIP_CIDR_KEY]: lease.cidr,
    [OWNERSHIP_OPERATION_KEY]: lease.operationId,
    // The installation that owns the bridge (same tag as its instances and volumes).
    ...(options.installationId ? { [OWNERSHIP_INSTALLATION_KEY]: options.installationId } : {}),
  };

  // Forward unresolved DNS queries to Pi-Hole. This is a hard invariant for
  // app networks so per-app DNS policy and local rewrites are always applied.
  // Keep the app's OIDC issuer stable when IPAM reallocates its bridge. The
  // local dnsmasq answers this name before forwarding other names to Pi-hole.
  // Caddy, on every app network, gets no DNS server and no default route from it (`connectionDnsConfig`).
  config['raw.dnsmasq'] = `server=${piholeIP}`;
  config['raw.dnsmasq'] += `\naddress=/id.youeye/${lease.gateway}\nlocal=/id.youeye/`;
  config['raw.dnsmasq'] += `\n${connectionDnsLine(CADDY_CONTAINER)}\n${CONNECTION_DNS_OPTION}\n${connectionRouteOption(lease.gateway)}`;
  // The app's containers reach each other by their manifest names (`redis`, `main`) and aliases.
  for (const line of appShortNameLines(options.containers ?? [])) config['raw.dnsmasq'] += `\n${line}`;
  // The box's own names, answered here with no AAAA data (`appBoxNamesDnsConfig`). Pi-hole unreadable: the bridge
  // forwards them to Pi-hole until the health pass adds them.
  const boxNames = await (await import('../apps/box-names-dns')).readBoxNameAddresses();
  if (boxNames) config['raw.dnsmasq'] = appBoxNamesDnsConfig(config['raw.dnsmasq'], boxNames) ?? config['raw.dnsmasq'];

  try {
    if (!(await bridgeExists(lease.bridgeName))) {
      const created = await incusRequest('POST', '/1.0/networks', {
        name: lease.bridgeName,
        description: `YouEye app network: ${appId}`,
        type: 'bridge',
        config,
      }, { timeout: 180_000 });
      await waitForIncusOperation(created, 300, `Create app bridge ${lease.bridgeName}`);
    }
    const readBack = await incusRequest<IncusNetwork>(
      'GET',
      `/1.0/networks/${lease.bridgeName}`,
      undefined,
      { timeout: NETWORK_OBJECT_TIMEOUT_MS },
    );
    const network = assertIncusSuccess(readBack, `Read back app bridge ${lease.bridgeName}`);
    assertOwnedNetworkMatchesLease(network, lease);
    for (const [key, value] of Object.entries(config)) {
      if (network.config?.[key] !== value) {
        throw new AppNetworkStateError(
          `App bridge ${lease.bridgeName} read-back mismatch for ${key}: expected ${value}, got ${network.config?.[key] ?? 'missing'}`,
        );
      }
    }
    await resolveIssue(`${NETWORK_ISSUE_PREFIX}.${appId}`);
    console.log(`[app-network] Created bridge ${lease.bridgeName} (${lease.cidr}, nat=${options.nat ?? false})`);
    return { bridgeName: lease.bridgeName, subnet: lease.bridgeId, subnetCIDR: lease.cidr };
  } catch (error) {
    let retained = false;
    try {
      retained = await bridgeExists(lease.bridgeName);
    } catch {
      retained = true;
    }
    await mutateIpamState({ config: observation.config, allowInitialize: false }, (state) => {
      if (retained) {
        transitionLease(state, appId, 'cleanup_pending', {
          operationId: lease.operationId,
          failure: { stage: 'create', message: 'Bridge creation or exact read-back failed', observedAt: new Date().toISOString() },
        });
      } else {
        releaseLease(state, appId);
      }
    });
    await observeIssue({
      id: `${NETWORK_ISSUE_PREFIX}.${appId}`,
      severity: retained ? 'critical' : 'error',
      source: 'app-network',
      title: retained ? `App network cleanup required for ${appId}` : `App network creation failed for ${appId}`,
      body: retained
        ? `Bridge ${lease.bridgeName} (${lease.cidr}) may remain after a failed create and is retained as cleanup_pending.`
        : `Bridge creation failed before a network remained; the reserved lease was released safely.`,
      fixable: true,
      repairFn: 'reconcile-apps',
      learnMore: '/settings/system/health',
      debounce: 1,
    });
    throw error;
  }
}

export async function preflightAppNetwork(
  appId: string,
  options: { requiredAddresses: number; criticalIssuesChecked?: boolean },
): Promise<{ bridgeName: string; subnetCIDR: string; gateway: string }> {
  if (!options.criticalIssuesChecked) await assertNoCriticalIssues(`Install ${appId}`, appId, INSTALL_GATE_IGNORED_ISSUES);
  const observation = await observeAppNetworkState();
  const existing = observation.state.leases.find((lease) => lease.appId === appId);
  if (existing) {
    throw new AppNetworkOperationConflictError(
      existing.state === 'cleanup_pending'
        ? `App ${appId} has cleanup pending for ${existing.bridgeName} (${existing.cidr}); run the supported repair before retrying`
        : `App ${appId} already owns ${existing.bridgeName} (${existing.cidr}) in ${existing.state} state`,
    );
  }
  const trial = structuredClone(observation.state);
  const lease = reserveLease(trial, {
    appId,
    operationId: `preflight-${randomUUID()}`,
    requiredAddresses: options.requiredAddresses,
    observedBridgeNames: observation.networks.map((network) => network.name),
    excludedCIDRs: observation.externalCIDRs,
  });
  return { bridgeName: lease.bridgeName, subnetCIDR: lease.cidr, gateway: lease.gateway };
}

/** The app's lease as recorded in the IPAM store, without reconciling it against Incus. */
async function readRecordedAppNetworkLease(appId: string): Promise<AppNetworkLease | null> {
  const config = await loadAppNetworkConfig();
  const state = await readIpamState({ config, allowInitialize: false });
  return state.leases.find((lease) => lease.appId === appId) ?? null;
}

/** An app's own network (its addresses and gateway) as recorded; null when it has none. */
export async function recordedAppNetwork(appId: string): Promise<{ cidr: string; gateway: string } | null> {
  const lease = await readRecordedAppNetworkLease(appId);
  return lease ? { cidr: lease.cidr, gateway: lease.gateway } : null;
}

/** The proxy address recorded on an app's bridge (PROXY_ADDRESS_KEY); undefined when there is none, or it is no host of it. */
function recordedProxyAddress(network: IncusNetwork, lease: AppNetworkLease): string | undefined {
  const address = network.config?.[PROXY_ADDRESS_KEY];
  if (!address) return undefined;
  try {
    return checkAppAddress(address, lease);
  } catch {
    return undefined;
  }
}

/**
 * `${app.proxy_address}`: the one address requests of the box's reverse proxy come from on the app's own network. Null
 * unless the app's bridge records one, Caddy's NIC on that bridge is fixed to it and the bridge's DHCP server holds it
 * for nobody else, so a template never renders an address that another container has or could get. Reads only;
 * `reserveAppProxyAddress` makes it.
 */
export async function provedAppProxyAddress(appId: string): Promise<string | null> {
  const lease = await readRecordedAppNetworkLease(appId);
  if (!lease) return null;
  const network = assertIncusSuccess(
    await incusRequest<IncusNetwork>('GET', `/1.0/networks/${lease.bridgeName}`), `Read app bridge ${lease.bridgeName}`);
  assertOwnedNetworkMatchesLease(network, lease);
  const address = recordedProxyAddress(network, lease);
  if (!address) return null;
  const caddy = await readCaddyInstance();
  const nic = caddy.devices[`net-${appId}`];
  if (nic?.type !== 'nic' || nic.network !== lease.bridgeName || nic['ipv4.address'] !== address) return null;
  return heldByAnother(await readBridgeLeases(lease.bridgeName), address, caddyAppMac(caddy, appId)) ? null : address;
}

async function readBridgeLeases(bridgeName: string): Promise<BridgeLease[]> {
  return assertIncusSuccess(await incusRequest<BridgeLease[]>('GET', `/1.0/networks/${bridgeName}/leases`),
    `Read the leases of ${bridgeName}`) ?? [];
}

/** The MAC address of Caddy's NIC on the app's bridge ('' without that NIC). */
function caddyAppMac(caddy: { config?: Record<string, string> }, appId: string): string {
  return caddy.config?.[`volatile.net-${appId}.hwaddr`] ?? '';
}

export async function getAppNetworkLease(appId: string): Promise<AppNetworkLease | null> {
  const observation = await observeAppNetworkState();
  return observation.state.leases.find((lease) => lease.appId === appId) ?? null;
}

export async function markAppNetworkActive(appId: string): Promise<AppNetworkLease> {
  const config = await loadAppNetworkConfig();
  const state = await readIpamState({ config, allowInitialize: false });
  const lease = state.leases.find((candidate) => candidate.appId === appId);
  if (!lease) throw new AppNetworkStateError(`Cannot activate app network for ${appId}: no lease exists`);
  const response = await incusRequest<IncusNetwork>(
    'GET',
    `/1.0/networks/${lease.bridgeName}`,
    undefined,
    { timeout: NETWORK_OBJECT_TIMEOUT_MS },
  );
  const network = assertIncusSuccess(response, `Read app bridge ${lease.bridgeName} before activation`);
  assertOwnedNetworkMatchesLease(network, lease);
  return mutateIpamState({ config, allowInitialize: false }, (current) =>
    transitionLease(current, appId, 'active', { operationId: lease.operationId }),
  );
}

/**
 * A removal's requested mode, kept in its lease's failure stage (`<stage>-keep-data` / `<stage>-delete-data`), so the
 * pass that finishes it keeps or deletes the data as the user asked. No new field: the stage is a
 * free string. A stage without a mode (written before, or by another path) finishes nothing on its own.
 */
export function removalStage(stage: string, keepData: boolean): string {
  return `${stage}-${keepData ? 'keep-data' : 'delete-data'}`;
}

export function removalModeOf(stage: string | undefined): 'keep-data' | 'delete-data' | null {
  if (stage?.endsWith('-keep-data')) return 'keep-data';
  if (stage?.endsWith('-delete-data')) return 'delete-data';
  return null;
}

/**
 * The stage a failed attempt's end mark writes: never a keep-data mode turned into delete-data. A keep
 * request recorded meanwhile (also one refused because the app was busy) is newer than the failing delete attempt;
 * only an admitted delete request's own start (recordRemovalMode, under the lock) turns keep into delete. A keep
 * request made while the lease was still active (a first attempt running) is kept as `keepRequestedAt`, which the
 * end mark turns into keep-data (markAppNetworkCleanupPending).
 */
export function nextRemovalStage(existing: string | undefined, incoming: string): string {
  return removalModeOf(incoming) === 'delete-data' && removalModeOf(existing) === 'keep-data' ? existing! : incoming;
}

/** Whether a keep-data request is on this lease from `since` on (ms): its mode, or a keep asked while it was active. */
function keepRecordedSince(lease: AppNetworkLease, since: number): boolean {
  if (removalModeOf(lease.failure?.stage) === 'keep-data' && Date.parse(lease.failure!.observedAt) >= since) return true;
  return !!lease.keepRequestedAt && Date.parse(lease.keepRequestedAt) >= since;
}

/**
 * What a removal request writes on its app's lease, decided from one read of it: `write` changes the
 * lease (inside the IPAM write lock), `recorded` says whether the request's mode is on record afterwards.
 * - cleanup_pending (an earlier attempt failed): the request's mode becomes the lease's stage.
 * - active (no attempt failed yet, maybe one is running): a keep is stored as `keepRequestedAt`; a delete clears an
 *   older one.
 * - A delete-data request admitted at `since` never overwrites a keep asked after that: the keep is the user's latest.
 * - reserved (an install is running) or no lease: nothing to record on.
 */
function removalModeWrite(
  lease: AppNetworkLease | undefined,
  keepData: boolean,
  since: number | undefined,
): { write: ((lease: AppNetworkLease, state: AppNetworkIpamState) => void) | null; recorded: boolean } {
  if (!lease) return { write: null, recorded: false };
  const stage = removalStage('uninstall', keepData);
  if (!keepData && since !== undefined && keepRecordedSince(lease, since)) return { write: null, recorded: false };
  if (lease.state === 'cleanup_pending') {
    // A keep is always written, also over the same stage: its time (`observedAt`) is what a removal that started
    // earlier compares (keepRecordedSince, keepAskedSince). A delete over the same stage changes nothing.
    const stale = !keepData && lease.keepRequestedAt !== undefined;
    if (!keepData && lease.failure?.stage === stage && !stale) return { write: null, recorded: true };
    return {
      recorded: true,
      write: (current, state) => {
        if (!keepData) delete current.keepRequestedAt;
        transitionLease(state, current.appId, 'cleanup_pending', {
          operationId: current.operationId,
          failure: { stage, message: 'The removal was asked again', observedAt: new Date().toISOString() },
        });
      },
    };
  }
  if (lease.state !== 'active') return { write: null, recorded: false };
  if (keepData) {
    return {
      recorded: true,
      write: (current, state) => {
        current.keepRequestedAt = new Date().toISOString();
        state.updatedAt = current.keepRequestedAt;
      },
    };
  }
  if (lease.keepRequestedAt === undefined) return { write: null, recorded: true };
  return {
    recorded: true,
    write: (current, state) => {
      delete current.keepRequestedAt;
      state.updatedAt = new Date().toISOString();
    },
  };
}

/**
 * A removal request records its mode on its app's lease: otherwise a retry that stops early leaves the
 * earlier attempt's mode, and the reconcile pass would finish it in that mode. A keep asked while a first attempt
 * runs (the lease still active) is kept too, so that attempt's data steps skip and its end mark says keep-data.
 * The lease is read again inside the IPAM write lock: a request recorded lock-free in between is never
 * overwritten from an older read. `since`: when an admitted delete-data request started; a keep
 * recorded after it stays. Answers whether the request's mode is on record (the busy reply says so).
 */
export async function recordRemovalMode(appId: string, keepData: boolean, options: { since?: number } = {}): Promise<boolean> {
  // A delete may release the lease before its final verification. Keep a
  // synchronous signal through that window, even when the caller gets busy.
  if (keepData && isRemovalRequested(appId)) liveKeeps.set(appId, Date.now());
  const config = await loadAppNetworkConfig();
  const state = await readIpamState({ config, allowInitialize: false });
  const first = removalModeWrite(state.leases.find((candidate) => candidate.appId === appId), keepData, options.since);
  if (!first.write) return first.recorded;
  return mutateIpamState({ config, allowInitialize: false }, (current) => {
    const lease = current.leases.find((candidate) => candidate.appId === appId);
    const now = removalModeWrite(lease, keepData, options.since);
    if (lease && now.write) now.write(lease, current);
    return now.recorded;
  });
}

/**
 * Whether a keep-data request came in for this app since a removal was asked at `startedAt` (ms): a keep-data
 * mode recorded since then, or a keep asked since then while the lease was active. The container and data steps
 * (instances, database, volumes, secrets, adopted copies) of a removal that deletes data ask this right before they
 * start and skip when it says yes. An older keep-data mode is not this removal's business: a delete-data request
 * replaced it when admitted, the reconcile pass read it as its mode, and an interrupted install's cleanup ignores it.
 * A store that cannot be read answers yes: data is never deleted on a guess.
 */
export async function keepAskedSince(appId: string, startedAt: number): Promise<boolean> {
  try {
    const config = await loadAppNetworkConfig();
    const state = await readIpamState({ config, allowInitialize: false });
    const lease = state.leases.find((candidate) => candidate.appId === appId);
    return (liveKeeps.get(appId) ?? -1) >= startedAt || (!!lease && keepRecordedSince(lease, startedAt));
  } catch (error) {
    console.error(`[app-network] ${appId}: whether a keep was asked could not be read, its data is kept: `
      + describeErrorChainForLog(error));
    return true;
  }
}

/** The unresolved entry of a removal whose data steps skipped because a keep came in meanwhile. */
export function keptDuringRemoval(appId: string): string {
  return `data:${appId}:kept, a keep request came in during the removal`;
}

/**
 * A keep-data removal refused busy carries whether its keep was recorded (`recordRemovalMode` before the locks), so
 * the reply can say so.
 */
const keepRecordedKey = Symbol.for('youeye.removal-keep-recorded');

type KeepRecordedNote = { [keepRecordedKey]?: boolean };

export function noteKeepRecorded(error: unknown, recorded: boolean): void {
  if (typeof error === 'object' && error !== null) (error as KeepRecordedNote)[keepRecordedKey] = recorded;
}

export function keepRecordedOf(error: unknown): boolean | undefined {
  return typeof error === 'object' && error !== null ? (error as KeepRecordedNote)[keepRecordedKey] : undefined;
}

/**
 * Removal requests (an uninstall, or `youeye app remove --force`) this process is running or holding for the locks,
 * per app. The reconcile pass never finishes a removal while one is: that request
 * is the user's latest, and the lease may not show its mode yet (a keep request made during a first attempt, or one
 * still waiting for the inventory lock, which no lifecycle wait registers).
 */
const removalRequestsKey = Symbol.for('youeye.app-removal-requests');
const liveKeepsKey = Symbol.for('youeye.app-removal-keeps');
const removalRequestsGlobal = globalThis as typeof globalThis & {
  [removalRequestsKey]?: Map<string, number>;
  [liveKeepsKey]?: Map<string, number>;
};
const liveKeeps = removalRequestsGlobal[liveKeepsKey] ??= new Map<string, number>();
const removalRequests = removalRequestsGlobal[removalRequestsKey] ??= new Map<string, number>();

export async function withRemovalRequest<T>(appId: string, work: () => Promise<T>): Promise<T> {
  removalRequests.set(appId, (removalRequests.get(appId) ?? 0) + 1);
  try {
    return await work();
  } finally {
    const left = (removalRequests.get(appId) ?? 1) - 1;
    if (left > 0) removalRequests.set(appId, left);
    else {
      removalRequests.delete(appId);
      liveKeeps.delete(appId);
    }
  }
}

export function isRemovalRequested(appId: string): boolean {
  return (removalRequests.get(appId) ?? 0) > 0;
}

/** Apps whose unfinished removal the reconcile pass already logged. */
const unfinishedRemovalsLogged = new Set<string>();

export async function markAppNetworkCleanupPending(
  appId: string,
  stage: string,
  error: unknown,
): Promise<AppNetworkLease | null> {
  console.error(`[app-network] ${appId} network cleanup pending after ${stage}: ${describeErrorChainForLog(error)}`);
  const config = await loadAppNetworkConfig();
  const state = await readIpamState({ config, allowInitialize: false });
  if (!state.leases.some((candidate) => candidate.appId === appId)) return null;
  // The next stage comes from the lease as read inside the IPAM write lock: a keep request recorded lock-free after
  // an earlier read is never overwritten with delete-data.
  const updated = await mutateIpamState({ config, allowInitialize: false }, (current) => {
    const lease = current.leases.find((candidate) => candidate.appId === appId);
    if (!lease) return null;
    let nextStage = lease.state === 'cleanup_pending' ? nextRemovalStage(lease.failure?.stage, stage) : stage;
    // A keep-data mode keeps the time it was asked (`observedAt`), which a removal asked later compares
    // (keepRecordedSince): a keep carried over from the lease keeps its time, not this mark's.
    let observedAt = new Date().toISOString();
    if (lease.state === 'cleanup_pending' && removalModeOf(nextStage) === 'keep-data'
      && removalModeOf(lease.failure?.stage) === 'keep-data' && lease.failure?.observedAt) {
      observedAt = lease.failure.observedAt;
    }
    // A keep asked while this attempt ran (the lease was active) wins over its delete-data: the attempt's data steps
    // skipped for it, and the reconcile pass finishes the removal keeping the data. The mark consumes it.
    // (Only an active lease carries `keepRequestedAt`; its keep-data mode then gets the time the keep was asked.)
    if (lease.keepRequestedAt !== undefined) {
      if (removalModeOf(nextStage) === 'delete-data') nextStage = nextStage.replace(/-delete-data$/, '-keep-data');
      if (removalModeOf(nextStage) === 'keep-data') observedAt = lease.keepRequestedAt;
      delete lease.keepRequestedAt;
    }
    return transitionLease(current, appId, 'cleanup_pending', {
      operationId: lease.operationId,
      failure: { stage: nextStage, message: 'Cleanup did not reach all verified postconditions', observedAt },
    });
  });
  if (!updated) return null;
  await observeIssue({
    id: `${NETWORK_ISSUE_PREFIX}.${appId}`,
    severity: 'critical',
    source: 'app-network',
    title: `App network cleanup required for ${appId}`,
    body: `Lease ${updated.bridgeName} (${updated.cidr}) is retained cleanup_pending after ${stage}. It is not reusable until supported reconciliation verifies complete cleanup.`,
    fixable: true,
    repairFn: 'reconcile-apps',
    learnMore: '/settings/system/health',
    debounce: 1,
  });
  return updated;
}

/**
 * Delete a per-app bridge network and free its subnet.
 * Bridge must have no containers attached (delete containers first).
 */
export async function deleteAppNetwork(appId: string): Promise<void> {
  const config = await loadAppNetworkConfig();
  const state = await readIpamState({ config, allowInitialize: false });
  const lease = state.leases.find((candidate) => candidate.appId === appId);
  if (!lease) return;
  await mutateIpamState({ config, allowInitialize: false }, (current) => {
    transitionLease(current, appId, 'cleanup_pending', {
      operationId: lease.operationId,
      failure: { stage: 'delete', message: 'Network deletion in progress', observedAt: new Date().toISOString() },
    });
  });
  try {
    if (await bridgeExists(lease.bridgeName)) {
      const deleted = await incusRequest(
        'DELETE',
        `/1.0/networks/${lease.bridgeName}`,
        undefined,
        { timeout: 180_000 },
      );
      await waitForIncusOperation(deleted, 300, `Delete app bridge ${lease.bridgeName}`);
    }
    if (await bridgeExists(lease.bridgeName)) {
      throw new Error(`Incus bridge ${lease.bridgeName} still exists after delete completed`);
    }
    await mutateIpamState({ config, allowInitialize: false }, (current) => {
      releaseLease(current, appId);
    });
    await resolveIssue(`${NETWORK_ISSUE_PREFIX}.${appId}`);
    console.log(`[app-network] Deleted bridge ${lease.bridgeName} and released ${lease.cidr}`);
  } catch {
    await mutateIpamState({ config, allowInitialize: false }, (current) => {
      transitionLease(current, appId, 'cleanup_pending', {
        operationId: lease.operationId,
        failure: { stage: 'delete', message: 'Bridge absence could not be verified after deletion', observedAt: new Date().toISOString() },
      });
    });
    await observeIssue({
      id: `${NETWORK_ISSUE_PREFIX}.${appId}`,
      severity: 'critical',
      source: 'app-network',
      title: `App network cleanup required for ${appId}`,
      body: `Bridge ${lease.bridgeName} (${lease.cidr}) could not be verified absent. Its lease remains cleanup_pending and cannot be reused.`,
      fixable: true,
      repairFn: 'reconcile-apps',
      learnMore: '/settings/system/health',
      debounce: 1,
    });
    throw new Error(`App network deletion failed for ${appId}; lease retained cleanup_pending`);
  }
}

/**
 * Release the network an app that is not installed still owns, before a server restore reinstalls it.
 *
 * The reinstall allocates the app's network itself and refuses an app that already owns one. A lease can be left
 * for an absent app by an interrupted removal, or by a server restore from before 0.6.13, which copied the
 * backup's allocator file over the box's. The caller has proved that the app has no install record and no
 * container. What the Control Panel attached to the bridge goes first, then the bridge, then the lease; a bridge
 * that cannot be deleted keeps its lease (cleanup_pending) and the error stops the restore.
 * Returns whether a lease was released.
 */
export async function releaseAbsentAppNetwork(appId: string): Promise<boolean> {
  return withAppNetworkOperationLock(appId, 'restore-release', async () => {
    const config = await loadAppNetworkConfig();
    // A box that never installed an app has no allocator file, and so no lease.
    const state = await readIpamState({ config, allowInitialize: true });
    if (!state.leases.some((lease) => lease.appId === appId)) return false;
    await removeSystemProxyDevices(appId);
    await removeCaddyFromAppNetwork(appId);
    await deleteAppNetwork(appId);
    return true;
  });
}

/**
 * Enable or disable NAT (internet access) on an app's bridge.
 * NAT is enabled during install so containers can pull packages/images,
 * then disabled post-install for apps that don't require blanket internet.
 */
export async function setAppNetworkNAT(appId: string, enable: boolean): Promise<void> {
  const bridgeName = await getAppBridgeName(appId);
  if (!bridgeName) throw new AppNetworkStateError(`Cannot change NAT for ${appId}: no app bridge lease exists`);
  await setProvedBridgeNat(bridgeName, enable);
}

/** Whether an app's bridge NATs now (null: the app has no bridge). */
export async function readAppNetworkNAT(appId: string): Promise<boolean | null> {
  const bridgeName = await getAppBridgeName(appId);
  if (!bridgeName) return null;
  const network = assertIncusSuccess(await incusRequest<IncusNetwork>('GET', `/1.0/networks/${bridgeName}`), `Read NAT on ${bridgeName}`);
  return network.config?.['ipv4.nat'] === 'true';
}

async function setProvedBridgeNat(bridgeName: string, enable: boolean): Promise<void> {
  const updated = await incusRequest('PATCH', `/1.0/networks/${bridgeName}`, {
    config: { 'ipv4.nat': enable ? 'true' : 'false' },
  });
  await waitForIncusOperation(updated, 60, `Set NAT on ${bridgeName}`);
  const readBack = await incusRequest<IncusNetwork>('GET', `/1.0/networks/${bridgeName}`);
  const network = assertIncusSuccess(readBack, `Read back NAT on ${bridgeName}`);
  if (network.config?.['ipv4.nat'] !== (enable ? 'true' : 'false')) {
    throw new AppNetworkStateError(`NAT read-back mismatch on ${bridgeName}`);
  }
  console.log(`[app-network] NAT ${enable ? 'enabled' : 'disabled'} on ${bridgeName}`);
}

// ─── Caddy NIC Management ──────────────────────────────────

/**
 * Hot-plug a NIC onto youeye-caddy connecting it to an app bridge.
 * This is the Docker/Traefik model: the reverse proxy joins every backend network.
 */
export async function addCaddyToAppNetwork(appId: string): Promise<void> {
  const observation = await observeAppNetworkState();
  const lease = observation.state.leases.find((candidate) => candidate.appId === appId);
  if (!lease) {
    throw new AppNetworkStateError(`No bridge found for ${appId}`);
  }
  const network = observation.networks.find((candidate) => candidate.name === lease.bridgeName);
  return addCaddyToProvedAppNetwork(appId, lease.bridgeName, network && recordedProxyAddress(network, lease));
}

async function readCaddyInstance() {
  const instance = assertIncusSuccess(await incusRequest<{
    config?: Record<string, string>;
    devices: Record<string, Record<string, string>>;
  }>('GET', '/1.0/instances/youeye-caddy'), 'Read Caddy NICs');
  return { ...instance, devices: instance.devices ?? {} };
}

/** `address`: the one Caddy keeps on this bridge (`reserveAppProxyAddress`); without it the bridge's DHCP server chooses. */
async function addCaddyToProvedAppNetwork(appId: string, bridgeName: string, address?: string): Promise<void> {
  const gate = await nicIpv6Gate();
  let metadata = await readCaddyInstance();
  // Caddy is an OCI container: its app NICs carry ipv6.address=none once the gate allows it (nic-ipv6.ts).
  const { deviceName, device: expected } = planCaddyAppNIC(appId, bridgeName, metadata.devices,
    { gate, oci: isOciInstance(metadata) }, address);
  const ifName = expected.name;
  if (address && metadata.devices[deviceName]) {
    // The NIC holds another address than the app trusts: plugged in anew, so that neither the old lease nor the DHCP
    // client that renews it (Incus's own, when the NIC was there at Caddy's start) brings the old address back.
    const held = caddyAppNICAddresses(await readCaddyState(), ifName);
    if (held.some((one) => one !== address)) {
      if (readOnlyAudit.getStore()) throw new Error('Network audit requires a fresh admitted repair');
      console.warn(`[app-network] Caddy holds ${held.join(', ')} on ${bridgeName}, not ${address}; plugging its NIC in anew`);
      await removeCaddyFromAppNetwork(appId);
      metadata = await readCaddyInstance();
    }
  }
  await prepareCaddyAppAcl();
  // A NIC attached before the ingress ACL existed gets it here (live update).
  if (!sameIncusFields(metadata.devices[deviceName], expected)) {
    // This one device only: Incus leaves the others, so what another app's change did meanwhile is not undone.
    const patched = await incusRequest('PATCH', '/1.0/instances/youeye-caddy', { devices: { [deviceName]: expected } });
    await waitForIncusOperation(patched, 60, `Attach Caddy to ${bridgeName}`);
  }
  const readBack = await incusRequest<{ devices: Record<string, Record<string, string>> }>('GET', '/1.0/instances/youeye-caddy');
  const attached = assertIncusSuccess(readBack, 'Read back Caddy NICs').devices?.[deviceName];
  if (!sameIncusFields(attached, expected)) {
    throw new AppNetworkStateError(`Caddy NIC ${deviceName} did not read back on ${bridgeName} with its ingress policy`);
  }
  await activateCaddyAppNIC(ifName, bridgeName, address);
  if (!readOnlyAudit.getStore()) console.log(`[app-network] Added Caddy NIC for ${bridgeName} (${appId})`);
}

/** How long an install or update waits for a Caddy that is starting before `${app.proxy_address}` is refused. */
const CADDY_START_WAIT_MS = 30_000;

const START_PROXY_ADVICE = 'Check that the reverse proxy runs (Settings → System → Services), then try again.';

/** The address of YouEye's proxy on an app's network could not be proved: `${app.proxy_address}` has no value. */
export class AppProxyAddressError extends Error {
  readonly code = 'proxy-address-unavailable';
  constructor(appId: string, reason: string, advice: string, options?: ErrorOptions) {
    super(`${appId} needs the exact address of YouEye's reverse proxy on its own network, and it could not be confirmed: `
      + `${reason}. ${advice}`, options);
    this.name = 'AppProxyAddressError';
  }
}

/**
 * Give Caddy one fixed address on the app's own bridge and prove it, for an app that uses `${app.proxy_address}`:
 * before the first render of an install or an update. Runs under the app's lifecycle and network locks.
 *
 * The address comes from the box's side only: the app's lease, its owned bridge, Caddy's NIC on that bridge (the exact
 * planned device, `planCaddyAppNIC`) and the bridge's DHCP server. One Caddy has already stays; it is recorded on the
 * bridge first, then fixed on the NIC (Incus reserves it: no other container gets it, also while Caddy is stopped), so
 * the network pass (`reconcileActiveAppNetwork`) finishes or repairs a run that was cut off. A recorded address never
 * changes: the installed release may trust it, also after this update is undone. While another container has it, this
 * refuses and the pass keeps the app stopped, until that container gave it up. It goes with the app's network.
 */
export async function reserveAppProxyAddress(appId: string): Promise<string> {
  let advice = 'Try again in a few minutes.';
  try {
    const observation = await observeAppNetworkState();
    const lease = observation.state.leases.find((candidate) => candidate.appId === appId);
    const network = lease && observation.networks.find((candidate) => candidate.name === lease.bridgeName);
    if (!lease || !network) throw new AppNetworkStateError('the app has no network of its own');
    assertOwnedNetworkMatchesLease(network, lease);

    const deadline = Date.now() + CADDY_START_WAIT_MS;
    while ((await readCaddyState()).status !== 'Running') {
      if (Date.now() >= deadline) {
        advice = START_PROXY_ADVICE;
        throw new AppNetworkStateError('the reverse proxy is not running');
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }

    const before = await readCaddyInstance();
    // Refuses a NIC of this app on any other bridge or under another name, before anything is written.
    const { deviceName } = planCaddyAppNIC(appId, lease.bridgeName, before.devices);
    const leases = await readBridgeLeases(lease.bridgeName);
    const mac = caddyAppMac(before, appId);
    const recorded = recordedProxyAddress(network, lease);
    const assertFree = (held: BridgeLease[], one: string, hwaddr: string) => {
      if (!heldByAnother(held, one, hwaddr)) return;
      advice = 'YouEye takes it back by itself once that container has given it up, within about an hour; try again then.';
      throw new AppNetworkStateError(`another container on the app's network has its address ${one}`);
    };
    if (recorded) assertFree(leases, recorded, mac);
    const address = chooseCaddyAppAddress(lease, mac,
      [recorded, before.devices[deviceName]?.['ipv4.address'], ...(before.devices[deviceName] ? leasedTo(leases, mac) : [])], leases);

    if (network.config?.[PROXY_ADDRESS_KEY] !== address) {
      const patched = await incusRequest('PATCH', `/1.0/networks/${lease.bridgeName}`, { config: { [PROXY_ADDRESS_KEY]: address } },
        { timeout: NETWORK_OBJECT_TIMEOUT_MS });
      await waitForIncusOperation(patched, 60, `Record Caddy's address on ${lease.bridgeName}`);
    }
    advice = START_PROXY_ADVICE;
    await addCaddyToProvedAppNetwork(appId, lease.bridgeName, address);

    // Proved on the box's side and in Caddy: the NIC is fixed to it, the bridge holds it for nobody else, Caddy uses it.
    const after = await readCaddyInstance();
    assertFree(await readBridgeLeases(lease.bridgeName), address, caddyAppMac(after, appId));
    if (await provedAppProxyAddress(appId) !== address) throw new AppNetworkStateError('its fixed address did not read back');
    if (!caddyAppNICIsActive(await readCaddyState(), after.devices[deviceName]?.name ?? '', address)) {
      throw new AppNetworkStateError(`the reverse proxy does not use its address ${address}`);
    }
    console.log(`[app-network] Caddy keeps ${address} on ${lease.bridgeName} (${appId})`);
    return address;
  } catch (error) {
    const reason = safeNetworkFailure(error);
    throw new AppProxyAddressError(appId, error instanceof AppNetworkStateError ? reason : "YouEye could not read or change the app's network",
      advice, { cause: error });
  }
}

/** Create or correct the shared ACL on Caddy's app NICs (see CADDY_APP_ACL). */
async function prepareCaddyAppAcl(): Promise<void> {
  const name = CADDY_APP_ACL;
  const body = { description: CADDY_APP_ACL_DESCRIPTION, ingress: CADDY_APP_ACL_INGRESS, egress: [] as unknown[], config: {} };
  const existing = await incusRequest<{ description?: string; config?: Record<string, string>; ingress?: Array<Record<string, string>>; egress?: Array<Record<string, string>> }>(
    'GET', `/1.0/network-acls/${name}`, undefined, { timeout: NETWORK_OBJECT_TIMEOUT_MS });
  const exact = (acl: { description?: string; config?: Record<string, string>; ingress?: Array<Record<string, string>>; egress?: Array<Record<string, string>> }) =>
    acl.description === body.description
    && sameIncusFields(acl.config ?? {}, {})
    && (acl.egress ?? []).length === 0
    && JSON.stringify(canonicalAclRules(acl.ingress ?? [])) === JSON.stringify(canonicalAclRules(CADDY_APP_ACL_INGRESS));
  if (existing.type === 'error' && (existing.status_code === 404 || existing.error_code === 404)) {
    const created = await incusRequest('POST', '/1.0/network-acls', { name, ...body }, { timeout: 120_000 });
    await waitForIncusOperation(created, 180, `Create Caddy app ACL ${name}`);
  } else if (!exact(assertIncusSuccess(existing, `Read Caddy app ACL ${name}`))) {
    const replaced = await incusRequest('PUT', `/1.0/network-acls/${name}`, body, { timeout: 120_000 });
    await waitForIncusOperation(replaced, 180, `Replace Caddy app ACL ${name}`);
  } else {
    return;
  }
  const readBack = await incusRequest<{ description?: string; config?: Record<string, string>; ingress?: Array<Record<string, string>>; egress?: Array<Record<string, string>> }>(
    'GET', `/1.0/network-acls/${name}`, undefined, { timeout: NETWORK_OBJECT_TIMEOUT_MS });
  if (!exact(assertIncusSuccess(readBack, `Read back Caddy app ACL ${name}`))) {
    throw new AppNetworkStateError(`Caddy app ACL ${name} did not read back exactly`);
  }
}

async function readCaddyState(): Promise<CaddyInstanceState> {
  return assertIncusSuccess(
    await incusRequest<CaddyInstanceState>('GET', '/1.0/instances/youeye-caddy/state'),
    'Read Caddy network state',
  );
}

/**
 * Caddy is an OCI container: Incus configures only the NICs present when it
 * starts, so a hot-plugged app NIC stays DOWN without an address (every request
 * to the app gets 502). Bring it up with a DHCP address now. A stopped Caddy
 * configures all its NICs when it starts, so there is nothing to do then.
 */
/** How long Caddy's app NIC activation waits before its one retry. */
const CADDY_NIC_RETRY_MS = 3_000;

async function activateCaddyAppNIC(ifName: string, bridgeName: string, address?: string): Promise<void> {
  const state = await readCaddyState();
  if (state.status !== 'Running' || caddyAppNICIsActive(state, ifName, address)) return;
  // The audit proves only that no action is needed; activation is a repair.
  if (readOnlyAudit.getStore()) throw new Error('Network audit requires a fresh admitted repair');
  const script = caddyAppNICActivationScript(ifName, undefined, address);
  let activation = await execShell('youeye-caddy', script, { timeout: 45_000 });
  let active = activation.exitCode === 0 && caddyAppNICIsActive(await readCaddyState(), ifName, address);
  if (!active && [0, 6, 7].includes(activation.exitCode)) {
    // No lease (6), or none on the interface after it (7, or Incus does not show it yet): once more, with a fresh
    // udhcpc, before the install fails. An install failed once this way and the same install right after worked.
    console.warn(`[app-network] Caddy NIC ${ifName} on ${bridgeName} got no address (exit ${activation.exitCode}); trying again in ${CADDY_NIC_RETRY_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, CADDY_NIC_RETRY_MS));
    activation = await execShell('youeye-caddy', script, { timeout: 45_000 });
    active = activation.exitCode === 0 && caddyAppNICIsActive(await readCaddyState(), ifName, address);
  }
  if (!active) {
    throw new AppNetworkStateError(
      `Caddy NIC ${ifName} on ${bridgeName} did not come up with an address (exit ${activation.exitCode})`,
    );
  }
  console.log(`[app-network] Caddy NIC ${ifName} is up on ${bridgeName}`);
}

/**
 * Remove Caddy's NIC from an app bridge.
 */
export async function removeCaddyFromAppNetwork(appId: string): Promise<void> {
  const deviceName = `net-${appId}`;

  const res = await incusRequest<IncusInstanceWritable>('GET', '/1.0/instances/youeye-caddy');
  const metadata = assertIncusSuccess(res, 'Read Caddy NICs');
  const ifName = metadata.devices?.[deviceName]?.name;
  if (ifName) {
    // Symmetric with activation: stop the DHCP client that renews this NIC's
    // address before the interface goes away. Best effort: a stopped Caddy has
    // no client, and the device removal below is what must be proved.
    try {
      const state = await readCaddyState();
      if (state.status === 'Running') {
        await execShell('youeye-caddy', caddyAppNICReleaseScript(ifName), { timeout: 15_000 });
      }
    } catch (error) {
      console.warn(`[app-network] Could not stop the DHCP client for Caddy NIC ${ifName}: ${safeNetworkFailure(error)}`);
    }
  }
  if (metadata.devices?.[deviceName]) {
    // The exact RFC 7396 intent is an explicit null for this one device.
    // Incus 7.2's typed instance PATCH cannot carry that nested null through
    // to its device merge, so apply it locally and send only InstancePut's
    // writable fields. Never echo the complete read-only instance response.
    const devicePatch: IncusDeviceMergePatch = { [deviceName]: null };
    await applyInstanceDeviceMergePatch(
      'youeye-caddy',
      devicePatch,
      `Remove Caddy NIC for ${appId}`,
      DETACH_WAIT_SECONDS,
    );
  }
  const readBack = await incusRequest<{ devices: Record<string, Record<string, string>> }>('GET', '/1.0/instances/youeye-caddy');
  if (assertIncusSuccess(readBack, 'Read back Caddy NIC removal').devices?.[deviceName]) {
    throw new AppNetworkStateError(`Caddy NIC ${deviceName} still exists after removal`);
  }
  console.log(`[app-network] Removed Caddy NIC for ${appId}`);
}

// ─── Proxy Device Management ───────────────────────────────

/** Service definitions for proxy devices */
interface ProxyService {
  name: string;
  containerName: string;
  port: number;
  /** Port to listen on inside the app container (defaults to same as service port) */
  listenPort?: number;
}

/**
 * Standard system services available via proxy devices.
 * Each proxy makes the service accessible at localhost:{port} inside the app container.
 */
export async function getSystemServices(options: {
  needsSharedDb: boolean;
  needsSSO: boolean;
  needsAI?: boolean;
}): Promise<ProxyService[]> {
  const services: ProxyService[] = [];

  // Platform UI API — all apps need this (header, notifications, settings, timeline)
  services.push({
    name: 'ui-proxy',
    containerName: 'youeye-ui',
    port: 3000,
    listenPort: 3001, // App itself runs on 3000, so UI proxy listens on 3001
  });

  // Shared PostgreSQL
  if (options.needsSharedDb) {
    services.push({
      name: 'pg-proxy',
      containerName: 'youeye-postgres',
      port: 5432,
    });
  }

  // YouEye ID SSO. Apps access the identity-owned service through a localhost
  // proxy device rather than by reaching the Control Panel dashboard port. The
  // device lives on the container YouEye ID runs in (its own, once a System
  // update moved it there; a NAT doorway connects to its own instance's address).
  if (options.needsSSO) {
    services.push({
      name: 'identity-proxy',
      containerName: await identityContainer(),
      port: IDENTITY_PORT,
      listenPort: 3002,
    });
  }

  // Inference only. Pointer management remains unreachable from app networks.
  if (options.needsAI) {
    services.push({
      name: 'pointer-inference-proxy',
      containerName: 'youeye-pointer',
      port: 4002,
      listenPort: 3003,
    });
  }

  return services;
}

/**
 * Add proxy devices to a container for system services.
 * Each proxy makes a system service accessible at localhost:{port} inside the container.
 *
 * Proxy devices are Incus-managed userspace TCP proxies. The proxy runs on the HOST
 * (which can reach both incusbr0 and the app bridge), so the app container doesn't
 * need any NIC on incusbr0.
 *
 * Performance: <1ms latency per connection. Fine for web apps.
 */
export async function addProxyDevices(
  containerName: string,
  services: ProxyService[],
): Promise<void> {
  if (services.length === 0) return;

  const res = await incusRequest<{
    devices: Record<string, Record<string, string>>;
  }>('GET', `/1.0/instances/${containerName}`);
  const metadata = assertIncusSuccess(res, `Read proxy target ${containerName}`);
  const devices = { ...metadata.devices };
  const expected: Record<string, Record<string, string>> = {};

  for (const svc of services) {
    const serviceIP = await getSystemStaticIP(svc.containerName) || await getContainerIP(svc.containerName);
    if (!serviceIP) {
      throw new Error(`Cannot resolve IP for required system service ${svc.containerName}`);
    }
    const listenPort = svc.listenPort ?? svc.port;
    expected[svc.name] = {
      type: 'proxy',
      bind: 'instance',
      listen: `tcp:0.0.0.0:${listenPort}`,
      connect: `tcp:${serviceIP}:${svc.port}`,
    };
    devices[svc.name] = expected[svc.name];
  }

  const patched = await incusRequest('PATCH', `/1.0/instances/${containerName}`, { devices });
  await waitForIncusOperation(patched, 60, `Attach proxy devices to ${containerName}`);
  const readBack = await incusRequest<{ devices: Record<string, Record<string, string>> }>(
    'GET', `/1.0/instances/${containerName}`,
  );
  const observed = assertIncusSuccess(readBack, `Read back proxy devices on ${containerName}`).devices ?? {};
  for (const [name, expectedDevice] of Object.entries(expected)) {
    const actual = observed[name];
    if (!actual || Object.entries(expectedDevice).some(([key, value]) => actual[key] !== value)) {
      throw new AppNetworkStateError(`Proxy device ${name} did not read back exactly on ${containerName}`);
    }
  }
  console.log(`[app-network] Added ${services.length} proxy devices to ${containerName}`);
}

function systemProxyDeviceName(appId: string, serviceName: string): string {
  const safeAppId = appId.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 32);
  return `app-${safeAppId}-${serviceName}`;
}

export async function addSystemProxyDevices(
  appId: string,
  services: ProxyService[],
): Promise<void> {
  if (services.length === 0) return;

  const gatewayIP = await getAppBridgeGatewayIP(appId);
  if (!gatewayIP) {
    throw new Error(`Cannot add system proxies for ${appId}: app bridge gateway not found`);
  }

  return addSystemProxiesToProvedGateway(appId, services, gatewayIP);
}

/**
 * YouEye parts (their containers) that an app's doorways lead to, or the proxy, are not there yet: being made, started, stopped or
 * replaced, or without an address. Says nothing against the app itself.
 */
export class PlatformContainerNotReadyError extends Error {
  constructor(readonly containers: string[], options?: ErrorOptions) {
    super(`Not ready yet: ${containers.join(', ')}`, options);
    this.name = 'PlatformContainerNotReadyError';
  }
}

/** By what Incus says of the container now: gone, not running, or a start, stop or other change of it under way. */
async function platformContainerNotReady(name: string): Promise<boolean> {
  const res = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${name}`);
  if (res.type === 'error' && (res.status_code === 404 || res.error_code === 404)) return true;
  if (assertIncusSuccess(res, `Observe ${name}`).status !== 'Running') return true;
  // A command in the container (class websocket) keeps nothing from it.
  return (await unfinishedInstanceOperations([name])).some((operation) => operation.class === 'task');
}

/**
 * `work` on a YouEye part's container. When it fails: `PlatformContainerNotReadyError` if the container is not ready;
 * once more if it is, since it can have become ready meanwhile.
 */
async function onPlatformContainer(name: string, work: () => Promise<void>): Promise<void> {
  for (let again = false; ; again = true) {
    try {
      return await work();
    } catch (error) {
      // An audit has no say here: the repair that follows it looks again.
      if (readOnlyAudit.getStore()) throw error;
      if (await platformContainerNotReady(name).catch(() => false)) throw new PlatformContainerNotReadyError([name], { cause: error });
      if (again) throw error;
    }
  }
}

/** Every doorway whose YouEye part is there is made, also when another's is not (`PlatformContainerNotReadyError`). */
async function addSystemProxiesToProvedGateway(appId: string, services: ProxyService[], gatewayIP: string): Promise<void> {
  // nat-mode (kernel DNAT) requires each proxy be attached to the instance whose
  // STATIC IP it connects to — so group doorways by target instance and PATCH
  // each. This replaces the userspace forkproxy (~17 MiB RSS each) with an
  // nftables DNAT rule (~0 RAM). See plans/proxy-nat-mode-optimization.md.
  const byInstance = new Map<string, Record<string, Record<string, string>>>();
  const notReady = new Set<string>();
  for (const svc of services) {
    const serviceIP = await getSystemStaticIP(svc.containerName) || await getContainerIP(svc.containerName);
    if (!serviceIP) {
      notReady.add(svc.containerName);
      continue;
    }
    const listenPort = svc.listenPort ?? svc.port;
    const group = byInstance.get(svc.containerName) ?? {};
    group[systemProxyDeviceName(appId, svc.name)] = {
      type: 'proxy',
      bind: 'host',
      nat: 'true',
      listen: `tcp:${gatewayIP}:${listenPort}`,
      connect: `tcp:${serviceIP}:${svc.port}`,
    };
    byInstance.set(svc.containerName, group);
  }

  let cause: unknown;
  for (const [instance, newDevices] of byInstance) {
    try {
      await onPlatformContainer(instance, async () => {
        const res = await incusRequest<{
          devices: Record<string, Record<string, string>>;
        }>('GET', `/1.0/instances/${instance}`);
        const metadata = assertIncusSuccess(res, `Read system proxy target ${instance}`);
        if (Object.entries(newDevices).every(([name, expected]) => sameIncusFields(metadata.devices?.[name], expected))) return;
        // These devices only: Incus leaves the others, so another app's change meanwhile is not undone.
        const patched = await incusRequest('PATCH', `/1.0/instances/${instance}`, { devices: newDevices });
        await waitForIncusOperation(patched, 60, `Attach system proxies for ${appId} to ${instance}`);
        const readBack = await incusRequest<{ devices: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${instance}`);
        const observed = assertIncusSuccess(readBack, `Read back system proxies on ${instance}`).devices ?? {};
        for (const [name, expected] of Object.entries(newDevices)) {
          const actual = observed[name];
          if (!actual || Object.entries(expected).some(([key, value]) => actual[key] !== value)) {
            throw new AppNetworkStateError(`System proxy ${name} did not read back exactly on ${instance}`);
          }
        }
      });
    } catch (error) {
      if (!(error instanceof PlatformContainerNotReadyError)) throw error;
      notReady.add(instance);
      cause ??= error.cause;
    }
  }
  if (notReady.size > 0) throw new PlatformContainerNotReadyError([...notReady], { cause });
  if (!readOnlyAudit.getStore()) console.log(`[app-network] Added ${services.length} nat-mode proxy devices for ${appId} on ${gatewayIP}`);
}

/**
 * The instances an app's doorways may be on: every system service's, and YouEye ID's own container too when it
 * exists (a doorway left on the container YouEye ID ran in before, or before a rollback, is still the app's).
 */
async function systemProxyInstances(services: ProxyService[]): Promise<string[]> {
  const instances = new Set(services.map((service) => service.containerName));
  for (const name of [CONTROL_CONTAINER, IDENTITY_CONTAINER]) {
    if (instances.has(name)) continue;
    const res = await incusRequest('GET', `/1.0/instances/${name}`).catch(() => null);
    if (res && res.type !== 'error') instances.add(name);
  }
  return Array.from(instances);
}

export async function removeSystemProxyDevices(appId: string): Promise<void> {
  const prefix = systemProxyDeviceName(appId, '');
  // nat-mode distributes doorways across the core instances they connect to,
  // so scan every instance a system service can live on (not just control).
  const allServices = await getSystemServices({ needsSharedDb: true, needsSSO: true, needsAI: true });
  const instances = await systemProxyInstances(allServices);
  const failures: string[] = [];
  for (const instance of instances) {
    try {
      const res = await incusRequest<IncusInstanceWritable>('GET', `/1.0/instances/${instance}`);
      const metadata = assertIncusSuccess(res, `Read system proxy target ${instance}`);
      const devicePatch: IncusDeviceMergePatch = {};
      let removed = 0;
      for (const name of Object.keys(metadata.devices)) {
        if (name.startsWith(prefix)) {
          devicePatch[name] = null;
          removed++;
        }
      }
      if (removed > 0) {
        await applyInstanceDeviceMergePatch(
          instance,
          devicePatch,
          `Remove system proxies for ${appId} from ${instance}`,
          DETACH_WAIT_SECONDS,
        );
        console.log(`[app-network] Removed ${removed} system proxy devices for ${appId} from ${instance}`);
      }
      const readBack = await incusRequest<{ devices: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${instance}`);
      const remaining = Object.keys(assertIncusSuccess(readBack, `Read back proxy cleanup on ${instance}`).devices ?? {})
        .filter((name) => name.startsWith(prefix));
      if (remaining.length > 0) throw new AppNetworkStateError(`Proxy devices still present: ${remaining.join(', ')}`);
    } catch {
      failures.push(`${instance}: cleanup or verification failed`);
    }
  }
  // Tear down the per-app egress ACL once container holders are gone.
  await removeAppEgressAcl(appId);
  if (failures.length > 0) {
    throw new Error(`Failed to remove system proxies for ${appId}: ${failures.join('; ')}`);
  }
}

export async function removeSystemProxyServiceDevices(
  appId: string,
  serviceNames: string[]
): Promise<void> {
  const selected = new Set(serviceNames.map((name) => systemProxyDeviceName(appId, name)));
  if (selected.size === 0) return;
  const allServices = await getSystemServices({ needsSharedDb: true, needsSSO: true, needsAI: true });
  const instances = await systemProxyInstances(allServices);
  for (const instance of instances) {
    const response = await incusRequest<IncusInstanceWritable>('GET', `/1.0/instances/${instance}`);
    const metadata = assertIncusSuccess(response, `Read system proxy target ${instance}`);
    const patch: IncusDeviceMergePatch = {};
    for (const name of Object.keys(metadata.devices)) {
      if (selected.has(name)) patch[name] = null;
    }
    if (Object.keys(patch).length > 0) {
      await applyInstanceDeviceMergePatch(
        instance,
        patch,
        `Remove selected system proxies for ${appId} from ${instance}`,
        DETACH_WAIT_SECONDS,
      );
    }
  }
}

// ─── Per-App Egress Isolation ACL ───────────────────────────

function appAclName(appId: string): string {
  return `ye-app-${appId.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 32)}-egress`;
}

function canonicalAclRules(rules: Array<Record<string, string>>): string[] {
  return rules
    .map((rule) => JSON.stringify(rule, Object.keys(rule).sort()))
    .sort();
}

/** What an app's egress policy lets it reach, besides the paths every app has. */
export interface AppEgressOptions {
  needsSharedDb: boolean;
  needsSSO: boolean;
  needsAI?: boolean;
  /**
   * The owner's "Can reach devices on your home network" (install.json `lanAccess`). Undefined: the app was
   * installed before the switch existed and keeps the policy it had (the home network reachable when NAT is on).
   */
  lanAccess?: boolean;
  /** The install's internet choice (install.json `internet`); undefined: not recorded (installed before it was). */
  internet?: boolean;
  /** An office app (manifest `opens.wopi`), which reads and saves the files people open in it at Drive. Undefined: as
   * its installed manifest says. */
  opensWopi?: boolean;
}

/** The address ranges of home networks: what "the home network" means for an app's egress policy. */
export const HOME_NETWORK_RANGES = [
  '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10',
] as const;

/** Destinations that stay on the app's own link (multicast, the broadcast address): never internet rejects. */
const LOCAL_ONLY_RANGES = ['224.0.0.0/4', '255.255.255.255/32'] as const;

/** The reach fields of an install record, for `AppEgressOptions` (absent fields stay absent). */
export function appReachOf(meta: { lanAccess?: unknown; internet?: unknown } | null | undefined): Pick<AppEgressOptions, 'lanAccess' | 'internet'> {
  return {
    ...(typeof meta?.lanAccess === 'boolean' ? { lanAccess: meta.lanAccess } : {}),
    ...(typeof meta?.internet === 'boolean' ? { internet: meta.internet } : {}),
  };
}

/** An installed app's egress options, from its install record (the reconciler and the home network switch). */
export function appEgressOptionsOf(metadata: Pick<InstallMetadata, 'databaseMode' | 'hasSSO' | 'enableSSO' | 'aiConnection' | 'lanAccess' | 'internet'>): AppEgressOptions {
  return {
    needsSharedDb: metadata.databaseMode === 'shared',
    needsSSO: metadata.hasSSO ?? metadata.enableSSO,
    needsAI: metadata.aiConnection?.state !== undefined,
    ...appReachOf(metadata),
  };
}

/**
 * Whether an app's bridge NATs, from its install record: the internet, or the home network (which is reached
 * through the same NAT). Null when the record holds no internet choice (installed before it was recorded): the
 * bridge keeps the NAT it has.
 */
export function appNatWanted(meta: { lanAccess?: unknown; internet?: unknown } | null | undefined): boolean | null {
  const reach = appReachOf(meta);
  if (reach.internet === undefined) return null;
  return reach.internet || reach.lanAccess === true;
}

/** The box's own LAN address (`HOST_IP`, which Spine keeps right; the Control Panel restarts when it changes). */
function hostLanAddress(): string | null {
  const value = (process.env.HOST_IP ?? '').trim();
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(value) ? value : null;
}

/** The rule that lets an office app reach the files opened in it at Drive. */
const DRIVE_FILES_RULE = 'Drive: the files opened in this app';

export interface AppEgressInputs {
  appId: string;
  leaseCIDR: string;
  pools: readonly string[];
  /** identity: YouEye ID's own container's address once it runs there; absent, it runs in the Control Panel's. */
  core: { ui: string; postgres: string; control: string; identity?: string | null; caddy?: string | null; pihole?: string | null; pointer?: string | null; drive?: string | null };
  /** incusbr0's subnet (the core containers). Needed only when `lanAccess` is false or the internet is off. */
  coreSubnet?: string | null;
  /** The box's own LAN address. */
  boxAddress?: string | null;
}

/**
 * The egress rules of an app's own NIC (`eth0`), without their `state`. Incus applies every reject before any allow
 * (see `applyAppEgressAcl`), so a reject never covers what an allow must let through: the home network rules are
 * written as complements that leave out the app's own network (its gateway's DNS, the doorways, Caddy's NIC and
 * callbacks inside it), incusbr0 (whose core addresses keep their own rules) and the box's own address (Caddy and
 * the apps' ports through the box's names).
 */
export function appEgressRuleList(input: AppEgressInputs, opts: AppEgressOptions): Array<Record<string, string>> {
  const { leaseCIDR, core } = input;
  const egress: Array<Record<string, string>> = [
    { action: 'allow', destination: leaseCIDR, description: 'own app subnet: peers, gateway DNS, and proxied doorways' },
    { action: 'allow', protocol: 'tcp', destination: `${core.ui}/32`, destination_port: '3000', description: 'UI bridge' },
  ];
  if (opts.needsSSO) {
    egress.push({ action: 'allow', protocol: 'tcp', destination: `${core.identity ?? core.control}/32`, destination_port: '3001', description: 'identity service' });
  }
  if (opts.needsSharedDb) {
    egress.push({ action: 'allow', protocol: 'tcp', destination: `${core.postgres}/32`, destination_port: '5432', description: 'shared Postgres' });
  }
  if (opts.needsAI) {
    if (!core.pointer) throw new Error(`Cannot resolve Pointer inference IP for ${input.appId} egress ACL`);
  }
  if (opts.opensWopi && core.drive) {
    egress.push({ action: 'allow', protocol: 'tcp', destination: `${core.drive}/32`, destination_port: String(DRIVE_WOPI_SERVICE_PORT), description: DRIVE_FILES_RULE });
  }
  egress.push({ action: 'reject', protocol: 'tcp', destination: `${core.control}/32`, destination_port: '3000', description: 'block CP dashboard' });
  if (!opts.needsSharedDb) {
    egress.push({ action: 'reject', destination: `${core.postgres}/32`, description: 'block Postgres (non-DB app)' });
  }
  if (core.caddy) egress.push({ action: 'reject', destination: `${core.caddy}/32`, description: 'block Caddy administration' });
  if (core.pihole) egress.push({ action: 'reject', destination: `${core.pihole}/32`, description: 'block Pi-Hole administration' });
  if (core.pointer) egress.push({ action: 'reject', destination: `${core.pointer}/32`, description: 'block direct Pointer access; use the app gateway' });

  for (const pool of input.pools) {
    const denied = cidrContains(pool, leaseCIDR) ? cidrComplement(pool, leaseCIDR) : [pool];
    for (const destination of denied) {
      egress.push({
        action: 'reject',
        destination,
        description: `default-deny routed traffic to app pool outside ${leaseCIDR}`,
      });
    }
  }

  // The home network, and the internet, by the owner's choices. An app installed before the switch (no `lanAccess`)
  // keeps exactly the list above.
  const homeOff = opts.lanAccess === false;
  const internetOnly = opts.lanAccess === true && opts.internet === false;
  if (homeOff || internetOnly) {
    if (!input.coreSubnet) throw new AppNetworkStateError(`Cannot build the home network policy for ${input.appId}: incusbr0's subnet is unknown`);
    const kept = [leaseCIDR, input.coreSubnet, ...(input.boxAddress ? [`${input.boxAddress}/32`] : [])];
    if (homeOff) {
      for (const range of HOME_NETWORK_RANGES) {
        for (const destination of cidrSubtract(range, kept)) {
          egress.push({ action: 'reject', destination, description: `home network ${range}: not allowed for this app` });
        }
      }
    } else {
      // Multicast and the broadcast address never reach the internet; DHCP's discovery goes to 255.255.255.255.
      for (const destination of cidrSubtract('0.0.0.0/0', [...HOME_NETWORK_RANGES, ...kept, ...LOCAL_ONLY_RANGES])) {
        egress.push({ action: 'reject', destination, description: 'internet: not allowed for this app' });
      }
    }
  }
  return egress;
}

/** What the installed app's manifest says of it; null for one that is not installed (yet). Throws when it can't be read. */
async function installedAppOpens(appId: string): Promise<{ wopi: boolean } | null> {
  const { readInstallMetadata } = await import('../market/metadata');
  if (!await readInstallMetadata(appId)) return null;
  const { readInstalledAppManifest } = await import('../market/frozen-manifest');
  return { wopi: Boolean((await readInstalledAppManifest(appId)).opens?.wopi) };
}

/**
 * Whether the app is an office app, as its installed manifest says; false for one that is not installed (yet). While
 * its manifest can't be read (the dashboard's database restarting), it is what its rules made it before (`current`):
 * a document open in it can be saved all the same.
 */
export async function isOfficeApp(appId: string, current: ReadonlyArray<Record<string, string>>,
  read: typeof installedAppOpens = installedAppOpens): Promise<boolean> {
  try {
    return (await read(appId))?.wopi ?? false;
  } catch {
    return current.some((rule) => rule.action === 'allow' && rule.description === DRIVE_FILES_RULE);
  }
}

async function buildAppEgressRules(
  appId: string,
  opts: AppEgressOptions,
  current: ReadonlyArray<Record<string, string>>,
): Promise<Array<Record<string, string>>> {
  const config = await loadAppNetworkConfig();
  const state = await readIpamState({ config, allowInitialize: false });
  const lease = state.leases.find((candidate) => candidate.appId === appId);
  if (!lease) throw new AppNetworkStateError(`Cannot build egress policy for ${appId}: app lease not found`);

  const ip = async (name: string) => (await getSystemStaticIP(name)) || (await getContainerIP(name));
  const [uiIP, pgIP, controlIP, caddyIP, piholeIP, pointerIP] = await Promise.all([
    ip('youeye-ui'), ip('youeye-postgres'), ip('youeye-control'), ip('youeye-caddy'), ip('youeye-pihole'), ip('youeye-pointer'),
  ]);
  if (!uiIP || !pgIP || !controlIP) {
    throw new Error(`Cannot resolve core IPs for ${appId} egress ACL`);
  }
  const identityPlace = opts.needsSSO ? await identityContainer() : CONTROL_CONTAINER;
  const identityIP = identityPlace === IDENTITY_CONTAINER ? await ip(IDENTITY_CONTAINER) : null;
  if (identityPlace === IDENTITY_CONTAINER && !identityIP) {
    throw new Error(`Cannot resolve YouEye ID's IP for ${appId} egress ACL`);
  }
  const opensWopi = opts.opensWopi ?? await isOfficeApp(appId, current);
  const driveIP = opensWopi ? await getSystemStaticIP(DRIVE_CONTAINER) : null;
  const restricted = opts.lanAccess === false || (opts.lanAccess === true && opts.internet === false);
  const boxAddress = restricted ? hostLanAddress() : null;
  if (restricted && !boxAddress) {
    console.warn(`[app-network] The box's LAN address is unknown: ${appId}'s policy leaves no address of it reachable`);
  }
  const egress = appEgressRuleList({
    appId,
    leaseCIDR: lease.cidr,
    pools: config.pools,
    core: { ui: uiIP, postgres: pgIP, control: controlIP, identity: identityIP, caddy: caddyIP, pihole: piholeIP, pointer: pointerIP, drive: driveIP },
    coreSubnet: restricted ? `${await getSubnetBase()}.0/24` : null,
    boxAddress,
  }, { ...opts, opensWopi });
  // Incus requires an explicit state on every ACL rule. Omitting it is not a
  // default-enabled shorthand: current Incus rejects the complete ACL write.
  return egress.map((rule) => ({ state: 'enabled', ...rule }));
}

export async function prepareAppEgressAcl(
  appId: string,
  opts: AppEgressOptions,
): Promise<string> {
  const name = appAclName(appId);
  const existing = await incusRequest(
    'GET',
    `/1.0/network-acls/${name}`,
    undefined,
    { timeout: NETWORK_OBJECT_TIMEOUT_MS },
  );
  const missing = existing.type === 'error' && (existing.status_code === 404 || existing.error_code === 404);
  const egress = await buildAppEgressRules(appId, opts,
    missing ? [] : (assertIncusSuccess(existing, `Read app ACL ${name}`) as { egress?: Array<Record<string, string>> }).egress ?? []);
  const body = { name, description: `Default-deny routed app isolation for ${appId}`, egress, ingress: [] as unknown[] };
  if (missing) {
    const created = await incusRequest('POST', '/1.0/network-acls', body, { timeout: 120_000 });
    await waitForIncusOperation(created, 180, `Create app ACL ${name}`);
  } else {
    const current = assertIncusSuccess(existing, `Read app ACL ${name}`) as Parameters<typeof sameIncusAcl>[0];
    if (sameIncusAcl(current, body)) return name;
    const replaced = await incusRequest('PUT', `/1.0/network-acls/${name}`, {
      description: body.description,
      egress,
      ingress: [],
      config: {},
    }, { timeout: 120_000 });
    await waitForIncusOperation(replaced, 180, `Replace app ACL ${name}`);
  }
  const readBack = await incusRequest<{ egress?: Array<Record<string, string>> }>(
    'GET',
    `/1.0/network-acls/${name}`,
    undefined,
    { timeout: NETWORK_OBJECT_TIMEOUT_MS },
  );
  const observed = assertIncusSuccess(readBack, `Read back app ACL ${name}`).egress ?? [];
  if (JSON.stringify(canonicalAclRules(observed)) !== JSON.stringify(canonicalAclRules(egress))) {
    throw new AppNetworkStateError(`App ACL ${name} did not read back with the exact isolation policy`);
  }
  return name;
}

/**
 * Apply the per-app egress isolation ACL. An app may reach ONLY its bridge
 * gateway (DNS + its proxied doorways) and the specific core services it is
 * entitled to (UI, identity if SSO, shared Postgres if a DB app). Direct access
 * to the CP dashboard, Caddy admin, Pi-Hole, and Postgres (for non-DB apps) is
 * rejected.
 *
 * Rules MUST be port-specific: Incus orders reject rules before allow rules, so
 * a broad subnet reject would shadow the allows — and would also break nat-mode,
 * whose DNAT'd legitimate traffic arrives with a core-IP destination. See the
 * master plan WS2.
 */
export async function applyAppEgressAcl(
  appId: string,
  containerNames: string[],
  opts: AppEgressOptions,
): Promise<void> {
  const bridgeName = await getAppBridgeName(appId);
  if (!bridgeName) throw new AppNetworkStateError(`Cannot apply policy for ${appId}: app bridge lease not found`);
  return applyEgressAclToProvedBridge(appId, containerNames, opts, bridgeName);
}

async function applyEgressAclToProvedBridge(
  appId: string,
  containerNames: string[],
  opts: AppEgressOptions,
  bridgeName: string,
): Promise<void> {
  const name = await prepareAppEgressAcl(appId, opts);
  const ipv6Gate = await nicIpv6Gate();

  for (const cn of containerNames) {
    const res = await incusRequest<{ config?: Record<string, string>; devices: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${cn}`);
    const metadata = assertIncusSuccess(res, `Read primary NIC for ${cn}`);
    const devices = { ...metadata.devices };
    if (devices.eth0) {
      if (devices.eth0.network !== bridgeName) {
        throw new AppNetworkStateError(
          `Container ${cn} primary NIC is on ${devices.eth0.network ?? 'no network'}, expected ${bridgeName}`,
        );
      }
      // An OCI container's NICs on the box's bridges carry ipv6.address=none once the gate allows it: eth0 and its
      // connection NICs (`net-<peer>`, on another app's bridge), in the same write (nic-ipv6.ts).
      const oci = isOciInstance(metadata);
      devices.eth0 = withNicIpv6({
        ...devices.eth0,
        'security.acls': name,
        'security.acls.default.egress.action': 'allow',
        'security.acls.default.ingress.action': 'allow',
        'security.mac_filtering': 'true',
        'security.ipv4_filtering': 'true',
      }, metadata.devices.eth0, ipv6Gate, oci);
      const connectionNICs = Object.keys(devices).filter(key => key.startsWith('net-') && devices[key]?.type === 'nic');
      for (const key of connectionNICs) devices[key] = withNicIpv6(devices[key], devices[key], ipv6Gate, oci);
      const changed = ['eth0', ...connectionNICs].filter(key => !sameIncusFields(metadata.devices[key], devices[key]));
      if (changed.length === 0) continue;
      const patched = await incusRequest('PATCH', `/1.0/instances/${cn}`, { devices });
      await waitForIncusOperation(patched, 60, `Apply primary app NIC policy to ${cn}`);
      const readBack = await incusRequest<{ devices: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${cn}`);
      const observed = assertIncusSuccess(readBack, `Read back primary NIC policy on ${cn}`).devices;
      for (const [key, value] of Object.entries(devices.eth0)) {
        if (observed?.eth0?.[key] !== value) {
          throw new AppNetworkStateError(`Primary NIC policy did not read back on ${cn}: ${key}`);
        }
      }
      for (const key of connectionNICs) {
        if (devices[key][NIC_IPV6_KEY] && observed?.[key]?.[NIC_IPV6_KEY] !== devices[key][NIC_IPV6_KEY]) {
          throw new AppNetworkStateError(`Connection NIC ${key} did not read back on ${cn}: ${NIC_IPV6_KEY}`);
        }
      }
      if (changed.some(key => !metadata.devices[key]?.[NIC_IPV6_KEY] && devices[key][NIC_IPV6_KEY])) {
        console.log(`[app-network] ${cn}: no DHCPv6 on ${changed.join(', ')} (ipv6.address=none)`);
      }
    } else {
      throw new AppNetworkStateError(`Container ${cn} has no primary eth0 NIC for isolation policy`);
    }
  }
  if (!readOnlyAudit.getStore()) console.log(`[app-network] Applied egress ACL ${name} to ${containerNames.join(', ')}`);
}

/** Remove the per-app egress ACL (best-effort; safe once container holders are gone). */
export async function removeAppEgressAcl(appId: string): Promise<void> {
  const name = appAclName(appId);
  const existing = await incusRequest(
    'GET',
    `/1.0/network-acls/${name}`,
    undefined,
    { timeout: NETWORK_OBJECT_TIMEOUT_MS },
  );
  if (existing.type === 'error' && (existing.error_code === 404 || existing.status_code === 404)) return;
  assertIncusSuccess(existing, `Read app ACL ${name}`);
  const deleted = await incusRequest('DELETE', `/1.0/network-acls/${name}`, undefined, { timeout: 120_000 });
  await waitForIncusOperation(deleted, 180, `Delete app ACL ${name}`);
  const readBack = await incusRequest(
    'GET',
    `/1.0/network-acls/${name}`,
    undefined,
    { timeout: NETWORK_OBJECT_TIMEOUT_MS },
  );
  if (!(readBack.type === 'error' && (readBack.error_code === 404 || readBack.status_code === 404))) {
    throw new AppNetworkStateError(`App ACL ${name} still exists after deletion`);
  }
  console.log(`[app-network] Removed egress ACL ${name}`);
}

// ─── Checked container addresses ────────────────────────────

/**
 * A container's IPv4 address on app `appId`'s bridge (its NIC `iface`, default eth0), from
 * host-side data only (`hostSideNICAddress`: the NIC's fixed address or its DHCP lease, never
 * what the container reports), and accepted only when `checkAppAddress` does: inside that app's
 * lease CIDR and not the gateway. Used for every address the platform sends to: setup-runner
 * URLs, connection ACLs, events, back-channel logout and Caddy upstreams.
 * `allowStopped` accepts the lease of a stopped container (Incus keeps the NIC's reservation).
 * `round`: a pass over many apps passes its list of the containers, and the address comes from it (eth0 only).
 */
export async function appContainerAddress(
  containerName: string,
  appId: string,
  iface = 'eth0',
  options: { allowStopped?: boolean; round?: InstanceRound } = {},
): Promise<string> {
  // The recorded lease is enough here: the NIC's network and address are checked against it below. Observing the
  // whole Incus network inventory instead cost a read of every app network per connection, every reconcile pass.
  const lease = await readRecordedAppNetworkLease(appId);
  if (!lease) throw new AppNetworkStateError(`${appId} has no app network`);
  const listed = options.round && iface === 'eth0' ? await instanceInRound(options.round, containerName) : undefined;
  const nic = listed && (options.allowStopped || listed.status === 'Running') ? await listedNICAddress(listed)
    : await hostSideNICAddress(containerName, iface, { allowStopped: options.allowStopped });
  if (!nic) throw new AppNetworkStateError(`${containerName} is not running or has no ${iface}`);
  if (nic.network !== lease.bridgeName) {
    throw new AppNetworkStateError(`${containerName}'s ${iface} is not on ${appId}'s network`);
  }
  if (!nic.address) throw new AppNetworkStateError(`no IP address for ${containerName}`);
  return checkAppAddress(nic.address, lease);
}

/**
 * `appContainerAddress` of a container that may be stopped, or null when its NIC is in place on the app's network
 * but has no address now: a stopped app whose DHCP lease has run out. Anything else wrong still throws.
 */
export async function appContainerAddressIfLeased(containerName: string, appId: string): Promise<string | null> {
  const lease = await readRecordedAppNetworkLease(appId);
  if (!lease) throw new AppNetworkStateError(`${appId} has no app network`);
  const nic = await hostSideNICAddress(containerName, 'eth0', { allowStopped: true });
  if (!nic) throw new AppNetworkStateError(`${containerName} has no eth0`);
  if (nic.network !== lease.bridgeName) {
    throw new AppNetworkStateError(`${containerName}'s eth0 is not on ${appId}'s network`);
  }
  return nic.address ? checkAppAddress(nic.address, lease) : null;
}

// ─── Cross-App NIC Permissions ──────────────────────────────

export { integrationAclName };

/**
 * The rules of a connection's ACL. With no target address yet (a stopped target whose lease has run out) the ACL has
 * no rules: its NIC's default rejects everything until the target starts and the refresh pass
 * (`refreshIntegrationAcl`) writes its address in.
 */
function integrationAclBody(containerName: string, targetAppId: string, targetAddress: string | null) {
  if (!targetAddress) {
    return {
      description: `Scoped secondary-NIC integration from ${containerName} to ${targetAppId} (waits for its address)`,
      egress: [] as Array<Record<string, string>>,
      ingress: [] as Array<Record<string, string>>,
    };
  }
  const peer = `${targetAddress}/32`;
  // Incus rejects a rule without an explicit state (see buildAppEgressRules).
  return {
    description: `Scoped secondary-NIC integration from ${containerName} to ${targetAppId}`,
    egress: [{
      action: 'allow',
      state: 'enabled',
      destination: peer,
      description: `Explicit integration path to ${targetAppId}`,
    }],
    ingress: [{
      action: 'allow',
      state: 'enabled',
      source: peer,
      description: `Calls back from ${targetAppId}`,
    }],
  };
}

function sameIntegrationAcl(
  observed: { egress?: Array<Record<string, string>>; ingress?: Array<Record<string, string>> },
  expected: ReturnType<typeof integrationAclBody>,
): boolean {
  return JSON.stringify(canonicalAclRules(observed.egress ?? [])) === JSON.stringify(canonicalAclRules(expected.egress))
    && JSON.stringify(canonicalAclRules(observed.ingress ?? [])) === JSON.stringify(canonicalAclRules(expected.ingress));
}

/**
 * The ACL of a connection NIC: traffic only to and from the target app's primary container
 * address (Incus ACLs are stateful, so replies need no rule). Ingress from it is allowed because
 * the target may call the consumer back on this NIC (Prowlarr → Sonarr); everything else on the
 * target's network is rejected both ways.
 */
async function prepareIntegrationAcl(containerName: string, targetAppId: string, targetAddress: string | null): Promise<string> {
  const lease = await getAppNetworkLease(targetAppId);
  if (!lease || lease.state !== 'active') {
    throw new AppNetworkStateError(`Target app ${targetAppId} has no active network lease`);
  }
  const name = integrationAclName(containerName, targetAppId);
  const { description, egress, ingress } = integrationAclBody(containerName, targetAppId, targetAddress);
  const existing = await incusRequest('GET', `/1.0/network-acls/${name}`);
  if (existing.type === 'error' && (existing.error_code === 404 || existing.status_code === 404)) {
    const created = await incusRequest('POST', '/1.0/network-acls', { name, description, egress, ingress });
    await waitForIncusOperation(created, 60, `Create integration ACL ${name}`);
  } else {
    assertIncusSuccess(existing, `Read integration ACL ${name}`);
    const updated = await incusRequest('PUT', `/1.0/network-acls/${name}`, { description, egress, ingress, config: {} });
    await waitForIncusOperation(updated, 60, `Update integration ACL ${name}`);
  }
  const readBack = await incusRequest<{ egress?: Array<Record<string, string>>; ingress?: Array<Record<string, string>> }>(
    'GET', `/1.0/network-acls/${name}`);
  const observed = assertIncusSuccess(readBack, `Read back integration ACL ${name}`);
  if (!sameIntegrationAcl(observed, { description, egress, ingress })) {
    throw new AppNetworkStateError(`Integration ACL ${name} did not read back exactly`);
  }
  return name;
}

/**
 * Point an existing connection's ACL at the target's current address. A target keeps its
 * address while its NIC exists (`security.ipv4_filtering` makes Incus reserve one per NIC, kept
 * across restarts and in-place rebuilds), but a recreated target gets a new one. Run on
 * re-activation, after an app starts, and on every reconcile pass. Only ever replaces an ACL that
 * exists on a connection NIC that exists: it never creates one, so it cannot race a revocation
 * into a leftover. Returns true when the ACL changed; false when nothing needed or could be done
 * (no connection, or the target's address is unknown: stopped with an expired lease).
 */
export async function refreshBridgeAccess(
  containerName: string,
  targetAppId: string,
  targetContainerName: string,
  addressWaits?: TargetAddressWaits,
): Promise<{ aclChanged: boolean; dnsRuleAdded: boolean }> {
  const name = integrationAclName(containerName, targetAppId);
  const instance = await incusRequest<{
    status?: string;
    config?: Record<string, string>;
    expanded_devices?: Record<string, Record<string, string>>;
  }>('GET', `/1.0/instances/${containerName}`);
  if (instance.type === 'error') return { aclChanged: false, dnsRuleAdded: false };
  const nic = instance.metadata?.expanded_devices?.[`net-${targetAppId}`];
  if (nic?.['security.acls'] !== name) {
    return { aclChanged: false, dnsRuleAdded: false };
  }
  await refreshNativeConnectionNIC(containerName, instance.metadata, nic.name ?? connectionInterface(targetAppId));
  const aclChanged = await refreshIntegrationAcl(containerName, targetAppId, targetContainerName, addressWaits);
  // Connections made before 0.6.21 get their DNS rule here, on the first pass after the update; the consumer's next
  // start then lists only its own network's DNS server. A rule only ever withholds DNS from a container that is not
  // the network's own, so a rule this adds while a revocation runs is harmless.
  // `dnsRuleAdded`: the running consumer started without the rule, so it may list the target's DNS server first
  // until it restarts (the caller restarts it once).
  return { aclChanged, dnsRuleAdded: await setConnectionDns(containerName, targetAppId, true) };
}

/** The native app containers (name and Incus uuid) whose connection file this process has checked. */
function nativeConnectionFilesChecked(): Set<string> {
  const key = Symbol.for('youeye.app-network.native-connection-files');
  const holder = globalThis as typeof globalThis & { [key: symbol]: Set<string> | undefined };
  return holder[key] ??= new Set();
}

/**
 * A running native app with a connection NIC: its networkd connection file is checked once per process and container
 * (written when missing: native apps installed before 0.6.24 have none), and a connection NIC without an address is
 * configured again (after a restart before the file was there). One state read per pass, no exec once it is in order.
 * Never throws: the next pass tries again.
 */
async function refreshNativeConnectionNIC(
  containerName: string,
  metadata: { status?: string; config?: Record<string, string> } | undefined,
  ifName: string,
): Promise<void> {
  if (!metadata || isOciInstance(metadata) || metadata.status !== 'Running') return;
  if (readOnlyAudit.getStore()) return;
  try {
    const checked = nativeConnectionFilesChecked();
    const key = `${containerName}:${metadata.config?.['volatile.uuid'] ?? ''}`;
    const state = await incusRequest<CaddyInstanceState>('GET', `/1.0/instances/${encodeURIComponent(containerName)}/state`);
    const hasAddress = state.type !== 'error' && caddyAppNICIsActive(state.metadata, ifName);
    if (checked.has(key) && hasAddress) return;
    const result = await execShell(containerName, nativeConnectionNetworkScript(hasAddress ? undefined : ifName), { timeout: 30_000 });
    if (result.exitCode !== 0) {
      console.warn(`[app-network] ${containerName}: the connection network file could not be set up (exit ${result.exitCode})`);
      return;
    }
    checked.add(key);
    if (/written/.test(result.stdout ?? '')) console.log(`[app-network] ${containerName}: connection network file written`);
    if (!hasAddress) console.log(`[app-network] ${containerName}: ${ifName} had no address; networkd configures it again`);
  } catch (error) {
    console.warn(`[app-network] ${containerName}: checking its connection NIC failed: ${describeErrorChainForLog(error)}`);
  }
}

/**
 * The waits for a started target's first address within one refresh pass (`refreshConnectionGrants`), by target
 * container: every waiting connection to one target shares one wait, so a target whose lease never comes holds the
 * pass (and its own start) once, not once per connection.
 */
export type TargetAddressWaits = Map<string, Promise<string | null>>;

async function refreshIntegrationAcl(
  containerName: string,
  targetAppId: string,
  targetContainerName: string,
  addressWaits?: TargetAddressWaits,
): Promise<boolean> {
  const name = integrationAclName(containerName, targetAppId);
  const acl = await incusRequest<{ egress?: Array<Record<string, string>>; ingress?: Array<Record<string, string>> }>(
    'GET', `/1.0/network-acls/${name}`);
  if (acl.type === 'error') return false;
  let targetAddress: string;
  try {
    targetAddress = await appContainerAddress(targetContainerName, targetAppId, 'eth0', { allowStopped: true });
  } catch {
    // A connection made while its target was stopped with no address waits for it: right after the target starts
    // (this runs then) its lease may be a moment away.
    const waiting = (acl.metadata?.egress ?? []).length === 0 && (acl.metadata?.ingress ?? []).length === 0;
    let address: string | null = null;
    if (waiting) {
      let wait = addressWaits?.get(targetContainerName);
      if (!wait) {
        const started = waitForStartedTargetAddress(targetContainerName, targetAppId);
        wait = started;
        addressWaits?.set(targetContainerName, started);
        // A wait that failed (Incus did not answer) is not shared: the next connection looks for itself.
        started.catch(() => { if (addressWaits?.get(targetContainerName) === started) addressWaits.delete(targetContainerName); });
      }
      address = await wait;
    }
    if (!address) return false;
    targetAddress = address;
  }
  const expected = integrationAclBody(containerName, targetAppId, targetAddress);
  if (sameIntegrationAcl(assertIncusSuccess(acl, `Read integration ACL ${name}`), expected)) return false;
  const updated = await incusRequest('PUT', `/1.0/network-acls/${name}`, { ...expected, config: {} });
  await waitForIncusOperation(updated, 60, `Refresh integration ACL ${name}`);
  console.log(`[app-network] Connection ${containerName} → ${targetAppId} now targets ${targetAddress}`);
  return true;
}

/** How long the refresh waits for a started target's first address (`waitForStartedTargetAddress`). */
export const STARTED_TARGET_ADDRESS_WAIT = { limitMs: 30_000, pollMs: 1000 };

/** A running target's address once it has one, at most STARTED_TARGET_ADDRESS_WAIT; null at once for a stopped one. */
async function waitForStartedTargetAddress(targetContainerName: string, targetAppId: string): Promise<string | null> {
  const deadline = Date.now() + STARTED_TARGET_ADDRESS_WAIT.limitMs;
  for (;;) {
    if (await instanceStopped(targetContainerName)) return null;
    const address = await appContainerAddressIfLeased(targetContainerName, targetAppId).catch(() => null);
    if (address || Date.now() >= deadline) return address;
    await new Promise((resolve) => setTimeout(resolve, STARTED_TARGET_ADDRESS_WAIT.pollMs));
  }
}

/**
 * Grant a container access to another app's bridge by hot-plugging a NIC.
 * This is the NIC-based permission model: NIC on bridge = access granted.
 *
 * The container gets a new network interface that connects it to the target bridge. Connections use addresses:
 * the target's network hands out no DNS server to the consumer (`connectionDnsConfig`), so the consumer
 * keeps resolving its own names (sidecars, id.youeye) through its own network after every restart. A stopped
 * container gets the NIC in its config only; Incus brings it up at the container's start.
 *
 * Returns how the NIC stands: `active` (it holds its address now), `stopped` (the consumer is stopped: it comes up at
 * its start) or `needs-restart` (a running OCI consumer whose image has no DHCP client: the NIC, its ACL and its DNS
 * rule are kept, and the caller restarts the consumer once, `activateBridgeLocked`). Any other failure revokes the
 * NIC and throws.
 */
export type ConnectionGrant = 'active' | 'stopped' | 'needs-restart';

export async function grantBridgeAccess(
  containerName: string,
  targetAppId: string,
  targetContainerName: string,
): Promise<ConnectionGrant> {
  const targetBridge = await getAppBridgeName(targetAppId);
  if (!targetBridge) {
    throw new AppNetworkStateError(`No bridge found for target ${targetAppId}`);
  }

  const deviceName = `net-${targetAppId}`;

  if (!(await bridgeExists(targetBridge))) {
    throw new AppNetworkStateError(`Target bridge ${targetBridge} does not exist`);
  }
  const targetNetwork = (await listIncusNetworks()).find((network) => network.name === targetBridge);
  if (!targetNetwork) throw new AppNetworkStateError(`Target bridge ${targetBridge} disappeared during grant preflight`);
  const alreadyAttached = (targetNetwork.used_by ?? []).some((reference) =>
    instanceNameFromUsedBy(reference) === containerName);
  const attachedInstances = new Set(
    (targetNetwork.used_by ?? []).map(instanceNameFromUsedBy).filter((name): name is string => Boolean(name)),
  );
  const lease = await getAppNetworkLease(targetAppId);
  if (!lease) throw new AppNetworkStateError(`Target bridge ${targetBridge} has no durable lease`);
  const maximumAttachments = cidrUsableAddresses(lease.cidr) - 1; // gateway consumes one usable address
  if (!alreadyAttached && attachedInstances.size >= maximumAttachments) {
    throw new AppNetworkCapacityError(
      `Target app ${targetAppId} has no free /${parseCIDR(lease.cidr).prefix} attachment address`,
    );
  }
  // A stopped target keeps its reserved address; its lease names it until the lease expires. One whose lease has run
  // out has none now: the connection is made with an ACL that lets nothing through, and the refresh after the
  // target's start (and every reconcile pass) points it at the target's new address.
  const targetAddress = await appContainerAddressIfLeased(targetContainerName, targetAppId);
  if (!targetAddress) {
    console.log(`[app-network] ${targetContainerName} is stopped with no address: the connection from ${containerName} `
      + 'is finished when it starts');
  }
  const aclName = await prepareIntegrationAcl(containerName, targetAppId, targetAddress);
  // Before the NIC exists, so no DHCP request of the consumer on the target's network ever gets its DNS server.
  await setConnectionDns(containerName, targetAppId, true);
  const res = await incusRequest<{
    config?: Record<string, string>;
    devices: Record<string, Record<string, string>>;
  }>('GET', `/1.0/instances/${containerName}`);
  const metadata = assertIncusSuccess(res, `Read integration source ${containerName}`);
  const devices = { ...metadata.devices };
  const ifName = connectionInterface(targetAppId);
  const expectedDevice = {
    type: 'nic',
    network: targetBridge,
    name: ifName,
    'security.acls': aclName,
    'security.acls.default.egress.action': 'reject',
    'security.acls.default.ingress.action': 'reject',
    'security.mac_filtering': 'true',
    'security.ipv4_filtering': 'true',
  };
  if (!devices[deviceName]) {
    // No DHCPv6 on the new NIC of an OCI consumer once the gate allows it; one written before gets it from the
    // reconcile pass (applyEgressAclToProvedBridge).
    devices[deviceName] = withNicIpv6(expectedDevice, undefined, await nicIpv6Gate(), isOciInstance(metadata));
    const patched = await incusRequest('PATCH', `/1.0/instances/${containerName}`, { devices });
    await waitForIncusOperation(patched, 60, `Grant ${containerName} access to ${targetBridge}`);
  }
  const readBack = await incusRequest<{ devices: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${containerName}`);
  const observed = assertIncusSuccess(readBack, `Read back integration NIC on ${containerName}`).devices?.[deviceName];
  if (!observed || Object.entries(expectedDevice).some(([key, value]) => observed[key] !== value)) {
    throw new AppNetworkStateError(`Integration NIC ${deviceName} did not read back exactly on ${containerName}`);
  }
  console.log(`[app-network] Granted ${containerName} scoped access to ${targetBridge} (${targetAppId})`);
  // A stopped consumer (a restore or an approval while it is stopped) gets the NIC, its ACL and its DNS rule now:
  // Incus's DHCP client brings up every NIC present at an OCI container's start, as after any restart, so nothing
  // runs in it (an exec there fails: "Instance is not running"). Its connect file waits for that start.
  if (await instanceStopped(containerName)) {
    console.log(`[app-network] ${containerName} is stopped: ${deviceName} comes up when it starts`);
    return 'stopped';
  }

  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (!isOciInstance(metadata)) {
      // A native app: systemd-networkd brings the NIC up (and again at every start) from the connection file.
      await activateNativeConnectionNIC(containerName, ifName);
    } else if (await nicHasAddress(containerName, ifName)) {
      // Already up: the NIC is shared with an active connection the other way (both ways on one peer network), or
      // came up at a start. Nothing to run, and an image without a DHCP client needs no restart for it.
      console.log(`[app-network] ${containerName}: ${deviceName} already has its address`);
    } else {
      // Incus brings up only the NICs present at start in an OCI container, so a hot-plugged one needs a DHCP
      // client: busybox udhcpc with an address-only hook (as for Caddy's app NICs), else dhclient.
      const activation = await execShell(containerName, connectionNICActivationScript(ifName), { timeout: 30_000 });
      if (activation.exitCode === NO_DHCP_CLIENT_EXIT || activation.exitCode === 127) {
        // No DHCP client in the image (or no shell): Incus's own client brings the NIC up at the consumer's next start,
        // as for a stopped consumer. The NIC, its ACL and its DNS rule stay; the caller restarts the consumer once.
        console.log(`[app-network] ${containerName} has no DHCP client: ${deviceName} comes up when it restarts`);
        return 'needs-restart';
      }
      if (activation.exitCode !== 0) throw new Error(`DHCP activation failed (exit ${activation.exitCode})`);
    }
    // No DNS for the peer network: its dnsmasq hands this consumer no server, and connections use
    // addresses. The consumer resolves only through its own network, so its sidecars and id.youeye stay its own.
    // The udhcpc hook and networkd's file take no route; dhclient takes the peer network's option 121 routes, so no
    // default either (`connectionRouteOption`). The repair covers a network that had no such line yet.
    await (async () => {
      const { defaultRouteGuard } = await import('./default-route-watch');
      await (await defaultRouteGuard()).repairNow(containerName, 'connection activated');
    })().catch(() => undefined);
    return 'active';
  } catch (error) {
    // Stopped while the NIC was brought up: it comes up at the next start, as above.
    if (await instanceStopped(containerName)) {
      console.warn(`[app-network] ${containerName} stopped while ${deviceName} was activated: it comes up when it starts`);
      return 'stopped';
    }
    console.error(`[app-network] Activating ${deviceName} on ${containerName} failed: ${error instanceof Error ? error.message : String(error)}`);
    await revokeBridgeAccess(containerName, targetAppId).catch(() => undefined);
    throw new Error(`Failed to activate scoped integration NIC ${deviceName}`);
  }
}

/**
 * Wait until `containerName`'s connection NIC to `targetAppId` holds its IPv4 address (after the restart a
 * `needs-restart` grant asked for). False when it has none after `timeoutMs`.
 */
export function waitForConnectionAddress(containerName: string, targetAppId: string, timeoutMs: number): Promise<boolean> {
  return waitForNICAddress(containerName, connectionInterface(targetAppId), timeoutMs);
}

/** How long a native app's networkd may take to give a connection NIC its address. */
const NATIVE_NIC_ADDRESS_WAIT_MS = 30_000;

/**
 * Bring up a connection NIC in a running native app: the networkd file (`nativeConnectionNetworkScript`), then wait
 * for the address. A container where networkd does not run (none known; a native image is Debian with networkd) gets
 * the OCI path's DHCP client, as before 0.6.24. Throws when the NIC gets no address.
 */
async function activateNativeConnectionNIC(containerName: string, ifName: string): Promise<void> {
  const configured = await execShell(containerName, nativeConnectionNetworkScript(ifName), { timeout: 30_000 });
  if (configured.exitCode === NO_NETWORKD_EXIT) {
    const activation = await execShell(containerName, connectionNICActivationScript(ifName), { timeout: 30_000 });
    if (activation.exitCode !== 0) throw new Error(`DHCP activation failed (exit ${activation.exitCode})`);
    return;
  }
  if (configured.exitCode !== 0) throw new Error(`networkd configuration failed (exit ${configured.exitCode})`);
  if (!(await waitForNICAddress(containerName, ifName, NATIVE_NIC_ADDRESS_WAIT_MS))) {
    throw new Error(`${ifName} got no address within ${NATIVE_NIC_ADDRESS_WAIT_MS / 1000} s`);
  }
}

/**
 * Wait until the instance's interface `ifName` is up with an IPv4 address (`GET /1.0/instances/<name>/state`, as for
 * Caddy's app NICs), polling every `pollMs`. False when it has none after `timeoutMs`, or the instance stopped.
 */
export async function waitForNICAddress(
  containerName: string,
  ifName: string,
  timeoutMs: number,
  pollMs = 1_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await incusRequest<CaddyInstanceState>('GET', `/1.0/instances/${encodeURIComponent(containerName)}/state`)
      .catch(() => null);
    if (state && state.type !== 'error') {
      if (caddyAppNICIsActive(state.metadata, ifName)) return true;
      if (state.metadata?.status === 'Stopped') return false;
    }
    if (Date.now() + pollMs > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** Whether `containerName`'s interface `ifName` is up with an IPv4 address now (false when Incus could not say). */
async function nicHasAddress(containerName: string, ifName: string): Promise<boolean> {
  const state = await incusRequest<CaddyInstanceState>('GET', `/1.0/instances/${encodeURIComponent(containerName)}/state`)
    .catch(() => null);
  return !!state && state.type !== 'error' && caddyAppNICIsActive(state.metadata, ifName);
}

/** Whether Incus says the instance is stopped now (false while it runs, or when Incus could not say). */
async function instanceStopped(name: string): Promise<boolean> {
  try {
    const state = await incusRequest<{ status?: string }>('GET', `/1.0/instances/${encodeURIComponent(name)}/state`);
    return state.type !== 'error' && state.metadata?.status === 'Stopped';
  } catch {
    return false;
  }
}

/**
 * Revoke a container's access to another app's bridge by removing the NIC.
 *
 * A default route through that NIC (a lease from before its network gave connection NICs none) goes with it, and
 * nothing else would put one back while the container runs: so the NIC's removal from a running container is followed
 * by the default-route repair, which may act with no side NIC left. An image without `ip` whose replies then don't
 * come back answers `needs-restart`: the caller restarts it once (its new leases keep the default on its own network).
 */
export type ConnectionRevoke = 'revoked' | 'needs-restart';

export async function revokeBridgeAccess(
  containerName: string,
  targetAppId: string,
): Promise<ConnectionRevoke> {
  const deviceName = `net-${targetAppId}`;
  let removedFromRunning = false;

  const res = await incusRequest<{
    status?: string;
    devices: Record<string, Record<string, string>>;
  }>('GET', `/1.0/instances/${containerName}`);
  // The source app's container is deleted first when it is uninstalled: its NIC went with it, and only the
  // ACL is left to remove.
  const sourceGone = res.type === 'error' && (res.error_code === 404 || res.status_code === 404);
  if (!sourceGone) {
    const metadata = assertIncusSuccess(res, `Read integration source ${containerName}`);
    const devices = { ...metadata.devices };
    if (devices[deviceName]) {
      // A consumer connected while it ran keeps the NIC's DHCP client (`grantBridgeAccess`): ended with the NIC, as
      // for Caddy's, so none is left behind to hold the app's next stop up. Best effort; a stopped app has none.
      await stopConnectionDhcpClients(containerName, { incusRequest, execShell }, [devices[deviceName].name ?? connectionInterface(targetAppId)]);
      delete devices[deviceName];
      const updated = await incusRequest('PUT', `/1.0/instances/${containerName}`, {
        ...metadata,
        devices,
      });
      await waitForIncusOperation(updated, 60, `Revoke ${containerName} access to ${targetAppId}`);
      removedFromRunning = metadata.status === 'Running';
    }
    const readBack = await incusRequest<{ devices: Record<string, Record<string, string>> }>('GET', `/1.0/instances/${containerName}`);
    if (assertIncusSuccess(readBack, `Read back integration NIC removal on ${containerName}`).devices?.[deviceName]) {
      throw new AppNetworkStateError(`Integration NIC ${deviceName} still exists on ${containerName}`);
    }
  }
  const aclName = integrationAclName(containerName, targetAppId);
  const acl = await incusRequest('GET', `/1.0/network-acls/${aclName}`);
  if (!(acl.type === 'error' && (acl.error_code === 404 || acl.status_code === 404))) {
    assertIncusSuccess(acl, `Read integration ACL ${aclName}`);
    const deleted = await incusRequest('DELETE', `/1.0/network-acls/${aclName}`);
    await waitForIncusOperation(deleted, 60, `Delete integration ACL ${aclName}`);
  }
  const aclReadBack = await incusRequest('GET', `/1.0/network-acls/${aclName}`);
  if (!(aclReadBack.type === 'error' && (aclReadBack.error_code === 404 || aclReadBack.status_code === 404))) {
    throw new AppNetworkStateError(`Integration ACL ${aclName} still exists after revocation`);
  }
  // Best effort: a rule left behind only withholds the target network's DNS server from a container that is not its
  // own (and has no NIC there now); a later grant uses it again.
  await setConnectionDns(containerName, targetAppId, false).catch((error) => {
    console.warn(`[app-network] Could not remove the DNS rule for ${containerName} on ${targetAppId}'s network: ${describeErrorChainForLog(error)}`);
  });
  console.log(`[app-network] Revoked ${containerName} access to ${targetAppId}`);
  if (!removedFromRunning) return 'revoked';
  // Best effort: the connection is gone either way; a repair that fails is logged by the guard.
  const route = await (async () => {
    const { defaultRouteGuard } = await import('./default-route-watch');
    return (await defaultRouteGuard()).checkRoute(containerName, 'connection removed');
  })().catch(() => undefined);
  return route === 'needs-restart' ? 'needs-restart' : 'revoked';
}

// ─── Container NIC Configuration ────────────────────────────

/**
 * Build NIC device config for a container on a per-app bridge.
 * Returns the device map to include in container creation payload.
 * Requires the bridge to already exist (subnet allocated).
 */
export async function buildAppNIC(appId: string): Promise<Record<string, Record<string, string>>> {
  const bridgeName = await getAppBridgeName(appId);
  if (!bridgeName) {
    throw new Error(`No bridge allocated for app ${appId} — call createAppNetwork() first`);
  }
  return {
    eth0: {
      type: 'nic',
      network: bridgeName,
      name: 'eth0',
      'security.acls': appAclName(appId),
      'security.acls.default.egress.action': 'allow',
      'security.acls.default.ingress.action': 'allow',
      'security.mac_filtering': 'true',
      'security.ipv4_filtering': 'true',
    },
  };
}

// ─── Durable State Reconciliation ──────────────────────────

export interface AppNetworkReconcileResult {
  repaired: string[];
  unresolved: string[];
  /** Apps whose lock was held (an install, an update, a System update until it commits): not repaired this pass. */
  skipped?: string[];
  /**
   * Apps with a doorway that waits for a YouEye part (not there yet, or being started or replaced). Everything else of
   * their network is in place; they keep running, and the next pass makes the doorway.
   */
  waiting?: string[];
  observedNetworks?: AppNetworkSummary[];
}

function instanceNameFromUsedBy(reference: string): string | null {
  const match = reference.match(/\/instances\/([^/?]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

async function stopAffectedAppContainers(
  appId: string | null,
  network?: IncusNetwork,
): Promise<string[]> {
  const names = new Set<string>();
  const roles = new Map<string, string>();
  if (appId) {
    try {
      const { readInstallMetadata } = await import('../market/metadata');
      const metadata = await readInstallMetadata(appId);
      // The app's clients first, its database last, each with its role's timeout.
      for (const { name, role } of orderContainers(containerTargets(metadata?.containers), 'stop')) {
        names.add(name);
        roles.set(name, role);
      }
    } catch {
      // Fall back to the affected network's holders below. The error that caused
      // this stop is retained by the caller as a critical Health issue.
    }
  }
  for (const reference of network?.used_by ?? []) {
    const name = instanceNameFromUsedBy(reference);
    if (name && !SYSTEM_CONTAINERS.includes(name)) names.add(name);
  }

  const stopped: string[] = [];
  for (const name of names) {
    const path = `/1.0/instances/${encodeURIComponent(name)}`;
    const before = await incusRequest<{ status?: string }>('GET', path);
    if (before.type === 'error' && (before.status_code === 404 || before.error_code === 404)) continue;
    const instance = assertIncusSuccess(before, `Observe affected app container ${name}`);
    if (instance.status !== 'Stopped') {
      // An audit never acts (the stop helper does not pass through the audit's request guard).
      if (readOnlyAudit.getStore()) throw new Error('Network audit requires a fresh admitted repair');
      // Clean first: the container keeps its data. Forced (and logged) only after its role's timeout.
      await stopContainerOrForce(name, { timeoutSec: stopTimeoutSec(roles.get(name)) });
    }
    const after = await incusRequest<{ status?: string }>('GET', path);
    if (assertIncusSuccess(after, `Read back affected app container ${name}`).status !== 'Stopped') {
      throw new Error(`Affected app container ${name} did not read back as Stopped`);
    }
    stopped.push(name);
  }
  return stopped;
}

function observationFailureRequiresWorkloadStop(error: unknown): boolean {
  if (!(error instanceof AppNetworkStateError)) return false;
  return ![
    'Cannot read or parse app network configuration',
    'Cannot inspect host IPv4 routes',
    'Unowned Incus network name collision',
  ].some((message) => error.message.startsWith(message));
}

async function stopWorkloadsAfterObservationFailure(error: unknown): Promise<string[]> {
  if (!observationFailureRequiresWorkloadStop(error)) return [];
  const networks = await listIncusNetworks();
  const managed = networks.filter(isOwnedAppNetwork);
  let state: AppNetworkIpamState | null = null;
  try {
    const config = await loadAppNetworkConfig();
    state = await readIpamState({ config, allowInitialize: false });
  } catch {
    // A globally unreadable allocator makes every owned app bridge ambiguous.
  }
  const globalRoutingAmbiguity = error instanceof AppNetworkStateError
    && error.message.includes('overlaps current route or Incus network');
  const stopped = new Set<string>();
  for (const network of managed) {
    const lease = state?.leases.find((candidate) => candidate.bridgeName === network.name);
    let affected = state === null || !lease || globalRoutingAmbiguity;
    if (lease && !affected) {
      try {
        assertOwnedNetworkMatchesLease(network, lease);
      } catch {
        affected = true;
      }
    }
    if (!affected) continue;
    const appId = network.config?.[OWNERSHIP_APP_KEY];
    const safeAppId = appId && /^[a-z0-9][a-z0-9-]{0,62}$/.test(appId) ? appId : null;
    if (!safeAppId) continue; // No proved app identity means no safe mutation admission.
    try {
      await withAppLifecycle(safeAppId, () => withAppNetworkOperationLock(safeAppId, 'reconcile-stop', async () => {
        for (const name of await stopAffectedAppContainers(safeAppId, network)) stopped.add(name);
      }));
    } catch (lockError) {
      if (lockError instanceof AppLifecycleAdmissionError
        || lockError instanceof AppNetworkOperationConflictError
        || (lockError instanceof Error && lockError.message.includes('executor lock is busy'))) continue;
      throw lockError;
    }
  }
  return [...stopped];
}

/** What a person calls the YouEye parts an app is connected to: its doorways' and the proxy. */
const PLATFORM_PART_NAMES: Record<string, string> = {
  'youeye-caddy': 'the reverse proxy',
  'youeye-id': 'YouEye ID (sign-in)', 'youeye-ui': 'the YouEye dashboard', 'youeye-postgres': 'the shared database', 'youeye-pointer': 'YouEye AI',
};
/** A YouEye part that is replaced or restarted is back well before this. */
const PLATFORM_PART_PATIENCE_MS = 5 * 60_000;

/** Since when which apps wait for a YouEye part, by its container (per process); absent before the first pass. */
interface AwaitedPart { from: number; apps: ReadonlySet<string> }
function platformPartsAwaited(): { parts?: Map<string, AwaitedPart> } {
  const registry = globalThis as typeof globalThis & { __youeyePlatformPartsAwaited?: { parts?: Map<string, AwaitedPart> } };
  return registry.__youeyePlatformPartsAwaited ??= {};
}

/**
 * One warning per YouEye part apps have waited for past the patience, with the apps that wait for it; closed once none
 * does. An app this pass could not look at (`skipped`: something else works on it) may still wait for the part it
 * waited for before, and for no other.
 */
export async function notePlatformContainers(notReady: ReadonlyMap<string, string[]>, skipped: readonly string[]): Promise<void> {
  const awaited = platformPartsAwaited();
  // A warning can be left from before this start of the Control Panel: who waited then is unknown, so a part nobody
  // waits for now closes it.
  const known = awaited.parts ? [...awaited.parts.keys()] : Object.keys(PLATFORM_PART_NAMES);
  const parts = awaited.parts ??= new Map();
  const stillUnseen = (name: string) => skipped.filter((appId) => parts.get(name)?.apps.has(appId));
  for (const name of known) {
    if (notReady.has(name) || stillUnseen(name).length > 0) continue;
    parts.delete(name);
    await resolveIssue(`${PLATFORM_PART_ISSUE_PREFIX}.${name}`);
  }
  for (const [name, apps] of notReady) {
    const from = parts.get(name)?.from ?? Date.now();
    parts.set(name, { from, apps: new Set([...apps, ...stillUnseen(name)]) });
    if (Date.now() - from < PLATFORM_PART_PATIENCE_MS) continue;
    const part = PLATFORM_PART_NAMES[name] ?? name;
    await observeIssue({
      id: `${PLATFORM_PART_ISSUE_PREFIX}.${name}`,
      severity: 'warning',
      source: 'app-network',
      title: `Apps wait for ${part}`,
      body: `${name} has not been ready for more than 5 minutes, so these apps can't reach it: ${apps.join(', ')}. Nothing of them was stopped; they are connected as soon as it is back.`,
      fixable: false,
      learnMore: '/settings/system/health',
      debounce: 1,
    });
  }
}

/** Wait before a second look when the first app-network observation fails (see reconcileAppNetworks). */
const APP_NETWORK_REOBSERVE_MS = 3_000;

/**
 * Compare the strict allocator store with Incus and repair only resources whose
 * ownership is proved by the lease and Incus metadata. Ambiguous or corrupt
 * state is never adopted or deleted automatically.
 */
export async function reconcileAppNetworks(): Promise<AppNetworkReconcileResult> {
  const repaired: string[] = [];
  const unresolved: string[] = [];
  const skipped: string[] = [];
  const waiting: string[] = [];
  /** The YouEye parts those apps wait for, each with its apps. */
  const notReady = new Map<string, string[]>();
  let observation: AppNetworkObservation;
  /** The bridges this pass's observation took from kept reads, not read now. */
  const keptInPass = new Set<string>();
  let activeInstalls: Set<string>;
  let interruptedCleanupPending: (appId: string) => boolean;

  try {
    const tracker = await import('../market/install-tracker');
    activeInstalls = new Set(tracker.getAllActiveInstalls().map((operation) => operation.appId));
    interruptedCleanupPending = tracker.isInterruptedInstallCleanupPending;
    try {
      // A stopped-on-purpose app's bridge read in an earlier pass stands in for a new read (`quietStoppedBridge`).
      observation = await lookAtAppNetworks({ reuse: async (network) => {
        const quiet = await quietStoppedBridge(network);
        if (quiet) keptInPass.add(network.name);
        return quiet;
      } });
    } catch {
      keptInPass.clear();
      // A kept read may be what differs (a stopped app updated since): look again with every bridge read now.
      try {
        observation = await lookAtAppNetworks();
      } catch {
        // An uninstall deleting a bridge in the same second leaves a half-changed view; look once more before
        // raising a critical issue (which blocks installs and may stop workloads).
        await new Promise((resolve) => setTimeout(resolve, APP_NETWORK_REOBSERVE_MS));
        observation = await lookAtAppNetworks();
      }
    }
    await resolveIssue(`${NETWORK_ISSUE_PREFIX}.state`);
  } catch (error) {
    const message = safeNetworkFailure(error);
    unresolved.push(`app-network-state:${message}`);
    let bootstrapRepair: AppNetworkBootstrapResult | null = null;
    try {
      bootstrapRepair = await canRepairEmptyAppNetworkBootstrap();
    } catch {
      // A repair action is offered only when a second independent inventory
      // proves the exact empty-install preconditions.
    }
    let stopped: string[] = [];
    try {
      stopped = await stopWorkloadsAfterObservationFailure(error);
    } catch {
      unresolved.push('app-network-state-stop:stop-or-verification-failed');
    }
    await observeIssue({
      id: `${NETWORK_ISSUE_PREFIX}.state`,
      severity: 'critical',
      source: 'app-network',
      title: bootstrapRepair?.eligible
        ? 'App network pool collides with the appliance network'
        : 'App network ownership state requires attention',
      body: `Allocator, route, or Incus ownership state could not be verified. App installs are blocked and no ambiguous network was adopted or deleted. ${bootstrapRepair?.eligible ? `${bootstrapRepair.reason}. The guarded repair is available because no app metadata, leases, active installs, or app bridges exist. ` : ''}${stopped.length > 0 ? `Only workloads on affected owned bridges were stopped: ${stopped.join(', ')}. ` : ''}${message}`,
      fixable: bootstrapRepair?.eligible === true,
      repairFn: bootstrapRepair?.eligible ? 'repair-empty-app-network' : null,
      learnMore: '/settings/system/health',
      debounce: 1,
    });
    return { repaired, unresolved };
  }

  const initialLeaseCount = observation.state.leases.length;
  // The box's names as Pi-hole answers them, read once for every bridge of this pass (`appBoxNamesDnsConfig`).
  // Unreadable: every bridge keeps the names it has, and the pass says so.
  let boxNames: PassBoxNames | null = null;
  if (initialLeaseCount > 0) {
    const read = boxNamesWrites.count;
    const names = await (await import('../apps/box-names-dns')).readBoxNameAddresses();
    if (names) boxNames = { names, read };
    else unresolved.push('app-network-box-names:Pi-hole could not be read');
  }
  let unchangedApps = 0;
  const auditReads = new Map<string, Promise<unknown>>(observation.networks.map(network => [
    `/1.0/networks/${network.name}`,
    Promise.resolve({ type: 'sync', status_code: 200, metadata: network }),
  ]));
  for (const originalLease of [...observation.state.leases]) {
    // A read-only comparison needs no mutation lease. The audit wrapper rejects
    // every provider write before dispatch; any uncertainty enters the existing
    // fresh, locked repair path below. Do not acquire hundreds of OS locks just
    // to prove that unchanged resources need no work.
    if (originalLease.state === 'active') {
      try {
        const candidateState = await readIpamState({ config: await loadAppNetworkConfig(), allowInitialize: false });
        const candidate = candidateState.leases.find(lease => lease.appId === originalLease.appId);
        if (!candidate || candidate.operationId !== originalLease.operationId
          || candidate.state !== originalLease.state || candidate.bridgeName !== originalLease.bridgeName
          || candidate.cidr !== originalLease.cidr) throw new Error('App ownership changed during audit');
        const { readInstallMetadata } = await import('../market/metadata');
        const metadata = await readInstallMetadata(candidate.appId);
        if (!metadata || metadata.lifecycleState === 'installing') throw new Error('App lifecycle requires fresh repair admission');
        // An app its administrator turned off can't be reached: audit its network every 10 minutes, not every pass.
        // Turned on again, it is audited on every pass.
        const { shouldSuppressAppRecovery } = await import('../market/app-prober');
        const stopped = shouldSuppressAppRecovery(metadata);
        const audited = stoppedNetworkAudits().get(candidate.appId);
        if (stopped && audited !== undefined && keptWithin(audited, STOPPED_APP_AUDIT_MS)) {
          unchangedApps++;
          continue;
        }
        if (!stopped) stoppedNetworkAudits().delete(candidate.appId);
        // Started since the observation took its bridge from a kept read: its audit reads the bridge now.
        if (keptInPass.has(candidate.bridgeName)) auditReads.delete(`/1.0/networks/${candidate.bridgeName}`);
        await readOnlyAudit.run(auditReads, async () => {
          const network = assertIncusSuccess(
            await incusRequest<IncusNetwork>('GET', `/1.0/networks/${candidate.bridgeName}`),
            'Audit app network ownership',
          );
          await reconcileActiveAppNetwork(candidate, network, metadata, boxNames);
        });
        await resolveIssue(`${NETWORK_ISSUE_PREFIX}.${candidate.appId}`);
        if (stopped) stoppedNetworkAudits().set(candidate.appId, Date.now());
        unchangedApps++;
        continue;
      } catch {
        // Drift, disconnects and unknown state never authorize effects from a
        // shared snapshot. Re-observe under both mutation locks below.
        // What was kept of the objects this audit compared is read again: it may be what was wrong (an event that never came).
        forgetKeptReads(`/1.0/networks/${originalLease.bridgeName}`,
          `/1.0/network-acls/${appAclName(originalLease.appId)}`, `/1.0/network-acls/${CADDY_APP_ACL}`);
      }
    }
    try {
      await withAppLifecycle(originalLease.appId, () =>
        withAppNetworkOperationLock(originalLease.appId, 'reconcile', async () => {
          // Read durable ownership again after admission even when no repair is
          // needed. Shared observations are hints for skipping work, never a
          // substitute for mutation authority or an update's current fencing.
          const candidateState = await readIpamState({ config: await loadAppNetworkConfig(), allowInitialize: false });
          const candidate = candidateState.leases.find(lease => lease.appId === originalLease.appId);
          if (!candidate || candidate.operationId !== originalLease.operationId
            || candidate.state !== originalLease.state || candidate.bridgeName !== originalLease.bridgeName
            || candidate.cidr !== originalLease.cidr) return;
          // A repair can change shared system devices. No other app may inspect
          // the pre-repair map, and the repair itself must read live objects.
          auditReads.clear();
          // The initial observation may predate admission. Refresh under both locks
          // before repairing attachments or ACLs so an update's fencing is never undone.
          // A keep recorded after this read is newer than the mode read from it (cleanupAppByScan below).
          const observedAt = Date.now();
          observation = await observeAppNetworkState();
          const currentLease = observation.state.leases.find(lease => lease.appId === originalLease.appId);
          if (!currentLease || currentLease.operationId !== originalLease.operationId
            || currentLease.state !== originalLease.state || currentLease.bridgeName !== originalLease.bridgeName
            || currentLease.cidr !== originalLease.cidr) return;
          const network = observation.networks.find((candidate) => candidate.name === originalLease.bridgeName);
          try {
            if (network) assertOwnedNetworkMatchesLease(network, originalLease);

            if (originalLease.state === 'reserved' && activeInstalls.has(originalLease.appId)) {
              // A live installer owns this transitional lease.
              return;
            }
            // An install a Control Panel restart cut is its own cleanup's (market/reconciler.ts
            // cleanupInterruptedInstall), as in the app pass: it waits out a create that still runs in Incus before it
            // removes anything. Removing the network and the record here first would come back clean while that
            // create runs on, and lift the install's block before the instance lands with the old installation's tags.
            // Read now, under the locks: the cleanup's end (or a forced removal) clears it. An installed app's network
            // is never held up by it (only the transitional leases and an installing record below).
            const leftToInterruptedCleanup = () => interruptedCleanupPending(originalLease.appId);

            if (originalLease.state === 'reserved' || originalLease.state === 'cleanup_pending') {
              if (leftToInterruptedCleanup()) return;
              if (originalLease.state === 'reserved') {
                await mutateIpamState({ config: observation.config, allowInitialize: false }, (state) =>
                  transitionLease(state, originalLease.appId, 'cleanup_pending', {
                    operationId: originalLease.operationId,
                    failure: {
                      stage: 'reconcile-interrupted-reservation',
                      message: 'No live durable install operation owns this reservation',
                      observedAt: new Date().toISOString(),
                    },
                  }),
                );
              }
              // An uninstall someone started that did not complete (its record says cleanupPending) is not finished
              // here: this pass would keep the data (keep-data), and an uninstall that was deleting it would silently
              // leave its volumes for the next install to adopt. It waits for `youeye app remove <id>`
              // (or --force), which knows whether to keep the data; the issue stays open meanwhile.
              const { readInstallMetadata } = await import('../market/metadata');
              const pending = await readInstallMetadata(originalLease.appId).catch(() => null);
              let keepData = true;
              if (pending?.cleanupPending && pending.lifecycleState !== 'installing') {
                // A removal request for this app is running or waiting for the locks (e.g. a --keep-data retry that
                // waited for a failing attempt, its keep not on the lease yet), or another user operation is queued:
                // it goes first, the pass comes back in 30 s.
                if (isRemovalRequested(originalLease.appId) || isUserOperationWaiting(originalLease.appId)) return;
                // Finished only as the user asked: the mode recorded on the lease as read now, under both locks
                // (currentLease), never the snapshot taken before them; a keep request that ran in between (and
                // stopped early) is the user's latest. Without a recorded mode it is left for them. Logged once per
                // app and process: the pass runs every 30 s.
                const mode = removalModeOf(currentLease.failure?.stage);
                if (!mode) {
                  if (!unfinishedRemovalsLogged.has(originalLease.appId)) {
                    unfinishedRemovalsLogged.add(originalLease.appId);
                    console.warn(`[app-network] ${originalLease.appId}: its removal did not finish; it is left for `
                      + `youeye app remove ${originalLease.appId} (add --delete-data to delete its data)`);
                  }
                  return;
                }
                keepData = mode === 'keep-data';
              }
              unfinishedRemovalsLogged.delete(originalLease.appId);
              const { cleanupAppByScan } = await import('../market/reconciler');
              const cleanup = await cleanupAppByScan(originalLease.appId, { keepData }, observedAt);
              repaired.push(...cleanup.repaired.map((item) => `app-network:${item}`));
              if (cleanup.unresolved.length > 0) {
                throw new Error(cleanup.unresolved.join('; '));
              }
              await resolveIssue(`${NETWORK_ISSUE_PREFIX}.${originalLease.appId}`);
              return;
            }

            if (!network) {
              throw new AppNetworkStateError(
                `Active lease ${originalLease.appId} owns ${originalLease.bridgeName}, but the bridge is absent`,
              );
            }

            const { readInstallMetadata } = await import('../market/metadata');
            const metadata = await readInstallMetadata(originalLease.appId);
            if (!metadata) {
              throw new AppNetworkStateError(
                `Active lease ${originalLease.appId} has no install metadata; refusing automatic adoption or deletion`,
              );
            }
            if (metadata.lifecycleState === 'installing' && !activeInstalls.has(originalLease.appId)) {
              if (leftToInterruptedCleanup()) return;
              await mutateIpamState({ config: observation.config, allowInitialize: false }, (state) =>
                transitionLease(state, originalLease.appId, 'cleanup_pending', {
                  operationId: originalLease.operationId,
                  failure: {
                    stage: 'reconcile-interrupted-finalization',
                    message: 'No live durable install operation owns installing metadata',
                    observedAt: new Date().toISOString(),
                  },
                }),
              );
              const { cleanupAppByScan } = await import('../market/reconciler');
              const cleanup = await cleanupAppByScan(originalLease.appId);
              repaired.push(...cleanup.repaired.map((item) => `app-network:${item}`));
              if (cleanup.unresolved.length > 0) throw new Error(cleanup.unresolved.join('; '));
              await resolveIssue(`${NETWORK_ISSUE_PREFIX}.${originalLease.appId}`);
              return;
            }
            await reconcileActiveAppNetwork(currentLease, network, metadata, boxNames);
            await resolveIssue(`${NETWORK_ISSUE_PREFIX}.${originalLease.appId}`);
          } catch (error) {
            // A supported install/remove/repair owns the same per-app lock. The
            // observation above is necessarily stale while that mutation is in
            // flight, so let its postconditions (and the next reconciliation pass)
            // decide health instead of raising a false critical issue.
            if (error instanceof AppNetworkOperationConflictError) return;

            // Only a doorway waits: what isolates the app was checked in this pass, so it keeps running.
            if (error instanceof PlatformContainerNotReadyError) {
              waiting.push(originalLease.appId);
              for (const name of error.containers) notReady.set(name, [...notReady.get(name) ?? [], originalLease.appId]);
              await resolveIssue(`${NETWORK_ISSUE_PREFIX}.${originalLease.appId}`);
              return;
            }

            // Reconciliation observes the allocator and Incus before it starts
            // checking each lease. A supported uninstall can finish between that
            // snapshot and this catch block. If the exact lease no longer exists,
            // or has since advanced to a different operation/state, the failure was
            // derived from stale ownership state and must not become a persistent
            // critical issue that blocks the next install.
            try {
              const latest = await observeAppNetworkState();
              const currentLease = latest.state.leases.find(
                (candidate) => candidate.appId === originalLease.appId,
              );
              const leaseAdvanced = currentLease
                && (currentLease.operationId !== originalLease.operationId
                  || currentLease.state !== originalLease.state
                  || currentLease.bridgeName !== originalLease.bridgeName
                  || currentLease.cidr !== originalLease.cidr);
              if (!currentLease || leaseAdvanced) {
                await resolveIssue(`${NETWORK_ISSUE_PREFIX}.${originalLease.appId}`);
                return;
              }
            } catch {
              // If fresh ownership cannot be observed, retain the conservative
              // critical path below. Ambiguous state must never be auto-adopted.
            }

            let stopped: string[] = [];
            if (originalLease.state === 'active') {
              try {
                stopped = await stopAffectedAppContainers(originalLease.appId, network);
              } catch {
                unresolved.push(`app-network-stop:${originalLease.appId}:stop-or-verification-failed`);
              }
            }
            const message = safeNetworkFailure(error);
            unresolved.push(`app-network:${originalLease.appId}:${message}`);
            // A restore cut while it replaced the app: no repair brings the containers back, restoring again does.
            const { readInstallMetadata } = await import('../market/metadata');
            const { restoreUnfinished } = await import('../apps/unfinished-removal');
            if (await readInstallMetadata(originalLease.appId).then((record) => restoreUnfinished(record)).catch(() => false)) {
              await observeIssue({
                id: `${NETWORK_ISSUE_PREFIX}.${originalLease.appId}`,
                severity: 'critical',
                source: 'app-network',
                title: `The restore of ${originalLease.appId} was cut off`,
                body: `It had begun to replace the app, so ${originalLease.appId} does not run. Restore it again in Settings → Backup.`,
                fixable: false,
                learnMore: '/settings/backup',
                debounce: 1,
              });
              return;
            }
            await observeIssue({
              id: `${NETWORK_ISSUE_PREFIX}.${originalLease.appId}`,
              severity: 'critical',
              source: 'app-network',
              title: `App network isolation could not be verified for ${originalLease.appId}`,
              body: `Lease ${originalLease.bridgeName} (${originalLease.cidr}) remains owned and non-reusable. ${stopped.length > 0 ? `Only the affected app containers were stopped: ${stopped.join(', ')}. ` : ''}${message}`,
              fixable: true,
              repairFn: 'reconcile-apps',
              learnMore: '/settings/system/health',
              debounce: 1,
            });
          }
        }));
    } catch (error) {
      // Lifecycle admission is the authority even when the old writer has died.
      // An unfinished receipt is never grounds for automatic network repair.
      if (error instanceof AppLifecycleAdmissionError
        || error instanceof AppNetworkOperationConflictError
        || (error instanceof Error && error.message.includes('executor lock is busy'))) {
        skipped.push(originalLease.appId);
        continue;
      }
      unresolved.push(`app-network:${originalLease.appId}:${safeNetworkFailure(error)}`);
    }
  }

  if (waiting.length > 0) console.log(`[app-network] ${waiting.join(', ')}: running; a connection to YouEye waits for ${[...notReady.keys()].join(', ')}`);
  await notePlatformContainers(notReady, skipped);

  // Only a wholly unchanged pass can lend its observation to the outer scan.
  // Repair, cleanup or an admission/ownership race invalidates that shortcut.
  return { repaired, unresolved, skipped, waiting, observedNetworks: unchangedApps === initialLeaseCount
    ? summarizeAppNetworks(observation.state.leases) : undefined };
}

async function reconcileActiveAppNetwork(
  lease: AppNetworkLease,
  network: IncusNetwork,
  metadata: NonNullable<Awaited<ReturnType<typeof import('../market/metadata').readInstallMetadata>>>,
  boxNames: PassBoxNames | null,
): Promise<void> {
  const containerNames = (metadata.containers ?? [])
    .map(container => container.containerName)
    .filter((name): name is string => Boolean(name));
  if (containerNames.length === 0) throw new AppNetworkStateError(`Active lease ${lease.appId} has no recorded containers`);
  const options = appEgressOptionsOf(metadata);
  await reconcileAppBridgeDns(network, lease, metadata.containers ?? [], boxNames);
  // The bridge's NAT follows the record's internet and home network choices (an app installed before they were
  // recorded keeps the NAT it has).
  await reconcileAppBridgeNat(network, lease, appNatWanted(metadata));
  // A YouEye part that is not there yet (the proxy, YouEye ID while it is replaced) keeps nothing else of the app from
  // its check: what isolates the app follows, and only then this pass says what the app waits for.
  const waiting: PlatformContainerNotReadyError[] = [];
  for (const connect of [
    () => onPlatformContainer('youeye-caddy', () => addCaddyToProvedAppNetwork(lease.appId, lease.bridgeName, recordedProxyAddress(network, lease))),
    async () => addSystemProxiesToProvedGateway(lease.appId, await getSystemServices(options), lease.gateway),
  ]) {
    try {
      await connect();
    } catch (error) {
      if (!(error instanceof PlatformContainerNotReadyError)) throw error;
      waiting.push(error);
    }
  }
  await applyEgressAclToProvedBridge(lease.appId, containerNames, options, lease.bridgeName);
  // Manifest `exec:`: Spine's Docker API stand-in follows the record (a Spine restart, a restore, a reboot).
  if (metadata.execSidecars?.length) {
    const { reconcileAppExec } = await import('../market/app-exec');
    await reconcileAppExec(metadata, lease.bridgeName, { audit: Boolean(readOnlyAudit.getStore()) });
  }
  if (waiting.length > 0) {
    throw new PlatformContainerNotReadyError(waiting.flatMap((error) => error.containers), { cause: waiting[0].cause });
  }
}

async function reconcileAppBridgeNat(network: IncusNetwork, lease: AppNetworkLease, wanted: boolean | null): Promise<void> {
  if (wanted === null) return;
  assertOwnedNetworkMatchesLease(network, lease);
  if ((network.config?.['ipv4.nat'] === 'true') === wanted) return;
  await setProvedBridgeNat(lease.bridgeName, wanted);
}

/** A fresh visibility gate under app admission, not allocation/repair authority.
 * The global audit has already checked the entire inventory. UI reconciliation
 * only needs to prove that this app still owns its active bridge before exposing
 * its registration; it must not repeat every other app's network inventory. */
export async function hasActiveAppNetwork(appId: string): Promise<boolean> {
  const config = await loadAppNetworkConfig();
  const state = await readIpamState({ config, allowInitialize: false });
  const lease = state.leases.find(candidate => candidate.appId === appId);
  if (!lease || lease.state !== 'active') return false;
  const network = assertIncusSuccess(
    await incusRequest<IncusNetwork>('GET', `/1.0/networks/${lease.bridgeName}`),
    'Read active app network',
  );
  assertOwnedNetworkMatchesLease(network, lease);
  return true;
}

// ─── Query Helpers ──────────────────────────────────────────

/**
 * List all per-app bridges.
 */
interface AppNetworkSummary {
  appId: string;
  bridgeName: string;
  subnet: number;
  subnetCIDR: string;
  state: AppNetworkLease['state'];
}

function summarizeAppNetworks(leases: AppNetworkLease[]): AppNetworkSummary[] {
  return leases.map((lease) => ({
    appId: lease.appId,
    bridgeName: lease.bridgeName,
    subnet: lease.bridgeId,
    subnetCIDR: lease.cidr,
    state: lease.state,
  }));
}

export async function listAppNetworks(): Promise<AppNetworkSummary[]> {
  return summarizeAppNetworks((await observeAppNetworkState()).state.leases);
}

// System app IDs — the short names used in manifests and bridge records.
// Used by bridges/manager.ts and bridges/route.ts to reject bridges to system containers.
export const SYSTEM_APP_IDS = [
  'postgres', 'caddy', 'pihole', 'control', 'ui',
];

export { SYSTEM_CONTAINERS, BRIDGE_PREFIX };
export {
  AppNetworkOperationConflictError,
  AppNetworkStateError,
  withAppNetworkOperationLock,
};
