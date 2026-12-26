/**
 * System-container deployment of Market native apps via the Incus REST API: a Debian container from the box's base
 * image that runs the app's Node.js package. Apps get no Incus or Spine socket proxies and no security.nesting.
 * YouEye's own parts (the dashboard, YouEye AI) run in OCI containers from their images and are not made here.
 */

import { incusRequest, execShell, incusUploadLocalFile } from '../incus/server';
import { NO_NETWORKD_EXIT, nativeConnectionNetworkScript } from '../incus/connection-nic';
import type { LXDContainerSpec } from './types';
import { appExecStart, verifyBundledNode } from './node-unit';
import { containerExists, waitOutEarlierOperations } from './oci-deployer';
import { imageOrCreate, inDeployPhase, markDeployPhase } from './deploy-error';
import { waitForIncusOperation } from '../incus/operations';
import { autostartPriorityConfig, platformAutostartPriority } from '../apps/autostart-order';
import {
  verifyStagedMarketNativeArtifact,
  type StagedMarketNativeArtifact,
} from '@/lib/market/native-artifact';
import { assertInstanceName, APP_TAG, INSTALLATION_TAG, ownershipConfig, type InstanceOwner } from '@/lib/market/instance-ownership';

/** Native app runtimes: the app always lives in /opt/app and runs the Node.js its own package carries. */
export const NATIVE_APP_DIR = '/opt/app';

/**
 * The deployer boundary of a Market native app. Everything here reaches a shell command or a
 * systemd unit, so it is checked again even though the manifest schema already allows no app
 * directory at all.
 */
export function assertMarketNativeSpec(spec: LXDContainerSpec): void {
  assertInstanceName(spec.containerName);
  if (spec.appDir !== NATIVE_APP_DIR) throw new Error('Native app directory must be /opt/app');
  // A copy of the runtime in /usr/bin (what the dashboard's system container once had) is never a native app's.
  if ((spec as { bundledNode?: unknown }).bundledNode) throw new Error('Native apps run their package\'s own Node.js where it is, not a copy');
  if (spec.runtime !== undefined && spec.runtime !== 'node') throw new Error('Native apps run on Node.js');
  if (spec.entryFile !== undefined) throw new Error('Native apps start server.js');
  if (spec.postInstallCommands?.length) throw new Error('Native apps cannot run post-install commands');
  if (!Number.isInteger(spec.port) || spec.port < 1 || spec.port > 65535) throw new Error('Native app port is invalid');
  if (/[\u0000-\u001f\u007f]/.test(spec.displayName) || spec.displayName.length > 200) {
    throw new Error('Native app display name is invalid');
  }
}

/** The exact release artifact a container runs. */
export type LXDRelease = {
  tag: string;
  version: string;
  url: string;
  artifactSHA256: string;
};

function storageDevices(spec: LXDContainerSpec): Record<string, Record<string, string>> {
  return Object.fromEntries((spec.volumes ?? []).map((volume, index) => [
    `volume${index}`,
    volume.kind === 'custom'
      ? {
          type: 'disk',
          pool: volume.pool,
          source: volume.source,
          path: volume.container,
          ...(volume.readOnly ? { readonly: 'true' } : {}),
        }
      : {
          type: 'disk',
          source: volume.host,
          path: volume.container,
          shift: 'true',
          ...(volume.readOnly ? { readonly: 'true' } : {}),
        },
  ]));
}

/**
 * Market-only native app deployment. The Market engine must have downloaded,
 * inspected, classified, and digest-bound these exact bytes before it creates
 * any app-owned resources.
 */
export async function deployMarketLXDContainer(
  spec: LXDContainerSpec,
  artifact: StagedMarketNativeArtifact,
  nicDevices: Record<string, Record<string, string>> | undefined,
  owner: InstanceOwner,
): Promise<LXDRelease | null> {
  assertMarketNativeSpec(spec);
  const tags = ownershipConfig(owner);
  // A create of the same name still running (an install cut by a Control Panel restart) is waited out first.
  await inDeployPhase('create', () => waitOutEarlierOperations(spec.containerName));
  // Never adopt or replace a same-name instance: it may belong to something else.
  if (await containerExists(spec.containerName)) {
    throw markDeployPhase('create', new Error(`An Incus instance named ${spec.containerName} already exists; refusing to reuse it`));
  }
  // Its parts mark themselves; whatever else fails here is the create's (deploy-error.ts), or its image's unpacking.
  return inDeployPhase(imageOrCreate(Boolean(spec.imageServer)), () => deployLXDContainerInternal(spec, nicDevices, artifact, tags));
}

