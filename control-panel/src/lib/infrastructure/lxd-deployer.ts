import { createHash } from 'crypto';
import { cachedReleaseBytes } from '../releases/cache';
import { canonicalReleaseRepository, releaseAssetURL, selectedCoreRole } from '../releases/core-release';
import { spineClient } from '../spine/client';
/**
 * LXD container deployment via Incus REST API.
 * Used for full-OS containers (Debian) that run Node.js apps. Apps get no
 * Incus or Spine socket proxies and no security.nesting.
 */

import { incusRequest, execShell, incusUploadFile, incusUploadLocalFile } from '../incus/server';
import { applyStaticIP, getSystemStaticIP } from '../incus/static-ips';
import { nativeConnectionNetworkScript } from '../incus/connection-nic';
import type { LXDContainerSpec } from './types';
import { appExecStart } from './node-unit';
import { containerExists, waitOutEarlierOperations } from './oci-deployer';
import { autostartPriorityConfig, platformAutostartPriority } from '../apps/autostart-order';
import { releaseArtifactVerificationShell, releaseDownloadShell, verifyReleaseArtifactBuffer } from '@/lib/releases/artifact';
import { verifyInstalledProductReceipt } from '@/lib/releases/product-release';
import {
  verifyStagedMarketNativeArtifact,
  type StagedMarketNativeArtifact,
} from '@/lib/market/native-artifact';
import { assertInstanceName, APP_TAG, INSTALLATION_TAG, ownershipConfig, type InstanceOwner } from '@/lib/market/instance-ownership';

/** Native app runtimes: the app always lives in /opt/app and Node comes from this list only. */
export const NATIVE_APP_DIR = '/opt/app';
export const NATIVE_NODE_VERSIONS = ['22.x', '24.x'] as const;

/**
 * The deployer boundary of a Market native app. Everything here reaches a shell command or a
 * systemd unit, so it is checked again even though the manifest schema already allows only
 * `node: 22 | 24` and no app directory at all.
 */
