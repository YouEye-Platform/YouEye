/**
 * Main infrastructure deployment orchestrator.
 * Called from the SSE API endpoint. Deploys all infrastructure apps in order,
 * emitting progress events for each step.
 */

import { mkdir, lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeploymentEvent } from './types';
import { CONTAINER_DOMAIN } from '@/lib/market/constants';
import {
  caddyManifest,
  piholeManifest,
  pointerContainerSpec,
  postgresManifest,
  uiContainerSpec,
} from './manifests';
import { getOrCreateSecret, generatePassword, readSecret } from './secrets';
import { reapplySavedUIConfiguration, reapplySavedUIBridgeToken, reconcileUIBridgeFile } from './ui-configuration';
import { spineClient } from '../spine/client';
import { deployOCIContainer, containerExists, startOCIContainer } from './oci-deployer';
import { turnOffPiholeUpdateCheck } from './pihole-update-check';
import { getSystemStaticIP } from '../incus/static-ips';
import { deployLXDContainer, redeployLXDContainer, deployPointerLXDContainer } from './lxd-deployer';
import { activateBuiltPointerRelease, buildPointerRelease, installPointerRelease, promoteBuiltPointerRelease } from '../pointer/initial-install';
import { builtPointerRelease, pointerRelease, readPointerReleaseState, savePointerReleaseState } from '../pointer/release-metadata';
import { resolveNativeProduct, stageVerifiedProductArtifact } from '../market/native-artifact';
import { productRuntimeIdentity, publishProductProjection, verifyProductProjection } from '../releases/product-projection';
import { installedYouEyeVersion } from '../releases/product-release';
import {
  repairThenVerify,
  waitForPostgres,
  reconcilePostgresCredential,
  waitForCaddy,
  waitForPiHole,
  waitForYouEyeUI,
} from './health-checks';
import {
  caddyAdminAddress,
  ensureAdminListenerPinned,
  ensureHeaderStrippingRoute,
  ensurePingRoute,
  ensurePointerInferenceRoutes,
  ensureSetupHttpServer,
  setDefaultRoute,
} from '../caddy/client';
import { controlPanelCaddyfile } from '../caddy/caddyfile';
import { ensureClientAddresses } from '../caddy/client-address';

function warnClientAddresses(error: unknown): void {
  console.warn('[Caddy] client address check failed:', error instanceof Error ? error.message : String(error));
}
import { execShell, incusUploadFile, incusDownloadFile } from '../incus/server';
import { applyResourcePolicy } from './resource-policy';
import { recordSystemContainerImage } from './system-images';
import { postgresPinForData } from './postgres-major';
import { repairControlPanelProxy, repairUIEgressAcl } from './security-posture';
import { sanitizeDeploymentDetail } from './deployment-safety';
import { getCoreProvenance, recordCoreProvenance } from '@/lib/updates/provenance';
import {
  configurePointerService,
  deferPointerServiceUntilSetup,
  waitForPointer,
} from '../pointer/lifecycle';
import { settingsService } from '../settings';
import { preparePointerStorage } from '../pointer/storage';
import { coreSchemaComponent } from '@/lib/updates/core-schema';
import { selectedCoreRole } from '@/lib/releases/core-release';
import { configureFreshUIDatabase, freshUIIdentity, requiresFreshUIDatabase, type FreshUIIdentity } from './fresh-ui-database';

const TOTAL_STEPS = 5;
const PIHOLE_CONTAINER = 'youeye-pihole';

/**
 * Deployment-in-progress flag. Background update checkers (update-cache,
 * version-checker) skip their work while this is true to avoid exhausting
 * GitHub's unauthenticated API rate limit (60 req/hr) before the UI
 * download step can run.
 */
let _deploying = false;
export function isDeploymentInProgress(): boolean { return _deploying; }

/**
 * Set Pi-Hole password via CLI exec after container is healthy.
 * This avoids the FTL v6 env var lock that blocks `pihole setpassword`
 * when FTLCONF_webserver_api_password is set as a container env var.
 */
async function setPiholePasswordViaExec(password: string): Promise<void> {
  const result = await execShell(PIHOLE_CONTAINER, 'pihole setpassword "$YOUEYE_PIHOLE_PASSWORD"', {
    environment: { YOUEYE_PIHOLE_PASSWORD: password },
  });
  if (result.exitCode !== 0) {
    throw new Error(`pihole setpassword failed (exit ${result.exitCode}): ${result.stderr}`);
  }
}

type EventCallback = (event: DeploymentEvent) => void;

function emit(cb: EventCallback, step: number, status: DeploymentEvent['status'], message: string, detail?: string) {
  cb({
    step,
    totalSteps: TOTAL_STEPS,
    status,
    message,
    detail: detail ? sanitizeDeploymentDetail(detail) : undefined,
  });
}