async function deployLXDContainerInternal(
  spec: LXDContainerSpec,
  nicDevices: Record<string, Record<string, string>> | undefined,
  marketArtifact: StagedMarketNativeArtifact,
  ownerTags: Record<string, string>,
): Promise<LXDRelease | null> {
  if (await containerExists(spec.containerName)) return null;

  const release = {
    tag: marketArtifact.tag,
    version: marketArtifact.version,
    url: '',
    artifactSHA256: marketArtifact.artifactSHA256,
  };

  // The watchdog can observe the instance as soon as creation completes: installation ownership is kept through
  // boot.autostart=false until the runtime has been installed successfully.
  const createPayload: Record<string, unknown> = {
    name: spec.containerName,
    source: imageSource(spec),
    config: {
      'boot.autostart': 'false',
      // The start order at boot (apps/autostart-order.ts); autostart itself is turned on once the app is installed.
      ...autostartPriorityConfig(spec.autostartPriority ?? platformAutostartPriority(spec.containerName)),
      'security.privileged': 'false',
      ...ownerTags,
    },
  };

  // If per-app bridge NIC provided, attach to container at creation time
  createPayload.devices = { ...storageDevices(spec), ...(nicDevices ?? {}) };

  const result = await incusRequest<Record<string, unknown>>(
    'POST',
    '/1.0/instances',
    createPayload,
    { timeout: 300_000 } // 5 min for image download
  );

  if (result.type === 'error' || result.error) {
    throw new Error(`Failed to create LXD container: ${result.error}`);
  }

  await waitForIncusOperation(result, 300, 'Operation');

  // Start the container
  await inDeployPhase('start', async () => {
    const startResult = await incusRequest<Record<string, unknown>>(
      'PUT',
      `/1.0/instances/${spec.containerName}/state`,
      { action: 'start' }
    );
    if (startResult.type === 'error' || startResult.error) {
      throw new Error(`Failed to start ${spec.containerName}: ${startResult.error}`);
    }
    await waitForIncusOperation(startResult, 60, 'Operation');

    // Wait for container to be running and network ready
    await waitForContainerReady(spec.containerName);
  });

  // Disable IPv6 on ALL interfaces immediately after container start (BUG-LISA-001).
  // Node.js v22 undici/fetch uses happy-eyeballs and races IPv4 + IPv6. Incus containers
  // have a link-local IPv6 address but no global IPv6 route, so IPv6 connections time out.
  // The 'all' sysctl does NOT override an existing per-interface setting — eth0 and lo
  // must be set explicitly. Persisted to /etc/sysctl.d/99-disable-ipv6.conf for reboots.
  try {
    await execShell(
      spec.containerName,
      [
        'sysctl -w net.ipv6.conf.all.disable_ipv6=1',
        'sysctl -w net.ipv6.conf.default.disable_ipv6=1',
        'sysctl -w net.ipv6.conf.eth0.disable_ipv6=1',
        'sysctl -w net.ipv6.conf.lo.disable_ipv6=1',
        'mkdir -p /etc/sysctl.d',
        'echo net.ipv6.conf.all.disable_ipv6=1 > /etc/sysctl.d/99-disable-ipv6.conf',
        'echo net.ipv6.conf.default.disable_ipv6=1 >> /etc/sysctl.d/99-disable-ipv6.conf',
        'echo net.ipv6.conf.eth0.disable_ipv6=1 >> /etc/sysctl.d/99-disable-ipv6.conf',
        'echo net.ipv6.conf.lo.disable_ipv6=1 >> /etc/sysctl.d/99-disable-ipv6.conf',
      ].join(' && '),
      { timeout: 10_000 }
    );
  } catch {
    // Non-fatal: sysctl may be restricted in some container setups.
  }

  // Connection NICs (`eth-…`) take their address from networkd at every start, as eth0 does: the image configures
  // only eth0. Best effort: the connection refresh pass writes the file too, once the app has a connection.
  // `NO_NETWORKD_EXIT` here is done, not a fault: the container has only just started, so networkd may not be active
  // yet; the script wrote the file before that check, and networkd reads it when it starts.
  try {
    const written = await execShell(spec.containerName, nativeConnectionNetworkScript(), { timeout: 15_000 });
    if (written.exitCode !== 0 && written.exitCode !== NO_NETWORKD_EXIT) console.warn(`[lxd-deployer] ${spec.containerName}: connection network file not set up (exit ${written.exitCode})`);
  } catch (error) {
    console.warn(`[lxd-deployer] ${spec.containerName}: connection network file not set up:`, error instanceof Error ? error.message : error);
  }

  // No host port: an app is reached through Caddy and the YouEye gate on its own
  // network, never on a port of every address of the box.

  // Install Node.js and deploy the application
  const artifactSHA256 = await inDeployPhase('configure', async () => {
    const digest = await installNodeAndApp(spec, release, marketArtifact);
    const enabled = await incusRequest('PATCH', `/1.0/instances/${spec.containerName}`, {
      config: { 'boot.autostart': 'true' },
    });
    if (enabled.type === 'error' || enabled.error) {
      throw new Error(`Failed to enable ${spec.containerName}: ${enabled.error}`);
    }
    await waitForIncusOperation(enabled, 60, 'Operation');
    return digest;
  });
  return { ...release, artifactSHA256 };
}

