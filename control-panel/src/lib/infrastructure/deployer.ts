/**
 * Main infrastructure deployment orchestrator.
 * Called from the SSE API endpoint. Deploys all infrastructure apps in order,
 * emitting progress events for each step.
 */

import { mkdir, lstat, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DeploymentEvent } from './types';
import { CONTAINER_DOMAIN } from '@/lib/market/constants';
import {
  caddyManifest,
  piholeManifest,
  postgresManifest,
} from './manifests';
import { getOrCreateSecret, generatePassword, readSecret } from './secrets';
import { reapplySavedUIConfiguration, reapplySavedUIBridgeToken, reconcileExistingUI, reconcileUIBridgeFile } from './ui-configuration';
import { spineClient } from '../spine/client';
import { deployOCIContainer, containerExists, startOCIContainer } from './oci-deployer';
import { turnOffPiholeUpdateCheck } from './pihole-update-check';
import { prepareFirstGravity, prepareHourlyGravity } from './pihole-first-gravity';
import { getSystemStaticIP } from '../incus/static-ips';
import { activateBuiltPointerRelease, buildPointerRelease, installPointerRelease, promoteBuiltPointerRelease } from '../pointer/initial-install';
import { builtPointerRelease, pointerRelease, readPointerReleaseState, savePointerReleaseState } from '../pointer/release-metadata';
import { resolveNativeProduct } from '../market/native-artifact';
import { deployPointerContainer, settlePointerReplacement, stagePointerImage } from '../pointer/runtime';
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
import { withCaddyMutation } from '../caddy/serial';

function warnClientAddresses(error: unknown): void {
  console.warn('[Caddy] client address check failed:', error instanceof Error ? error.message : String(error));
}
import { execShell } from '../incus/server';
import { applyResourcePolicy } from './resource-policy';
import { recordSystemContainerImage } from './system-images';
import { postgresPinForData } from './postgres-major';
import { repairControlPanelProxy, repairUIEgressAcl } from './security-posture';
import { sanitizeDeploymentDetail } from './deployment-safety';
import { readPlatformTimezone } from '@/lib/updates/auto-settings';
import { forgetDashboardTimezone, giveDashboardTimezone } from '@/lib/ui/timezone';
import { getCoreProvenance, recordCoreProvenance } from '@/lib/updates/provenance';
import {
  configurePointerService,
  deferPointerServiceUntilSetup,
  waitForPointer,
} from '../pointer/lifecycle';
import { settingsService } from '../settings';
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

/** The dashboard's own folder on the host (read-only in youeye-ui at /etc/youeye); Spine writes it. */
const UI_FOLDER = '/var/lib/youeye/core/ui/etc';
/** The dashboard's env file as the Control Panel and the sign-in settings write it; Spine copies it into the folder. */
const UI_ENV = '/var/lib/youeye/ui/.env';

/**
 * youeye-ui runs the installed release's dashboard image and has no shell: Spine makes it (or replaces it with the
 * release's image, or restarts it to read its folder), writes its bridge token and copies its env file into its
 * folder. A dashboard before setup waits stopped for its database.
 */
async function deployUIContainerFromConfiguredSource(replaceExisting = false): Promise<void> {
  const settings = await settingsService.getRaw();
  const component = await coreSchemaComponent('cp');
  const freshDatabase = requiresFreshUIDatabase(component, settings.setup_completed === true);
  let freshIdentity: FreshUIIdentity | undefined;
  if (freshDatabase) {
    // From the selection, as Spine writes the UI marker (a promotion or a reused CP before setup keeps the CP
    // marker of the first document); the CP running must be the selection's.
    const selected = selectedCoreRole('ui');
    freshIdentity = freshUIIdentity(component!, { manifestSHA256: selected.manifestSHA256,
      cpArtifactSHA256: selectedCoreRole('cp').member.artifact.sha256, uiArtifactSHA256: selected.member.artifact.sha256 });
  }
  await spineClient.ensureCoreUI({ start: !freshDatabase, restart: replaceExisting });
  const selected = selectedCoreRole('ui');
  await recordCoreProvenance('ui', {
    version: selected.release.version,
    tag: selected.release.tag,
    artifactSHA256: selected.member.artifact.sha256,
  });
  // The UI reports the installed release's version (it cannot read State).
  const { publishUIRelease } = await import('@/lib/releases/installed-release');
  await publishUIRelease().catch((error) => console.warn('[deployer] The UI release version was not published:', error));
  await restoreUIBridgeAuthority(settings.setup_completed === true);
  const restored = await reapplySavedUIConfiguration(
    settings.setup_completed === true,
    configuration => spineClient.setUISSO(configuration),
  );
  if (freshIdentity && restored === 'none') await bootstrapFreshUIEnvironment(freshIdentity);
}

/** A small root-only file in a host folder, or undefined when there is none; a link or a wider file is refused. */
async function readProtectedFile(path: string, what: string): Promise<{ text: string; mode: string } | undefined> {
  let stat;
  try {
    stat = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 16384) throw new Error(`${what} is not protected`);
  return { text: await readFile(path, 'utf8'), mode: (stat.mode & 0o777).toString(8) };
}