class ReportedDeploymentError extends Error {}

function failDeployment(
  cb: EventCallback,
  step: number,
  message: string,
  detail?: unknown,
): never {
  const safeDetail = detail === undefined ? undefined : sanitizeDeploymentDetail(detail);
  emit(cb, step, 'error', message, safeDetail);
  throw new ReportedDeploymentError(safeDetail || message);
}

async function deployUIContainerFromConfiguredSource(replaceExisting = false): Promise<void> {
  // CP's existing Data mount is the host source of the shifted UI data bind.
  await mkdir('/var/lib/youeye/ui-data', { recursive: true, mode: 0o700 });
  if (!(await lstat('/var/lib/youeye/ui-data')).isDirectory()) throw new Error('UI persistent data is not a plain directory');
  const spec = uiContainerSpec();
  const settings = await settingsService.getRaw();
  const component = await coreSchemaComponent('cp');
  const freshDatabase = requiresFreshUIDatabase(component, settings.setup_completed === true);
  let freshIdentity: FreshUIIdentity | undefined;
  if (freshDatabase) {
    // From the selection, as the deploy writes the UI marker (a promotion or a reused CP before setup keeps the CP
    // marker of the first document); the CP running must be the selection's.
    const selected = selectedCoreRole('ui');
    freshIdentity = freshUIIdentity(component!, { manifestSHA256: selected.manifestSHA256,
      cpArtifactSHA256: selectedCoreRole('cp').member.artifact.sha256, uiArtifactSHA256: selected.member.artifact.sha256 });
    spec.deferStart = true;
  }
  const deploy = replaceExisting ? redeployLXDContainer : deployLXDContainer;
  const resolved = await deploy(spec);
  if (resolved) {
    await recordCoreProvenance('ui', {
      version: resolved.version,
      tag: resolved.tag,
      artifactSHA256: resolved.artifactSHA256,
    });
  }
  // The UI reports the installed release's version (it cannot read State).
  const { publishUIRelease } = await import('@/lib/releases/installed-release');
  await publishUIRelease().catch((error) => console.warn('[deployer] The UI release version was not published:', error));
  // Replacing the root filesystem also removes its SSO environment/drop-in.
  // Spine retains the authoritative configuration outside that filesystem.
  await restoreUIBridgeAuthority(settings.setup_completed === true);
  const restored = await reapplySavedUIConfiguration(
    settings.setup_completed === true,
    configuration => spineClient.setUISSO(configuration),
  );
  if (freshIdentity && !restored) await bootstrapFreshUIEnvironment(freshIdentity);
}

async function bootstrapFreshUIEnvironment(identity: FreshUIIdentity): Promise<void> {
  const checked = async (container: string, command: string) => {
    const result = await execShell(container, command, { timeout: 30_000 });
    if (result.exitCode !== 0) throw new Error('Fresh UI database bootstrap operation failed');
    return result.stdout.trim();
  };
  await configureFreshUIDatabase(identity, {
    assertIdentity: async () => {
      await checked('youeye-ui', 'test -f /etc/youeye/core-component.json && test ! -L /etc/youeye/core-component.json && test "$(stat -c %a:%u /etc/youeye/core-component.json)" = 600:0');
      const marker = JSON.parse((await incusDownloadFile('youeye-ui', '/etc/youeye/core-component.json')).toString('utf8'));
      if (Object.entries(identity).some(([key, value]) => marker[key] !== value)) throw new Error('Fresh UI component changed before database binding');
    },
    credentials: () => spineClient.getPostgresCredentials(),
    databaseOwner: async () => {
      const owner = await checked('youeye-postgres', 'psql -X -v ON_ERROR_STOP=1 -U youeye -d postgres -Atc "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = \'youeye_ui\'"');
      return owner || undefined;
    },
    createDatabase: async () => { await checked('youeye-postgres', 'psql -X -v ON_ERROR_STOP=1 -U youeye -d postgres -c "CREATE DATABASE youeye_ui OWNER youeye"'); },
    readEnvironment: async () => {
      const result = await execShell('youeye-ui', 'p=/etc/youeye-ui.env; if test ! -e "$p" && test ! -L "$p"; then exit 44; fi; test -f "$p" && test ! -L "$p" && test "$(stat -c %a:%u "$p")" = 600:0 && test "$(stat -c %s "$p")" -le 16384', { timeout: 10_000 });
      if (result.exitCode === 44) return undefined;
      if (result.exitCode !== 0) throw new Error('Fresh UI environment is not protected');
      return (await incusDownloadFile('youeye-ui', '/etc/youeye-ui.env')).toString('utf8');
    },
    writeEnvironment: async value => {
      await incusUploadFile('youeye-ui', '/etc/.youeye-ui.bootstrap.env', Buffer.from(value), { mode: '0600' });
      await checked('youeye-ui', 'set -e; p=/etc/youeye-ui.env; staged=/etc/.youeye-ui.bootstrap.env; if test -e "$p" || test -L "$p"; then test -f "$p" && test ! -L "$p" && test "$(stat -c %a:%u "$p")" = 600:0 && cmp -s "$p" "$staged"; fi; mv "$staged" "$p"; sync -f /etc');
    },
    start: async () => {
      await checked('youeye-ui', 'systemctl enable youeye-ui && systemctl restart youeye-ui');
    },
  });
}

