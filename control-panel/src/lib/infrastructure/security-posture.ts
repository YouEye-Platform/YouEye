import { incusRequest } from '@/lib/incus/server';
import { getSystemStaticIP } from '@/lib/incus/static-ips';
import { APP_TAG } from '@/lib/market/instance-ownership';

const UI_EGRESS_ACL = 'ye-ui-egress-block';

type InstanceMetadata = {
  devices: Record<string, Record<string, string>>;
};

export async function repairControlPanelProxy(): Promise<void> {
  const res = await incusRequest<InstanceMetadata>('GET', '/1.0/instances/youeye-control');
  const devices = { ...(res.metadata.devices || {}) };
  devices.port3000 = {
    type: 'proxy',
    bind: 'host',
    listen: 'tcp:127.0.0.1:3000',
    connect: 'tcp:127.0.0.1:3000',
  };
  await incusRequest('PATCH', '/1.0/instances/youeye-control', { devices });

  const verify = await incusRequest<InstanceMetadata>('GET', '/1.0/instances/youeye-control');
  const device = verify.metadata.devices?.port3000;
  if (
    !device ||
    device.listen !== 'tcp:127.0.0.1:3000' ||
    device.connect !== 'tcp:127.0.0.1:3000' ||
    device.bind !== 'host'
  ) {
    throw new Error('Control Panel port3000 proxy did not verify as localhost-only');
  }
}

export async function repairUIEgressAcl(): Promise<void> {
  const [controlIP, pointerIP, identityIP] = await Promise.all([
    getSystemStaticIP('youeye-control'),
    getSystemStaticIP('youeye-pointer'),
    getSystemStaticIP('youeye-id'),
  ]);
  if (!controlIP || !pointerIP || !identityIP) throw new Error('Cannot resolve core service static IPs');

  const body = {
    name: UI_EGRESS_ACL,
    description: 'Block UI container from reaching Control Panel services',
    ingress: [] as unknown[],
    egress: [
      {
        action: 'reject',
        state: 'enabled',
        protocol: 'tcp',
        destination: `${controlIP}/32`,
        destination_port: '3000,3001',
        description: 'Block UI from reaching Control Panel services',
      },
      {
        // YouEye ID in its own container: the dashboard reaches it only through its identity proxy, as before.
        action: 'reject',
        state: 'enabled',
        protocol: 'tcp',
        destination: `${identityIP}/32`,
        destination_port: '3001',
        description: 'Block UI from reaching YouEye ID directly',
      },
      {
        action: 'reject',
        state: 'enabled',
        protocol: 'tcp',
        destination: `${pointerIP}/32`,
        destination_port: '4001,4002',
        description: 'Block UI from reaching Pointer directly',
      },
    ],
    config: {},
  };

  try {
    await incusRequest('POST', '/1.0/network-acls', body);
  } catch {
    await incusRequest('PUT', `/1.0/network-acls/${UI_EGRESS_ACL}`, {
      description: body.description,
      ingress: body.ingress,
      egress: body.egress,
      config: {},
    });
  }

  const res = await incusRequest<InstanceMetadata>('GET', '/1.0/instances/youeye-ui');
  const devices = { ...(res.metadata.devices || {}) };
  devices.eth0 = {
    ...(devices.eth0 || { type: 'nic', network: 'incusbr0', name: 'eth0' }),
    'security.acls': UI_EGRESS_ACL,
    'security.acls.default.ingress.action': 'allow',
    'security.acls.default.egress.action': 'allow',
  };
  await incusRequest('PATCH', '/1.0/instances/youeye-ui', { devices });

  const verify = await incusRequest<InstanceMetadata>('GET', '/1.0/instances/youeye-ui');
  const eth0 = verify.metadata.devices?.eth0;
  if (
    !eth0 ||
    eth0['security.acls'] !== UI_EGRESS_ACL ||
    eth0['security.acls.default.ingress.action'] !== 'allow' ||
    eth0['security.acls.default.egress.action'] !== 'allow'
  ) {
    throw new Error('youeye-ui eth0 did not verify with UI egress ACL attached');
  }
}

export async function repairSystemSecurityPosture(): Promise<void> {
  await repairControlPanelProxy();
  await repairUIEgressAcl();
}

type AppInstance = {
  name?: string;
  config?: Record<string, string>;
  devices?: Record<string, Record<string, string>>;
};