async function bootstrapFreshUIEnvironment(identity: FreshUIIdentity): Promise<void> {
  const checked = async (container: string, command: string) => {
    const result = await execShell(container, command, { timeout: 30_000 });
    if (result.exitCode !== 0) throw new Error('Fresh UI database bootstrap operation failed');
    return result.stdout.trim();
  };
  await configureFreshUIDatabase(identity, {
    assertIdentity: async () => {
      const file = await readProtectedFile(join(UI_FOLDER, 'core-component.json'), 'The fresh UI component marker');
      if (!file) throw new Error('Fresh UI component marker is missing');
      const marker = JSON.parse(file.text);
      if (Object.entries(identity).some(([key, value]) => marker[key] !== value)) throw new Error('Fresh UI component changed before database binding');
    },
    credentials: () => spineClient.getPostgresCredentials(),
    databaseOwner: async () => {
      const owner = await checked('youeye-postgres', 'psql -X -v ON_ERROR_STOP=1 -U youeye -d postgres -Atc "SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = \'youeye_ui\'"');
      return owner || undefined;
    },
    createDatabase: async () => { await checked('youeye-postgres', 'psql -X -v ON_ERROR_STOP=1 -U youeye -d postgres -c "CREATE DATABASE youeye_ui OWNER youeye"'); },
    readEnvironment: async () => (await readProtectedFile(UI_ENV, 'Fresh UI environment'))?.text,
    writeEnvironment: async value => {
      await mkdir(dirname(UI_ENV), { recursive: true, mode: 0o700 });
      const staged = `${UI_ENV}.bootstrap`;
      await writeFile(staged, value, { mode: 0o600 });
      await rename(staged, UI_ENV);
    },
    start: async () => {
      await spineClient.ensureCoreUI({ start: true, restart: true });
    },
  });
}

/** Spine writes the saved bridge token into the dashboard's folder and restarts it when it changed. */
async function restoreUIBridgeAuthority(required: boolean): Promise<void> {
  await reapplySavedUIBridgeToken(required, async token => {
    const read = async () => {
      const file = await readProtectedFile(join(UI_FOLDER, 'ui-bridge-token'), 'The UI bridge authority');
      return file && { token: file.text, mode: file.mode };
    };
    return reconcileUIBridgeFile(token, read, async () => {
      await spineClient.ensureCoreUI({ start: true, restart: false });
    }, async () => {});
  });
}

/** Pointer is the `pointer` product of the box's channel index. */
async function deployPointerContainerFromConfiguredSource(replaceExisting = false): Promise<void> {
  await installPointerRelease({
    read: readPointerReleaseState,
    resolve: () => resolveNativeProduct('pointer'),
    youeye: installedYouEyeVersion,
    stage: selected => stagePointerImage(selected),
    deploy: staged => deployPointerContainer(staged, replaceExisting),
    configure: () => configurePointerService(),
    healthy: () => waitForPointer(),
    publish: receipt => publishProductProjection('youeye-pointer', receipt),
    verify: (receipt, runtimeUUID) => verifyProductProjection('youeye-pointer', receipt, runtimeUUID),
    save: savePointerReleaseState,
    cleanup: async () => {},
  });
}

/**
 * Pi-hole is created stopped, its own update check is turned off, its first blocklist run made to work with no
 * internet and the hourly download of lists that wait for it added before its first start, then it starts. The edits never fail the deploy (each keeps the original script
 * when it cannot edit it safely).
 */
async function deployPihole(manifest: ReturnType<typeof piholeManifest>, hostIP: string): Promise<void> {
  await deployOCIContainer(manifest, hostIP, undefined, { start: false });
  await turnOffPiholeUpdateCheck(manifest.containerName);
  await prepareFirstGravity(manifest.containerName);
  await prepareHourlyGravity(manifest.containerName);
  await startOCIContainer(manifest.containerName);
}

/**
 * First boot: deploy the channel's verified Pointer stopped, without autostart,
 * and record the stage `built`, so setup only configures and starts it. A
 * runtime with a matching built or installed record is kept; any other
 * existing runtime (an interrupted build) is replaced.
 */