async function restoreUIBridgeAuthority(required: boolean): Promise<void> {
  await reapplySavedUIBridgeToken(required, async token => {
    const path = '/etc/youeye/ui-bridge-token';
    return reconcileUIBridgeFile(token, async () => {
      const mode = await execShell('youeye-ui', `test -f ${path} && stat -c %a ${path}`, { timeout: 10_000 });
      if (mode.exitCode === 1) return undefined;
      if (mode.exitCode !== 0) throw new Error('UI bridge authority inspection failed');
      return { mode: mode.stdout.trim(), token: (await incusDownloadFile('youeye-ui', path)).toString('utf8') };
    }, () => incusUploadFile('youeye-ui', path, Buffer.from(token), { mode: '0600' }), async () => {
      const result = await execShell('youeye-ui', 'systemctl try-restart youeye-ui', { timeout: 30_000 });
      if (result.exitCode !== 0) throw new Error('UI bridge authority activation failed');
    }, async () => {
      // The file REST API does not create missing parent directories.
      const result = await execShell('youeye-ui', 'install -d -m 0755 /etc/youeye', { timeout: 10_000 });
      if (result.exitCode !== 0) throw new Error('UI bridge authority directory preparation failed');
    });
  });
}

/** Pointer is the `pointer` product of the box's channel index. */
async function deployPointerContainerFromConfiguredSource(replaceExisting = false): Promise<void> {
  let stagingDirectory: string | undefined;
  await installPointerRelease({
    read: readPointerReleaseState,
    resolve: () => resolveNativeProduct('pointer'),
    youeye: installedYouEyeVersion,
    stage: async selected => {
      stagingDirectory = await mkdtemp(join(tmpdir(), 'youeye-pointer-install-'));
      return stageVerifiedProductArtifact(stagingDirectory, 'youeye-pointer', selected);
    },
    deploy: async artifact => {
      await preparePointerStorage();
      const installed = await deployPointerLXDContainer(pointerContainerSpec(), artifact, replaceExisting);
      if (!installed) throw new Error('Pointer runtime appeared during installation');
    },
    configure: () => configurePointerService(),
    healthy: () => waitForPointer(),
    publish: receipt => publishProductProjection('youeye-pointer', receipt),
    verify: (receipt, runtimeUUID) => verifyProductProjection('youeye-pointer', receipt, runtimeUUID),
    save: savePointerReleaseState,
    cleanup: async () => { if (stagingDirectory) await rm(stagingDirectory, {recursive:true,force:true}); },
  });
}

/**
 * First boot: deploy the channel's verified Pointer with its service disabled
 * and record the stage `built`, so setup only configures and starts it. A
 * runtime with a matching built or installed record is kept; any other
 * existing runtime (an interrupted build) is replaced.
 */
/**
 * Pi-hole is created stopped, its own update check is turned off before its first start, then it starts. The edit
 * never fails the deploy (it keeps the original script when it cannot edit it safely).
 */
async function deployPihole(manifest: ReturnType<typeof piholeManifest>, hostIP: string): Promise<void> {
  await deployOCIContainer(manifest, hostIP, undefined, { start: false });
  await turnOffPiholeUpdateCheck(manifest.containerName);
  await startOCIContainer(manifest.containerName);
}

export async function buildPointerForSetup(): Promise<'built' | 'kept'> {
  let replaceExisting = false;
  if (await containerExists('youeye-pointer')) {
    const state = await readPointerReleaseState();
    const record = (builtPointerRelease(state) && state.built) || (pointerRelease(state) && state.installed) || null;
    if (record && await productRuntimeIdentity('youeye-pointer') === record.runtimeUUID) {
      await deferPointerServiceUntilSetup();
      return 'kept';
    }
    replaceExisting = true;
  }
  let stagingDirectory: string | undefined;
  await buildPointerRelease({
    read: readPointerReleaseState,
    resolve: () => resolveNativeProduct('pointer'),
    youeye: installedYouEyeVersion,
    stage: async selected => {
      stagingDirectory = await mkdtemp(join(tmpdir(), 'youeye-pointer-install-'));
      return stageVerifiedProductArtifact(stagingDirectory, 'youeye-pointer', selected);
    },
    deploy: async artifact => {
      await preparePointerStorage();
      const installed = await deployPointerLXDContainer(pointerContainerSpec(), artifact, replaceExisting);
      if (!installed) throw new Error('Pointer runtime appeared during installation');
    },
    defer: () => deferPointerServiceUntilSetup(),
    identity: () => productRuntimeIdentity('youeye-pointer'),
    save: savePointerReleaseState,
    cleanup: async () => { if (stagingDirectory) await rm(stagingDirectory, {recursive:true,force:true}); },
  });
  return 'built';
}