/**
 * Adopt an exact instance imported from a YouEye recovery point or copied back from retained
 * data. The instance must already carry this installation's ownership tag.
 */
export async function adoptRestoredLXDContainer(
  spec: LXDContainerSpec,
  nicDevices: Record<string, Record<string, string>> | undefined,
  owner: InstanceOwner,
  /** Restored for the app's present owner: the archive carries a former one (validateResourceRestore decided it). */
  dataOwnerId?: string,
): Promise<void> {
  assertMarketNativeSpec(spec);
  const tags: Record<string, string> = { ...ownershipConfig(owner), ...(dataOwnerId ? { 'user.youeye.data_owner_id': dataOwnerId } : {}) };
  const current = await incusRequest<{
    architecture?: string;
    config?: Record<string, string>;
    profiles?: string[];
    description?: string;
    status?: string;
    devices?: Record<string, Record<string, string>>;
    expanded_devices?: Record<string, Record<string, string>>;
  }>('GET', `/1.0/instances/${encodeURIComponent(spec.containerName)}`);
  if (current.type === 'error') throw new Error('Imported application runtime is unavailable');
  const currentConfig = current.metadata.config ?? {};
  if (currentConfig[INSTALLATION_TAG] !== tags[INSTALLATION_TAG]
    || (currentConfig[APP_TAG] !== undefined && currentConfig[APP_TAG] !== tags[APP_TAG])) {
    throw new Error('Imported application runtime is not tagged with this installation');
  }
  if (current.metadata.status !== 'Stopped') throw new Error('Imported application runtime must be stopped before adoption');
  // Retained roots have no inherited profile or network. Keep their verified
  // root explicitly when replacing devices with the target mounts and NICs.
  const roots = Object.values(current.metadata.expanded_devices ?? current.metadata.devices ?? {})
    .filter(device => device.type === 'disk' && device.path === '/');
  if (roots.length !== 1 || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(roots[0].pool ?? '')) {
    throw new Error('Imported application runtime root pool is unresolved');
  }

  const update = await incusRequest(
    'PUT',
    `/1.0/instances/${encodeURIComponent(spec.containerName)}`,
    {
      architecture: current.metadata.architecture,
      config: {
        ...currentConfig,
        ...tags,
        'boot.autostart': 'true',
        ...autostartPriorityConfig(spec.autostartPriority ?? platformAutostartPriority(spec.containerName)),
        'security.privileged': 'false',
      },
      devices: { ...storageDevices(spec), ...(nicDevices ?? {}), root: roots[0] },
      profiles: current.metadata.profiles ?? ['default'],
      ephemeral: false,
      description: current.metadata.description ?? '',
    },
  );
  if (update.type === 'error') throw new Error('Imported application runtime could not be reconciled');
  await waitForIncusOperation(update, 60, 'Operation');
  await inDeployPhase('start', async () => {
    const started = await incusRequest<Record<string, unknown>>(
      'PUT',
      `/1.0/instances/${encodeURIComponent(spec.containerName)}/state`,
      { action: 'start' },
    );
    if (started.type === 'error') throw new Error('Imported application runtime could not start');
    await waitForIncusOperation(started, 60, 'Operation');
    await waitForContainerReady(spec.containerName);
  });
}