export async function buildPointerForSetup(): Promise<'built' | 'kept'> {
  await settlePointerReplacement();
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
  await buildPointerRelease({
    read: readPointerReleaseState,
    resolve: () => resolveNativeProduct('pointer'),
    youeye: installedYouEyeVersion,
    stage: selected => stagePointerImage(selected),
    deploy: staged => deployPointerContainer(staged, replaceExisting),
    defer: () => deferPointerServiceUntilSetup(),
    identity: () => productRuntimeIdentity('youeye-pointer'),
    save: savePointerReleaseState,
    cleanup: async () => {},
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
  // Under the Caddy lock, as every Caddy write here (`loadControlPanelCaddyConfig`). No caller holds it.
  await withCaddyMutation(() => ensurePointerInferenceRoutes(settings.domain));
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

  await settlePointerReplacement();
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

/**
 * YouEye ID's database, logins and pg_hba lines, and its schema: once per installed payload (the same receipt the
 * schema step of a System update writes), so a box whose tables were set up skips it. Reconcile repeats the logins and
 * the pg_hba lines (a recreated PostgreSQL container keeps its data but may lose a hand-edited pg_hba.conf).
 */
async function prepareIdentityDatabase(): Promise<void> {
  const [{ runCoreSchemaOnce, coreSchemaStatus }, identity] = await Promise.all([
    import('@/lib/updates/core-schema'), import('@/lib/postgres/identity-database'),
  ]);
  const status = await coreSchemaStatus('cp');
  if (status.managed && status.state === 'completed') {
    await identity.ensureIdentityDatabase();
    return;
  }
  await runCoreSchemaOnce('cp', async () => { await identity.setUpIdentityDatabase('schema'); });
}

/**
 * Caddy runs the Control Panel's Caddyfile, then the Control Panel's routes on top: one sequence under the Caddy lock
 * (`withCaddyMutation`). The Control Panel's startup reconciliation writes the same config under that lock as soon as
 * the Control Panel starts, which on a fresh install is while its first deploy runs; each step here reads the config
 * and writes it back, and one that read before the reconciliation wrote failed with Caddy's 412 (and the deploy with it).
 * `ensureClientAddresses` takes the lock itself, so it runs after (the lock is not reentrant).
 */
async function loadControlPanelCaddyConfig(): Promise<void> {
  await withCaddyMutation(async () => {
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
  });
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
    // YouEye ID's own database before Spine starts youeye-id, which waits for it (once per installed payload).
    await prepareIdentityDatabase();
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

    await loadControlPanelCaddyConfig();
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
    const manifest = piholeManifest(hostIP, await readPlatformTimezone());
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
      await prepareIdentityDatabase();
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
      await prepareIdentityDatabase();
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

      await loadControlPanelCaddyConfig();
      await ensureClientAddresses().catch(warnClientAddresses);
      remit(3, 'success', 'Caddy deployed and configured');
    } catch (err) {
      if (err instanceof ReportedDeploymentError) throw err;
      failReconcile(3, 'Caddy deployment failed', err);
    }
  } else {
    try {
      await withCaddyMutation(async () => {
        if (await ensureAdminListenerPinned()) console.log('[Caddy] Admin API moved to its static incusbr0 address');
        await ensurePingRoute('youeye-control', 3000);
        await ensureHeaderStrippingRoute();
        await ensureSetupHttpServer('youeye-control', 3000);
      });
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
      const manifest = piholeManifest(hostIP, await readPlatformTimezone());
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
          const manifest = piholeManifest(hostIP, await readPlatformTimezone());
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
      // A dashboard turned off (its saved file without a YouEye ID client) stays off: no sign-in is written back.
      remit(5, 'success', await reconcileExistingUI({
        setupCompleted: async () => (await settingsService.getRaw()).setup_completed === true,
        signInConfigured: async () => (await spineClient.getUISSO()).configured,
        reapply: () => reapplySavedUIConfiguration(true, configuration => spineClient.setUISSO(configuration)),
        restoreBridge: restoreUIBridgeAuthority,
        verify: () => repairThenVerify(
          'YouEye UI',
          (stage) => waitForYouEyeUI('youeye-ui', stage === 'initial' ? 10_000 : 120_000),
          async () => {
            remit(5, 'running', 'YouEye UI exists but its service is unhealthy; recreating the deployment container...');
            await deployUIContainerFromConfiguredSource(true);
          },
        ),
        secure: async () => {
          await applyResourcePolicy('youeye-ui', 'critical');
          await repairUIEgressAcl();
        },
      }));
    } catch (err) {
      failReconcile(5, 'YouEye UI reconciliation failed', err);
    }
  }

  // The box's zone for the dashboard's platform answer, given again: a recreated or restored dashboard database may hold
  // another. Never fails Repair (the timezone job tries again every minute).
  forgetDashboardTimezone();
  await giveDashboardTimezone(await readPlatformTimezone());

  // ─── Step 6: Pointer AI service ──────────────────────────
  let pointerMissing = missing.includes('youeye-pointer');
  try {
    await settlePointerReplacement();
    pointerMissing = !(await containerExists('youeye-pointer'));
  } catch (err) {
    failReconcile(6, 'An unfinished YouEye AI update could not be settled', err);
  }
  const pointerSettings = await settingsService.getRaw();
  if (!hasPointerIdentitySettings(pointerSettings)) {
    try {
      if (!pointerMissing) {
        await deferPointerServiceUntilSetup();
      }
      remit(6, 'success', 'YouEye AI service deferred until setup configures the platform domain');
      return;
    } catch (err) {
      failReconcile(6, 'AI service setup deferral failed', err);
    }
  }

  if (pointerMissing) {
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
