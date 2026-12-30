import { readdir, lstat, readFile } from 'node:fs/promises';
import { stagingFreeBytes } from '@/lib/spine/free-space';
import { incusRequest, execCommand, execShell, incusDownloadFile, incusUploadFile } from '@/lib/incus/server';
import {
  containerState, stopContainer, forceStopContainer, stopTimeoutSec, ContainerStopTimeoutError,
  startContainer, waitForRunning, waitForContainerExec,
  deleteInstance, rebuildContainer, type LocalImage,
  buildRollbackCopyRequest, waitForStopToEnd,
} from '@/lib/incus/snapshot';
import { waitForIncusOperation } from '@/lib/incus/operations';
import { containerTargets, orderContainers, type ContainerTarget } from '@/lib/apps/container-order';
import { ownDatabaseEngine, readinessCheck } from '@/lib/apps/container-readiness';
import { addRoute, getConfig, getRoutes, removeRoute, setConfig } from '@/lib/caddy/client';
import { routeServers } from '@/lib/caddy/servers';
import { withCaddyMutation } from '@/lib/caddy/serial';
import { readInstallMetadata, saveInstallMetadata, listInstalledApps } from './metadata';
import { deleteAppStorage, inspectAppStorage, ensureSharedFolderVolumes, sharedFolderPoolFor } from './storage';
import { removeGeneratedSecrets } from './manifest-secrets';
import { removeSetInputs } from './app-inputs';
import type { SsoBackchannelBefore } from './update-sso';
import { appServiceCredentials } from '../apps/service-credential-store';
import { getAdmissionSnapshot } from '../admission/store';
import { appWideResources } from '../admission/lookups';
import { getInstalledApp, restoreInstalledAppUpdateState, type InstalledAppUpdateState } from './installed-apps';
import { syncAppManifestObjectToUI } from './ui-manifest-sync';
import { readFrozenUpdateManifest } from './frozen-manifest';
import { describeErrorChainForLog } from './install-tracker';
import { getBridgesForApp } from '../bridges/store';
import {
  activeConnectionEnvironment, ociEnvironmentForUpdate, primaryConnectionContainer, renderOCIConnectionEnvironment,
} from '../bridges/environment';
import { integrationAclName } from '../incus/app-network';
import { isLanNic, isPrimaryContainer, LAN_DEVICE, LAN_NETWORK_KIND, recordJoinsHomeNetwork } from './home-network';
export { readFrozenUpdateManifest } from './frozen-manifest';
import type { AppManifest, InstallMetadata, VariableContext } from './types';
import { writeAllConfigFiles } from './config-writer';
import { envToString, platformVariables, withPlatformVariables } from './platform-env';
import { CONTAINER_DOMAIN } from './constants';
import { isManagedTrustMount } from './caddy-ca';
import { aiSettingsOn, updateConfigurationContext, updateEnvironment, resolveUpdateTemplate } from './update-configuration';
import { restoreUpdateSignIn, SSO_CLIENT_STEP, withTrustVariables } from './update-sign-in';
import { resolveCommand } from './app-format/command';
import {
  planAppUpdateInventory, AppUpdatePreflightError, type AppUpdateInventory,
  type UpdateInventoryObservations,
} from './update-inventory';
import { updateResourceKey, type AppUpdateRecord, type UpdateResource, type UpdateCheckpoint } from './update-journal';
import type { AppUpdateProvider } from './update-transaction';
import { AppUpdateWorkspace, updateDigest } from './update-workspace';
import { waitForAppHealth, waitForCommandHealth, waitForPostgresHealth } from './health';
import {
  createAppUpdatePostgresProvider, incusAppUpdatePostgresIO,
  type AppUpdatePostgresFence, type AppUpdatePostgresCheckpoint, type AppUpdatePostgresScope,
  type AppUpdatePostgresSecurity,
  type AppUpdatePostgresStaging,
} from './update-postgres';
import {
  DATABASE_MOVE_STAGING_DEVICE, DATABASE_MOVE_STAGING_KIND, DATABASE_MOVE_STAGING_PATH,
  savedClustersScript, clusterIdentifierScript, analyzeScript, contentScript, databaseMoveReserveBytes, databaseMoveStagingVolume, dropScript, dumpScript,
  emptyDatabaseMoveState, emptyScript, firstError, imageScript, initializedScript, inspectScript, majorOf,
  missingExtensions, moveDifferences, moveIdentifier, movePath, parseContent, parseDump, parseImage, parseInitialized,
  onDatabaseVolume, parseInspection, readyScript, reserveDatabaseMove, restoreScript,
  type DatabaseMovePlan, type DatabaseMoveStage, type DatabaseMoveState,
} from './update-database-move';