/** Configure the runtime built at first boot; false when there is none to use. */
async function activateBuiltPointer(): Promise<boolean> {
  return activateBuiltPointerRelease({
    read: readPointerReleaseState,
    identity: () => productRuntimeIdentity('youeye-pointer'),
    configure: () => configurePointerService(),
    healthy: () => waitForPointer(),
    publish: receipt => publishProductProjection('youeye-pointer', receipt),
    verify: (receipt, runtimeUUID) => verifyProductProjection('youeye-pointer', receipt, runtimeUUID),
    save: savePointerReleaseState,
  });
}

async function ensurePointerApexRoute(): Promise<void> {
  const settings = await settingsService.getRaw();
  if (!settings.domain) throw new Error('YouEye domain is unavailable for the AI API route');
  await ensurePointerInferenceRoutes(settings.domain);
}

type PointerIdentitySettings = {
  domain?: unknown;
  subdomains?: { identity?: unknown } | null;
};

export function hasPointerIdentitySettings(settings: PointerIdentitySettings): boolean {
  return typeof settings.domain === 'string'
    && settings.domain.trim().length > 0
    && typeof settings.subdomains?.identity === 'string'
    && settings.subdomains.identity.trim().length > 0;
}

/**
 * Provision or reconfigure Pointer only after setup has supplied the stable
 * platform issuer. This is shared by first setup and later domain changes so
 * the managed environment can never retain an obsolete issuer.
 */
export async function configurePointerForPlatform(
  oldIssuer?: string,
  options: { deferRoutes?: boolean } = {},
): Promise<'deployed' | 'configured'> {
  const settings = await settingsService.getRaw();
  if (!hasPointerIdentitySettings(settings)) {
    throw new Error('YouEye AI service requires the platform domain and identity subdomain');
  }

  const exists = await containerExists('youeye-pointer');
  const provenance = exists ? await getCoreProvenance('app:pointer') : null;
  if (exists && !provenance && await activateBuiltPointer()) {
    // Built at first boot: configured, health-checked and published above.
  } else if (exists && !provenance) {
    // No built or installed record for this runtime: an interrupted first-boot
    // build or an older bootstrap. Recreate only that unproven runtime from the
    // exact pinned channel; its database and secrets remain in persistent
    // platform storage.
    await deployPointerContainerFromConfiguredSource(true);
  } else if (exists) {
    await configurePointerService(oldIssuer);
    // A runtime still recorded `built` (activation stopped after publishing) becomes `installed` here.
    await promoteBuiltPointerRelease({
      read: readPointerReleaseState,
      identity: () => productRuntimeIdentity('youeye-pointer'),
      healthy: () => waitForPointer(),
      verify: (receipt, runtimeUUID) => verifyProductProjection('youeye-pointer', receipt, runtimeUUID),
      save: savePointerReleaseState,
    });
  } else {
    await deployPointerContainerFromConfiguredSource();
  }
  if (!(await waitForPointer())) {
    throw new Error('YouEye AI service did not become ready after managed configuration');
  }
  await applyResourcePolicy('youeye-pointer', 'critical');
  if (!options.deferRoutes) await ensurePointerApexRoute();
  return exists && provenance ? 'configured' : 'deployed';
}

/**
 * Run the full infrastructure deployment.
 * @param hostIP - The host's primary IP address (passed from Spine).
 * @param onEvent - Callback for each deployment progress event (sent as SSE).
 */
export async function deployInfrastructure(
  hostIP: string,
  onEvent: EventCallback
): Promise<void> {
  _deploying = true;
  try {
    await _deployInfrastructureInner(hostIP, onEvent);
  } finally {
    _deploying = false;
  }
}