/** Wait for container to be running and exec-ready. */
async function waitForContainerReady(containerName: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    try {
      const result = await execShell(containerName, 'echo ready', { timeout: 5000 });
      if (result.stdout.trim() === 'ready') return;
    } catch { /* not ready yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Container ${containerName} did not become ready in 30s`);
}

/** The create request's image: a remote alias on the spec's server, or a local alias (the System base image). */
export function imageSource(spec: LXDContainerSpec): Record<string, string> {
  return spec.imageServer
    ? { type: 'image', server: spec.imageServer, protocol: spec.imageProtocol ?? 'simplestreams', alias: spec.image }
    : { type: 'image', alias: spec.image };
}

/** curl and the CA bundle, installed with apt only when the image lacks them. */
export const PREREQUISITES_SHELL = 'command -v curl >/dev/null && test -s /etc/ssl/certs/ca-certificates.crt'
  + ' || { apt-get update && apt-get install -y curl ca-certificates; }';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Deploy the app from its staged, digest-bound package, on the Node.js runtime the package carries. */
async function installNodeAndApp(
  spec: LXDContainerSpec,
  release: LXDRelease,
  marketArtifact: StagedMarketNativeArtifact,
): Promise<string> {
  const cn = spec.containerName;
  const artifactSHA256 = release.artifactSHA256;
  const digestPath = `${spec.appDir}/.youeye-artifact-sha256`;

  // The box's Debian base carries curl and the CA bundle, so YouEye's own containers are made with no network. Only
  // a container made from an image without them (an older base) installs them.
  const prerequisites = await execShell(cn, PREREQUISITES_SHELL, { timeout: 120_000 });
  if (prerequisites.exitCode !== 0) {
    throw new Error(`${cn} has no curl or CA certificates and they could not be installed: ${(prerequisites.stderr || prerequisites.stdout).trim().split('\n').slice(-3).join(' ')}`);
  }

  // The container root account is not a login surface. Lock it instead of
  // generating a throwaway password that would have to cross a shell argv.
  await execShell(cn, 'passwd --lock root', { timeout: 10_000 });

  // A native app carries its exact Node.js runtime inside the digest-verified package, so deployment never runs a
  // runtime installer from the network. It is checked after the unpack.

  // The Market staged the exact package before creating the container; it is uploaded and its digest checked.
  await execShell(cn, `mkdir -p ${spec.appDir}`, { timeout: 10_000 });
  await verifyStagedMarketNativeArtifact(marketArtifact);
  await incusUploadLocalFile(cn, '/tmp/app.tar', marketArtifact.path, { timeout: 300_000, mode: '0600' });
  const artifactPreparation = `
    echo "Using preflighted Market artifact..."
    test "$(sha256sum /tmp/app.tar | awk '{print $1}')" = ${shellQuote(marketArtifact.artifactSHA256)}
    `;

  const downloadScript = `
    set -e

    ${artifactPreparation}
    sha256sum /tmp/app.tar | awk '{print \$1}' > ${shellQuote(digestPath)}
    tar -xf /tmp/app.tar -C ${spec.appDir} --no-same-owner
    rm /tmp/app.tar

    # Verify the download actually produced the app
    if [ ! -f "${spec.appDir}/${spec.entryFile ?? 'server.js'}" ]; then
      echo "ERROR: Download completed but ${spec.entryFile ?? 'server.js'} not found in ${spec.appDir}"
      ls -la ${spec.appDir}
      exit 1
    fi
    echo "App downloaded and verified successfully"
  `;
  const dlResult = await execShell(cn, downloadScript, { timeout: 300_000 });
  if (dlResult.exitCode !== 0) {
    throw new Error(
      `App download failed for ${cn} (exit ${dlResult.exitCode}): ${dlResult.stdout} ${dlResult.stderr}`
    );
  }

  // A native app's unit starts the runtime its package carries, where it is (appExecStart).
  await verifyBundledNode(cn, spec.appDir);

  if (spec.postInstallCommands?.length) {
    for (const cmd of spec.postInstallCommands) {
      await execShell(cn, `cd ${spec.appDir} && ${cmd}`, { timeout: 120_000 });
    }
  }

  // Create systemd service file using base64 (more reliable than heredoc over exec API). Next exits 143 on SIGTERM:
  // SuccessExitStatus=143 keeps every normal stop from being logged as a failure.
  const serviceName = spec.containerName;
  const serviceFile = `[Unit]
Description=${spec.displayName}
After=network.target

[Service]
Type=simple
WorkingDirectory=${spec.appDir}
ExecStart=${appExecStart(spec)}
EnvironmentFile=-/etc/${spec.containerName}.env
Environment=NODE_ENV=production
Environment=PORT=${spec.port}
Environment=HOSTNAME=0.0.0.0
Restart=always
RestartSec=5
SuccessExitStatus=143

[Install]
WantedBy=multi-user.target
`;
  const b64 = Buffer.from(serviceFile).toString('base64');
  await execShell(cn, `echo '${b64}' | base64 -d > /etc/systemd/system/${serviceName}.service`, {
    timeout: 10_000,
  });

  // Enable and start the service
  await execShell(cn, 'systemctl daemon-reload', { timeout: 10_000 });
  await execShell(cn, `systemctl enable --now ${serviceName}`, { timeout: 15_000 });

  return inDeployPhase('read-back', async () => {
    const digestResult = await execShell(cn, `cat ${shellQuote(digestPath)}`, { timeout: 10_000, wholeStdout: true });
    const verifiedDigest = digestResult.stdout.trim().toLowerCase();
    if (digestResult.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(verifiedDigest)) {
      throw new Error(`Verified artifact digest was not retained for ${cn}`);
    }
    if (artifactSHA256 && verifiedDigest !== artifactSHA256.toLowerCase()) {
      throw new Error(`Retained artifact digest does not match the exact channel for ${cn}`);
    }
    return verifiedDigest;
  });
}