type Instance = {
  name: string; config: Record<string, string>; devices: Record<string, Record<string, string>>;
  expanded_devices: Record<string, Record<string, string>>; profiles: string[];
};
type Volume = { name: string; config: Record<string, string>; content_type: string; used_by: string[]; description?: string };
type RecoveryPlan = {
  metadata: InstallMetadata; installed: InstalledAppUpdateState; manifest: AppManifest;
  inventory: AppUpdateInventory; instances: Instance[];
  postgres?: AppUpdatePostgresScope;
  /** Absent in plans written before 0.6.9 (they held an overall revision made by an older function). */
  securityParts?: SecurityParts;
  capacity: { pools: Array<{ name: string; requiredBytes: number }>; stateBytes: number };
  volumeDescriptions: Array<{ pool: string; name: string; description: string }>;
  /** The update moves the app's own PostgreSQL to the target's engine image (`database.engine_upgrade`). */
  databaseMove?: DatabaseMovePlan;
  /** The app's YouEye ID client and its back-channel logout URI before the update (null: no client); absent in
   *  plans written before the update could set it (update-sso.ts). */
  ssoBackchannel?: SsoBackchannelBefore | null;
  /** The environment of each system container the update rebuilds from an image (a native app moving to
   *  `platform: native` with `image:`), by container name: read at preflight, as its `/etc/<name>.env` goes with the
   *  old root. Absent when no container changes type. */
  systemEnvironments?: Record<string, Record<string, string>>;
};
/** A system container's environment, from its `/etc/<name>.env`. */
async function readSystemEnvironment(name: string): Promise<Record<string, string>> {
  const bytes = await incusDownloadFile(name, `/etc/${name}.env`);
  if (bytes.length > 1024 * 1024) throw new Error('Installed environment is oversized');
  return Object.fromEntries(bytes.toString().split('\n').filter(line => /^[A-Za-z_][A-Za-z0-9_]*=/.test(line))
    .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}
function code(code: string, message: string): never { throw new AppUpdatePreflightError(code, message); }
/** The empty tmpfs YouEye puts at an image `VOLUME` above a data mount (`@/lib/incus/oci-image-volumes`): no data. */
function isImageVolumeTmpfs(name: string, device: Record<string, string>): boolean {
  return name.startsWith('image-volume-') && device.type === 'disk' && device.source === 'tmpfs:' && !device.pool;
}
async function read<T>(url: string): Promise<T> {
  const response = await incusRequest<T>('GET', url);
  if (response.type === 'error' || !response.metadata) throw new Error('App update provider inspection failed');
  return response.metadata;
}
/**
 * A rebuild that failed can leave the deleted instance's old root mounted at its path in the pool (Incus kept a
 * mount it counted as in use): the rename of the runtime copy onto that path then fails with "file exists". Spine,
 * which sees the host, clears it once Incus has no instance of that name: it unmounts what of that pool is mounted
 * there and removes the empty directory, and refuses anything else. A Spine without that call (404) leaves it as
 * before; any other refusal, or no answer, stops the rollback with the path and why.
 */
async function clearLeftoverRuntimePath(original: Instance, name: string): Promise<void> {
  const pool = Object.values(original.expanded_devices).find(d => d.type === 'disk' && d.path === '/')?.pool;
  if (!pool) return;
  const path = `/var/lib/incus/storage-pools/${pool}/containers/${name}`;
  const { spineClient, SpineAPIError } = await import('@/lib/spine/client');
  try {
    const cleared = await spineClient.clearLeftoverInstancePath(pool, name);
    if (cleared.state === 'removed') {
      console.warn(`[app-update] ${path} was left by the failed rebuild; Spine cleared it (${cleared.unmounted ?? 0} mount(s))`);
    }
  } catch (error) {
    // A Spine without the route (404), or a box that is not a sealed appliance (the route answers only there):
    // the rename goes on as before this call existed.
    if (error instanceof SpineAPIError && (error.statusCode === 404 || error.code === 'appliance_required')) return;
    throw new Error(`${path} blocks the restore: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
async function optionalInstance(name: string): Promise<Instance | null> {
  const response = await incusRequest<Instance>('GET', `/1.0/instances/${e(name)}`);
  if (response.type === 'error' && (response.error_code === 404 || response.status_code === 404)) return null;
  if (response.type === 'error' || !response.metadata) throw new Error('App runtime inspection failed');
  return response.metadata;
}
/**
 * Incus refuses a change while another operation holds the instance; nothing was done, so the change is asked again.
 * Seen live: the config write right after an idle runtime's stop, while that stop's own clean-up still held the lock.
 */
const INSTANCE_BUSY = /Instance is busy running a "?\w+"? operation/;
const INSTANCE_BUSY_WAIT_MS = 60_000;
async function effect(method: 'PUT' | 'POST' | 'DELETE', url: string, body?: unknown) {
  const deadline = Date.now() + INSTANCE_BUSY_WAIT_MS;
  for (;;) {
    try {
      const result = await incusRequest(method, url, body, { timeout: 660_000 });
      if (result.type === 'error') {
        throw new Error(INSTANCE_BUSY.test(String(result.error ?? '')) ? String(result.error) : 'App update provider operation failed');
      }
      await waitForIncusOperation(result, 600, 'App update provider operation');
      return;
    } catch (error) {
      if (!(error instanceof Error) || !INSTANCE_BUSY.test(error.message) || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
  }
}
const e = encodeURIComponent;
function volumeURL(pool: string, name: string) { return `/1.0/storage-pools/${e(pool)}/volumes/custom/${e(name)}`; }
function runtimeReference(record: AppUpdateRecord, index: number) {
  return `ye-rollback-${record.id.replaceAll('-', '').slice(0, 12)}-${index}`;
}
function pointName(record: AppUpdateRecord) { return `update-${record.id}`; }
function isolatedRecoveryDevices(instance: Instance): Instance['devices'] {
  const devices = structuredClone(instance.devices);
  for (const [name, device] of Object.entries(instance.expanded_devices)) {
    if (device.type === 'nic' || device.type === 'proxy') devices[name] = { type: 'none' };
  }
  return devices;
}
function stateOf(app: NonNullable<Awaited<ReturnType<typeof getInstalledApp>>>): InstalledAppUpdateState {
  const { installedVersion, catalogVersion, updateAvailable, switchPending, installedTag, installedBranch,
    channelSource, candidateVersion, candidateBranch, candidateTag } = app;
  return { installedVersion, catalogVersion, updateAvailable, switchPending, installedTag, installedBranch,
    channelSource, candidateVersion, candidateBranch, candidateTag };
}
/**
 * The app's own security state that an update must never roll back across: who owns it and its data, how users
 * reach it, its service credential and its secrets. Only this app's state: no timestamps, no box-wide user list.
 * Fields the update itself writes (versions, manifest references, containers, release floors, updatedAt, and the
 * shown `credentials` since 0.6.20) are not here.
 */
// `sharedFolders` and `storageVolumes` are update-owned since an update may add a shared folder (0.9.0), and so is
// `householdFolders` since an update may add or narrow a household folder (0.11.0): restore() puts them back with the
// containers, whose devices it restores.
const SECURITY_FIELDS = ['appId', 'installationId', 'admissionOwnerId', 'integration', 'enableSSO', 'hasSSO',
  'ssoClientId', 'ssoSlug', 'forwardAuthEnabled', 'forwardAuthSlug', 'protectWithAccountLogin', 'perUserData',
  'subdomain', 'domain', 'selectedIntegrations', 'usePerAppBridge', 'databaseMode', 'databaseName', 'databaseUser',
  'databasePasswordFile', 'aiConnection',
  'serviceCredentialState'] as const satisfies ReadonlyArray<keyof InstallMetadata>;
const SECRET_FILE_LIMIT = { files: 256, fileBytes: 1024 * 1024, totalBytes: 16 * 1024 * 1024, depth: 4 };
type SecurityParts = { metadata: string; files: string; credential: string; admission: string; resources: string };
function stable(value: unknown): string {
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(',')}}`;
}
/** Every regular file under the app directory (secrets/ included), bounded; links and devices are refused. */
async function securityFiles(dir: string): Promise<Array<[string, string]>> {
  const files: Array<[string, string]> = [];
  let total = 0;
  const walk = async (relative: string, depth: number): Promise<void> => {
    for (const name of (await readdir(relative ? `${dir}/${relative}` : dir)).sort()) {
      const path = relative ? `${relative}/${name}` : name;
      if (!relative && (name === 'install.json' || name.startsWith('.install-'))) continue;
      const stat = await lstat(`${dir}/${path}`);
      if (stat.isDirectory() && depth < SECRET_FILE_LIMIT.depth) { await walk(path, depth + 1); continue; }
      total += stat.size;
      if (!stat.isFile() || stat.size > SECRET_FILE_LIMIT.fileBytes || files.length >= SECRET_FILE_LIMIT.files
        || total > SECRET_FILE_LIMIT.totalBytes) {
        code('unknown-security-state', `App security file ${path} is not a bounded regular file.`);
      }
      files.push([path, updateDigest(await readFile(`${dir}/${path}`))]);
    }
  };
  await walk('', 0);
  return files;
}
async function securityParts(metadata: InstallMetadata): Promise<SecurityParts> {
  const fields = Object.fromEntries(SECURITY_FIELDS.filter(key => Object.hasOwn(metadata, key))
    .map(key => [key, metadata[key]]));
  const files = await securityFiles(`/var/lib/youeye/app-${metadata.appId}`);
  const credential = await appServiceCredentials.projection(metadata.appId);
  const admission = await getAdmissionSnapshot(metadata.appId);
  if (!credential || !admission) code('unknown-security-state', 'App credential and ownership authority must be available.');
  const { installationId, generation, revision, status, verifierHash } = credential;
  const { appId, ownerId, mode, userIds, groupIds, publicAccess, state } = admission.policy;
  // The policy revision moves when anything that changes this app's admission changes (database triggers), so the
  // box-wide principal list is not needed. Per-user private resources are left out for the same reason.
  const resources = await appWideResources(metadata.appId);
  return {
    metadata: updateDigest(stable(fields)),
    files: updateDigest(stable(files)),
    credential: updateDigest(stable({ installationId, generation, revision, status, verifierHash })),
    admission: updateDigest(stable({ appId, installationId: admission.policy.installationId, ownerId, mode, userIds,
      groupIds, publicAccess, state, revision: admission.policy.revision })),
    resources: updateDigest(stable(resources)),
  };
}
/** The logical checkpoint is for an app's database in the shared platform PostgreSQL only. */
function postgresScope(metadata: InstallMetadata, manifest: AppManifest): AppUpdatePostgresScope | undefined {
  if (manifest.database?.mode !== 'shared') return undefined;
  const resolve = (value: string | undefined) => {
    if (!value) code('unknown-database-identity', 'A database resource identity is missing.');
    return value.replaceAll('${app.id}', metadata.appId).replaceAll('${app.name}', metadata.appId);
  };
  return {
    appId: metadata.appId, engine: 'youeye-postgres',
    database: resolve(manifest.database.name), ownerRole: resolve(manifest.database.user),
    adminRole: 'youeye', adminRoles: ['youeye', 'postgres'],
    maxDumpBytes: 64 * 1024 * 1024,
  };
}
/** Only removal may count a missing canonical instance as an excluded writer.
 * Check both deterministic copy slots, including a rename left in flight. */
async function removalWriter(record: AppUpdateRecord, plan: RecoveryPlan, name: string) {
  const index = plan.instances.findIndex(instance => instance.name === name);
  const original = plan.instances[index];
  const installation = plan.metadata.installationId;
  if (!original || !installation || !Object.hasOwn(record.originalRunning, name)) {
    throw new Error('Unknown database writer');
  }
  const owned = (instance: Instance) => instance.config['user.youeye.app_id'] === record.appId
    && instance.config['user.youeye.installation_id'] === installation
    && instance.config['user.youeye.data_owner_id'] === original.config['user.youeye.data_owner_id'];
  const canonical = await optionalInstance(name);
  if (!owned(original) || !original.config['user.youeye.data_owner_id']
    || (canonical && (canonical.name !== name || !owned(canonical) || await containerState(name) !== 'Stopped'))) {
    throw new Error('Database writer ownership or state changed');
  }
  for (const slot of [index, index + plan.instances.length]) {
    const reference = runtimeReference(record, slot);
    const copy = await optionalInstance(reference);
    if (!copy) continue;
    if (copy.name !== reference || !owned(copy) || copy.config['user.youeye.update_operation'] !== record.id
      || copy.config['user.youeye.update_source'] !== name
      || copy.config['image.id'] !== original.config['image.id']
      || copy.config['volatile.base_image'] !== original.config['volatile.base_image']
      || Object.values(copy.expanded_devices).some(d => d.type === 'nic' || d.type === 'proxy')) {
      throw new Error('Unsafe database writer copy');
    }
    // A process can die in the isolated verification start. Only our
    // temporary probe may be stopped here, never an active checkpoint.
    const state = await containerState(reference);
    if (state === 'Running' && plan.databaseMove?.container === name && slot !== index
      && copy.config['user.youeye.removal_probe'] === record.id
      && record.steps.some(s => s.id === 'keep-own-postgres' && s.state === 'intent')) {
      await stopContainer(reference, { timeoutSec: stopTimeoutSec('database') });
      if (await containerState(reference) !== 'Stopped') throw new Error('Database probe is still running');
    } else if (state !== 'Stopped') throw new Error('Unsafe database writer copy');
  }
  // Admission has also verified the retained root on a resumed removal.
  if (!canonical && !record.steps.some(s => s.id === 'remove-checkpoints')
    && !await optionalInstance(runtimeReference(record, index))) throw new Error('Missing writer checkpoint');
}

async function postgresProvider(
  scope: AppUpdatePostgresScope, metadata: InstallMetadata, ingressBlocked: boolean,
  persistStaging?: (receipt: AppUpdatePostgresStaging) => Promise<void>,
  removal?: { record: AppUpdateRecord; plan: RecoveryPlan },
) {
  const io = incusAppUpdatePostgresIO(async () => {
    const current = await readInstallMetadata(metadata.appId);
    if (!current) throw new Error('App security metadata is unavailable');
    if (removal && (current.installationId !== metadata.installationId
      || current.databaseName !== scope.database || current.databaseUser !== scope.ownerRole
      || current.containers.length !== removal.plan.instances.length
      || removal.plan.instances.some(i => !current.containers.some(c => c.containerName === i.name)))) {
      throw new Error('Removal writer inventory changed');
    }
    const credentialUses = [];
    for (const app of await listInstalledApps()) {
      // Include the entire recorded credential closure of this database's role, even stopped workloads. Another
      // app's install in progress has no registration or containers yet, and can't hold this role (a role collision
      // is refused at install), so it is skipped instead of failing the observation (and stranding this update).
      if (app.databaseMode === 'none') continue;
      if (app.appId !== metadata.appId && app.lifecycleState === 'installing') continue;
      // This app's own database is the one this operation is about, and an update never changes which it is
      // (unsupported-database-topology-change). Its registration can't be asked: it holds the new manifest before the
      // install record does, so after a power loss in between the two disagree, and after a removal's earlier try the
      // row may be gone.
      const declared = app.appId === metadata.appId ? scope
        : postgresScope(app, await readFrozenUpdateManifest(app.appId, app.installedVersion));
      if (!declared) continue;
      const { engine, ownerRole: role, database } = declared;
      // Only uses of this database's owner role matter to the writer closure and the session check.
      if (app.appId !== metadata.appId && role !== scope.ownerRole) continue;
      for (const container of app.containers) {
        if (container.containerName === scope.engine) continue;
        if (removal && app.appId === metadata.appId) {
          await removalWriter(removal.record, removal.plan, container.containerName);
          // The declared credential remains in the closure even when its
          // runtime is gone. No client session can be attributed to it.
          credentialUses.push({ engine, database, role, appId: app.appId, container: container.containerName,
            state: 'Stopped' as const, clientAddresses: [] });
          continue;
        }
        const state = await read<{ status: 'Running' | 'Stopped'; network?: Record<string, { addresses: { family: string; address: string }[] }> }>(
          `/1.0/instances/${e(container.containerName)}/state`);
        credentialUses.push({ engine, database, role, appId: app.appId, container: container.containerName,
          state: state.status, clientAddresses: [...Object.values(state.network ?? {}).flatMap(n =>
            n.addresses.filter(a => a.family === 'inet' || a.family === 'inet6').map(a => a.address)),
          // Apps on their own network reach the shared Postgres through the doorway proxy device, which connects
          // from the host's address on the platform bridge: their sessions arrive from there. The session's role
          // (one per app, with its own password) is what identifies the app on that path.
          await platformBridgeHostAddress()] });
      }
    }
    const state = await containerState(scope.engine);
    if (state !== 'Running' && state !== 'Stopped') throw new Error('PostgreSQL engine identity unavailable');
    return { lifecycleExcluded: true, ingressBlocked, engine: { name: scope.engine, state }, credentialUses };
  });
  io.persistStaging = persistStaging;
  return createAppUpdatePostgresProvider(scope, io);
}

const GIB = 1024 * 1024 * 1024;

/** The host's address on the platform bridge (incusbr0): the source of every doorway connection to platform services. */
async function platformBridgeHostAddress(): Promise<string> {
  const bridge = await read<{ config: Record<string, string> }>('/1.0/networks/incusbr0');
  const address = bridge.config['ipv4.address']?.split('/')[0];
  if (!address) throw new Error('Platform bridge address unavailable');
  return address;
}
const COPY_ON_WRITE_DRIVERS = new Set(['zfs', 'btrfs']);

/** Apps this app has an active network connection with (a NIC on either side, per direction). */
async function activeConnectionPeers(appId: string): Promise<Set<string>> {
  const peers = new Set<string>();
  for (const bridge of await getBridgesForApp(appId)) {
    if (!bridge.active || bridge.accessMode === 'proxy' || bridge.accessMode === 'caddy') continue;
    if (bridge.from === appId) peers.add(bridge.to);
    else if (bridge.direction === 'both-ways') peers.add(bridge.from);
  }
  return peers;
}

/**
 * The migration runner's idle init. A bare `sleep` as PID 1 ignores stop signals, so a clean stop would always time
 * out. This one ends on the signals a clean stop may send (HUP, INT, QUIT, TERM, WINCH, PWR, RTMIN+3), given by number
 * so every shell accepts them, and with no quotes so it survives both entrypoint parsers.
 */
const IDLE_INIT = 'trap : 1 2 3 15 28 30 37; sleep 86400 & wait';

export async function observeUpdateInventory(metadata: InstallMetadata): Promise<{
  observations: UpdateInventoryObservations; instances: Instance[];
}> {
  const observations: UpdateInventoryObservations = { containers: [], volumes: [], databases: [], pools: [] };
  const instances: Instance[] = [];
  const pools = new Set<string>();
  const connectedApps = await activeConnectionPeers(metadata.appId);
  const seenConnections = new Set<string>();
  for (const container of metadata.containers) {
    const instance = await read<Instance>(`/1.0/instances/${e(container.containerName)}`);
    // App-owned network metadata proves provider ownership even on native roots: exactly one NIC on the app's own
    // network. Further NICs are connections (net-<app>, plugged by grantBridgeAccess): each needs an active
    // connection to that app, its network, and its scoped ACL.
    // An app on the home network has one more: `lan0` on `yelan`, on its own container, when its record says so.
    let own = 0;
    let lan = 0;
    for (const [device, nic] of Object.entries(instance.expanded_devices).filter(([, d]) => d.type === 'nic')) {
      if (!nic.network) code('foreign-or-missing-container', `App container NIC ${device} has no managed network.`);
      const network = await read<{ config: Record<string, string> }>(`/1.0/networks/${e(nic.network)}`);
      const networkApp = network.config['user.youeye.kind'] === 'app-network' ? network.config['user.youeye.app_id'] : undefined;
      if (networkApp === metadata.appId) { own++; continue; }
      if (isLanNic(device, nic) && network.config['user.youeye.kind'] === LAN_NETWORK_KIND && recordJoinsHomeNetwork(metadata)
        && isPrimaryContainer(metadata, container) && ++lan === 1 && nic.hwaddr?.toLowerCase() === metadata.lan.hwaddr) continue;
      if (device === LAN_DEVICE) code('foreign-or-missing-container', 'App container NIC lan0 is not the home network connection its record names.');
      const peer = /^net-([a-z0-9][a-z0-9-]*)$/.exec(device)?.[1];
      if (!peer || networkApp !== peer || !connectedApps.has(peer)
        || nic['security.acls'] !== integrationAclName(container.containerName, peer)) {
        code('foreign-or-missing-container', `App container NIC ${device} is not an active connection of this app.`);
      }
    }
    if (own !== 1) code('foreign-or-missing-container', 'App container ownership cannot be proven: it needs exactly one NIC on its own app network.');
    for (const [device] of Object.entries(instance.expanded_devices).filter(([name, d]) => d.type === 'nic' && name.startsWith('net-'))) {
      seenConnections.add(device.slice(4));
    }
    const root = Object.values(instance.expanded_devices).find(d => d.type === 'disk' && d.path === '/');
    if (!root?.pool || !instance.config['volatile.uuid']) code('old-runtime-unavailable', 'Installed runtime identity is incomplete.');
    pools.add(root.pool);
    const volumes = Object.entries(instance.expanded_devices).filter(([device, d]) => d.type === 'disk' && d.path !== '/'
      && !isManagedTrustMount(metadata.appId, d) && !isImageVolumeTmpfs(device, d))
      .map(([, d]) => {
        if (!d.pool || !d.source || d.source.startsWith('/')) {
          code('unknown-mutable-volume', 'Host-path or unidentified app storage cannot be safely updated.');
        }
        const [name, ...components] = d.source.split('/');
        if (components.some(p => !p || p === '.' || p === '..')) code('unknown-mutable-volume', 'An app storage subpath is not contained.');
        return { pool: d.pool, name, sourcePath: components.length ? components.join('/') : undefined,
          containerPath: d.path, readOnly: d.readonly === 'true' };
      });
    const state = await containerState(container.containerName);
    if (state !== 'Running' && state !== 'Stopped') code('unknown-container-state', 'App container state is not supported for recovery.');
    observations.containers.push({ name: container.containerName, ownerAppId: metadata.appId, state,
      rootPool: root.pool, oldRuntimeAvailable: true, restoreSupported: true, volumes });
    instances.push(instance);
  }
  // The reverse check: an active connection whose NIC is already gone would pass a rebuild and then fail
  // verify-connections every time. Refuse it before any effect, naming the connection.
  for (const peer of connectedApps) {
    if (!seenConnections.has(peer)) {
      code('connection-interface-missing', `The connection to ${peer} has no network interface; re-activate it before updating.`);
    }
  }
  for (const v of metadata.storageVolumes ?? []) {
    if (observations.volumes.some(x => x.pool === v.pool && x.name === v.name)) continue;
    const volume = await read<Volume>(volumeURL(v.pool, v.name));
    // Shared folders are never checkpointed: their pool needs no recovery space.
    if (volume.config['user.youeye.kind'] !== 'shared' && v.backup !== false) pools.add(v.pool);
    const users = volume.used_by.map(url => {
      const match = /^\/1.0\/instances\/([^/?]+)(?:\?project=default)?$/.exec(url);
      return match ? decodeURIComponent(match[1]) : 'unknown-attachment';
    });
    observations.volumes.push({ pool: v.pool, name: v.name,
      ownerAppId: volume.config['user.youeye.kind'] === 'app' ? volume.config['user.youeye.app_id'] : undefined,
      sharedGroup: volume.config['user.youeye.kind'] === 'shared' ? volume.config['user.youeye.storage_group'] : undefined,
      contentType: volume.content_type, snapshotSupported: true, users });
  }
  for (const pool of pools) {
    const info = await read<{ driver: string }>(`/1.0/storage-pools/${e(pool)}`);
    const capacity = await read<{ space: { total: number; used: number } }>(`/1.0/storage-pools/${e(pool)}/resources`);
    if (!['zfs', 'btrfs', 'lvm', 'dir'].includes(info.driver)) code('volume-recovery-unavailable', 'Storage driver recovery is unsupported.');
    // The app's own data: each root's reported disk usage and its own volumes. Shared folders are never checkpointed
    // (they are not rolled back), so they are not counted.
    let checkpointBytes = 0;
    // Incus reports every pool-backed disk device of an instance in its state, custom volumes included: count only
    // the root device here (volumes are counted once, below, without shared folders).
    let rootBytes = 0;
    for (const c of observations.containers.filter(c => c.rootPool === pool)) {
      const instance = instances[observations.containers.indexOf(c)];
      const rootDevice = Object.entries(instance.expanded_devices).find(([, d]) => d.type === 'disk' && d.path === '/')?.[0];
      const state = await read<{ disk: Record<string, { usage: number }> }>(`/1.0/instances/${e(c.name)}/state`);
      const usage = rootDevice ? state.disk?.[rootDevice]?.usage : undefined;
      if (!Number.isSafeInteger(usage) || usage! <= 0) code('unknown-recovery-capacity', 'Runtime checkpoint size could not be measured.');
      rootBytes += usage!;
    }
    let volumeBytes = 0;
    for (const v of observations.volumes.filter(v => v.pool === pool && !v.sharedGroup)) {
      if (metadata.storageVolumes?.some(d => d.pool === pool && d.name === v.name && !d.attachmentOnly && d.backup === false)) continue;
      const resources = await read<{ usage: { used: number } }>(`${volumeURL(pool, v.name)}/state`);
      if (!Number.isSafeInteger(resources.usage?.used)) code('unknown-recovery-capacity', 'Volume checkpoint size could not be measured.');
      volumeBytes += resources.usage.used;
    }
    checkpointBytes = rootBytes + volumeBytes;
    const availableBytes = capacity.space.total - capacity.space.used;
    if (COPY_ON_WRITE_DRIVERS.has(info.driver)) {
      // Snapshots and instance copies share blocks: a rebuild rewrites the whole root (count it in full), data volumes
      // churn (10 %), plus a fixed 1 GiB reserve. Not a second full copy, which made large apps impossible to update.
      observations.pools.push({ name: pool, availableBytes,
        checkpointBytes: rootBytes + Math.ceil(volumeBytes / 10), cleanupReserveBytes: GIB });
    } else {
      // Full copies: also reserve an independent restore working copy so interruption never forces
      // consumption/deletion of the only verified runtime checkpoint.
      observations.pools.push({ name: pool, availableBytes,
        checkpointBytes: checkpointBytes * 2,
        cleanupReserveBytes: Math.max(256 * 1024 * 1024, Math.ceil(checkpointBytes / 10)) });
    }
  }
  return { observations, instances };
}

export class IncusAppUpdateProvider implements AppUpdateProvider {
  constructor(private readonly plan?: RecoveryPlan, private readonly directory?: string) {}
  private workspace(record: AppUpdateRecord) { return new AppUpdateWorkspace(this.directory, record.id); }
  private load(record: AppUpdateRecord): RecoveryPlan {
    const data = this.workspace(record).get('plan');
    if (updateDigest(data) !== record.metadataBeforeSHA256) throw new Error('Recovery plan digest mismatch');
    const plan = JSON.parse(data.toString()) as RecoveryPlan;
    if (plan.metadata.appId !== record.appId || plan.manifest.metadata.id !== record.appId
      || JSON.stringify(plan.inventory.resources) !== JSON.stringify(record.resources)) {
      throw new Error('Recovery plan identity mismatch');
    }
    return plan;
  }
  private async postgres(record: AppUpdateRecord) {
    const plan = this.load(record);
    if (!plan.postgres) return undefined;
    return postgresProvider({ ...plan.postgres, operationId: record.id }, plan.metadata, true, async receipt => {
      this.workspace(record).put('postgres-staging', Buffer.from(JSON.stringify(receipt)));
    }, record.removalRequestedAt ? { record, plan } : undefined);
  }
  private fence(record: AppUpdateRecord): AppUpdatePostgresFence {
    return JSON.parse(this.workspace(record).get('postgres-fence').toString());
  }
  private optionalFence(record: AppUpdateRecord): AppUpdatePostgresFence | undefined {
    try { return this.fence(record); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  private noProviderEffects(record: AppUpdateRecord): boolean {
    return !record.steps.some(step => step.phase !== 'preflight' && step.phase !== 'cleanup');
  }
  private async environments(plan: RecoveryPlan): Promise<Record<string, Record<string, string>>> {
    const environments: Record<string, Record<string, string>> = {};
    for (const spec of plan.manifest.containers) {
      const name = plan.metadata.containers.find(c => c.name === spec.name)!.containerName;
      if (spec.type === 'oci') {
        environments[spec.name] = ociEnvironmentForUpdate(plan.instances.find(c => c.name === name)!.config);
      } else {
        environments[spec.name] = plan.systemEnvironments?.[name] ?? await readSystemEnvironment(name);
      }
    }
    return environments;
  }
  async configurationContext(canonical: Partial<VariableContext>): Promise<Partial<VariableContext>> {
    if (!this.plan) throw new Error('Preflight context is unavailable');
    return updateConfigurationContext(this.plan.manifest, await this.environments(this.plan), canonical,
      undefined, aiSettingsOn(this.plan.metadata));
  }
  /**
   * `imageEnvironments`: the `Env` of each rebuilt container's new image, by container name in the manifest.
   * `trustBundle`: the in-container path of the box's CA bundle when this update gives the app sign-in
   * (update-sign-in.ts): each OCI container's CA variables point at it, unless the manifest sets them.
   */
  async applyConfiguration(record: AppUpdateRecord, target: AppManifest, context: Partial<VariableContext>,
    imageEnvironments: Record<string, Record<string, string>> = {}, options: { trustBundle?: string } = {}): Promise<void> {
    const plan = this.load(record);
    const environments = await this.environments(plan);
    const ownEngine = ownDatabaseEngine(plan.metadata, plan.manifest);
    // The updated app starts with the platform variables as they are now, also one installed before it got them.
    const platform = await platformVariables();
    for (const spec of target.containers) {
      const metadata = plan.metadata.containers.find(c => c.name === spec.name)!;
      // An app's own database keeps its exact runtime: image, environment and configuration. Unless the update moved
      // it to the new version's engine: then it runs the new version's declarations like every other container.
      if (metadata.containerName === ownEngine && !plan.databaseMove) continue;
      await this.configureContainer(plan, environments, platform, target, spec.name, context, imageEnvironments[spec.name],
        options.trustBundle);
    }
  }
  /** Write one stopped container's environment, entrypoint and configuration files as the target version declares. */
  private async configureContainer(plan: RecoveryPlan, environments: Record<string, Record<string, string>>,
    platform: Awaited<ReturnType<typeof platformVariables>>, target: AppManifest, name: string,
    context: Partial<VariableContext>, imageEnv?: Record<string, string>, trustBundle?: string): Promise<void> {
    const spec = target.containers.find(c => c.name === name)!;
    const metadata = plan.metadata.containers.find(c => c.name === spec.name)!;
    const old = plan.manifest.containers.find(c => c.name === spec.name)!;
    // The app's env belongs to its own container; sidecars carry only their own env.
    const declared = { ...(spec.primary ? target.env_mapping : {}), ...spec.environment };
    // Active connections override freshly rendered defaults only on the consumer's primary container.
    const appId = plan.metadata.appId;
    const overrides: ReadonlyMap<string, string> = spec.type === 'oci' && primaryConnectionContainer(plan.metadata)?.name === spec.name
      ? activeConnectionEnvironment(await getBridgesForApp(appId), appId) : new Map();
    // A system container's env file holds only the connection's value, with no record of the app's own under it: moved
    // to an OCI container, the app starts without that value, so a disconnect never leaves it as the app's own.
    const installed = old.type === 'oci' ? environments[spec.name]
      : Object.fromEntries(Object.entries(environments[spec.name]).filter(([key]) => !overrides.has(key)));
    let env = updateEnvironment({ ...(old.primary ? plan.manifest.env_mapping : {}), ...old.environment },
      declared, installed, context);
    // Rebuilt on a new image: its own variables replace the old image's (`withImageEnvironment`).
    if (imageEnv && spec.type === 'oci') {
      const { withImageEnvironment } = await import('@/lib/incus/oci-image-volumes');
      env = withImageEnvironment(env, imageEnv, Object.keys(declared));
    }
    if (trustBundle && spec.type === 'oci') env = withTrustVariables(env, Object.keys(declared), trustBundle);
    const current = await read<Instance>(`/1.0/instances/${e(metadata.containerName)}`);
    if (await containerState(metadata.containerName) !== 'Stopped') throw new Error('Configuration requires a stopped runtime');
    if (spec.type === 'oci') {
      const config = renderOCIConnectionEnvironment(current.config,
        withPlatformVariables(env, platform, Object.keys(declared)), overrides);
      if (spec.command) config['oci.entrypoint'] = resolveCommand(spec.command, (word) => resolveUpdateTemplate(word, context));
      else if (old.command) delete config['oci.entrypoint'];
      await effect('PUT', `/1.0/instances/${e(metadata.containerName)}`, { ...current, config });
    } else {
      await incusUploadFile(metadata.containerName, `/etc/${metadata.containerName}.env`, Buffer.from(envToString(env)), { mode: '0600' });
      // A native runtime keeps the platform variables in its instance environment, as the install sets them.
      const config = { ...current.config };
      for (const [key, value] of Object.entries(withPlatformVariables({}, platform, Object.keys(declared)))) {
        config[`environment.${key}`] = value;
      }
      if (Object.entries(config).some(([key, value]) => current.config[key] !== value)) {
        await effect('PUT', `/1.0/instances/${e(metadata.containerName)}`, { ...current, config });
      }
    }
    // Resolve before writing, rejecting incomplete credential templates.
    for (const file of target.configFiles.filter(f => f.container === spec.name)) resolveUpdateTemplate(file.template, context);
    await writeAllConfigFiles(target.configFiles, spec.name, metadata.containerName, context,
      plan.metadata.storageVolumes?.filter(v => v.containerName === metadata.containerName) ?? [],
      spec.type !== 'oci');
  }
  private async copyRuntime(record: AppUpdateRecord, source: string, reference: string, canonical: string) {
    if (await containerState(source) !== 'Stopped') throw new Error('Runtime checkpoint source must be stopped');
    if (await optionalInstance(reference)) throw new Error('Runtime recovery reference already exists');
    const original = await read<Instance>(`/1.0/instances/${e(source)}`);
    await effect('POST', '/1.0/instances', {
      ...buildRollbackCopyRequest(source, reference),
      config: { ...original.config, 'boot.autostart': 'false',
        'user.youeye.update_operation': record.id, 'user.youeye.update_source': canonical },
      devices: isolatedRecoveryDevices(original),
    });
    const copy = await read<Instance>(`/1.0/instances/${e(reference)}`);
    if (copy.config['user.youeye.update_operation'] !== record.id
      || copy.config['user.youeye.update_source'] !== canonical || await containerState(reference) !== 'Stopped'
      || Object.values(copy.expanded_devices).some(d => d.type === 'nic' || d.type === 'proxy')) {
      throw new Error('Runtime checkpoint did not verify its atomic ownership');
    }
  }
  /**
   * Move a native runtime onto the box's own Debian base (the image the System image pins) before its new package
   * goes in: Spine rebuilds its root from that image with the app's files carried over (`/opt`, its units and
   * settings; not NodeSource's Node.js: the update then switches the unit to its package's runtime) and leaves its
   * volumes alone. A runtime already on that base is left as it is.
   * The runtime is stopped and checkpointed by now, and the rollback restores its copy, old root and all.
   *
   * A runtime Spine will not move (another storage driver, an image that is not Debian, short of space) keeps its
   * base and the update goes on: nothing was changed then. So does a box whose Spine has no such call (404) or that
   * is not a sealed appliance. Any other failure fails the update, which is undone.
   */
  async rebaseNativeRuntime(record: AppUpdateRecord, name: string): Promise<string> {
    const plan = this.load(record);
    if (!plan.instances.some(i => i.name === name) || ownDatabaseEngine(plan.metadata, plan.manifest) === name) {
      throw new Error('Native rebase is outside the application writer set');
    }
    if (await containerState(name) !== 'Stopped') await stopContainer(name, { timeoutSec: this.stopTimeout(plan, name) });
    const { spineClient, SpineAPIError } = await import('@/lib/spine/client');
    try {
      const result = await spineClient.rebaseContainer(name);
      if (result.state === 'current') return `${name} runs on the current Debian base`;
      console.log(`[app-update] ${record.appId} ${record.id}: ${name} moved onto the box's Debian base`
        + `${result.release ? ` (${result.release})` : ''}`);
      return `${name} moved onto the current Debian base${result.release ? ` (${result.release})` : ''}`;
    } catch (error) {
      if (error instanceof SpineAPIError && (error.statusCode === 404 || error.code === 'appliance_required'
        || error.code === 'rebase_refused')) {
        console.warn(`[app-update] ${record.appId} ${record.id}: ${name} keeps its base image: ${error.message}`);
        return `${name} keeps its base image`;
      }
      throw new Error(`Moving ${name} onto the box's Debian base failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  /** Run offline hooks without booting ordinary services/queues from the old app. */
  async withMigrationRunner<T>(record: AppUpdateRecord, name: string, run: () => Promise<T>): Promise<T> {
    const plan = this.load(record);
    const original = plan.instances.find(i => i.name === name);
    if (!original || ownDatabaseEngine(plan.metadata, plan.manifest) === name) throw new Error('Migration runner is outside the application writer set');
    return this.withIdleRuntime(plan, name, run);
  }
  /** Start the container with an idle init instead of its own entrypoint, run `run`, stop it and put the entrypoint back. */
  private async withIdleRuntime<T>(plan: RecoveryPlan, name: string, run: () => Promise<T>, source = name): Promise<T> {
    if (await containerState(name) !== 'Stopped') await stopContainer(name, { timeoutSec: this.stopTimeout(plan, name) });
    const current = await read<Instance>(`/1.0/instances/${e(name)}`);
    const oci = plan.metadata.containers.find(c => c.containerName === source)?.type === 'oci';
    const config = { ...current.config };
    if (oci) {
      config['oci.entrypoint'] = `/bin/sh -c '${IDLE_INIT}'`;
      delete config['oci.command'];
    } else {
      config['raw.lxc'] = `${config['raw.lxc'] ?? ''}\nlxc.init.cmd = /bin/sh -c '${IDLE_INIT}'\n`;
    }
    await effect('PUT', `/1.0/instances/${e(name)}`, { ...current, config });
    try {
      await startContainer(name);
      await waitForRunning(name);
      await waitForContainerExec(name);
      return await run();
    } finally {
      if (await containerState(name) === 'Running') await stopContainer(name);
      const latest = await read<Instance>(`/1.0/instances/${e(name)}`);
      const restored = { ...latest.config };
      for (const field of ['oci.entrypoint', 'oci.command', 'raw.lxc']) {
        if (Object.hasOwn(current.config, field)) restored[field] = current.config[field];
        else delete restored[field];
      }
      await effect('PUT', `/1.0/instances/${e(name)}`, { ...latest, config: restored });
    }
  }
  private moveState(record: AppUpdateRecord): DatabaseMoveState {
    try {
      return JSON.parse(this.workspace(record).get('database-move').toString()) as DatabaseMoveState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyDatabaseMoveState();
      throw error;
    }
  }
  /** A script in the database container (image PATH, as root); its stdout, or an error naming what failed. */
  private async moveExec(name: string, script: string, timeout: number, what: string): Promise<string> {
    const result = await execShell(name, script, { timeout });
    if (result.exitCode !== 0) {
      const detail = firstError(result.stderr);
      throw new Error(`${what} failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`);
    }
    return result.stdout;
  }
  /** Every database's extensions and exact row counts. */
  private async moveContent(name: string, user: string, databases: string[]) {
    const extensions: Record<string, string[]> = {};
    const rows: Record<string, number> = {};
    for (const database of databases) {
      const content = parseContent(await this.moveExec(name, contentScript(user, database), 6 * 3600_000,
        `Counting the rows of ${database}`), database);
      extensions[database] = content.extensions;
      Object.assign(rows, content.rows);
    }
    return { extensions, rows };
  }
  /** The update's staging volume for the dump, made once and mounted in the database container (kept by a rebuild). */
  private async attachMoveStaging(record: AppUpdateRecord, move: DatabaseMovePlan): Promise<void> {
    const name = databaseMoveStagingVolume(move.volume, record.id);
    const existing = await incusRequest<Volume>('GET', volumeURL(move.pool, name));
    if (existing.type === 'error' && (existing.error_code === 404 || existing.status_code === 404)) {
      await effect('POST', `/1.0/storage-pools/${e(move.pool)}/volumes/custom`, {
        name, type: 'custom', content_type: 'filesystem', description: `youeye-app-update:${record.id}`,
        config: { 'security.shifted': 'true', 'initial.mode': '0700', 'user.youeye.kind': DATABASE_MOVE_STAGING_KIND,
          'user.youeye.app_id': record.appId, 'user.youeye.update_operation': record.id,
          'user.youeye.installation_id': this.load(record).metadata.installationId },
      });
    } else if (existing.type === 'error' || existing.metadata?.config['user.youeye.update_operation'] !== record.id) {
      throw new Error('The database move\'s staging volume exists and belongs to something else');
    }
    const current = await read<Instance>(`/1.0/instances/${e(move.container)}`);
    const device = { type: 'disk', pool: move.pool, source: name, path: DATABASE_MOVE_STAGING_PATH };
    if (JSON.stringify(current.devices[DATABASE_MOVE_STAGING_DEVICE]) === JSON.stringify(device)) return;
    await effect('PUT', `/1.0/instances/${e(move.container)}`, { ...current,
      devices: { ...current.devices, [DATABASE_MOVE_STAGING_DEVICE]: device } });
  }
  /** Unmount the staging volume before the app starts (the volume itself goes at cleanup). */
  private async detachMoveStaging(move: DatabaseMovePlan): Promise<void> {
    const current = await read<Instance>(`/1.0/instances/${e(move.container)}`);
    if (!current.devices[DATABASE_MOVE_STAGING_DEVICE]) return;
    const devices = { ...current.devices };
    delete devices[DATABASE_MOVE_STAGING_DEVICE];
    await effect('PUT', `/1.0/instances/${e(move.container)}`, { ...current, devices });
  }
  private async moveStaging(record: AppUpdateRecord, plan: RecoveryPlan) {
    const move = plan.databaseMove!;
    const name = databaseMoveStagingVolume(move.volume, record.id);
    const result = await incusRequest<Volume>('GET', volumeURL(move.pool, name));
    if (result.type === 'error' && (result.error_code === 404 || result.status_code === 404)) {
      await read(`/1.0/storage-pools/${e(move.pool)}/resources`);
      return null;
    }
    const volume = result.metadata;
    const config = volume?.config;
    // Older v1 staging volumes predate the installation label. Their full
    // operation id binds them to the installation in the encrypted plan.
    if (result.type === 'error' || volume?.name !== name || volume.content_type !== 'filesystem'
      || volume.description !== `youeye-app-update:${record.id}` || !Array.isArray(volume.used_by)
      || config?.['user.youeye.kind'] !== DATABASE_MOVE_STAGING_KIND
      || config['user.youeye.app_id'] !== record.appId || config['user.youeye.update_operation'] !== record.id
      || (config['user.youeye.installation_id'] !== undefined
        && config['user.youeye.installation_id'] !== plan.metadata.installationId)) {
      throw new Error('Cleanup staging volume ownership cannot be verified');
    }
    return volume;
  }

  /** A failed runtime swap can leave the dump mounted. Both sides must
   * agree before detachment and again before disposal. */
  private async reconcileMoveStaging(record: AppUpdateRecord, plan: RecoveryPlan, detach: boolean): Promise<Volume | null> {
    const move = plan.databaseMove!;
    const name = databaseMoveStagingVolume(move.volume, record.id);
    const volume = await this.moveStaging(record, plan);
    const instance = await optionalInstance(move.container);
    const device = instance?.expanded_devices[DATABASE_MOVE_STAGING_DEVICE];
    const local = instance?.devices[DATABASE_MOVE_STAGING_DEVICE];
    const users = volume?.used_by ?? [];
    const matches = (d: typeof device) => d?.type === 'disk' && d.source === name && d.pool === move.pool
      && d.path === DATABASE_MOVE_STAGING_PATH;
    if (instance && Object.entries(instance.expanded_devices).some(([key, d]) =>
      key !== DATABASE_MOVE_STAGING_DEVICE && d.type === 'disk' && d.source === name && d.pool === move.pool)) {
      throw new Error('Unexpected staging device');
    }
    if (!device && !local && !users.length) return volume;
    const owner = '/1.0/instances/' + e(move.container);
    if (!detach || !instance || !matches(device) || !matches(local) || users.length !== 1
      || ![owner, owner + '?project=default'].includes(users[0])) throw new Error('Unexpected database dump attachment');
    await removalWriter(record, plan, move.container);
    await this.detachMoveStaging(move);
    return this.reconcileMoveStaging(record, plan, false);
  }

  /**
   * The new engine finished initialising an empty PGDATA: it answers on TCP (the entrypoint's temporary server
   * listens on the socket only). Up to 15 minutes: an image may run long init scripts.
   */
  private async waitForMoveReady(name: string, user: string): Promise<void> {
    const deadline = Date.now() + 15 * 60_000;
    for (;;) {
      try {
        if ((await execShell(name, readyScript(user), { timeout: 10_000 })).exitCode === 0) return;
      } catch { /* exec may not be ready right after the start */ }
      if (Date.now() > deadline) throw new Error('The new database engine did not finish its first start');
      await new Promise(resolve => setTimeout(resolve, 2_000));
    }
  }
  /**
   * One stage of moving the app's own PostgreSQL to the target version's engine image (`database.engine_upgrade:
   * dump-restore`), one journal step each (`database-move-<stage>`, updater.ts). The restore point exists and every
   * container is stopped. A failure at any stage, an interrupted one included, rolls the whole update back to the
   * runtime copy and the volume snapshots: the old image with the old files. Returns the majors known so far.
   */
  async moveOwnDatabase(record: AppUpdateRecord, stage: DatabaseMoveStage,
    options: { image: string; local: LocalImage; target: AppManifest; context: Partial<VariableContext>; imageEnv?: Record<string, string> }):
    Promise<{ from?: number; to?: number }> {
    const plan = this.load(record);
    const move = plan.databaseMove;
    if (!move) throw new Error('This update does not move its database');
    const { container: name, adminUser: user } = move;
    const state = this.moveState(record);
    const need = <T>(value: T | undefined, what: string): T => {
      if (value === undefined) throw new Error(`The database move has no ${what} (stage ${stage} out of order)`);
      return value;
    };
    switch (stage) {
      case 'inspect': {
        // The old engine alone, on the old files; nothing else of the app runs.
        if (await containerState(name) !== 'Stopped') throw new Error('The database must be stopped before its move');
        await this.attachMoveStaging(record, move);
        await startContainer(name);
        await waitForRunning(name);
        await waitForContainerExec(name);
        if (!await waitForPostgresHealth(name, user, 300_000)) throw new Error(`${name} did not accept database connections`);
        const inspection = parseInspection(await this.moveExec(name, inspectScript(user), 120_000, 'Reading the database'));
        if (!inspection.superuser) throw new Error(`The database user ${user} is not a superuser; the move needs one`);
        Object.assign(state, { fromVersion: inspection.version, databases: inspection.databases,
          databaseBytes: inspection.bytes }, await this.moveContent(name, user, inspection.databases));
        break;
      }
      case 'dump': {
        need(state.rows, 'row counts');
        if (await containerState(name) !== 'Running') throw new Error('The old database engine stopped before its dump');
        state.dump = parseDump(await this.moveExec(name, dumpScript(user), 6 * 3600_000, 'Dumping the database'));
        await stopContainer(name, { timeoutSec: this.stopTimeout(plan, name) });
        break;
      }
      case 'check': {
        // The new image on the old files, started idle: what it runs and offers, before anything is emptied.
        need(state.dump, 'dump');
        const from = majorOf(need(state.fromVersion, 'old version'));
        if (await containerState(name) !== 'Stopped') await stopContainer(name, { timeoutSec: this.stopTimeout(plan, name) });
        await rebuildContainer(name, options.local);
        const { replaceSymlinkedNetworkFiles } = await import('@/lib/infrastructure/oci-network-files');
        await replaceSymlinkedNetworkFiles(name);
        // PostgreSQL 18 images declare `VOLUME /var/lib/postgresql`, above the data volume: an empty tmpfs device
        // there, or Incus's own tmpfs covers the volume.
        const { applyImageVolumeDevices, withImageEnvironment } = await import('@/lib/incus/oci-image-volumes');
        await applyImageVolumeDevices(name, options.image, {
          get: n => read<Instance>(`/1.0/instances/${e(n)}`),
          put: (n, body) => effect('PUT', `/1.0/instances/${e(n)}`, body),
        });
        // The rebuild kept the old image's environment (its PATH names PostgreSQL 14's bin directory): the new
        // image's own variables, so its tools are found.
        if (options.imageEnv) {
          const current = await read<Instance>(`/1.0/instances/${e(name)}`);
          const spec = options.target.containers.find(c => c.name === move.spec)!;
          const env = Object.fromEntries(Object.entries(current.config).filter(([key]) => key.startsWith('environment.'))
            .map(([key, value]) => [key.slice(12), value]));
          const next = withImageEnvironment(env, options.imageEnv, Object.keys(spec.environment ?? {}));
          if (Object.entries(next).some(([key, value]) => env[key] !== value)) {
            const config = { ...current.config };
            for (const [key, value] of Object.entries(next)) config[`environment.${key}`] = value;
            await effect('PUT', `/1.0/instances/${e(name)}`, { ...current, config });
          }
        }
        const image = parseImage(await this.withIdleRuntime(plan, name,
          () => this.moveExec(name, imageScript(), 120_000, 'Reading the new database image')));
        if (image.major < from) {
          code('database-engine-downgrade', `The new version's database engine is PostgreSQL ${image.major}, older than `
            + `the PostgreSQL ${from} the app's database runs; a database never moves to an older major.`);
        }
        const missing = missingExtensions(need(state.extensions, 'extensions'), image.extensions);
        if (missing.length) {
          code('database-extension-missing', `The app's database uses the extension${missing.length > 1 ? 's' : ''} `
            + `${missing.join(', ')}, which the new version's PostgreSQL ${image.major} does not have.`);
        }
        state.toMajor = image.major;
        break;
      }
      case 'empty': {
        need(state.toMajor, 'new engine');
        await this.withIdleRuntime(plan, name,
          () => this.moveExec(name, emptyScript(move.dataPath), 30 * 60_000, 'Emptying the old database files'));
        break;
      }
      case 'initialize': {
        // The new version's environment (POSTGRES_*, PGDATA, POSTGRES_INITDB_ARGS), then its entrypoint's initdb.
        const toMajor = need(state.toMajor, 'new engine');
        await this.configureContainer(plan, await this.environments(plan), await platformVariables(), options.target,
          move.spec, options.context, options.imageEnv);
        await startContainer(name);
        await waitForRunning(name);
        await waitForContainerExec(name);
        await this.waitForMoveReady(name, user);
        const ready = parseInitialized(await this.moveExec(name, initializedScript(user), 120_000, 'Reading the new database engine'));
        // On the database volume: its mount point, or a folder in it (Immich's image makes `$PGDATA/<major>`).
        if (!onDatabaseVolume(ready.directory, move.dataPath)) {
          throw new Error(`PostgreSQL ${toMajor} keeps its files in ${ready.directory}, not on the database volume at `
            + `${move.dataPath}: the new version must set PGDATA to ${move.dataPath}`);
        }
        if (majorOf(ready.version) !== toMajor) throw new Error(`The new engine runs PostgreSQL ${majorOf(ready.version)}, not ${toMajor}`);
        const missing = missingExtensions(need(state.extensions, 'extensions'), ready.available);
        if (missing.length) {
          code('database-extension-missing', `The app's database uses ${missing.join(', ')}, which the new version's `
            + `PostgreSQL ${toMajor} does not offer.`);
        }
        state.toVersion = ready.version;
        break;
      }
      case 'restore': {
        const dump = need(state.dump, 'dump');
        // The databases the fresh engine made (POSTGRES_DB) are empty; the dump creates them with their content.
        const fresh = parseInitialized(await this.moveExec(name, initializedScript(user), 120_000, 'Reading the new database engine'));
        for (const database of fresh.databases) {
          await this.moveExec(name, dropScript(user, database), 120_000, `Dropping the new engine's empty ${database}`);
        }
        await this.moveExec(name, restoreScript(user, dump), 6 * 3600_000,
          `Loading the database into PostgreSQL ${need(state.toMajor, 'new engine')}`);
        break;
      }
      case 'verify': {
        await this.moveExec(name, analyzeScript(user), 6 * 3600_000, 'Analyzing the moved database');
        const inspection = parseInspection(await this.moveExec(name, inspectScript(user), 120_000, 'Reading the moved database'));
        const differences = moveDifferences(state, {
          databases: inspection.databases, ...await this.moveContent(name, user, inspection.databases) });
        if (differences.length) {
          throw new Error(`The moved database differs from the old one: ${differences.slice(0, 5).join('; ')}`
            + `${differences.length > 5 ? ` (and ${differences.length - 5} more)` : ''}`);
        }
        await stopContainer(name, { timeoutSec: this.stopTimeout(plan, name) });
        await this.detachMoveStaging(move);
        const rows = Object.values(state.rows ?? {}).reduce((sum, count) => sum + count, 0);
        console.log(`[app-update] ${record.appId} ${record.id}: moved its database from PostgreSQL ${state.fromVersion} to `
          + `${inspection.version}: ${inspection.databases.length} databases, ${Object.keys(state.rows ?? {}).length} tables, `
          + `${rows} rows, a ${state.dump?.bytes ?? 0}-byte dump; every count matches`);
        break;
      }
    }
    this.workspace(record).put('database-move', Buffer.from(JSON.stringify(state)));
    return { from: state.fromVersion ? majorOf(state.fromVersion) : undefined, to: state.toMajor };
  }
  /**
   * Which parts of the app's security state changed since preflight (empty when none). A rollback never restores
   * security state: it restores data and keeps the current policy and credentials, so a change is logged, not fatal.
   * Plans written before 0.6.8 hold only an overall revision made by an older function; they report no parts.
   */
  private async securityChanges(record: AppUpdateRecord): Promise<string[]> {
    const plan = this.load(record);
    if (!plan.securityParts) return [];
    try {
      const current = await readInstallMetadata(record.appId);
      if (!current) return ['install record'];
      const now = await securityParts(current);
      return (Object.keys(now) as Array<keyof SecurityParts>).filter(key => now[key] !== plan.securityParts![key]);
    } catch (error) {
      // Advisory only: an unreadable identity database or secret must not block recovery.
      console.warn(`[app-update] ${record.appId} ${record.id}: security state unreadable during recovery: ${describeErrorChainForLog(error)}`);
      return ['unknown'];
    }
  }
  private async assertVolumeOwner(record: AppUpdateRecord, resource: UpdateResource) {
    const volume = await read<Volume>(volumeURL(resource.scope, resource.name));
    if (volume.content_type !== 'filesystem' || volume.config['user.youeye.kind'] !== 'app'
      || volume.config['user.youeye.app_id'] !== record.appId) throw new Error('Update volume ownership changed');
    const allowed = new Set([
      ...Object.keys(record.originalRunning),
      ...Object.keys(record.originalRunning).map((_, i) => runtimeReference(record, i)),
      ...Object.keys(record.originalRunning).map((_, i) => runtimeReference(record, i + Object.keys(record.originalRunning).length)),
    ]);
    if (volume.used_by.some(url => {
      const match = /^\/1.0\/instances\/([^/?]+)(?:\?project=default)?$/.exec(url);
      return !match || !allowed.has(decodeURIComponent(match[1]));
    })) throw new Error('Update volume acquired a foreign writer');
  }
  private async restoreVolumeDescription(record: AppUpdateRecord, resource: UpdateResource): Promise<void> {
    await this.assertVolumeOwner(record, resource);
    const original = this.load(record).volumeDescriptions.find(v => v.pool === resource.scope && v.name === resource.name);
    if (!original) throw new Error('Original volume metadata is unavailable');
    const url = volumeURL(resource.scope, resource.name);
    const current = await read<Volume>(url);
    if ((current.description ?? '') === original.description) return;
    if (current.description !== `youeye-app-update:${record.id}`) throw new Error('Volume metadata changed outside this operation');
    await effect('PUT', url, { description: original.description, config: current.config });
    if ((await read<Volume>(url)).description !== original.description) throw new Error('Original volume metadata did not converge');
  }
  /**
   * Room for the new version's images before they download, outside the transaction (nothing is changed yet):
   * `bytes` more than the update's own reserve must be free in the pool of each rebuilt container's root (Incus keeps
   * its image store on the same disk), else `insufficient-recovery-capacity`.
   */
  async assertImageDownloadRoom(containers: string[], bytes: number): Promise<void> {
    if (!this.plan) throw new Error('Recovery plan unavailable');
    if (bytes <= 0) return;
    const pools = new Set(this.plan.instances.filter(i => containers.includes(i.name))
      .map(i => Object.values(i.expanded_devices).find(d => d.type === 'disk' && d.path === '/')?.pool)
      .filter((pool): pool is string => !!pool));
    for (const pool of pools) {
      const current = await read<{ space: { total: number; used: number } }>(`/1.0/storage-pools/${e(pool)}/resources`);
      const reserved = this.plan.capacity.pools.find(p => p.name === pool)?.requiredBytes ?? 0;
      const free = current.space.total - current.space.used;
      if (free < reserved + bytes) {
        const size = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(Math.ceil(n / 1e6), 0)} MB`;
        code('insufficient-recovery-capacity', `Downloading the new version needs about ${size(bytes)} free beside the `
          + `update's restore point; ${size(free - reserved)} is free. Nothing was changed.`);
      }
    }
  }
  async initialize(record: AppUpdateRecord): Promise<void> {
    if (!this.plan) throw new Error('Recovery plan unavailable');
    // Free space may have changed since preflight (another app's update, downloads): check it again before
    // quiescence/checkpoint or any app mutation.
    for (const pool of this.plan.capacity.pools) {
      const current = await read<{ space: { total: number; used: number } }>(`/1.0/storage-pools/${e(pool.name)}/resources`);
      if (current.space.total - current.space.used < pool.requiredBytes) {
        code('insufficient-recovery-capacity', 'App storage capacity changed before checkpoint admission.');
      }
    }
    if (await stagingFreeBytes('/var/lib/youeye/state') < this.plan.capacity.stateBytes) {
      code('insufficient-recovery-capacity', 'Protected recovery capacity changed before admission.');
    }
    this.workspace(record).put('plan', Buffer.from(JSON.stringify(this.plan)));
    this.load(record);
  }
  /**
   * Fence the app's autostart (or give it back). In a recovery (`again`) an update that changed nothing and closed no
   * database gets no new fence: its own app on its own data may start with the box, and a change to an instance whose
   * clean stop ran out is refused by Incus until that container is really down, which one that ignores its stop
   * never is. The identity of every container is checked all the same.
   */
  private async bootFence(record: AppUpdateRecord, fenced: boolean, again = false) {
    const keep = again && fenced && !this.mutated(record) && !this.optionalFence(record);
    for (const original of this.load(record).instances) {
      const current = await optionalInstance(original.name);
      if (!current) {
        if (record.phase === 'recovering' && record.checkpoints.some(c => c.method === 'runtime-copy'
          && c.resource === updateResourceKey(record.resources.find(r => r.kind === 'container' && r.name === original.name)!))) continue;
        throw new Error('App runtime disappeared before checkpoint');
      }
      if (current.config['volatile.uuid'] !== original.config['volatile.uuid']
        && current.config['user.youeye.update_restored'] !== record.id) {
        throw new Error('App runtime identity changed outside the update');
      }
      if (keep) continue;
      const config = { ...current.config };
      if (fenced) config['boot.autostart'] = 'false';
      else if (Object.hasOwn(original.config, 'boot.autostart')) config['boot.autostart'] = original.config['boot.autostart'];
      else delete config['boot.autostart'];
      if (JSON.stringify(config) !== JSON.stringify(current.config)) {
        await effect('PUT', `/1.0/instances/${e(original.name)}`, { ...current, config });
      }
    }
  }
  private async ingress(record: AppUpdateRecord, blocked: boolean) {
    // Idempotent read-modify-write: serialized with the CP's other Caddy writers, and retried when a writer outside
    // the queue moved the revision (HTTP 412). A lost write here would leave a committed app behind the 503.
    for (let attempt = 1; ; attempt++) {
      try {
        await withCaddyMutation(() => this.ingressOnce(record, blocked));
        return;
      } catch (error) {
        if (attempt >= 5 || !(error instanceof Error && error.message.startsWith('Caddy API error: 412'))) throw error;
        await new Promise(resolve => setTimeout(resolve, 500 * attempt));
      }
    }
  }
  /** Raise the app's maintenance fence again, now over the web address the current step writes (`add-route-`). */
  async fenceIngress(record: AppUpdateRecord): Promise<void> {
    await this.ingress(record, true);
  }
  private async ingressOnce(record: AppUpdateRecord, blocked: boolean) {
    const plan = this.load(record);
    const config = await getConfig();
    const before = JSON.stringify(config);
    const id = `app-update-${record.appId}`;
    for (const server of routeServers(config)) {
      server.routes = (server.routes ?? []).filter(r => r['@id'] !== id);
      if (blocked) {
        // Preserve every existing route and current auth/grants; insert only this app's deny.
        // The app's routes are the ones that proxy to a container its install record names.
        // Its own host and its other web addresses (`routes:`, app-routes.ts), by their exact hosts.
        // A web address this update writes is behind the fence from before it is written (its step's intent).
        const routeNames = [...(plan.metadata.routes ?? []).map(route => route.name),
          ...(record.steps ?? []).filter(s => s.id?.startsWith('add-route-')).map(s => s.id.slice('add-route-'.length))];
        const hosts = new Set<string>([`${plan.metadata.subdomain}.${plan.metadata.domain}`,
          ...routeNames.map(name => `${plan.metadata.subdomain}-${name}.${plan.metadata.domain}`)]);
        const upstreams = new Set(plan.metadata.containers.flatMap(c => [c.containerName, `${c.containerName}.${CONTAINER_DOMAIN}`]));
        for (const route of server.routes) {
          const ownRoute = (route.handle ?? []).some((handler: { handler?: string; upstreams?: Array<{ dial?: string }> }) =>
            handler.handler === 'reverse_proxy'
            && (handler.upstreams ?? []).some(upstream => upstreams.has(String(upstream.dial ?? '').replace(/:\d+$/, ''))));
          if (ownRoute) {
            for (const match of route.match ?? []) for (const host of match.host ?? []) hosts.add(host);
          }
        }
        server.routes.unshift({ '@id': id, match: [{ host: [...hosts] }],
          handle: [{ handler: 'static_response', status_code: 503, body: 'Application maintenance' }], terminal: true });
      }
    }
    if (JSON.stringify(config) !== before) await setConfig(config);
    const observed = await getConfig();
    if (Object.values(observed.apps?.http?.servers ?? {}).some(s =>
      (s.routes ?? []).some(r => r['@id'] === id)) !== blocked) throw new Error('App ingress fence did not converge');
  }
  private targets(plan: RecoveryPlan, action: 'start' | 'stop'): ContainerTarget[] {
    return orderContainers(containerTargets(plan.metadata.containers), action);
  }
  private stopTimeout(plan: RecoveryPlan, name: string): number {
    return stopTimeoutSec(containerTargets(plan.metadata.containers).find(c => c.name === name)?.role);
  }
  /**
   * Every restore point the plan needs for container `name` exists: its runtime copy and the snapshot of each mutable
   * volume it mounts. Only then may a recovery kill it: what a kill could damage is overwritten by the restore, and
   * a restore point is never taken from a killed container.
   */
  private restorePointsTaken(record: AppUpdateRecord, plan: RecoveryPlan, name: string): boolean {
    const mounted = new Set((plan.metadata.storageVolumes ?? []).filter(v => v.containerName === name)
      .map(v => `${v.pool}\u0000${v.name}`));
    const needed = record.resources.filter(r => r.mutable && (
      (r.kind === 'container' && r.name === name)
      || (r.kind === 'volume' && mounted.has(`${r.scope}\u0000${r.name}`))));
    return needed.every(r => record.checkpoints.some(c => c.resource === updateResourceKey(r)
      && c.method === (r.kind === 'container' ? 'runtime-copy' : 'volume-snapshot')));
  }
  /** The update reached its apply phase: only then does `restore()` put the restore points back. */
  private mutated(record: AppUpdateRecord): boolean {
    return record.steps.some(s => s.phase === 'applying' || s.phase === 'verifying');
  }
  /**
   * A stop during recovery: clean, one more clean try, then forced. Forced only when a kill can cost nothing: the
   * restore points exist (a restore point is never taken from a killed container) and `restore()` will put them
   * back, which it does only for an update that reached its apply phase. Before that nothing is restored, so what a
   * kill damaged would stay damaged: the stop stays clean and recovery waits (retried).
   */
  private async stopForRecovery(record: AppUpdateRecord, plan: RecoveryPlan, name: string): Promise<void> {
    const timeoutSec = this.stopTimeout(plan, name);
    for (let attempt = 1; ; attempt++) {
      try {
        await stopContainer(name, { timeoutSec });
        return;
      } catch (error) {
        if (!(error instanceof ContainerStopTimeoutError)) throw error;
        if (attempt < 2) continue;
        if (!this.mutated(record) || !this.restorePointsTaken(record, plan, name)) throw error;
        console.warn(`[app-update] ${record.appId} ${record.id}: ${name} did not stop cleanly during recovery; forcing it (its restore point exists and is restored next)`);
        await forceStopContainer(name);
        return;
      }
    }
  }
  /** Start one container. A database or cache must accept work before the next container starts. */
  async startRuntime(record: AppUpdateRecord, name: string, manifest?: AppManifest): Promise<void> {
    const plan = this.load(record);
    // The start repairs the default route before anything waits on the container (`@/lib/incus/snapshot`).
    if (await containerState(name) !== 'Running') await startContainer(name, { reason: 'app update start' });
    await waitForRunning(name);
    await waitForContainerExec(name);
    const role = containerTargets(plan.metadata.containers).find(c => c.name === name)?.role;
    if (role === 'database' || role === 'cache') await this.waitReady(plan, name, manifest ?? plan.manifest);
  }
  /** The app's containers in start order: databases and caches first, the app last. */
  startOrder(record: AppUpdateRecord): string[] {
    return this.targets(this.load(record), 'start').map(c => c.name);
  }
  /** Readiness of one running container (`readinessCheck`): `pg_isready` for a database, else its HTTP health check. */
  private async waitReady(plan: RecoveryPlan, name: string, manifest: AppManifest): Promise<void> {
    const check = readinessCheck(plan.metadata, manifest, name);
    if (check?.type === 'postgres') {
      if (!await waitForPostgresHealth(name, check.user, check.timeoutMs)) throw new Error(`${name} did not accept database connections`);
    } else if (check?.type === 'http') {
      if (!await waitForAppHealth(name, check.port, check.path, check.timeoutMs)) throw new Error(`${name} did not pass its health check`);
    } else if (check?.type === 'command') {
      if (!await waitForCommandHealth(name, check.command, check.timeoutMs)) throw new Error(`${name} did not pass its health command`);
    }
  }
  async quiesce(record: AppUpdateRecord): Promise<void> {
    const plan = this.load(record);
    await this.ingress(record, true);
    // Clean stops in stop order: the app first, its database last, so every volume is at rest for its snapshot.
    for (const { name } of this.targets(plan, 'stop')) {
      try {
        await stopContainer(name, { timeoutSec: this.stopTimeout(plan, name) });
      } catch (error) {
        if (!(error instanceof ContainerStopTimeoutError)) throw error;
        // No clean stop, no restore point, no update. Recovery starts what was stopped and reopens the app.
        code('writer-stop-timeout', `Update not started: ${name} did not stop in time. Nothing was changed.`);
      }
      if (await containerState(name) !== 'Stopped') throw new Error('App writers did not quiesce');
    }
    // Only now: a stop that ran out leaves nothing to put back (`bootFence`). A box that restarts before this starts the
    // app as it was, and nothing of it was changed yet.
    await this.bootFence(record, true);
    const pg = await this.postgres(record);
    if (pg) {
      await pg.preflightFence(async receipt => {
        this.workspace(record).put('postgres-fence', Buffer.from(JSON.stringify(receipt)));
      });
    }
  }
  async applying(record: AppUpdateRecord): Promise<void> {
    const pg = await this.postgres(record);
    if (pg) await pg.unfence(this.fence(record), 'apply');
  }
  async executeSQL(record: AppUpdateRecord, sql: string): Promise<void> {
    const plan = this.load(record);
    if (plan.manifest.database?.mode === 'own') {
      code('sql-migration-own-database-unsupported', 'SQL migrations run in the shared platform database only.');
    }
    const pg = await this.postgres(record);
    if (!pg) throw new Error('SQL migration has no dedicated recovery database');
    await pg.executeSQL(this.fence(record), sql);
  }
  async fenceRecovery(record: AppUpdateRecord): Promise<void> {
    if (this.noProviderEffects(record)) return;
    const plan = this.load(record);
    await this.bootFence(record, true, true);
    await this.ingress(record, true);
    // Nothing was changed and its database is open: the app's own version on its own data needs no fence but the closed
    // address. Stopping it again would only end the start this recovery asked for, at every try.
    if (!this.mutated(record) && !this.optionalFence(record)) return;
    for (const { name } of this.targets(plan, 'stop')) {
      const original = plan.instances.find(i => i.name === name)!;
      const instance = await optionalInstance(name);
      // A absent/replaced runtime cannot be started by us; a foreign UUID is
      // never stopped based merely on a reused canonical name.
      if (!instance) continue;
      const restored = instance.config['user.youeye.update_restored'] === record.id;
      if (!restored && instance.config['volatile.uuid'] !== original.config['volatile.uuid']) {
        throw new Error('Recovery fence cannot prove runtime identity');
      }
      await this.stopForRecovery(record, plan, name);
      if (await containerState(name) !== 'Stopped') throw new Error('Recovery writer fence did not verify');
    }
    // A job the update started and a Control Panel restart cut is a writer too: its container goes (app-jobs.ts).
    if (record.steps.some(s => s.id.startsWith('job-')) && plan.metadata.installationId) {
      const { deleteLeftoverJobs } = await import('./app-jobs');
      await deleteLeftoverJobs({ appId: record.appId, installationId: plan.metadata.installationId });
    }
    const pg = await this.postgres(record);
    const fence = this.optionalFence(record);
    if (pg && fence) await pg.refence(fence);
  }
  async checkpoint(record: AppUpdateRecord, resource: UpdateResource): Promise<UpdateCheckpoint> {
    const plan = this.load(record);
    const point = { resource: updateResourceKey(resource), verifiedAt: new Date().toISOString() };
    if (resource.kind === 'metadata') {
      const reference = 'plan';
      const raw = this.workspace(record).get(reference);
      return { ...point, method: 'scoped-metadata', reference, sha256: updateDigest(raw) };
    }
    if (resource.kind === 'container') {
      const index = plan.instances.findIndex(c => c.name === resource.name);
      const reference = runtimeReference(record, index);
      // Every container is stopped (quiesce), an app's own database included: its copy and its volumes'
      // snapshots are one restore point.
      await this.copyRuntime(record, resource.name, reference, resource.name);
      const original = plan.instances[index];
      return { ...point, method: 'runtime-copy', reference,
        sha256: updateDigest(JSON.stringify([original.config['volatile.uuid'], resource.name, record.id])) };
    }
    if (resource.kind === 'volume') {
      await this.assertVolumeOwner(record, resource);
      const reference = pointName(record);
      const url = volumeURL(resource.scope, resource.name);
      const existing = await incusRequest<Volume>('GET', `${url}/snapshots/${e(reference)}`);
      if (existing.type !== 'error' || existing.error_code !== 404) {
        throw new Error('Update checkpoint absence could not be verified');
      }
      const original = plan.volumeDescriptions.find(v => v.pool === resource.scope && v.name === resource.name);
      const current = await read<Volume>(url);
      if (!original || (current.description ?? '') !== original.description) throw new Error('Volume metadata changed before checkpoint');
      // Incus snapshot POST inherits parent metadata and ignores description.
      // Persist the original in the encrypted plan before this intent, tag the
      // parent, then atomically create the snapshot with inherited ownership.
      await effect('PUT', url, { description: `youeye-app-update:${record.id}`, config: current.config });
      await effect('POST', `${url}/snapshots`, { name: reference });
      const snapshot = await read<Volume>(`${volumeURL(resource.scope, resource.name)}/snapshots/${e(reference)}`);
      if (snapshot.description !== `youeye-app-update:${record.id}`) throw new Error('Volume checkpoint ownership did not verify');
      await this.restoreVolumeDescription(record, resource);
      return { ...point, method: 'volume-snapshot', reference, sha256: updateDigest(JSON.stringify(snapshot)) };
    }
    if (resource.kind === 'database') {
      const pg = await this.postgres(record);
      if (!pg) throw new Error('Database recovery adapter is missing');
      const checkpoint = await pg.dump(this.fence(record));
      const { bytes, ...header } = checkpoint;
      const reference = 'postgres-dump';
      this.workspace(record).put(reference, bytes);
      this.workspace(record).put('postgres-header', Buffer.from(JSON.stringify(header)));
      return { ...point, method: 'logical-postgres', reference, sha256: checkpoint.sha256 };
    }
    throw new Error('Database checkpoint adapter is not available');
  }
  /** A rollback can stop between deleting the old instance and renaming
   * its replacement. Bind only the original, stopped checkpoint to that gap. */
  async missingRemovalRoots(record: AppUpdateRecord, installationId: string): Promise<Map<string, string>> {
    const roots = new Map<string, string>();
    for (const point of record.checkpoints.filter(c => c.method === 'runtime-copy')) {
      const resource = record.resources.find(r => updateResourceKey(r) === point.resource)!;
      if (await optionalInstance(resource.name)) continue;
      // A previous removal attempt may already have disposed of this copy.
      if (record.steps.some(s => s.id === 'remove-checkpoints') && !await optionalInstance(point.reference)) continue;
      const plan = this.load(record);
      const index = plan.instances.findIndex(i => i.name === resource.name);
      const original = plan.instances[index];
      if (!original || plan.metadata.installationId !== installationId || point.reference !== runtimeReference(record, index)
        || point.sha256 !== updateDigest(JSON.stringify([original.config['volatile.uuid'], resource.name, record.id]))) {
        throw new Error('Runtime checkpoint does not match this installation');
      }
      const copy = await read<Instance>(`/1.0/instances/${e(point.reference)}`);
      if (copy.config['user.youeye.update_operation'] !== record.id
        || copy.config['user.youeye.update_source'] !== resource.name
        || copy.config['user.youeye.installation_id'] !== installationId
        || copy.config['user.youeye.app_id'] !== record.appId
        || copy.config['image.id'] !== original.config['image.id']
        || copy.config['volatile.base_image'] !== original.config['volatile.base_image']
        || await containerState(point.reference) !== 'Stopped') throw new Error('Runtime checkpoint identity mismatch');
      roots.set(resource.name, point.reference);
    }
    return roots;
  }
  async validateCheckpoints(record: AppUpdateRecord): Promise<void> {
    this.load(record);
    for (const point of record.checkpoints) {
      const resource = record.resources.find(r => updateResourceKey(r) === point.resource)!;
      if (point.method === 'runtime-copy') {
        const copy = await read<Instance>(`/1.0/instances/${e(point.reference)}`);
        const original = this.load(record).instances.find(i => i.name === resource.name)!;
        if (copy.config['user.youeye.update_operation'] !== record.id
          || copy.config['user.youeye.update_source'] !== resource.name
          || copy.config['image.id'] !== original.config['image.id']
          || copy.config['volatile.base_image'] !== original.config['volatile.base_image']
          || await containerState(point.reference) !== 'Stopped') throw new Error('Runtime checkpoint identity mismatch');
      } else if (point.method === 'volume-snapshot') {
        await this.checkSnapshot(record, resource, point);
      } else if (point.method === 'scoped-metadata') {
        if (updateDigest(this.workspace(record).get(point.reference)) !== point.sha256) throw new Error('Metadata checkpoint mismatch');
      } else if (point.method === 'logical-postgres') {
        if (updateDigest(this.workspace(record).get(point.reference)) !== point.sha256) throw new Error('Database checkpoint digest mismatch');
      } else throw new Error('Database checkpoint validation unavailable');
    }
  }
  private async restorePostgres(record: AppUpdateRecord, pg: Awaited<ReturnType<typeof postgresProvider>>) {
    const point = record.checkpoints.find(c => c.method === 'logical-postgres');
    const bytes = this.workspace(record).get('postgres-dump');
    if (!point || point.reference !== 'postgres-dump' || updateDigest(bytes) !== point.sha256) {
      throw new Error('Database checkpoint digest mismatch');
    }
    const header = JSON.parse(this.workspace(record).get('postgres-header').toString());
    const checkpoint: AppUpdatePostgresCheckpoint = { ...header, bytes };
    const workspace = this.workspace(record);
    const optional = (name: string) => {
      try { return workspace.get(name); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return undefined;
      }
    };
    // New captures use one atomic write. Existing v1 operations have two
    // files. Neither half may be replaced from an empty database.
    const bundle = optional('postgres-security-bundle');
    const split = bundle?.indexOf(10) ?? -1;
    if (bundle && split <= 0) throw new Error('Invalid saved database security');
    const securityHeader = bundle ? bundle.subarray(0, split) : optional('postgres-security');
    const securityBytes = bundle ? bundle.subarray(split + 1) : optional('postgres-security-bytes');
    if (!!securityHeader !== !!securityBytes) throw new Error('Incomplete saved database security');
    const retained: AppUpdatePostgresSecurity | undefined = securityHeader
      ? { ...JSON.parse(securityHeader.toString()), bytes: securityBytes } : undefined;
    await pg.restore(this.fence(record), checkpoint, {
      security: retained,
      persistSecurity: async security => {
        const { bytes, ...header } = security;
        workspace.put('postgres-security-bundle', Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), bytes]));
      },
    });
  }

  /** Reconcile only the database while removal holds the executor. A v1
   * receipt without proof is ambiguous even if CREATE left an owned database. */
  async prepareRemovalDatabase(record: AppUpdateRecord, keep: boolean, exists: boolean, role: boolean) {
    // Initialization and a verified, already cleaned update have no
    // remaining provider state to restore. cleanup verifies external absence.
    const restoreRequired = this.mutated(record) || record.checkpoints.some(c => c.method === 'logical-postgres');
    if (!restoreRequired && !record.steps.some(s => s.phase === 'quiescing' || s.phase === 'checkpointing')) return;
    let pg;
    try { pg = await this.postgres(record); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (record.commit || record.rollbackVerifiedAt)
        && record.steps.some(s => s.id === 'reopen-compatible-app' && s.state === 'completed')) return;
      throw error;
    }
    if (!pg || !record.removalRequestedAt) throw new Error('Missing database recovery scope');
    const fence = this.optionalFence(record);
    const kept = record.steps.some(s => s.id === 'keep-postgres' && s.state === 'completed');
    const verified = record.commit || record.rollbackVerifiedAt || kept;
    const deleted = !exists && record.steps.some(s => (s.id === 'drop-owned-postgres' && s.state === 'intent')
      || (!role && s.id === 'drop-postgres-role'));
    if (!fence && restoreRequired) throw new Error('Missing database fence');
    await pg.checkRemovalWriters(exists, !!fence && !kept);
    if (keep && !deleted && !verified && restoreRequired) {
      await this.restorePostgres(record, pg);
      await pg.verify('closed', this.fence(record));
      exists = true;
    }
    if (keep && exists && fence) {
      if (!kept) await pg.unfence(fence, 'original');
      await pg.verify('original', fence);
    }
    // A later keep can follow an acknowledged external cleanup. Its new
    // staging files must go too, without repeating snapshot deletion.
    await pg.cleanupStaging();
  }

  async finishMoveIngress(record: AppUpdateRecord) {
    // Only remove the maintenance rule once the runtimes and routes are gone.
    if (record.verifiedRemoval) await this.ingress(record, false);
  }

  finishRemovalPayload(record: AppUpdateRecord) {
    if (!record.verifiedRemoval) throw new Error('Removal outcome is not durable');
    this.workspace(record).remove();
  }

  private restoreReleaseMetadata(plan: RecoveryPlan, restored: InstallMetadata) {
    const keys = ['installedVersion', 'catalogKey', 'itemKind', 'sourceId', 'sourceName', 'sourceRepoUrl',
      'manifestSource', 'manifestPath', 'manifestRepo', 'manifestBranch', 'manifestDigest',
      'nativeArtifacts', 'containers', 'credentials', 'lateSecrets',
      'lan', 'usbDevices', 'gpu', 'execSidecars', 'ports',
      'jobContainers', 'jobImages', 'routes', 'storageVolumes', 'sharedFolders', 'householdFolders'] as const;
    for (const key of keys) {
      if (Object.hasOwn(plan.metadata, key)) Object.assign(restored, { [key]: plan.metadata[key] });
      else delete restored[key];
    }
  }

  private async checkSnapshot(record: AppUpdateRecord, resource: UpdateResource, point: UpdateCheckpoint) {
    await this.assertVolumeOwner(record, resource);
    const snapshot = await read<Volume>(`${volumeURL(resource.scope, resource.name)}/snapshots/${e(point.reference)}`);
    if (point.reference !== pointName(record) || snapshot.description !== `youeye-app-update:${record.id}`
      || updateDigest(JSON.stringify(snapshot)) !== point.sha256) throw new Error('Volume checkpoint identity mismatch');
  }

  private async restoreSnapshot(record: AppUpdateRecord, resource: UpdateResource, point: UpdateCheckpoint) {
    await this.assertVolumeOwner(record, resource);
    await effect('PUT', volumeURL(resource.scope, resource.name), { restore: point.reference });
    await this.restoreVolumeDescription(record, resource);
  }

  private moveVolume(plan: RecoveryPlan) {
    const move = plan.databaseMove!;
    const volume = plan.metadata.storageVolumes?.find(v => v.name === move.volume && v.pool === move.pool
      && v.containerName === move.container && v.containerPath.replace(/\/+$/, '') === move.dataPath
      && !v.readOnly && !v.attachmentOnly && !v.sharedGroup);
    if (!volume?.dataOwnerId || !volume.installationId || volume.installationId !== plan.metadata.installationId
      || volume.appId !== plan.metadata.appId) throw new Error('Unknown database volume owner');
    return volume;
  }

  private async moveVolumeAbsent(plan: RecoveryPlan) {
    const status = await inspectAppStorage([this.moveVolume(plan)], true);
    if (status.available) return false;
    if (status.unavailable[0]?.reason !== 'volume-missing') throw new Error('Database storage is unavailable');
    return true;
  }

  /** Only start a disposable, isolated copy. The immutable engine checkpoint
   * supplies the kept root even when rollback never replaced the new image. */
  private async verifyMoveSnapshot(record: AppUpdateRecord, plan: RecoveryPlan, checkpoint: string) {
    const move = plan.databaseMove!;
    const index = plan.instances.findIndex(i => i.name === move.container);
    const original = plan.instances[index];
    const name = runtimeReference(record, index + plan.instances.length);
    const disks = Object.entries(original.expanded_devices).filter(([, d]) => d.type === 'disk'
      && d.path === move.dataPath && d.source === move.volume && d.pool === move.pool);
    if (disks.length !== 1 || !original.config['volatile.base_image']) throw new Error('Unknown original database mount or image');
    const resource = record.resources.find(r => r.kind === 'volume' && r.mutable && r.scope === move.pool && r.name === move.volume);
    const point = resource && record.checkpoints.find(c => c.method === 'volume-snapshot' && c.resource === updateResourceKey(resource));
    if (!resource || !point) throw new Error('Missing database snapshot');
    await this.checkSnapshot(record, resource, point);
    await this.restoreSnapshot(record, resource, point);
    if (await this.moveVolumeAbsent(plan)) throw new Error('Database volume disappeared');
    await removalWriter(record, plan, move.container);
    if (await optionalInstance(name)) await deleteInstance(name); // verified stopped rollback slot
    await this.copyRuntime(record, checkpoint, name, move.container);
    const copy = await read<Instance>(`/1.0/instances/${e(name)}`);
    const devices = Object.fromEntries(Object.entries(original.expanded_devices)
      .filter(([key, d]) => key === disks[0][0] || d.type === 'disk' && (d.path === '/' || isImageVolumeTmpfs(key, d))));
    await effect('PUT', `/1.0/instances/${e(name)}`, { ...copy, devices, profiles: [],
      config: { ...copy.config, 'user.youeye.removal_probe': record.id } });
    await removalWriter(record, plan, move.container);
    const probe = await read<Instance>(`/1.0/instances/${e(name)}`);
    const mount = probe.expanded_devices[disks[0][0]];
    if (probe.config['user.youeye.removal_probe'] !== record.id || probe.config['boot.autostart'] !== 'false'
      || mount?.type !== 'disk' || mount.pool !== move.pool || mount.source !== move.volume || mount.path !== move.dataPath
      || Object.keys(probe.expanded_devices).some(key => !Object.hasOwn(devices, key))) throw new Error('Unsafe database probe');
    const before = this.moveState(record);
    const user = move.adminUser;
    // An OCI entrypoint can initialise an empty directory. Inspect the
    // stopped snapshot first, even if the old engine never finished inspect.
    const saved = await this.withIdleRuntime(plan, name, () => this.moveExec(name,
      savedClustersScript(move.dataPath), 30_000, 'Checking the saved database files'), move.container);
    const clusters = saved.trim().split('\n').filter(line => /^\/[A-Za-z0-9_./-]+\|[1-9][0-9]+\|[0-9]+$/.test(line));
    if (!clusters.length) throw new Error('Missing PostgreSQL cluster');
    try {
      await startContainer(name);
      await waitForRunning(name);
      await waitForContainerExec(name);
      if (!await waitForPostgresHealth(name, user, 300_000)) throw new Error('Restored database did not start');
      const current = parseInitialized(await this.moveExec(name, initializedScript(user), 120_000, 'Checking the restored database'));
      const inspection = parseInspection(await this.moveExec(name, inspectScript(user), 120_000, 'Reading the restored database'));
      const identifier = await this.moveExec(name, clusterIdentifierScript(user), 30_000, 'Checking the restored cluster');
      if (!onDatabaseVolume(current.directory, move.dataPath) || current.version !== inspection.version
        || !clusters.includes(`${current.directory}|${majorOf(current.version)}|${identifier.trim()}`)
        || (before.fromVersion !== undefined && current.version !== before.fromVersion)) {
        throw new Error('Restored PostgreSQL version or directory changed');
      }
      const content = await this.moveContent(name, user, inspection.databases);
      if (before.rows && moveDifferences(before, { databases: inspection.databases, ...content }).length) {
        throw new Error('Restored PostgreSQL data does not match the checkpoint');
      }
    } finally {
      if (await containerState(name) !== 'Stopped') await stopContainer(name, { timeoutSec: this.stopTimeout(plan, move.container) });
      if (await containerState(name) !== 'Stopped') throw new Error('Database probe did not stop');
    }
    await deleteInstance(name);
  }

  async prepareMoveRemoval(record: AppUpdateRecord, metadata: InstallMetadata, keep: boolean,
    roots: Map<string, string>, complete: (step: string) => void) {
    let plan: RecoveryPlan;
    try { plan = this.load(record); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && (record.commit || record.rollbackVerifiedAt)
        && record.steps.some(s => s.id === 'reopen-compatible-app' && s.state === 'completed')) return;
      throw error;
    }
    const move = plan.databaseMove;
    if (!record.removalRequestedAt || !move || metadata.installationId !== plan.metadata.installationId
      || metadata.databaseMode !== 'own' || plan.manifest.database?.container !== move.spec
      || !metadata.containers.some(c => c.name === move.spec && c.containerName === move.container)) {
      throw new Error('Database move does not match the installation');
    }
    const volume = this.moveVolume(plan);
    if (!metadata.storageVolumes?.some(v => v.name === volume.name && v.pool === volume.pool
      && v.containerName === move.container && v.dataOwnerId === volume.dataOwnerId
      && v.installationId === metadata.installationId && v.containerPath === volume.containerPath
      && !v.sharedGroup && !v.attachmentOnly && !v.readOnly)) throw new Error('Database volume binding changed');
    for (const name of Object.keys(record.originalRunning)) await removalWriter(record, plan, name);
    await this.reconcileMoveStaging(record, plan, true);
    complete('detach-move-staging');
    if (record.commit || record.rollbackVerifiedAt) return;
    if (record.steps.some(s => s.id === 'publish-install-metadata')) {
      this.restoreReleaseMetadata(plan, metadata);
      await saveInstallMetadata(metadata);
    }
    const absent = await this.moveVolumeAbsent(plan);
    const deletion = record.steps.find(s => s.id === 'delete-own-postgres');
    if (absent) {
      if (!deletion) throw new Error('Missing database without a deletion request');
      complete('delete-own-postgres');
      return;
    }
    if (deletion?.state === 'completed') throw new Error('Deleted database volume reappeared');
    const verified = record.steps.some(s => s.id === 'keep-own-postgres' && s.state === 'completed');
    // remove-checkpoints is first written after retained roots have been
    // verified and published. Beyond it the source copies may already be gone.
    if (verified && record.steps.some(s => s.id === 'remove-checkpoints')) return;
    // The current runtimes can be any mix of old and new images. Stage the
    // original release's roots in both modes, including a later change to keep.
    for (const [index, original] of plan.instances.entries()) {
      const resource = record.resources.find(r => r.kind === 'container' && r.name === original.name);
      const point = resource && record.checkpoints.find(c => c.method === 'runtime-copy' && c.resource === updateResourceKey(resource));
      if (!point || point.reference !== runtimeReference(record, index)
        || point.sha256 !== updateDigest(JSON.stringify([original.config['volatile.uuid'], original.name, record.id]))
        || !await optionalInstance(point.reference)) throw new Error('Missing original runtime checkpoint');
      roots.set(original.name, point.reference);
    }
    if (keep && !verified) {
      // The new release may already have migrated files outside PGDATA.
      // Pair the old roots with the same checkpoint boundary for those files.
      for (const resource of record.resources.filter(r => r.kind === 'volume' && r.mutable)) {
        if (resource.name === move.volume && resource.scope === move.pool) continue;
        const point = record.checkpoints.find(c => c.method === 'volume-snapshot' && c.resource === updateResourceKey(resource));
        if (!point) throw new Error('Missing app volume checkpoint');
        await this.checkSnapshot(record, resource, point);
        await this.restoreSnapshot(record, resource, point);
      }
      await this.verifyMoveSnapshot(record, plan, roots.get(move.container)!);
    }
    return move;
  }

  /** The installation and its isolated roots are still present. Detach
   * PGDATA without touching its snapshot. A newer keep can still restore it
   * until Incus accepts deletion of the volume and its snapshots together. */
  async deleteMoveVolume(record: AppUpdateRecord, keep: () => Promise<boolean>, beforeDelete: () => void) {
    const plan = this.load(record);
    const move = plan.databaseMove!;
    const volume = this.moveVolume(plan);
    for (const name of Object.keys(record.originalRunning)) await removalWriter(record, plan, name);
    await this.reconcileMoveStaging(record, plan, false);
    for (const [i, original] of plan.instances.entries()) {
      for (const name of [original.name, runtimeReference(record, i), runtimeReference(record, i + plan.instances.length)]) {
        const instance = await optionalInstance(name);
        if (!instance) continue;
        const devices = { ...instance.devices };
        let changed = false;
        for (const [key, d] of Object.entries(instance.expanded_devices)) {
          if (d.type !== 'disk' || d.pool !== move.pool || d.source?.split('/')[0] !== move.volume) continue;
          if (devices[key]?.source !== d.source || devices[key]?.pool !== move.pool) throw new Error('Unknown database attachment');
          delete devices[key];
          changed = true;
        }
        if (changed) await effect('PUT', `/1.0/instances/${e(name)}`, { ...instance, devices });
      }
    }
    if (await keep()) return false;
    if (await this.moveVolumeAbsent(plan)) throw new Error('Database volume disappeared before deletion');
    beforeDelete();
    await deleteAppStorage([volume], { keep });
    return this.moveVolumeAbsent(plan);
  }

  async restore(record: AppUpdateRecord): Promise<void> {
    const initialized = record.steps.find(s => s.id === 'initialize-recovery-plan');
    if (!initialized || (initialized.state === 'intent' && record.phase === 'recovering'
      && record.steps.length === 1)) {
      // No provider effect was allowed before initialization acknowledgement.
      if (!this.plan) return;
    }
    const plan = this.load(record);
    // The secrets this update generated go first: the restored release never declared them. Only the ones
    // its journal names; every secret the app had before stays.
    const removedSecrets = await removeGeneratedSecrets(record);
    if (removedSecrets.length) {
      console.log(`[app-update] ${record.appId} ${record.id}: removed the secrets this update added: ${removedSecrets.join(', ')}`);
    }
    // So do the values given with this update for inputs the app had none for (never one it had before).
    const removedInputs = await removeSetInputs(record);
    if (removedInputs.length) {
      console.log(`[app-update] ${record.appId} ${record.id}: removed the values given with this update: ${removedInputs.join(', ')}`);
    }
    const securityChanged = await this.securityChanges(record);
    if (securityChanged.length) {
      console.warn(`[app-update] ${record.appId} ${record.id}: ${securityChanged.join(', ')} changed during the update; `
        + 'restoring data and keeping the current policy and credentials');
    }
    await this.ingress(record, true);
    await this.bootFence(record, true, true);
    await this.removeAddedRoutes(record, plan);
    const mutated = this.mutated(record);
    // Nothing was changed before the apply phase: what still runs keeps running, and verifyRestored starts the rest.
    if (mutated) {
      for (const { name } of this.targets(plan, 'stop')) await this.stopForRecovery(record, plan, name);
      await this.validateCheckpoints(record);
      // Before the old runtime can start, restore its identity configuration or remove the sign-in this update added.
      // An undo failure leaves the journal and checkpoints in recovery, where the same steps are safe to retry.
      const signIn = await restoreUpdateSignIn(record, plan.ssoBackchannel, plan.metadata);
      if (plan.ssoBackchannel) {
        const { restoreBackchannelLogout } = await import('./update-sso');
        try {
          if (await restoreBackchannelLogout(record, plan.ssoBackchannel)) signIn.undone.push('the back-channel logout address');
        } catch (error) {
          signIn.failed.push('the back-channel logout address');
          console.warn(`[app-update] ${record.appId} ${record.id}: could not restore the YouEye ID back-channel logout address: ${describeErrorChainForLog(error)}`);
        }
      }
      if (signIn.undone.length) console.log(`[app-update] ${record.appId} ${record.id}: undid ${signIn.undone.join(', ')}`);
      if (signIn.failed.length) throw new Error(`Could not undo ${signIn.failed.join(', ')}`);
      for (const point of record.checkpoints.filter(c => c.method === 'runtime-copy')) {
        const resource = record.resources.find(r => updateResourceKey(r) === point.resource)!;
        const original = plan.instances.find(i => i.name === resource.name)!;
        const retained = await read<Instance>(`/1.0/instances/${e(point.reference)}`);
        // Reconcile earlier owned checkpoints that retained network identities.
        // This changes only offline attachment configuration, never their root.
        if (Object.values(retained.expanded_devices).some(d => d.type === 'nic' || d.type === 'proxy')) {
          await effect('PUT', `/1.0/instances/${e(point.reference)}`, { ...retained,
            devices: isolatedRecoveryDevices(retained) });
          const isolated = await read<Instance>(`/1.0/instances/${e(point.reference)}`);
          if (Object.values(isolated.expanded_devices).some(d => d.type === 'nic' || d.type === 'proxy')) {
            throw new Error('Runtime checkpoint network isolation did not verify');
          }
        }
        // A previous recovery may have started this root during health checks.
        // Recopy on every retry so root, volumes and SQL share the checkpoint
        // boundary; an ownership tag alone proves no immutability.
        // Retain immutable original copy across interrupted/failed restoration.
        const temporary = `ye-rollback-${record.id.replaceAll('-', '').slice(0, 12)}-${plan.instances.length + plan.instances.findIndex(i => i.name === resource.name)}`;
        const retainedTemporary = await optionalInstance(temporary);
        if (retainedTemporary) {
          if (retainedTemporary.config['user.youeye.update_operation'] !== record.id
            || retainedTemporary.config['user.youeye.update_source'] !== resource.name) {
            throw new Error('Recovery temporary runtime has foreign ownership');
          }
          if (await containerState(temporary) !== 'Stopped') throw new Error('Recovery temporary runtime is not stopped');
          await deleteInstance(temporary);
        }
        await this.copyRuntime(record, point.reference, temporary, resource.name);
        const replacement = await read<Instance>(`/1.0/instances/${e(temporary)}`);
        await effect('PUT', `/1.0/instances/${e(temporary)}`, { ...replacement,
          config: { ...replacement.config, 'user.youeye.update_restored': record.id, 'boot.autostart': 'false' } });
        await deleteInstance(resource.name);
        await clearLeftoverRuntimePath(original, resource.name);
        await effect('POST', `/1.0/instances/${e(temporary)}`, { name: resource.name });
        const canonical = await read<Instance>(`/1.0/instances/${e(resource.name)}`);
        await effect('PUT', `/1.0/instances/${e(resource.name)}`, { ...canonical,
          devices: original.devices, profiles: original.profiles });
        // A copy gets new MAC addresses, and with them new addresses on the app network. Give the restored
        // container the original ones, so its routes, doorways and connections keep working. A separate write:
        // putting a NIC back (it was masked as `none`) makes Incus clear that NIC's volatile keys, including a MAC
        // set in the same request.
        // Not a reason to leave the app in recovery: its data is restored, and DHCP usually gives the address
        // back. So neither a rejected write nor a MAC that did not stick fails the rollback; both are logged.
        const macs = originalHardwareAddresses(original);
        let kept = false;
        try {
          const reattached = await read<Instance>(`/1.0/instances/${e(resource.name)}`);
          await effect('PUT', `/1.0/instances/${e(resource.name)}`, { ...reattached,
            config: { ...reattached.config, ...macs } });
          const written = await read<Instance>(`/1.0/instances/${e(resource.name)}`);
          kept = Object.entries(macs).every(([key, value]) => written.config[key] === value);
        } catch (error) {
          console.warn(`[app-update] ${record.appId} ${record.id}: the MAC addresses of restored ${resource.name} could not be written:`, error);
        }
        if (!kept) {
          console.warn(`[app-update] ${record.appId} ${record.id}: restored ${resource.name} did not keep its MAC `
            + 'addresses; its address on the app network may change');
        }
      }
      for (const point of record.checkpoints.filter(c => c.method === 'volume-snapshot')) {
        const resource = record.resources.find(r => updateResourceKey(r) === point.resource)!;
        await this.restoreSnapshot(record, resource, point);
      }
      const pg = await this.postgres(record);
      if (pg) {
        await this.restorePostgres(record, pg);
      }
      // Current policy and credential metadata wins. Restore only update-owned fields: `credentials` (the sign-in
      // details shown for the app) and `lateSecrets` are ones since an update writes them, and so are the home
      // network NIC, USB devices and GPU (`lan`, `usbDevices`, `gpu`), whose devices the restore puts back with the
      // container, the host ports (`ports`), whose proxy devices come back the same way, and the storage record
      // (`storageVolumes`, `sharedFolders`, `householdFolders`): a shared folder the update added is unmounted with the container's
      // devices, so no record names it.
      const current = await readInstallMetadata(record.appId);
      if (!current) throw new Error('App metadata disappeared during recovery');
      const restored = { ...current };
      this.restoreReleaseMetadata(plan, restored);
      // An intent to publish is enough: the write could have landed before the journal acknowledged it.
      const restoreSignIn = record.steps.some(s => s.id === SSO_CLIENT_STEP)
        && record.steps.some(s => s.id === 'publish-install-metadata');
      if (restoreSignIn) {
        for (const key of ['enableSSO', 'hasSSO', 'ssoSlug', 'ssoClientId', 'ssoEntryUrl'] as const) {
          if (Object.hasOwn(plan.metadata, key)) Object.assign(restored, { [key]: plan.metadata[key] });
          else delete restored[key];
        }
        // Only the YouEye ID selection belonged to this update. Keep any other integration choices as they are now.
        if (!plan.metadata.selectedIntegrations?.includes('youeye-id') && restored.selectedIntegrations?.includes('youeye-id')) {
          const kept = restored.selectedIntegrations.filter(id => id !== 'youeye-id');
          if (kept.length || plan.metadata.selectedIntegrations) restored.selectedIntegrations = kept;
          else delete restored.selectedIntegrations;
        }
      }
      if (record.steps.some(s => s.id === 'set-volume-backups')) {
        const { setVolumeBackup } = await import('./storage');
        for (const volume of restored.storageVolumes ?? []) {
          if (!volume.attachmentOnly && !volume.sharedGroup) await setVolumeBackup(volume);
        }
      }
      await saveInstallMetadata(restored);
      await restoreInstalledAppUpdateState(record.appId, plan.installed);
      await syncAppManifestObjectToUI(record.appId, plan.manifest as unknown as Record<string, unknown>);
    }
  }
  async verifyRestored(record: AppUpdateRecord): Promise<void> {
    // No checkpoint/provider effects exist if initialization itself was interrupted.
    if (this.noProviderEffects(record)) return;
    const plan = this.load(record);
    const pg = await this.postgres(record);
    const fence = this.optionalFence(record);
    if (pg && fence) { await pg.unfence(fence, 'apply'); }
    const metadata = await readInstallMetadata(record.appId);
    if (metadata?.installedVersion !== plan.metadata.installedVersion) throw new Error('Restored version does not agree with checkpoint');
    // Start order: the database is ready before the app that needs it starts.
    for (const { name } of this.targets(plan, 'start')) {
      const original = plan.instances.find(i => i.name === name)!;
      const current = await read<Instance>(`/1.0/instances/${e(name)}`);
      if (current.config['volatile.base_image'] !== original.config['volatile.base_image']) throw new Error('Restored runtime differs from checkpoint');
      if (record.originalRunning[name]) {
        const start = async () => {
          if (await containerState(name) !== 'Running') await startContainer(name, { reason: 'app rollback start' });
          await waitForRunning(name);
          await waitForContainerExec(name);
          await this.waitReady(plan, name, plan.manifest);
        };
        if (this.mutated(record)) {
          await start();
          continue;
        }
        // The clean stop that ended this update may still be going on, in Incus or in the app.
        await waitForStopToEnd(name, this.stopTimeout(plan, name));
        try {
          await start();
        } catch (error) {
          if (await containerState(name) !== 'Stopped') throw error;
          await start();
        }
      } else if (await containerState(name) !== 'Stopped') throw new Error('Original stopped state was not restored');
    }
  }
  async reopen(record: AppUpdateRecord): Promise<void> {
    if (this.noProviderEffects(record)) return;
    const plan = this.load(record);
    // No security comparison here: after a commit nothing old is restored, and a rollback compared in restore().
    // Recheck frozen runtime identity before starting any fenced workload.
    await this.bootFence(record, true, true);
    const pg = await this.postgres(record);
    const fence = this.optionalFence(record);
    if (pg && fence) {
      // Original grants are restored while ordinary app clients are stopped.
      for (const { name } of this.targets(plan, 'stop')) {
        await stopContainer(name, { timeoutSec: this.stopTimeout(plan, name) });
      }
      await pg.unfence(fence, 'original');
    }
    // Clean stops only: after a commit the data is live, so a container that will not stop leaves the reopen
    // pending (retried by recovery) instead of being killed.
    for (const { name } of this.targets(plan, 'stop')) {
      if (!record.originalRunning[name]) await stopContainer(name, { timeoutSec: this.stopTimeout(plan, name) });
    }
    // After a commit the new version runs: its databases and caches are ready by the installed (new) manifest's
    // checks. Before one, the old version was restored and the plan's manifest is the one that describes it.
    let manifest = plan.manifest;
    if (record.commit) {
      try {
        manifest = await readFrozenUpdateManifest(record.appId);
      } catch (error) {
        console.warn(`[app-update] ${record.appId} ${record.id}: the installed manifest could not be read for the reopen; `
          + 'checking readiness as the previous version declared it:', error);
      }
    }
    for (const { name } of this.targets(plan, 'start')) {
      if (record.originalRunning[name]) await this.startRuntime(record, name, manifest);
    }
    // The Docker API stand-in (manifest `exec:`) follows the record this reopen serves: the new one after a
    // commit, the restored one after a rollback. Only the commit registers a new release's stand-in (reconcile waits
    // for the update's lifecycle), so neither version having `exec:` means there is nothing to do. Spine not answering
    // never keeps the app closed: it is logged, and the next network reconcile pass registers the stand-in.
    if (plan.manifest.exec?.length || manifest.exec?.length) {
      const { syncAppExecFromRecord } = await import('./app-exec');
      await syncAppExecFromRecord(record.appId).catch((error) => {
        console.warn(`[app-exec] ${record.appId}: its Docker API stand-in could not follow the update yet:`, error);
      });
    }
    if (!record.commit) await this.restoreDroppedRoutes(record, plan);
    await this.bootFence(record, false);
    await this.ingress(record, false);
  }
  /**
   * A rollback takes back the web addresses the update wrote (`add-route-` steps): their routes go, and so does the
   * app's hold on an address its restored release never had. The fence (raised before) still covers them.
   */
  private async removeAddedRoutes(record: AppUpdateRecord, plan: RecoveryPlan): Promise<void> {
    if (!record.steps.some(s => s.id?.startsWith('add-route-'))) return;
    const { ADD_ROUTE_STEP, routeHost, routeStepNames, removeHostRoutes } = await import('./app-routes');
    const { subdomain, domain } = plan.metadata;
    const names = routeStepNames(record.steps, ADD_ROUTE_STEP);
    if (!names.length || !subdomain || !domain) return;
    const hosts = names.map(name => routeHost(subdomain, name, domain));
    await withCaddyMutation(() => removeHostRoutes(hosts, { getRoutes, removeRoute }));
    const kept = new Set((plan.metadata.routes ?? []).map(route => route.name));
    const { forgetAppAdmissionRoutes } = await import('@/lib/admission/store');
    await forgetAppAdmissionRoutes(record.appId, names.filter(name => !kept.has(name)).map(name => routeHost(subdomain, name, domain)));
  }
  /**
   * After a rollback, the restored release's web addresses that the update removed or rewrote are written again,
   * before the fence lifts (the containers run again, so their addresses are known). One that cannot be written yet
   * is logged: the reconciler writes every missing route of the record.
   */
  private async restoreDroppedRoutes(record: AppUpdateRecord, plan: RecoveryPlan): Promise<void> {
    if (!plan.metadata.routes?.length || !record.steps.some(s => /^(add|remove)-route-/.test(s.id))) return;
    const { ADD_ROUTE_STEP, REMOVE_ROUTE_STEP, routeHost, routeStepNames, writeAppRoute } = await import('./app-routes');
    const { subdomain, domain } = plan.metadata;
    const touched = new Set([...routeStepNames(record.steps, REMOVE_ROUTE_STEP), ...routeStepNames(record.steps, ADD_ROUTE_STEP)]);
    const routes = (plan.metadata.routes ?? []).filter(route => touched.has(route.name));
    if (!routes.length || !subdomain || !domain) return;
    try {
      const { admissionForwardAuth } = await import('@/lib/admission/lifecycle');
      const { ensureAppAdmission } = await import('@/lib/admission/store');
      const { appContainerAddress } = await import('@/lib/incus/app-network');
      const forwardAuth = await admissionForwardAuth();
      const present = new Set((await getRoutes()).map(route => route.hostname));
      for (const route of routes) {
        const host = routeHost(subdomain, route.name, domain);
        if (present.has(host)) continue;
        await ensureAppAdmission({ appId: record.appId, routes: [{ host }], installed: true });
        await withCaddyMutation(() => writeAppRoute({ appId: record.appId, host, route,
          usePerAppBridge: plan.metadata.usePerAppBridge === true, forwardAuth }, { addRoute, address: appContainerAddress }));
      }
    } catch (error) {
      console.warn(`[app-update] ${record.appId} ${record.id}: a web address of the restored release could not be written `
        + 'yet; the app reconciler writes it:', error);
    }
  }
  async cleanup(record: AppUpdateRecord,
    remaining?: { roots: ReadonlyMap<string, string>; keep: () => Promise<boolean> }): Promise<void> {
    if (this.noProviderEffects(record)) {
      this.workspace(record).remove();
      return;
    }
    let plan: RecoveryPlan;
    try { plan = this.load(record); } catch (error) {
      // Deletion is the final provider effect. Reconcile death after deletion
      // but before journal acknowledgement by proving every external point is
      // absent. Missing payload alone is never accepted as cleanup evidence.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT'
        || (!record.removalRequestedAt && (!record.steps.some(s => s.id === 'reopen-compatible-app' && s.state === 'completed')
          || (!record.commit && !record.rollbackVerifiedAt)))) throw error;
      for (let i = 0; i < Object.keys(record.originalRunning).length * 2; i++) {
        if (await optionalInstance(runtimeReference(record, i))) throw new Error('Cleanup plan missing with retained runtimes');
      }
      for (const resource of record.resources.filter(r => r.kind === 'volume' && r.mutable)) {
        const result = await incusRequest('GET', `${volumeURL(resource.scope, resource.name)}/snapshots/${e(pointName(record))}`);
        if (result.type !== 'error' || result.error_code !== 404) throw new Error('Cleanup plan missing with retained volumes');
        // A database move's staging volume is named after its data volume and this update.
        const staging = await incusRequest('GET', volumeURL(resource.scope, databaseMoveStagingVolume(resource.name, record.id)));
        if (staging.type !== 'error' || staging.error_code !== 404) throw new Error('Cleanup plan missing with a retained database dump');
      }
      for (const resource of record.resources.filter(r => r.kind === 'database')) {
        const result = await execCommand(resource.scope, ['sh', '-c',
          `test ! -e '/tmp/youeye-app-pg-${record.id}' && test ! -L '/tmp/youeye-app-pg-${record.id}'`], { timeout: 10_000 });
        if (result.exitCode !== 0) throw new Error('Cleanup plan missing with retained database staging');
      }
      this.workspace(record).remove();
      return;
    }
    const pg = await this.postgres(record);
    if (record.removalRequestedAt) {
      // The database was verified before retention, or remains closed for
      // explicit deletion. Never reopen an absent database during cleanup.
      if (pg && !record.steps.some(s => ['keep-postgres', 'delete-postgres'].includes(s.id) && s.state === 'completed')) {
        throw new Error('Removal database has not been checked');
      }
      if (plan.databaseMove && !record.commit && !record.rollbackVerifiedAt && record.steps.some(s => s.id.startsWith('database-move-'))
        && !record.steps.some(s => ['keep-own-postgres', 'delete-own-postgres'].includes(s.id) && s.state === 'completed')) {
        throw new Error('The app database has no verified removal outcome');
      }
      // An interrupted update may have created a client before publishing it in the install record.
      if (!record.commit && !record.rollbackVerifiedAt && record.steps.some(s => s.id === SSO_CLIENT_STEP)) {
        const { failed } = await restoreUpdateSignIn(record, plan.ssoBackchannel, plan.metadata);
        if (failed.length) throw new Error(`Could not undo ${failed.join(', ')}`);
      }
      if (!record.steps.some(s => s.id === 'detach-move-staging')) await this.ingress(record, false);
    }
    if (pg) await pg.cleanupStaging();
    if (plan.databaseMove) {
      const staging = await this.reconcileMoveStaging(record, plan, false);
      if (staging) {
        if (remaining && await remaining.keep()) return;
        await effect('DELETE', volumeURL(plan.databaseMove.pool, staging.name));
        if (await this.moveStaging(record, plan)) throw new Error('Database dump cleanup did not finish');
      }
    }
    // Cleanup enumeration derives names from operation ownership, never a broad prefix.
    const names = Object.keys(record.originalRunning);
    for (let index = 0; index < names.length * 2; index++) {
      const reference = runtimeReference(record, index);
      if (remaining && [...remaining.roots.values()].includes(reference)) continue;
      const copy = await incusRequest<Instance>('GET', `/1.0/instances/${e(reference)}`);
      if (copy.type === 'error' && copy.error_code === 404) continue;
      if (copy.type === 'error' || copy.metadata.config['user.youeye.update_operation'] !== record.id) {
        throw new Error('Cleanup runtime ownership cannot be verified');
      }
      if (remaining && await remaining.keep()) return;
      await deleteInstance(reference);
    }
    for (const resource of record.resources.filter(r => r.kind === 'volume' && r.mutable)) {
      if (plan.databaseMove?.volume === resource.name && plan.databaseMove.pool === resource.scope
        && record.steps.some(s => s.id === 'delete-own-postgres' && s.state === 'completed')) {
        if (!await this.moveVolumeAbsent(plan)) throw new Error('Deleted database volume reappeared');
        continue;
      }
      await this.assertVolumeOwner(record, resource);
      await this.restoreVolumeDescription(record, resource);
      const url = `${volumeURL(resource.scope, resource.name)}/snapshots/${e(pointName(record))}`;
      const snapshot = await incusRequest<Volume>('GET', url);
      if (snapshot.type === 'error' && snapshot.error_code === 404) continue;
      if (snapshot.type === 'error' || snapshot.metadata.description !== `youeye-app-update:${record.id}`) {
        throw new Error('Cleanup volume checkpoint ownership cannot be verified');
      }
      if (remaining && await remaining.keep()) return;
      await effect('DELETE', url);
    }
    await clearRecoveryLabels(record.id, names);
    // For a missing instance its checkpoint is the last root, so dispose of it
    // like a container only after the other cleanup and a fresh keep check.
    if (remaining) {
      for (const [name, reference] of remaining.roots) {
        const copy = await optionalInstance(reference);
        if (!copy || copy.config['user.youeye.update_operation'] !== record.id
          || copy.config['user.youeye.update_source'] !== name || await containerState(reference) !== 'Stopped') {
          throw new Error('Last runtime copy changed during removal');
        }
        if (await remaining.keep()) return;
        await deleteInstance(reference);
      }
    }
    // External points may go before the containers. The encrypted dump and
    // current security stay until the journal commits the removal outcome.
    if (!record.removalRequestedAt || (!pg && !record.steps.some(s => s.id === 'detach-move-staging'))) {
      this.workspace(record).remove();
    }
  }
}