async function _deployInfrastructureInner(
  hostIP: string,
  onEvent: EventCallback
): Promise<void> {
  // ─── Step 1: PostgreSQL ─────────────────────────────────────
  emit(onEvent, 1, 'running', 'Deploying PostgreSQL database...');
  try {
    const pgPassword = await getOrCreateSecret('postgres', '.pg_password', () => generatePassword(32));
    // The image of the major the files were made by (the newest for empty data): never initdb or start on another.
    const pin = await postgresPinForData();
    const manifest = postgresManifest(pgPassword, pin.image);
    await deployOCIContainer(manifest, '');
    await recordSystemContainerImage('postgresql', pin);
    await applyResourcePolicy('youeye-postgres', 'critical');
    await reconcilePostgresCredential(pgPassword);

    const healthy = await waitForPostgres(pgPassword);
    if (!healthy) {
      failDeployment(onEvent, 1, 'PostgreSQL health check failed', 'Container deployed but not accepting connections');
    }
    emit(onEvent, 1, 'success', 'PostgreSQL deployed and accepting connections');
  } catch (err) {
    if (err instanceof ReportedDeploymentError) throw err;
    failDeployment(onEvent, 1, 'PostgreSQL deployment failed', err);
  }

  // ─── Step 2: Caddy reverse proxy ─────────────────────────
  emit(onEvent, 2, 'running', 'Deploying Caddy reverse proxy...');
  try {
    const manifest = caddyManifest(await caddyAdminAddress());
    await deployOCIContainer(manifest, hostIP);
    await recordSystemContainerImage('caddy');
    await applyResourcePolicy('youeye-caddy', 'critical');

    const healthy = await waitForCaddy();
    if (!healthy) {
      failDeployment(onEvent, 2, 'Caddy health check failed', 'Container deployed but the admin endpoint did not become ready');
    }

    // Use the CP static IP because the Caddy OCI container may resolve the
    // per-app bridge dnsmasq first and miss system-container names.
    const controlIP = await getSystemStaticIP('youeye-control') || `youeye-control.${CONTAINER_DOMAIN}`;
    const adminAddress = await caddyAdminAddress();
    const caddyfile = controlPanelCaddyfile(adminAddress, controlIP);
    const b64 = Buffer.from(caddyfile).toString('base64');
    const reload = await execShell('youeye-caddy',
      `echo '${b64}' | base64 -d > /etc/caddy/Caddyfile && caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`,
      { timeout: 15000 },
    );
    if (reload.exitCode !== 0) {
      throw new Error(`Caddy configuration reload failed (exit ${reload.exitCode}): ${reload.stderr}`);
    }

    await setDefaultRoute('youeye-control', 3000);
    await ensurePingRoute('youeye-control', 3000);
    await ensureHeaderStrippingRoute();
    // The proxy devices send the client's address only now that Caddy runs our config with the wrappers (the
    // image's stock Caddyfile has none), so they are not created with the flag.
    await ensureClientAddresses().catch(warnClientAddresses);
    emit(onEvent, 2, 'success', 'Caddy deployed and required routes verified');
  } catch (err) {
    if (err instanceof ReportedDeploymentError) throw err;
    failDeployment(onEvent, 2, 'Caddy deployment failed', err);
  }

  // ─── Step 3: Pi-Hole DNS ─────────────────────────────────
  emit(onEvent, 3, 'running', 'Deploying Pi-Hole DNS...');
  try {
    const webPassword = await getOrCreateSecret('pihole', '.web_password', () => generatePassword(24));
    const manifest = piholeManifest(hostIP);
    await deployPihole(manifest, hostIP);
    await recordSystemContainerImage('pihole');
    await applyResourcePolicy('youeye-pihole', 'critical');

    const healthy = await waitForPiHole();
    if (!healthy) {
      failDeployment(onEvent, 3, 'Pi-Hole health check failed', 'Container deployed but DNS did not become ready');
    }
    // Use a one-shot exec environment so the password is not embedded in the
    // command, service environment, progress event, or durable job state.
    await setPiholePasswordViaExec(webPassword);
    emit(onEvent, 3, 'success', 'Pi-Hole deployed and responding');
  } catch (err) {
    if (err instanceof ReportedDeploymentError) throw err;
    failDeployment(onEvent, 3, 'Pi-Hole deployment failed', err);
  }

  // ─── Step 4: YouEye UI ───────────────────────────────────
  emit(onEvent, 4, 'running', 'Deploying YouEye UI container...');
  try {
    const result = await repairThenVerify(
      'YouEye UI',
      (stage) => waitForYouEyeUI('youeye-ui', stage === 'initial' ? 10_000 : 120_000),
      () => deployUIContainerFromConfiguredSource(true),
    );
    await applyResourcePolicy('youeye-ui', 'critical');
    await repairUIEgressAcl();
    emit(onEvent, 4, 'success', result === 'repaired'
      ? 'YouEye UI container repaired, health-checked, and egress ACL verified'
      : 'YouEye UI service health and egress ACL verified');
  } catch (err) {
    failDeployment(onEvent, 4, 'UI container deployment failed', err);
  }

  // ─── Step 5: Pointer AI service ──────────────────────────
  const settings = await settingsService.getRaw().catch((err) => failDeployment(onEvent, 5, 'AI service deployment failed', err));
  if (!hasPointerIdentitySettings(settings)) {
    // First boot: build Pointer now so setup only configures and starts it.
    // A failed build never fails first deployment: setup builds it instead
    // (configurePointerForPlatform), exactly as before first-boot builds.
    emit(onEvent, 5, 'running', 'Building the YouEye AI service...');
    try {
      const result = await buildPointerForSetup();
      emit(onEvent, 5, 'success', result === 'built'
        ? 'YouEye AI service built; it starts when setup configures the platform domain'
        : 'YouEye AI service already built; it starts when setup configures the platform domain');
    } catch (err) {
      console.error('[deploy] YouEye AI service build deferred to setup:', sanitizeDeploymentDetail(err));
      emit(onEvent, 5, 'skipped', 'YouEye AI service build deferred until setup configures the platform domain', String(err instanceof Error ? err.message : err));
    }
    return;
  }
  emit(onEvent, 5, 'running', 'Deploying YouEye AI service...');
  try {
    const result = await repairThenVerify(
      'YouEye AI service',
      (stage) => waitForPointer(stage === 'initial' ? 10_000 : 120_000),
      () => deployPointerContainerFromConfiguredSource(true),
    );
    await applyResourcePolicy('youeye-pointer', 'critical');
    await ensurePointerApexRoute();
    emit(onEvent, 5, 'success', result === 'repaired'
      ? 'YouEye AI service repaired, migrated, health-checked, and routed at the apex'
      : 'YouEye AI service health and apex API route verified');
  } catch (err) {
    failDeployment(onEvent, 5, 'AI service deployment failed', err);
  }
}