/**
 * The host port the Market's native deploy used to add to every app: `port<N>`, a host-side proxy on every
 * address of the box, plain HTTP and outside Caddy and the YouEye gate. Only this exact shape: an app's other
 * proxies (the doorways to the system services listen on 0.0.0.0 inside the app, `bind: instance`) and anything on
 * 127.0.0.1 are not it.
 */
export function isUnintendedAppHostPort(name: string, device: Record<string, string> | undefined): boolean {
  const port = /^port([1-9][0-9]{0,4})$/.exec(name)?.[1];
  return Boolean(port && device
    && device.type === 'proxy'
    && device.bind === 'host'
    && device.listen === `tcp:0.0.0.0:${port}`
    && device.connect === `tcp:127.0.0.1:${port}`);
}

/**
 * The LAN port the routing table's old "LAN port" toggle added (removed 2026-09-04): `lan-web`, a host-side
 * proxy on every address of the box, on any port the admin typed, to an app or to `youeye-control`. Plain HTTP,
 * outside Caddy and the YouEye gate. Only a `lan-web` listening on 0.0.0.0 of the host (`bind` absent, Incus's
 * default, or `host`): one on 127.0.0.1 or inside the instance (`bind: instance`) is not it.
 */
export function isLeftoverLanPort(name: string, device: Record<string, string> | undefined): boolean {
  return Boolean(name === 'lan-web' && device
    && device.type === 'proxy'
    && (device.bind === undefined || device.bind === '' || device.bind === 'host')
    && device.listen?.startsWith('tcp:0.0.0.0:'));
}

/** A device an app instance must not have: the native deploy's `port<N>` or the old toggle's `lan-web`. */
function isOpenAppHostPort(name: string, device: Record<string, string> | undefined): boolean {
  return isUnintendedAppHostPort(name, device) || isLeftoverLanPort(name, device);
}

/**
 * Remove the unintended host ports of installed apps (`port<N>`; since 0.6.21 also `lan-web`), once at each Control
 * Panel start, so the normal update cleans the boxes that got one. An app instance is one tagged with its app (`user.youeye.app_id`) or named
 * by an installed app's record (older installs carry no tag); the platform's own `youeye-*` containers are never
 * touched. Returns the devices removed, as `<instance>/<device>`.
 */
/** Runs `work` under the app's lifecycle lock; refuses (throws) when an operation on the app holds it. */
type AppLock = <T>(appId: string, work: () => Promise<T>) => Promise<T>;

const withAppLock: AppLock = async (appId, work) => {
  const { withAppLifecycle } = await import('@/lib/market/update-admission');
  return withAppLifecycle(appId, work, { automatic: true });
};