/** The MAC addresses Incus recorded for the original container's NICs (`volatile.<nic>.hwaddr`). */
function originalHardwareAddresses(original: Instance): Record<string, string> {
  return Object.fromEntries(Object.entries(original.config).filter(([key]) => /^volatile\.[^.]+\.hwaddr$/.test(key)));
}

const RECOVERY_LABELS = ['user.youeye.update_operation', 'user.youeye.update_source', 'user.youeye.update_restored'];

/**
 * A rollback renames its restored copy to the app's container name, and the copy's recovery labels came with it. They
 * prove identity during recovery only; once the operation is cleaned up they would make every later System update's
 * checkpoint refuse the container as "retained maintenance". Remove the labels of this operation (never another's).
 */
export async function clearRecoveryLabels(operationId: string, containerNames: string[]): Promise<void> {
  for (const name of containerNames) {
    const instance = await optionalInstance(name);
    if (!instance || !RECOVERY_LABELS.some(label => instance.config[label] === operationId)) continue;
    const config = { ...instance.config };
    for (const label of RECOVERY_LABELS) if (config[label] === operationId) delete config[label];
    if (config['user.youeye.update_source'] && !config['user.youeye.update_operation']) delete config['user.youeye.update_source'];
    await effect('PUT', `/1.0/instances/${e(name)}`, { ...instance, config });
  }
}