/**
 * Reconcile infrastructure by deploying only MISSING containers.
 * Called by Spine (`youeye deploy --resume`, POST /api/deploy/infrastructure/reconcile) to ensure infrastructure is intact.
 * Unlike deployInfrastructure(), this does NOT destroy existing containers —
 * it only creates containers that don't exist yet.
 *
 * @param hostIP - The host's primary IP address.
 * @param onEvent - Callback for each progress event (sent as SSE).
 */
export async function reconcileInfrastructure(
  hostIP: string,
  onEvent: EventCallback
): Promise<void> {
  const RECONCILE_STEPS = 6; // security posture, postgres, caddy, pihole, ui, pointer

  function remit(step: number, status: DeploymentEvent['status'], message: string, detail?: string) {
    onEvent({
      step,
      totalSteps: RECONCILE_STEPS,
      status,
      message,
      detail: detail ? sanitizeDeploymentDetail(detail) : undefined,
    });
  }

  function failReconcile(step: number, message: string, detail?: unknown): never {
    const safeDetail = detail === undefined ? undefined : sanitizeDeploymentDetail(detail);
    remit(step, 'error', message, safeDetail);
    throw new ReportedDeploymentError(safeDetail || message);
  }

  // Check which containers are missing
  const containers = [
    'youeye-postgres',
    'youeye-caddy',
    'youeye-pihole',
    'youeye-ui',
    'youeye-pointer',
  ];

  const missing: string[] = [];
  for (const name of containers) {
    if (!(await containerExists(name))) {
      missing.push(name);
    }
  }

  remit(1, 'running', 'Repairing system security posture...');
  try {
    await repairControlPanelProxy();
    if (missing.includes('youeye-ui')) {
      remit(1, 'success', 'Control Panel proxy repaired; UI ACL will be applied after UI redeploy');
    } else {
      await repairUIEgressAcl();
      remit(1, 'success', 'System security posture repaired and verified');
    }
  } catch (err) {
    failReconcile(1, 'System security posture repair failed', err);
  }

  if (missing.length > 0) console.log(`[reconcile] Missing containers: ${missing.join(', ')}`);

  // ─── Step 1: PostgreSQL ─────────────────────────────────────
  if (missing.includes('youeye-postgres')) {
    remit(2, 'running', 'Deploying missing PostgreSQL database...');
    try {
      const pgPassword = await getOrCreateSecret('postgres', '.pg_password', () => generatePassword(32));
      const pin = await postgresPinForData();
      const manifest = postgresManifest(pgPassword, pin.image);
      await deployOCIContainer(manifest, '');
      await recordSystemContainerImage('postgresql', pin);
      await applyResourcePolicy('youeye-postgres', 'critical');
      await reconcilePostgresCredential(pgPassword);
      const healthy = await waitForPostgres(pgPassword);
      if (!healthy) {
        failReconcile(2, 'PostgreSQL health check failed', 'Container deployed but not accepting connections');
      }
      remit(2, 'success', 'PostgreSQL deployed and accepting connections');
    } catch (err) {
      if (err instanceof ReportedDeploymentError) throw err;
      failReconcile(2, 'PostgreSQL deployment failed', err);
    }
  } else {
    remit(2, 'running', 'Verifying credentialed PostgreSQL health...');
    try {
      const pgPassword = await readSecret('postgres', '.pg_password');
      if (!pgPassword) throw new Error('Persisted PostgreSQL credential is missing; refusing unauthenticated health success');
      const result = await repairThenVerify(
        'PostgreSQL',
        (stage) => waitForPostgres(pgPassword, 'youeye-postgres', stage === 'initial' ? 10_000 : 60_000),
        async () => {
          // Refused (and nothing recreated) while a move is open or for files of a major this release can't run.
          const pin = await postgresPinForData();
          const manifest = postgresManifest(pgPassword, pin.image);
          remit(2, 'running', 'PostgreSQL exists but is unhealthy; recreating its container around persistent data...');
          await deployOCIContainer(manifest, '');
          await recordSystemContainerImage('postgresql', pin);
          await applyResourcePolicy('youeye-postgres', 'critical');
          await reconcilePostgresCredential(pgPassword);
        },
      );
      remit(2, 'success', result === 'repaired'
        ? 'PostgreSQL container repaired and authenticated query verified'
        : 'PostgreSQL authenticated query verified');
    } catch (err) {
      failReconcile(2, 'PostgreSQL reconciliation failed', err);
    }
  }

  // ─── Step 2: Caddy reverse proxy ─────────────────────────
  if (missing.includes('youeye-caddy')) {
    remit(3, 'running', 'Deploying missing Caddy reverse proxy...');
    try {
      const manifest = caddyManifest(await caddyAdminAddress());
      await deployOCIContainer(manifest, hostIP);
      await recordSystemContainerImage('caddy');
      await applyResourcePolicy('youeye-caddy', 'critical');
      const healthy = await waitForCaddy();
      if (!healthy) {
        failReconcile(3, 'Caddy health check failed', 'Container deployed but the admin endpoint did not become ready');
      }

      const controlIP = await getSystemStaticIP('youeye-control') || `youeye-control.${CONTAINER_DOMAIN}`;
      const adminAddress = await caddyAdminAddress();
      const caddyfile = controlPanelCaddyfile(adminAddress, controlIP);
      const b64 = Buffer.from(caddyfile).toString('base64');
      const reload = await execShell('youeye-caddy',
        `echo '${b64}' | base64 -d > /etc/caddy/Caddyfile && caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`,
        { timeout: 15000 },
      );
      if (reload.exitCode !== 0) {
        throw new Error(`Caddy configuration reload failed (exit ${reload.exitCode}): ${reload.stderr}`);
      }
      await setDefaultRoute('youeye-control', 3000);
      await ensurePingRoute('youeye-control', 3000);
      await ensureHeaderStrippingRoute();
      await ensureClientAddresses().catch(warnClientAddresses);
      remit(3, 'success', 'Caddy deployed and configured');
    } catch (err) {
      if (err instanceof ReportedDeploymentError) throw err;
      failReconcile(3, 'Caddy deployment failed', err);
    }
  } else {
    try {
      if (await ensureAdminListenerPinned()) console.log('[Caddy] Admin API moved to its static incusbr0 address');
      await ensurePingRoute('youeye-control', 3000);
      await ensureHeaderStrippingRoute();
      await ensureSetupHttpServer('youeye-control', 3000);
      // Last: the wrappers, then the proxy devices against the finished config (:80 needs the setup server).
      // Not fatal: Control Panel start and the health monitor run it again.
      await ensureClientAddresses().catch(warnClientAddresses);
      remit(3, 'skipped', 'Caddy already running and required routes are verified');
    } catch (err) {
      failReconcile(3, 'Caddy is running but required routes could not be verified', err);
    }
  }

  // ─── Step 3: Pi-Hole DNS ─────────────────────────────────
  if (missing.includes('youeye-pihole')) {
    remit(4, 'running', 'Deploying missing Pi-Hole DNS...');
    try {
      const webPassword = await getOrCreateSecret('pihole', '.web_password', () => generatePassword(24));
      const manifest = piholeManifest(hostIP);
      await deployPihole(manifest, hostIP);
      await recordSystemContainerImage('pihole');
      await applyResourcePolicy('youeye-pihole', 'critical');
      const healthy = await waitForPiHole();
      if (!healthy) {
        failReconcile(4, 'Pi-Hole health check failed', 'Container deployed but DNS did not become ready');
      }
      await setPiholePasswordViaExec(webPassword);
      remit(4, 'success', 'Pi-Hole deployed and responding');
    } catch (err) {
      if (err instanceof ReportedDeploymentError) throw err;
      failReconcile(4, 'Pi-Hole deployment failed', err);
    }
  } else {
    remit(4, 'running', 'Verifying Pi-Hole web and DNS health...');
    try {
      const webPassword = await getOrCreateSecret('pihole', '.web_password', () => generatePassword(24));
      const result = await repairThenVerify(
        'Pi-Hole',
        (stage) => waitForPiHole('youeye-pihole', stage === 'initial' ? 10_000 : 180_000),
        async () => {
          const manifest = piholeManifest(hostIP);
          remit(4, 'running', 'Pi-Hole exists but DNS is unhealthy; recreating its container around persistent data...');
          await deployPihole(manifest, hostIP);
          await recordSystemContainerImage('pihole');
          await applyResourcePolicy('youeye-pihole', 'critical');
        },
      );
      await setPiholePasswordViaExec(webPassword);
      remit(4, 'success', result === 'repaired'
        ? 'Pi-Hole container repaired and DNS query verified'
        : 'Pi-Hole web and DNS health verified');
    } catch (err) {
      failReconcile(4, 'Pi-Hole reconciliation failed', err);
    }
  }

  // ─── Step 4: YouEye UI ───────────────────────────────────
  if (missing.includes('youeye-ui')) {
    remit(5, 'running', 'Deploying missing YouEye UI container...');
    try {
      await deployUIContainerFromConfiguredSource();
      if (!(await waitForYouEyeUI())) {
        failReconcile(5, 'UI container health check failed', 'Container deployed but the UI service did not become ready');
      }
      await applyResourcePolicy('youeye-ui', 'critical');
      await repairUIEgressAcl();
      remit(5, 'success', 'YouEye UI container deployed and egress ACL applied');
    } catch (err) {
      failReconcile(5, 'UI container deployment failed', err);
    }
  } else {
    remit(5, 'running', 'Verifying YouEye UI service and HTTP health...');
    try {
      if ((await settingsService.getRaw()).setup_completed === true
        && !(await spineClient.getUISSO()).configured) {
        await reapplySavedUIConfiguration(true, configuration => spineClient.setUISSO(configuration));
      }
      await restoreUIBridgeAuthority((await settingsService.getRaw()).setup_completed === true);
      const result = await repairThenVerify(
        'YouEye UI',
        (stage) => waitForYouEyeUI('youeye-ui', stage === 'initial' ? 10_000 : 120_000),
        async () => {
          remit(5, 'running', 'YouEye UI exists but its service is unhealthy; recreating the deployment container...');
          await deployUIContainerFromConfiguredSource(true);
        },
      );
      await applyResourcePolicy('youeye-ui', 'critical');
      await repairUIEgressAcl();
      remit(5, 'success', result === 'repaired'
        ? 'YouEye UI container repaired and HTTP health verified'
        : 'YouEye UI service and HTTP health verified');
    } catch (err) {
      failReconcile(5, 'YouEye UI reconciliation failed', err);
    }
  }

  // ─── Step 6: Pointer AI service ──────────────────────────
  const pointerSettings = await settingsService.getRaw();
  if (!hasPointerIdentitySettings(pointerSettings)) {
    try {
      if (!missing.includes('youeye-pointer')) {
        await deferPointerServiceUntilSetup();
      }
      remit(6, 'success', 'YouEye AI service deferred until setup configures the platform domain');
      return;
    } catch (err) {
      failReconcile(6, 'AI service setup deferral failed', err);
    }
  }

  if (missing.includes('youeye-pointer')) {
    remit(6, 'running', 'Deploying missing YouEye AI service...');
    try {
      await deployPointerContainerFromConfiguredSource();
      if (!(await waitForPointer())) {
        failReconcile(6, 'AI service health check failed', 'Container deployed but Pointer did not become ready');
      }
      await applyResourcePolicy('youeye-pointer', 'critical');
      await ensurePointerApexRoute();
      remit(6, 'success', 'YouEye AI service deployed, migrated, and routed at the apex');
    } catch (err) {
      failReconcile(6, 'AI service deployment failed', err);
    }
  } else {
    remit(6, 'running', 'Verifying YouEye AI service health...');
    try {
      // Readiness alone cannot detect stale issuer, trust or managed runtime
      // metadata after a Control Panel update. Apply current configuration.
      await configurePointerService();
      const result = await repairThenVerify(
        'YouEye AI service',
        (stage) => waitForPointer(stage === 'initial' ? 10_000 : 120_000),
        async () => {
          remit(6, 'running', 'YouEye AI service is unhealthy; recreating its deployment container...');
          await deployPointerContainerFromConfiguredSource(true);
        },
      );
      await applyResourcePolicy('youeye-pointer', 'critical');
      await ensurePointerApexRoute();
      remit(6, 'success', result === 'repaired'
        ? 'YouEye AI service repaired, migrated, and health-checked'
        : 'YouEye AI service health and apex API route verified');
    } catch (err) {
      failReconcile(6, 'AI service reconciliation failed', err);
    }
  }

}