export function assertMarketNativeSpec(spec: LXDContainerSpec): void {
  assertInstanceName(spec.containerName);
  if (spec.appDir !== NATIVE_APP_DIR) throw new Error('Native app directory must be /opt/app');
  if (!(NATIVE_NODE_VERSIONS as readonly string[]).includes(spec.nodeVersion ?? '')) {
    throw new Error(`Native app Node.js version must be one of ${NATIVE_NODE_VERSIONS.join(', ')}`);
  }
  if (spec.bundledNode) throw new Error('Native apps install Node.js from their manifest line');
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
  sizeBytes?: number;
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
 * Deploy an LXD container from a spec.
 * Resolves the release, creates a Debian container, installs Node.js, and downloads the app.
 * Idempotent — skips if container already exists.
 */
export async function deployLXDContainer(
  spec: LXDContainerSpec,
  nicDevices?: Record<string, Record<string, string>>,
): Promise<LXDRelease | null> {
  return deployLXDContainerInternal(spec, nicDevices);
}

/**
 * Market-only native app deployment. The Market engine must have downloaded,
 * inspected, classified, and digest-bound these exact bytes before it creates
 * any app-owned resources. Platform callers deliberately cannot select this
 * policy through deployLXDContainer; Pointer and stock YouEye LXD releases
 * keep their own digest-bound selection there.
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
  await waitOutEarlierOperations(spec.containerName);
  // Never adopt or replace a same-name instance: it may belong to something else.
  if (await containerExists(spec.containerName)) {
    throw new Error(`An Incus instance named ${spec.containerName} already exists; refusing to reuse it`);
  }
  return deployLXDContainerInternal(spec, nicDevices, artifact, undefined, tags);
}

async function deployLXDContainerInternal(
  spec: LXDContainerSpec,
  nicDevices?: Record<string, Record<string, string>>,
  marketArtifact?: StagedMarketNativeArtifact,
  preparedRelease?: LXDRelease,
  ownerTags: Record<string, string> = {},
): Promise<LXDRelease | null> {
  if (await containerExists(spec.containerName)) return null;

  // Resolve the exact asset before mutating Incus. This avoids leaving a
  // half-created container merely because the desired release was beyond the
  // first API page or did not carry standalone.tar.
  const release = preparedRelease ?? (marketArtifact
    ? {
        tag: marketArtifact.tag,
        version: marketArtifact.version,
        url: '',
        artifactSHA256: marketArtifact.artifactSHA256,
      }
    : await resolveUIRelease());

  // The watchdog can observe the instance as soon as creation completes.
  // Pin system networking atomically and retain installation ownership through
  // boot.autostart=false until the runtime has been installed successfully.
  const staticIP = await getSystemStaticIP(spec.containerName);
  const systemNIC = staticIP ? { eth0: {
    type: 'nic', network: 'incusbr0', name: 'eth0', 'ipv4.address': staticIP,
  } } : {};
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
  createPayload.devices = { ...storageDevices(spec), ...(nicDevices ?? {}), ...systemNIC };

  const result = await incusRequest<Record<string, unknown>>(
    'POST',
    '/1.0/instances',
    createPayload,
    { timeout: 300_000 } // 5 min for image download
  );

  if (result.type === 'error' || result.error) {
    throw new Error(`Failed to create LXD container: ${result.error}`);
  }

  if (result.type === 'async' && result.operation) {
    await waitForLXDOperation(result.operation, 300);
  }

  // Reconcile the system DNS records and prove configuration settled before
  // starting. An unverified address must never be advertised as installed.
  await applyStaticIP(spec.containerName);

  // Start the container
  const startResult = await incusRequest<Record<string, unknown>>(
    'PUT',
    `/1.0/instances/${spec.containerName}/state`,
    { action: 'start' }
  );
  if (startResult.type === 'error' || startResult.error) {
    throw new Error(`Failed to start ${spec.containerName}: ${startResult.error}`);
  }
  if (startResult.type === 'async' && startResult.operation) {
    await waitForLXDOperation(startResult.operation, 60);
  }

  // Wait for container to be running and network ready
  await waitForContainerReady(spec.containerName);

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
  try {
    const written = await execShell(spec.containerName, nativeConnectionNetworkScript(), { timeout: 15_000 });
    if (written.exitCode !== 0) console.warn(`[lxd-deployer] ${spec.containerName}: connection network file not set up (exit ${written.exitCode})`);
  } catch (error) {
    console.warn(`[lxd-deployer] ${spec.containerName}: connection network file not set up:`, error instanceof Error ? error.message : error);
  }

  // No host port: an app is reached through Caddy and the YouEye gate on its own
  // network, never on a port of every address of the box.

  // Install Node.js and deploy the application
  const artifactSHA256 = await installNodeAndApp(spec, release, marketArtifact);
  const enabled = await incusRequest('PATCH', `/1.0/instances/${spec.containerName}`, {
    config: { 'boot.autostart': 'true' },
  });
  if (enabled.type === 'error' || enabled.error) {
    throw new Error(`Failed to enable ${spec.containerName}: ${enabled.error}`);
  }
  if (enabled.type === 'async' && enabled.operation) await waitForLXDOperation(enabled.operation, 60);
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
): Promise<void> {
  assertMarketNativeSpec(spec);
  const tags = ownershipConfig(owner);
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
  if (update.type === 'async' && update.operation) await waitForLXDOperation(update.operation, 60);
  await applyStaticIP(spec.containerName);
  const started = await incusRequest<Record<string, unknown>>(
    'PUT',
    `/1.0/instances/${encodeURIComponent(spec.containerName)}/state`,
    { action: 'start' },
  );
  if (started.type === 'error') throw new Error('Imported application runtime could not start');
  if (started.type === 'async' && started.operation) await waitForLXDOperation(started.operation, 60);
  await waitForContainerReady(spec.containerName);
}

/**
 * Replace a partial or unhealthy full-OS container, then deploy it from the
 * currently resolved release. LXD application containers do not carry their
 * persistent data inside the deployment directory.
 */
export async function redeployLXDContainer(
  spec: LXDContainerSpec,
  nicDevices?: Record<string, Record<string, string>>,
): Promise<LXDRelease | null> {
  await removeLXDContainer(spec);
  return deployLXDContainer(spec, nicDevices);
}

/** Managed Pointer consumes only its digest-bound product archive. Validate
 * before deleting any partial prior runtime. */
export async function deployPointerLXDContainer(
  spec: LXDContainerSpec,
  artifact: StagedMarketNativeArtifact,
  replaceExisting: boolean,
): Promise<LXDRelease | null> {
  if (spec.name !== 'pointer' || spec.containerName !== 'youeye-pointer' || spec.runtime !== 'bun') throw new Error('Invalid managed Pointer installation');
  if (artifact.verification.status !== 'product-release' || artifact.containerName !== spec.containerName) throw new Error('Pointer requires a verified Product archive');
  if (!artifact.productRelease) throw new Error('Pointer artifact has no product release receipt');
  const selected = verifyInstalledProductReceipt(artifact.productRelease, {product:'pointer'});
  if (selected.release.tag !== artifact.tag || selected.release.version !== artifact.version || selected.build.kind !== 'native'
    || selected.build.assets.find(a => a.name === 'standalone.tar')?.sha256 !== artifact.artifactSHA256) {
    throw new Error('Pointer archive differs from its product release selection');
  }
  await verifyStagedMarketNativeArtifact(artifact);
  if (replaceExisting) await removeLXDContainer(spec);
  return deployLXDContainerInternal(spec, undefined, artifact);
}

async function removeLXDContainer(spec: LXDContainerSpec): Promise<void> {
  if (await containerExists(spec.containerName)) {
    // Forced: the instance is deleted right after.
    const stopped = await incusRequest<Record<string, unknown>>(
      'PUT',
      `/1.0/instances/${encodeURIComponent(spec.containerName)}/state`, {
        action: 'stop', force: true, timeout: 30,
      },
    );
    if (stopped.error) throw new Error(`Failed to stop ${spec.containerName}: ${stopped.error}`);
    if (stopped.type === 'async' && stopped.operation) {
      await waitForLXDOperation(stopped.operation, 60);
    }

    const deleted = await incusRequest<Record<string, unknown>>(
      'DELETE',
      `/1.0/instances/${encodeURIComponent(spec.containerName)}`,
    );
    if (deleted.error) throw new Error(`Failed to delete ${spec.containerName}: ${deleted.error}`);
    if (deleted.type === 'async' && deleted.operation) {
      await waitForLXDOperation(deleted.operation, 60);
    }
    if (await containerExists(spec.containerName)) {
      throw new Error(`Failed to delete ${spec.containerName}: instance still exists after delete operation`);
    }
  }

}

/** Wait for an async Incus operation. */
async function waitForLXDOperation(operationPath: string, timeoutSeconds = 300): Promise<void> {
  const waitPath = `${operationPath}/wait?timeout=${timeoutSeconds}`;
  const resp = await incusRequest<Record<string, unknown>>('GET', waitPath, undefined, {
    timeout: (timeoutSeconds + 30) * 1000,
  });

  const meta = resp.metadata as Record<string, unknown> | undefined;
  if (resp.type === 'error' || !meta || meta.status !== 'Success') {
    throw new Error(`Operation failed: ${resp.error || (meta?.err as string) || 'terminal success not observed'}`);
  }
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

/**
 * The UI artifact of the accepted System release, downloaded from the box's
 * repository: `<repository>/releases/download/<tag>/<name>`.
 */
export async function resolveUIRelease(): Promise<LXDRelease> {
  const selected = selectedCoreRole('ui');
  const repository = canonicalReleaseRepository((await spineClient.getReleaseChannel()).repository);
  const artifact = selected.member.artifact;
  return {
    tag: selected.release.tag,
    // What the box shows: the accepted release's version. The artifact is bound by SHA-256 and size.
    version: selected.release.version,
    url: releaseAssetURL(repository, selected.release.tag, artifact),
    artifactSHA256: artifact.sha256,
    sizeBytes: artifact.size_bytes,
  };
}

/** The create request's image: a remote alias on the spec's server, or a local alias (the System base image). */
export function imageSource(spec: LXDContainerSpec): Record<string, string> {
  return spec.imageServer
    ? { type: 'image', server: spec.imageServer, protocol: spec.imageProtocol ?? 'simplestreams', alias: spec.image }
    : { type: 'image', alias: spec.image };
}

/** binarySHA256 of a bundle's .youeye-runtime/manifest.json (youeye.node-runtime.v1); throws when it has none. */
export function bundledNodeSHA256(manifestText: string): string {
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    throw new Error('The bundled Node runtime manifest is not JSON');
  }
  const { schema, binarySHA256 } = (manifest ?? {}) as { schema?: unknown; binarySHA256?: unknown };
  if (schema !== 'youeye.node-runtime.v1') throw new Error('The bundled Node runtime manifest is not youeye.node-runtime.v1');
  if (typeof binarySHA256 !== 'string' || !/^[0-9a-f]{64}$/.test(binarySHA256)) {
    throw new Error('The bundled Node runtime manifest has no valid binarySHA256');
  }
  return binarySHA256;
}

/** Copies <appDir>/.youeye-runtime/node to /usr/bin/node when the copy's sha256 is the given one; refuses otherwise. */
export function bundledNodeShell(appDir: string, sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Bundled Node sha256 must be 64 hex characters');
  return `
    set -e
    rm -f /usr/bin/.node.youeye-new
    install -m 0755 ${shellQuote(`${appDir}/.youeye-runtime/node`)} /usr/bin/.node.youeye-new
    got=$(sha256sum /usr/bin/.node.youeye-new | cut -d' ' -f1)
    if [ "$got" != ${shellQuote(sha256)} ]; then
      rm -f /usr/bin/.node.youeye-new
      echo "ERROR: the bundled Node runtime has sha256 $got, its manifest says ${sha256}"
      exit 1
    fi
    mv -f /usr/bin/.node.youeye-new /usr/bin/node
    /usr/bin/node --version
  `;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Install Node.js (NodeSource, or the bundle's own runtime) and deploy the app from the configured release source. */
async function installNodeAndApp(
  spec: LXDContainerSpec,
  release: LXDRelease,
  marketArtifact?: StagedMarketNativeArtifact,
): Promise<string> {
  const cn = spec.containerName;
  const releaseURL = release.url;
  const artifactSHA256 = release.artifactSHA256;
  const selectedCore = spec.name === 'ui' ? selectedCoreRole('ui') : null;
  if (selectedCore && (selectedCore.member.artifact.sha256 !== artifactSHA256 || release.sizeBytes !== selectedCore.member.artifact.size_bytes)) {
    throw new Error('UI artifact differs from the accepted System release');
  }
  const expected = { sha256: artifactSHA256, size_bytes: release.sizeBytes };
  const digestPath = selectedCore ? '/etc/youeye/core-artifact-sha256' : `${spec.appDir}/.youeye-artifact-sha256`;
  const cachedRelease = marketArtifact ? null : await cachedReleaseBytes(releaseURL);
  if (cachedRelease) verifyReleaseArtifactBuffer(cachedRelease, expected);
  const releaseVerification = !marketArtifact && !cachedRelease
    ? releaseArtifactVerificationShell('/tmp/app.tar', expected)
    : '';

  if (selectedCore) {
    const directory = await execShell(cn, 'mkdir -p /etc/youeye && chmod 0700 /etc/youeye', { timeout: 10_000 });
    if (directory.exitCode !== 0) throw new Error('Cannot prepare protected core component identity');
  }

  // Install prerequisites
  await execShell(cn, 'apt-get update && apt-get install -y curl ca-certificates pamtester', {
    timeout: 120_000,
  });

  // The container root account is not a login surface. Lock it instead of
  // generating a throwaway password that would have to cross a shell argv.
  await execShell(cn, 'passwd --lock root', { timeout: 10_000 });

  // Native Node apps use the NodeSource line their manifest names. The UI
  // (bundledNode) and Bun applications carry their exact runtime inside the
  // digest-verified release artifact, so deployment never executes an unpinned
  // runtime installer from the network.
  if (spec.runtime !== 'bun' && !spec.bundledNode) {
    if (!spec.nodeVersion) throw new Error(`${cn} names no Node.js line`);
    await execShell(cn, `curl -fsSL https://deb.nodesource.com/setup_${spec.nodeVersion} | bash -`, {
      timeout: 60_000,
    });
    await execShell(cn, 'apt-get install -y nodejs', { timeout: 60_000 });
  }

  // The Control Panel selected the exact release asset before creating the
  // container. The container only downloads that asset and checks its digest.
  await execShell(cn, `mkdir -p ${spec.appDir}`, { timeout: 10_000 });

  if (marketArtifact) {
    await verifyStagedMarketNativeArtifact(marketArtifact);
    await incusUploadLocalFile(cn, '/tmp/app.tar', marketArtifact.path, { timeout: 300_000, mode: '0600' });
  }

  if (cachedRelease) {
    await incusUploadFile(cn, '/tmp/app.tar', cachedRelease, { timeout: 300_000, mode: '0600' });
  }
  const artifactPreparation = cachedRelease
    ? `test "$(sha256sum /tmp/app.tar | awk '{print $1}')" = ${shellQuote(createHash('sha256').update(cachedRelease).digest('hex'))}`
    : marketArtifact
    ? `
    echo "Using preflighted Market artifact..."
    test "$(sha256sum /tmp/app.tar | awk '{print $1}')" = ${shellQuote(marketArtifact.artifactSHA256)}
    `
    : `
    echo "Downloading selected standalone release..."
    download_selected_release() {
      ${releaseDownloadShell(releaseURL, '/tmp/app.tar')}
    }
    retry 3 5 download_selected_release
    ${releaseVerification}
    `;

  const downloadScript = `
    set -e

    # Retry helper: retry <max_attempts> <delay_seconds> <command...>
    retry() {
      local max=\$1 delay=\$2; shift 2
      local attempt=1
      while true; do
        if "$@"; then return 0; fi
        if [ \$attempt -ge \$max ]; then return 1; fi
        echo "Attempt \$attempt failed, retrying in \${delay}s..."
        sleep \$delay
        attempt=\$((attempt + 1))
        delay=\$((delay * 2))
      done
    }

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
    ${spec.runtime === 'bun' ? `test -x "${spec.appDir}/bun" || { echo "ERROR: bundled Bun runtime is missing or not executable"; exit 1; }` : ''}
    echo "App downloaded and verified successfully"
  `;
  const dlResult = await execShell(cn, downloadScript, { timeout: 300_000 });
  if (dlResult.exitCode !== 0) {
    throw new Error(
      `App download failed for ${cn} (exit ${dlResult.exitCode}): ${dlResult.stdout} ${dlResult.stderr}`
    );
  }

  if (spec.bundledNode) {
    const manifest = await execShell(cn, `cat ${shellQuote(`${spec.appDir}/.youeye-runtime/manifest.json`)}`, { timeout: 10_000 });
    if (manifest.exitCode !== 0) throw new Error(`${cn} has no bundled Node runtime manifest: ${manifest.stderr}`.trim());
    const node = await execShell(cn, bundledNodeShell(spec.appDir, bundledNodeSHA256(manifest.stdout)), { timeout: 60_000 });
    if (node.exitCode !== 0) {
      throw new Error(`Bundled Node runtime refused for ${cn}: ${node.stdout} ${node.stderr}`.trim());
    }
  }

  if (spec.postInstallCommands?.length) {
    for (const cmd of spec.postInstallCommands) {
      await execShell(cn, `cd ${spec.appDir} && ${cmd}`, { timeout: 120_000 });
    }
  }

  // Pointer's release receipt goes into its runtime; a native Market app has none (its manifest pins its package).
  if (marketArtifact?.productRelease) {
    const { publishProductProjection } = await import('../releases/product-projection');
    marketArtifact.runtimeUUID = await publishProductProjection(cn,marketArtifact.productRelease);
  }

  if (selectedCore) {
    const marker = Buffer.from(JSON.stringify({ schema: 'youeye.core-component.v1', role: 'ui',
      requestId: `install-${selectedCore.manifestSHA256}`, manifestSHA256: selectedCore.manifestSHA256,
      artifactSHA256: selectedCore.member.artifact.sha256 }));
    await incusUploadFile(cn, '/etc/youeye/.core-component.install.json', marker, { mode: '0600' });
    const staged = await execShell(cn, 'set -e; target=/etc/youeye/core-component.json; staged=/etc/youeye/.core-component.install.json; if test -e "$target" || test -L "$target"; then test -f "$target" && test ! -L "$target" && cmp -s "$target" "$staged"; fi; mv "$staged" "$target"; sync -f /etc/youeye', { timeout: 10_000 });
    if (staged.exitCode !== 0) throw new Error('Fresh core component identity differs from retained state');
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
  if (!spec.deferStart) {
    await execShell(cn, `systemctl enable --now ${serviceName}`, { timeout: 15_000 });
  }

  const digestResult = await execShell(cn, `cat ${shellQuote(digestPath)}`, { timeout: 10_000 });
  const verifiedDigest = digestResult.stdout.trim().toLowerCase();
  if (digestResult.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(verifiedDigest)) {
    throw new Error(`Verified artifact digest was not retained for ${cn}`);
  }
  if (artifactSHA256 && verifiedDigest !== artifactSHA256.toLowerCase()) {
    throw new Error(`Retained artifact digest does not match the exact channel for ${cn}`);
  }
  return verifiedDigest;
}