/**
 * An app's own database is checkpointed with its volumes, and those files only open with the same engine version and
 * extensions. An update keeps the engine's container exactly (`unchanged`), or, when the new version declares
 * `database.engine_upgrade: dump-restore`, moves the data to its new image (`move`): same container name and type,
 * an OCI image, still the app's own database. Anything else is refused. Whether the new image's PostgreSQL is older
 * is known only once it runs: the move refuses that before anything is emptied.
 */
export function ownDatabaseEngineChange(old: AppManifest, target: AppManifest): 'unchanged' | 'move' {
  if (old.database?.mode !== 'own') return 'unchanged';
  const name = old.database.container;
  const before = old.containers.find(c => c.name === name);
  const after = target.containers.find(c => c.name === name);
  if (before && after && before.type === after.type && before.image === after.image) return 'unchanged';
  if (before && after && before.type === after.type && after.type === 'oci'
    && target.database?.mode === 'own' && target.database.container === name && target.database.engineUpgrade === 'dump-restore') {
    return 'move';
  }
  code('postgres-runtime-change-excluded', 'The new version changes the app\'s own database engine without declaring how '
    + 'to move its data (database.engine_upgrade), or renames or retypes its container; an update keeps the exact '
    + 'database runtime otherwise.');
}
export function assertOwnDatabaseEngineUnchanged(old: AppManifest, target: AppManifest): void {
  ownDatabaseEngineChange(old, target);
}