export async function removeAppHostPorts(
  recordedContainers: () => Promise<Map<string, string>> = async () => {
    const { listReadableInstalledApps } = await import('@/lib/market/metadata');
    return new Map((await listReadableInstalledApps()).flatMap((app) =>
      (app.containers ?? []).map((c) => [c.containerName, app.appId] as [string, string])));
  },
  lock: AppLock = withAppLock,
): Promise<string[]> {
  const listed = await incusRequest<AppInstance[]>('GET', '/1.0/instances?recursion=1');
  if (listed.type === 'error' || !Array.isArray(listed.metadata)) {
    throw new Error(`Incus instances could not be listed: ${listed.error || 'no list'}`);
  }
  const candidates = listed.metadata.filter((instance) =>
    instance.name && !instance.name.startsWith('youeye-')
    && Object.entries(instance.devices ?? {}).some(([name, device]) => isOpenAppHostPort(name, device)));
  if (candidates.length === 0) return [];

  const recorded = await recordedContainers();
  const removed: string[] = [];
  const failed: string[] = [];
  for (const instance of candidates) {
    const name = instance.name!;
    const appId = instance.config?.[APP_TAG] || recorded.get(name);
    if (!appId) continue; // not an app's instance
    try {
      // Under the app's lock: an update, reconfigure or network change of the app never interleaves with the
      // read-modify-PUT below (it would lose its change, or bring the port back). A busy app is left for the next
      // start.
      removed.push(...await lock(appId, () => removeHostPortsOf(name, appId, recorded)));
    } catch (error) {
      failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failed.length > 0) throw new Error(`Host ports left in place (${removed.length} removed): ${failed.join('; ')}`);
  return removed;
}

async function removeHostPortsOf(instanceName: string, appId: string, recorded: Map<string, string>): Promise<string[]> {
  const path = `/1.0/instances/${encodeURIComponent(instanceName)}`;
  const current = await incusRequest<AppInstance & Record<string, unknown>>('GET', path);
  if (current.type === 'error' || current.metadata?.name !== instanceName) return [];
  const owner = current.metadata.config?.[APP_TAG] || recorded.get(instanceName);
  if (owner !== appId) return [];
  return removeDevices(instanceName, current.metadata, isOpenAppHostPort);
}

/**
 * Remove the devices `match` picks from an instance read just before: a full PUT (Incus merges a PATCH's devices into
 * the instance's, so a device left out stays), wait for it, and read back that they are gone and every other device
 * is as it was. Proxy devices are hot-unplugged: the instance keeps running. Returns `<instance>/<device>` per device.
 */
async function removeDevices(
  instanceName: string,
  current: AppInstance & Record<string, unknown>,
  match: (name: string, device: Record<string, string> | undefined) => boolean,
): Promise<string[]> {
  const path = `/1.0/instances/${encodeURIComponent(instanceName)}`;
  const before = current.devices ?? {};
  const devices = { ...before };
  const bad = Object.keys(devices).filter((device) => match(device, devices[device]));
  if (bad.length === 0) return [];
  for (const device of bad) delete devices[device];
  const put = await incusRequest('PUT', path, { ...current, devices });
  if (put.type === 'error') throw new Error(`Host port of ${instanceName} could not be removed: ${put.error}`);
  if (put.type === 'async' && put.operation) {
    const waited = await incusRequest<{ status?: string; err?: string }>(
      'GET', `${put.operation}/wait?timeout=60`, undefined, { timeout: 70_000 });
    if (waited.type === 'error' || waited.metadata?.status === 'Failure') {
      throw new Error(`Host port of ${instanceName} could not be removed: ${waited.metadata?.err || waited.error || 'operation failed'}`);
    }
  }
  const readBack = await incusRequest<AppInstance>('GET', path);
  if (readBack.type === 'error') throw new Error(`Host port of ${instanceName} could not be read back: ${readBack.error}`);
  const after = readBack.metadata?.devices ?? {};
  const left = bad.filter((device) => after[device]);
  if (left.length > 0) throw new Error(`Host port of ${instanceName} is still there: ${left.join(', ')}`);
  const changed = Object.keys(devices).filter((device) => JSON.stringify(after[device]) !== JSON.stringify(devices[device]));
  if (changed.length > 0) throw new Error(`${instanceName}'s other devices changed during the host port removal: ${changed.join(', ')}`);
  for (const device of bad) {
    console.log(`[security-posture] removed ${instanceName}'s host port ${device} (${before[device]?.listen})`);
  }
  return bad.map((device) => `${instanceName}/${device}`);
}

/**
 * Remove a leftover `lan-web` (see `isLeftoverLanPort`) from the platform's own `youeye-*` containers, once at each
 * Control Panel start. The old toggle offered `youeye-control` and the infrastructure containers (Pi-hole, Caddy,
 * PostgreSQL): it put them on `<box>:<port>` over plain HTTP, outside Caddy. Every other device (`port3000`, Caddy's
 * own listeners, the doorways) stays as it is, and the read-back checks that. A failure on one container is reported
 * after the others are done. Returns the devices removed, as `<instance>/lan-web`.
 */
export async function removePlatformLanPorts(): Promise<string[]> {
  const listed = await incusRequest<AppInstance[]>('GET', '/1.0/instances?recursion=1');
  if (listed.type === 'error' || !Array.isArray(listed.metadata)) {
    throw new Error(`Incus instances could not be listed: ${listed.error || 'no list'}`);
  }
  const candidates = listed.metadata.filter((instance) => instance.name?.startsWith('youeye-')
    && Object.entries(instance.devices ?? {}).some(([name, device]) => isLeftoverLanPort(name, device)));
  const removed: string[] = [];
  const failed: string[] = [];
  for (const instance of candidates) {
    const name = instance.name!;
    try {
      const current = await incusRequest<AppInstance & Record<string, unknown>>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
      if (current.type === 'error' || current.metadata?.name !== name) continue; // gone since the list
      removed.push(...await removeDevices(name, current.metadata, isLeftoverLanPort));
    } catch (error) {
      failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failed.length > 0) throw new Error(`LAN ports left in place (${removed.length} removed): ${failed.join('; ')}`);
  return removed;
}