/**
 * The move's plan, at preflight: PGDATA must be a writable data volume of the database container's own (its files are
 * emptied and its snapshot is the way back), and the bootstrap superuser stays the same. Reserves the dump and the
 * new files in that volume's pool.
 */
export async function planDatabaseMove(metadata: InstallMetadata, target: AppManifest, instances: Instance[]): Promise<DatabaseMovePlan> {
  const spec = target.database!.container!;
  const container = metadata.containers.find(c => c.name === spec)?.containerName;
  const instance = instances.find(i => i.name === container);
  if (!container || !instance) code('database-move-unsupported', 'The app\'s own database container is not installed as its record says.');
  const env = (key: string) => instance.config[`environment.${key}`];
  const resolve = (value: string) => value.replaceAll('${app.id}', metadata.appId).replaceAll('${app.name}', metadata.appId);
  let dataPath: string;
  let adminUser: string;
  try {
    dataPath = movePath(env('PGDATA') || '/var/lib/postgresql/data');
    adminUser = moveIdentifier(env('POSTGRES_USER') || 'postgres', 'administrator');
  } catch (error) {
    code('database-move-unsupported', error instanceof Error ? error.message : String(error));
  }
  const targetSpec = target.containers.find(c => c.name === spec)!;
  const targetUser = resolve(targetSpec.environment?.POSTGRES_USER ?? 'postgres');
  if (targetUser !== adminUser) {
    code('database-move-unsupported', `The new version changes the database's superuser (${adminUser} → ${targetUser}); the move keeps it.`);
  }
  const targetPath = targetSpec.environment?.PGDATA;
  if (targetPath !== undefined && targetPath.replace(/\/+$/, '') !== dataPath) {
    code('database-move-unsupported', `The new version keeps the database in ${targetPath}, not on its data volume at ${dataPath}.`);
  }
  const volume = (metadata.storageVolumes ?? []).find(v => v.containerName === container && !v.readOnly
    && v.containerPath.replace(/\/+$/, '') === dataPath);
  if (!volume || volume.sharedGroup || volume.attachmentOnly || volume.backup === false
    || !volume.dataOwnerId || !volume.installationId || volume.installationId !== metadata.installationId
    || volume.appId !== metadata.appId) {
    code('database-move-unsupported', `The app's own database needs a private, backed-up data volume at ${dataPath}.`);
  }
  const state = await read<{ usage?: { used: number } }>(`${volumeURL(volume.pool, volume.name)}/state`);
  if (!Number.isSafeInteger(state.usage?.used)) code('unknown-recovery-capacity', 'The database volume\'s size could not be measured.');
  return { container, spec, pool: volume.pool, volume: volume.name, dataPath, adminUser,
    reservedBytes: databaseMoveReserveBytes(state.usage!.used) };
}

export async function prepareIncusAppUpdate(metadata: InstallMetadata, target: AppManifest) {
  const old = await readFrozenUpdateManifest(metadata.appId);
  if (old.version !== metadata.installedVersion) code('frozen-version-mismatch', 'Installed manifest and recorded runtime version disagree.');
  const engineChange = ownDatabaseEngineChange(old, target);
  const { observations, instances } = await observeUpdateInventory(metadata);
  let stateBytes = 32 * 1024 * 1024;
  let databaseMove: DatabaseMovePlan | undefined;
  if (engineChange === 'move') {
    databaseMove = await planDatabaseMove(metadata, target, instances);
    reserveDatabaseMove(observations.pools, databaseMove);
  }
  const postgres = postgresScope(metadata, old);
  if (postgres) {
    const pg = await postgresProvider(postgres, metadata, false);
    const staging = await pg.stagingCapacity();
    stateBytes = staging.reservedBytes + 16 * 1024 * 1024;
    if (staging.availableBytes < staging.reservedBytes + 16 * 1024 * 1024) {
      code('insufficient-recovery-capacity', 'PostgreSQL staging lacks recovery and cleanup capacity.');
    }
    if (await stagingFreeBytes('/var/lib/youeye/state') < staging.reservedBytes + 16 * 1024 * 1024) {
      code('insufficient-recovery-capacity', 'Protected update state lacks encrypted recovery capacity.');
    }
    const engine = await read<Instance>(`/1.0/instances/${e(postgres.engine)}`);
    const pool = Object.values(engine.expanded_devices).find(d => d.type === 'disk' && d.path === '/')?.pool;
    const capacity = observations.pools.find(p => p.name === pool);
    if (capacity) capacity.checkpointBytes += staging.reservedBytes;
    observations.databases.push(await pg.observations());
  }
  const inventory = planAppUpdateInventory(metadata, old, target, observations);
  // The household volumes of shared folders the release adds: one that exists must be that folder's (it is made
  // inside the update when no app has made it yet). Read only.
  const sharedFolderPlacements = inventory.addedSharedFolders.length
    ? await ensureSharedFolderVolumes([...new Set(inventory.addedSharedFolders.map(f => f.group))],
      { pool: sharedFolderPoolFor(metadata.storageVolumes), create: false })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof Error && error.name === 'SharedFolderUnavailableError') code('shared-folder-unavailable', message);
        if (/not owned by this YouEye app|foreign or unresolved household ownership|ambiguous across storage locations/.test(message)) {
          code('foreign-volume', `A shared folder this update adds cannot be used: ${message}`);
        }
        throw error;
      })
    : [];
  const volumeDescriptions = await Promise.all(inventory.resources.filter(r => r.kind === 'volume' && r.mutable).map(async r => {
    const volume = await read<Volume>(volumeURL(r.scope, r.name));
    return { pool: r.scope, name: r.name, description: volume.description ?? '' };
  }));
  const installed = await getInstalledApp(metadata.appId);
  if (!installed) throw new Error('Installed app disappeared during preflight');
  // A system container rebuilt from an image loses its /etc/<name>.env with its root: read it while it is there.
  const systemEnvironments: Record<string, Record<string, string>> = {};
  for (const spec of old.containers) {
    if (spec.type !== 'lxd' || target.containers.find(c => c.name === spec.name)?.type !== 'oci') continue;
    const name = metadata.containers.find(c => c.name === spec.name)!.containerName;
    systemEnvironments[name] = await readSystemEnvironment(name);
  }
  const plan: RecoveryPlan = { metadata, installed: stateOf(installed), manifest: old, inventory, instances,
    postgres, securityParts: await securityParts(metadata), databaseMove,
    ssoBackchannel: await import('./update-sso').then(({ ssoBackchannelBefore }) => ssoBackchannelBefore(metadata)),
    capacity: { pools: observations.pools.map(p => ({ name: p.name, requiredBytes: p.checkpointBytes + p.cleanupReserveBytes })), stateBytes },
    volumeDescriptions, ...(Object.keys(systemEnvironments).length ? { systemEnvironments } : {}) };
  return { inventory, old, provider: new IncusAppUpdateProvider(plan), databaseMove, ssoBackchannel: plan.ssoBackchannel ?? null,
    sharedFolderPlacements,
    sourceArtifacts: [
      ...(metadata.nativeArtifacts?.map(a => a.sha256) ?? []),
      ...instances.flatMap(c => /@sha256:([a-f0-9]{64})/.exec(c.config['image.id'] ?? '')?.[1] ?? []),
    ],
    metadataBeforeSHA256: updateDigest(JSON.stringify(plan)) };
}
