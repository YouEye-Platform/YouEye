import { ensureAppAdmission, getAdmissionPolicy, reserveAppUserData, saveResourceOwnership, setGateBypass } from './store';
import { ensureIdentitySchema, getClient, identityCommand as command, identityLockedStatementRows, identityRows as rows, identitySql as sql } from '@/lib/identity/store';
import { keepAbandonedRecordSql, putBackAbandonedRecordSql } from './reopen-sql';
import { clearForwardAuthCaches } from '@/lib/identity/forward-auth-cache';
import { isGateBypassList } from './gate-bypass';
import { youeyeSignInOn } from '@/lib/market/public-access';
import { listInstalledApps, readInstallMetadata, readRetainedInstallMetadata, saveInstallMetadata } from '@/lib/market/metadata';
import { getConfig, setConfig, buildForwardAuthHandler, currentControlPanelDials, resolveCaddyUpstreamDial } from '@/lib/caddy/client';
import { applyControlPanelRetry, canonicalJSON } from '@/lib/caddy/servers';
import { getIdentityConfig } from '@/lib/identity/config';
import { runningInstanceAddress } from '@/lib/incus/container-ip';
import { listInstancesByName } from '@/lib/incus/instance-round';
import { reconcileAdmissionProjections } from './projection';
import type { InstallMetadata } from '@/lib/market/types';
import { isDeepStrictEqual } from 'node:util';
import { bindRuntimeOwnership, verifyRuntimeOwnership } from './runtime-ownership';
import type { ResourceOwnership } from '../../../../shared/admission';
import { isAppHeld, withAppLifecycle } from '@/lib/market/update-admission';
import { isAppUpdateExecutorLockBusy } from '@/lib/market/update-executor-lock';
import { startAdmissionBound, startAdmissionState } from './start-pending';
import { readFrozenUpdateManifest } from '@/lib/market/frozen-manifest';
import { appServiceCredentials } from '@/lib/apps/service-credential-store';
import { isActiveAppCredential } from '../../../../shared/app-service-credential';
import { scopedGrantHandlers } from '@/lib/caddy/scoped-grant-admission';
import { identityOperation } from '@/lib/identity/internal-api';
import { resetProjectionAcknowledgements } from './lookups';

export const ADMISSION_HEADERS = ['X-YouEye-Username', 'X-YouEye-Groups', 'X-YouEye-Email', 'X-YouEye-Name', 'X-YouEye-Uid'];
export async function admissionForwardAuth() {
  const identity = await getIdentityConfig();
  return { upstreamDial: await resolveCaddyUpstreamDial(identity.containerName, identity.port),
    uri: '/forward-auth/caddy', copyHeaders: ADMISSION_HEADERS };
}
/** `onStep` hears each step as it starts, so a failure can say where it stopped. */
export async function bindInstalledAdmission(metadata: InstallMetadata, actorId?: string,
  onStep: (step: string) => void = () => {}) {
  onStep('lifecycle');
  const policy = await withAppLifecycle(metadata.appId, () => bindInstalledAdmissionUnderLifecycle(metadata, actorId, onStep));
  // Bound in this process: the start-up pass no longer holds it back (an update binds its app when it ends).
  startAdmissionBound(metadata.appId);
  return policy;
}
async function bindInstalledAdmissionUnderLifecycle(metadata: InstallMetadata, actorId: string | undefined,
  onStep: (step: string) => void) {
  // Recover a newly declared namespace from the verified installed contract,
  // never from a mutable catalog or another runtime version.
  onStep('manifest');
  if (metadata.integration === 'native' && metadata.lifecycleState === 'active'
    && metadata.serviceCredentialState === 'ready' && !metadata.perUserData) {
    const manifest = await readFrozenUpdateManifest(metadata.appId, metadata.installedVersion);
    metadata.perUserData = manifest.data_ownership?.per_user;
  }
  const host = appHost(metadata);
  onStep('policy');
  const policy = await ensureAppAdmission({
    appId: metadata.appId, actorId, clientId: metadata.ssoClientId, installed: true,
    routes: [{ host }],
  });
  if (metadata.installationId && metadata.installationId !== policy.installationId) {
    throw new Error('Install metadata does not match admission ownership');
  }
  const metadataChanged = metadata.installationId !== policy.installationId || metadata.admissionOwnerId !== policy.ownerId;
  metadata.installationId = policy.installationId;
  // Owner here is app administration. Resource data owners are independent.
  metadata.admissionOwnerId = policy.ownerId;
  onStep('install record');
  if (metadataChanged) await saveInstallMetadata(metadata);
  // Reserve declared namespaces, including principals added while uninstalled.
  // Existing contracts survive a later manifest omitting the declaration.
  // This is conservative inventory, not a claim that rows exist.
  onStep('user data');
  await reserveAppUserData(policy.installationId, metadata.perUserData === 'identity_uuid');
  onStep('sign-out callback');
  if (metadata.ssoClientId) {
    const client = await getClient(metadata.ssoClientId);
    // Only the tested native signed-logout endpoint is a machine exception.
    // An arbitrary manifest/client redirect URI is never a public route.
    for (const [method, uris] of [['POST', metadata.integration === 'native' && client?.backchannel_logout_uri
      ? [client.backchannel_logout_uri] : []]] as const) {
      for (const uri of uris) {
        const parsed = new URL(uri);
        if (parsed.hostname !== host || parsed.protocol !== 'https:' || parsed.pathname !== '/api/auth/backchannel-logout') continue;
        await addMachineCallback(policy.installationId, host, parsed.pathname, method);
      }
    }
  }
  // The paths the gate lets through on the app's own key: the record's list while the app signs in with YouEye only
  // (none removes earlier ones). A list that is not well formed (edited by hand) lets nothing through: the safe side.
  onStep('gate bypass');
  await setGateBypass(policy.installationId, host,
    youeyeSignInOn(metadata) && isGateBypassList(metadata.gateBypass) ? metadata.gateBypass : []);
  onStep('volumes');
  for (const volume of metadata.storageVolumes || []) {
    // Existing shared-group mounts need a separately resolved share declaration;
    // never relabel an implicit group string as private or public ownership.
    if (volume.sharedGroup) {
      const share = await ensureShare(volume.sharedGroup, policy.ownerId);
      const { bindSharedVolumeOwnership } = await import('@/lib/market/storage');
      await bindSharedVolumeOwnership(volume, share.id, share.owner_id);
      const existing = await resourceOwner(policy.installationId, `volume:${volume.name}`);
      if (!existing) await saveResourceOwnership({
        schemaVersion: 1, appId: metadata.appId, installationId: policy.installationId,
        resourceId: `volume:${volume.name}`, scope: 'shared', enforcement: 'needs_review',
        ownerId: share.owner_id, identityUserId: null, uiUserId: null, shareId: share.id,
        consumerIds: [policy.installationId], state: 'active',
      });
      continue;
    }
    const resourceId = `volume:${volume.name}`;
    const existing = await resourceOwner(policy.installationId, resourceId);
    const dataOwner = existing?.ownerId || policy.ownerId;
    const { bindAppVolumeOwnership } = await import('@/lib/market/storage');
    await bindAppVolumeOwnership(volume, policy.installationId, dataOwner);
    if (existing) continue;
    await saveResourceOwnership({
      schemaVersion: 1, appId: metadata.appId, installationId: policy.installationId,
      resourceId, scope: 'app_global', enforcement: 'needs_review',
      ownerId: policy.ownerId, identityUserId: null, uiUserId: null, shareId: null,
      consumerIds: [], state: 'active',
    });
  }
  onStep('containers');
  for (const container of metadata.containers || []) {
    const resourceId = `runtime:${container.containerName}`;
    const existing = await resourceOwner(policy.installationId, resourceId);
    await bindRuntimeOwnership({ appId: metadata.appId, installationId: policy.installationId,
      ownerId: existing?.ownerId || policy.ownerId, name: container.containerName });
    if (!existing) await saveResourceOwnership({
      schemaVersion: 1, appId: metadata.appId, installationId: policy.installationId, resourceId,
      scope: 'app_global', enforcement: 'needs_review', ownerId: policy.ownerId,
      identityUserId: null, uiUserId: null, shareId: null, consumerIds: [], state: 'active',
    });
  }
  onStep('database');
  if (metadata.databaseMode === 'shared') {
    const resourceId = `database:${metadata.databaseName || metadata.appId}`;
    const existing = await resourceOwner(policy.installationId, resourceId);
    const baseline = existing ? null : await installBaselineActor(policy.installationId);
    if (!existing && !baseline) throw new Error('Shared database needs original owner resolution');
    if (!existing) await saveResourceOwnership({
      schemaVersion: 1, appId: metadata.appId, installationId: policy.installationId, resourceId,
      scope: 'app_global', enforcement: 'needs_review', ownerId: baseline!,
      identityUserId: null, uiUserId: null, shareId: null, consumerIds: [], state: 'active',
    });
  }
  onStep('install record');
  await saveInstallMetadata(metadata);
  onStep('enable');
  if (metadata.enabled === false) {
    const { setAdmissionAppEnabled } = await import('./store');
    await setAdmissionAppEnabled(metadata.appId, policy.installationId, false);
  } else if (metadata.lifecycleState === 'active' && metadata.serviceCredentialState === 'ready') {
    const credential = await appServiceCredentials.projection(metadata.appId);
    const status = await appServiceCredentials.status(metadata.appId);
    if (credential && isActiveAppCredential(credential) && status?.pendingPublications === 0) {
      const { setAdmissionAppEnabled } = await import('./store');
      await setAdmissionAppEnabled(metadata.appId, policy.installationId, true);
    }
  }
  return policy;
}

/** An app the start-up pass could not bind: where it stopped and why. */
export interface InstalledAdmissionFailure { appId: string; step: string; error: string }
/** One start-up pass: the apps it bound, the ones another operation holds, and the ones that failed. */
export interface InstalledAdmissionPass { admitted: string[]; waiting: string[]; failed: InstalledAdmissionFailure[] }

/** A step of the pass that concerns every app (the gateway, the inventory): the whole pass is tried again. */
export class AdmissionPassError extends Error {
  constructor(readonly step: string, cause: unknown) {
    super(`${step}: ${describeAdmissionError(cause)}`, { cause });
    this.name = 'AdmissionPassError';
  }
}

/** An error's message for the log: one line, bounded. Errors from another realm (tests, bundles) included. */
export function describeAdmissionError(error: unknown): string {
  const message = typeof (error as { message?: unknown } | null)?.message === 'string'
    ? (error as { message: string }).message : String(error);
  const line = message.split('\n').map(part => part.trim()).filter(Boolean).join(' ') || 'unknown error';
  return line.length > 300 ? `${line.slice(0, 297)}...` : line;
}

/**
 * Apply gates to the exact installed hosts and their existing route aliases, then bind each app on its own.
 *
 * The first pass of a process sets every app's acknowledgement back to 0, once: each app stays pending until it is
 * bound in this process (`start-pending.ts`). An app another operation holds is left for later (that operation binds
 * it when it ends; an update does); an app that fails stays pending with its failure logged once, and the next pass
 * tries again only the apps still pending. Each app is bound with its record as it is then, read under its lock: one
 * started or turned off since the inventory stays so, one removed is dropped. A failure of a step every app needs
 * (the gateway) throws `AdmissionPassError`: nothing was bound, and the caller tries the whole pass again.
 *
 * The apps that are on come first: on a box with many apps turned off, the people waiting for a running app don't wait
 * for those. Once the apps that are on were tried, `onRunning` hears it (when any was admitted), so the caller lets
 * them in before the others are bound. One of them another operation held is tried again between the others, as soon
 * as it is free.
 */
export async function reconcileInstalledAdmission(
  onRunning: () => void = () => {},
): Promise<InstalledAdmissionPass> {
  const start = startAdmissionState();
  let step = 'schema';
  try {
    await ensureIdentitySchema();
    step = 'inventory';
    const active = (await listInstalledApps())
      .filter(isActiveInstall);
    let selected: InstallMetadata[];
    if (!start.reset) {
      for (const metadata of active) start.pending.add(metadata.appId);
      step = 'reset';
      await resetProjectionAcknowledgements();
      start.reset = true;
      selected = active;
    } else {
      // A later pass: only the apps still pending. One removed or now in another operation's hands is not waited for.
      const ids = new Set(active.map(metadata => metadata.appId));
      for (const appId of [...start.pending]) if (!ids.has(appId)) start.pending.delete(appId);
      selected = active.filter(metadata => start.pending.has(metadata.appId));
    }
    if (!selected.length) return report(start, { admitted: [], waiting: [], failed: [] });
    step = 'gateway';
    const bindings = await gateInstalledRoutes(selected);
    const pass: InstalledAdmissionPass = { admitted: [], waiting: [], failed: [] };
    // The gate step took a while: on or off is what the app's record says now.
    const running: GatedApp[] = [];
    const off: GatedApp[] = [];
    for (const binding of bindings) {
      const current = await readInstallMetadata(binding.metadata.appId).catch(() => null);
      (isTurnedOn(current ?? binding.metadata) ? running : off).push(binding);
    }
    let held: GatedApp[] = [];
    for (const binding of running) {
      if (isAppHeld(binding.metadata.appId)) held.push(binding);
      await bindInPass(start, pass, binding);
    }
    if (pass.admitted.length) onRunning();
    for (const binding of off) {
      await bindInPass(start, pass, binding);
      for (const waited of held.filter(({ metadata }) => !isAppHeld(metadata.appId))) {
        held = held.filter(other => other !== waited);
        // Its operation bound it when it ended (an update does): nothing is left to do.
        pass.waiting = pass.waiting.filter(appId => appId !== waited.metadata.appId);
        if (!start.pending.has(waited.metadata.appId)) continue;
        const before = pass.admitted.length;
        await bindInPass(start, pass, waited);
        if (pass.admitted.length > before) onRunning();
      }
    }
    return report(start, pass);
  } catch (error) {
    throw new AdmissionPassError(step, error);
  }
}

/** Bind one gated app under its own lock, and note in the pass whether it was admitted, has to wait or failed. */
async function bindInPass(start: ReturnType<typeof startAdmissionState>, pass: InstalledAdmissionPass,
  binding: GatedApp): Promise<void> {
  const { appId } = binding.metadata;
  // Another operation of this process holds the app: it binds the app when it ends (an update does), or the next
  // pass does. Trying now would only fail on its lock.
  if (isAppHeld(appId)) { pass.waiting.push(appId); return; }
  let bindStep = 'lifecycle';
  try {
    // The gate step took a while: the app may have been started, turned off, updated or removed since the
    // inventory. Its record is read again once its lock is held, and that one is bound and saved.
    const outcome = await withAppLifecycle(appId, async (): Promise<'bound' | 'gone' | 'moved'> => {
      bindStep = 'install record';
      const current = await readInstallMetadata(appId);
      if (!current || !isActiveInstall(current)) return 'gone';
      // At another address now: its routes are not the ones gated above. The next pass gates and binds it there.
      if (appHost(current) !== appHost(binding.metadata)) return 'moved';
      await bindInstalledAdmission(current, undefined, step => { bindStep = step; });
      bindStep = 'routes';
      await ensureAppAdmission({ appId, routes: binding.routes, installed: true });
      return 'bound';
    });
    if (outcome === 'gone') { start.pending.delete(appId); start.reported.delete(appId); return; }
    if (outcome === 'moved') { start.pending.add(appId); pass.waiting.push(appId); return; }
    start.pending.delete(appId);
    pass.admitted.push(appId);
    if (start.reported.delete(appId)) console.log(`[admission] ${appId} is admitted now`);
  } catch (error) {
    if (isAppUpdateExecutorLockBusy(error)) { pass.waiting.push(appId); return; }
    start.pending.add(appId);
    const message = describeAdmissionError(error);
    pass.failed.push({ appId, step: bindStep, error: message });
    const key = `${bindStep}\n${message}`;
    if (start.reported.get(appId) !== key) {
      start.reported.set(appId, key);
      console.error(`[admission] ${appId}: ${bindStep} failed: ${message}; the app stays pending and is tried again`);
    }
  }
}

/** The app is meant to run: its owner did not turn it off. */
function isTurnedOn(metadata: InstallMetadata): boolean {
  return metadata.enabled !== false && metadata.desiredState !== 'stopped';
}

/** Installed and settled: not being installed, updated or removed. */
function isActiveInstall(metadata: InstallMetadata): boolean {
  return !metadata.lifecycleState || metadata.lifecycleState === 'active';
}

function appHost(metadata: InstallMetadata): string {
  return `${metadata.subdomain}.${metadata.domain}`.toLowerCase();
}

/** One line per pass that leaves nothing pending, else one when what is pending changes. */
function report(start: ReturnType<typeof startAdmissionState>, pass: InstalledAdmissionPass): InstalledAdmissionPass {
  if (!pass.waiting.length && !pass.failed.length) {
    if (pass.admitted.length || start.summary) {
      console.log(`[admission] ${pass.admitted.length} installed app${pass.admitted.length === 1 ? '' : 's'} admitted${start.summary ? '; none is pending now' : ''}`);
    }
    start.summary = '';
    return pass;
  }
  const summary = `[admission] ${pass.admitted.length} installed app${pass.admitted.length === 1 ? '' : 's'} admitted;`
    + (pass.waiting.length ? ` waiting for another operation: ${pass.waiting.join(', ')};` : '')
    + (pass.failed.length ? ` failed: ${pass.failed.map(failure => failure.appId).join(', ')};` : '')
    + ' these stay pending and are tried again';
  const key = `${pass.waiting.join(',')}|${pass.failed.map(failure => failure.appId).join(',')}`;
  if (start.summary !== key) console.log(summary);
  start.summary = key;
  return pass;
}

/** An app with the routes the gateway has for it, each behind the gate. */
interface GatedApp { metadata: InstallMetadata; routes: Array<{ host: string; pathPrefix: string }> }

/** The fail-closed gate in Caddy for these apps' routes; returns each app with its routes. */
async function gateInstalledRoutes(installed: InstallMetadata[]): Promise<GatedApp[]> {
  const config = await getConfig();
  // One read for all apps. Without it no app's routes are known for sure, so nothing is bound yet.
  const instances = await listInstancesByName();
  if (!instances) throw new Error('The containers could not be read');
  const gate = await admissionForwardAuth();
  const controlDials = await currentControlPanelDials();
  let changed = false;
  const bindings: GatedApp[] = [];
  for (const metadata of installed) {
    const binding: GatedApp = { metadata, routes: [] };
    bindings.push(binding);
    const addresses = new Set<string>();
    for (const container of metadata.containers || []) {
      addresses.add(container.containerName);
      addresses.add(`${container.containerName}.youeye`);
      // Only a running container has an address the gateway could still send to.
      const instance = instances.get(container.containerName);
      const { address } = instance ? await runningInstanceAddress(instance) : { address: null };
      if (address) addresses.add(address);
    }
    for (const server of Object.values(config.apps?.http?.servers || {})) {
      for (const route of server.routes || []) {
        const grantHandlers = scopedGrantHandlers(route);
        if (grantHandlers) {
          if (!isDeepStrictEqual(route.handle, grantHandlers)) {
            route.handle = grantHandlers;
            changed = true;
          }
          continue;
        }
        const hosts = route.match?.flatMap(match => match.host || []) || [];
        // Exact names from the install record only: its hostname, or an upstream that is one of
        // its recorded containers (by name or current address).
        const belongs = hosts.includes(`${metadata.subdomain}.${metadata.domain}`)
          || route.handle?.some((handler: any) => handler.handler === 'reverse_proxy'
            && handler.upstreams?.some((upstream: any) => addresses.has(upstream.dial?.split(':')[0])));
        if (!belongs || !hosts.length) continue;
        const prefixes = route.match?.flatMap(match => match.path || ['/*']) || ['/*'];
        binding.routes.push(...hosts.flatMap(host =>
          prefixes.map(prefix => ({ host, pathPrefix: prefix.replace(/\/\*$/, '') || '/' }))));
        const existing = route.handle || [];
        const applicationHandlers = existing.filter((handler: any) => handler.handler !== 'headers'
          || !handler.request?.delete?.includes('X-YouEye-User')).filter((handler: any) =>
          !(handler.handler === 'reverse_proxy' && handler.rewrite?.uri === '/forward-auth/caddy'));
        const handlers = [
          { handler: 'headers', request: { delete: ['X-YouEye-App', 'X-YouEye-User', ...ADMISSION_HEADERS] } },
          buildForwardAuthHandler(gate.upstreamDial, gate.uri, gate.copyHeaders), ...applicationHandlers,
        ];
        // Compared as Caddy keeps them: keys sorted, and the forward-auth check to YouEye ID with the retry every
        // write gives it (`setConfig`). Compared as built, they never matched and every start rewrote Caddy.
        applyControlPanelRetry(handlers, controlDials);
        if (canonicalJSON(existing) !== canonicalJSON(handlers)) {
          route.handle = handlers;
          changed = true;
        }
      }
    }
  }
  // Install the fail-closed gate first. A missing owner, unresolved resource or
  // failed registry write then yields denial rather than retaining an old gate.
  if (changed) {
    await setConfig(config);
    const applied = await getConfig();
    if (!isDeepStrictEqual(applied.apps?.http?.servers, config.apps?.http?.servers)) {
      throw new Error('Installed admission routes did not read back from the gateway');
    }
  }
  return bindings;
}

/** `before`: SQL that runs first, in the same transaction. */
async function retainAdmissionOnUninstallHere(appId: string, keepData: boolean, before = '') {
  await ensureIdentitySchema();
  const policy = await getAdmissionPolicy(appId);
  if (!policy) throw new Error('Application ownership must be resolved before cleanup');
  await command(`BEGIN;
    SELECT pg_advisory_xact_lock(hashtext('youeye-admission-lifecycle'));
    ${before}
    UPDATE admission_policies SET state = ${sql(keepData ? 'retained' : 'deleted')},
      revision = revision + 1, updated_at = now()
      WHERE app_id = ${sql(appId)} AND state <> ${sql(keepData ? 'retained' : 'deleted')};
    UPDATE admission_resources SET state = ${sql(keepData ? 'retained' : 'deleted')},
      declaration = jsonb_set(declaration, '{state}', ${sql(JSON.stringify(keepData ? 'retained' : 'deleted'))}::jsonb)
      WHERE installation_id = ${sql(policy.installationId)}::uuid AND state <> 'quarantined';
    DELETE FROM admission_routes WHERE installation_id = ${sql(policy.installationId)}::uuid;
    DELETE FROM admission_gate_bypass WHERE installation_id = ${sql(policy.installationId)}::uuid;
    COMMIT;`);
  clearForwardAuthCaches();
}

/** A new install closes the open record of an earlier installation, remembering it (`keepAbandonedRecordSql`). */
async function closeAbandonedAdmissionHere(appId: string): Promise<void> {
  await retainAdmissionOnUninstallHere(appId, false, keepAbandonedRecordSql(appId));
}

/** That install failed and left nothing: the record is put back. False when there is none to put back. */
async function putBackAbandonedAdmissionHere(appId: string): Promise<boolean> {
  await ensureIdentitySchema();
  const { ctes, output } = putBackAbandonedRecordSql(appId);
  const back = await identityLockedStatementRows<{ installation_id: string }>('youeye-admission-lifecycle', ctes, output);
  if (back.length) clearForwardAuthCaches();
  return back.length > 0;
}

/**
 * A fresh install that never finished: not a backup restore or a retained-data adoption (those set
 * recoveryPreserveData). It holds no user data, so its cleanup needs no data-ownership records, which are only
 * written at finalize (bindInstalledAdmission).
 */
export function isUnfinishedFreshInstall(metadata: InstallMetadata): boolean {
  return metadata.lifecycleState === 'installing' && metadata.recoveryPreserveData !== true;
}

export async function verifyAdmissionCleanup(metadata: InstallMetadata, keepData: boolean, restoreReplacement = false,
  missingRoots?: ReadonlyMap<string, string>) {
  const policy = await getAdmissionPolicy(metadata.appId);
  if (isUnfinishedFreshInstall(metadata)) {
    // Identity must still match exactly: the recorded installation id, the policy (if it was created) and the app
    // and installation tags on every runtime and volume that exists. Absent ones were never created.
    if (!metadata.installationId || (policy && policy.installationId !== metadata.installationId)) {
      throw new Error('Cleanup requires the matching immutable installation identity');
    }
    const { verifyUnfinishedRuntime } = await import('./runtime-ownership');
    for (const container of metadata.containers || []) {
      await verifyUnfinishedRuntime(metadata.appId, metadata.installationId, container.containerName);
    }
    const { verifyUnfinishedInstallStorage } = await import('@/lib/market/storage');
    await verifyUnfinishedInstallStorage(metadata.storageVolumes || [], metadata.installationId);
    return;
  }
  if (!policy || metadata.installationId !== policy.installationId) {
    throw new Error('Cleanup requires the matching immutable installation identity');
  }
  const resources = await installationResources(policy.installationId);
  if (!keepData && resources.some(r => r.state === 'quarantined')) {
    throw new Error('Quarantined data requires a separate explicit disposition');
  }
  for (const container of metadata.containers || []) {
    const resource = resources.find(r => r.resource_id === `runtime:${container.containerName}`);
    if (!resource) throw new Error('Cleanup runtime has unresolved data ownership');
    const { runtimeExists } = await import('./retained-runtime');
    const checkpoint = missingRoots?.get(container.containerName);
    if (checkpoint) {
      if (await runtimeExists(container.containerName)) throw new Error('Runtime changed during recovery');
      await verifyRuntimeOwnership({ appId: metadata.appId, installationId: policy.installationId,
        ownerId: resource.owner_id, name: checkpoint });
    } else if (keepData && !await runtimeExists(container.containerName)) {
      if (metadata.removalRoots?.map.state === 'ready') {
        const { retainedBinding, validateRetainedMetadata } = await import('./retained-data');
        const { verifyRetainedRuntime } = await import('./retained-runtime');
        validateRetainedMetadata({ ...metadata, retainedRoots: metadata.removalRoots.map });
        const root = metadata.removalRoots.map.roots.find(r => r.sourceName === container.containerName);
        if (!root || root.ownerId !== resource.owner_id) throw new Error('Removal root ownership changed');
        await verifyRetainedRuntime(retainedBinding(metadata, root));
        continue;
      }
      const { verifyPreviouslyRetainedRoot } = await import('./retained-data');
      // A keep-data retry whose containers are missing (a delete-data attempt deleted them, or they were lost):
      // there is no copy of them to keep, only the volumes. Say how to finish instead of "Missing retained root
      // recovery map", and what that leaves: the volumes for manual recovery only.
      if (!await readRetainedInstallMetadata(metadata.appId)) {
        throw new Error(`The containers of ${metadata.appId} are missing, so there is no copy of them to keep; its `
          + `volumes are still on this box. Finish the removal with: youeye app remove ${metadata.appId} --force `
          + `--keep-data. That keeps the volumes for manual recovery only: no record of them is kept, and a new `
          + `install of ${metadata.appId} is refused until they are deleted.`);
      }
      await verifyPreviouslyRetainedRoot(metadata, container.containerName);
    } else {
      // Validated restore replacement, and the retry of a delete-data uninstall that already
      // deleted some containers (cleanupPending), may resume after deletion. Only an exact
      // Incus 404 is accepted; policy, resource and volume ownership still apply.
      await verifyRuntimeOwnership({ appId: metadata.appId, installationId: policy.installationId,
        ownerId: resource.owner_id, name: container.containerName },
      !keepData && (restoreReplacement || metadata.cleanupPending === true));
    }
  }
  for (const volume of metadata.storageVolumes || []) {
    if (volume.attachmentOnly || volume.sharedGroup) continue;
    if (volume.installationId !== policy.installationId || !resources.some(r =>
      r.resource_id === `volume:${volume.name}` && r.owner_id === volume.dataOwnerId)) {
      throw new Error('Cleanup volume has unknown or foreign data ownership');
    }
  }
  const { verifyAppStorageOwnership } = await import('@/lib/market/storage');
  await verifyAppStorageOwnership(metadata.storageVolumes || []);
  if ((missingRoots || keepData) && metadata.databaseMode === 'shared') {
    const database = resources.find(r => r.resource_id === `database:${metadata.databaseName}`);
    if (!database || database.declaration?.installationId !== policy.installationId
      || database.declaration.appId !== metadata.appId || database.owner_id !== database.declaration.ownerId) {
      throw new Error('Cleanup database has unknown or foreign data ownership');
    }
  }
}

// ─── YouEye ID's rows (lib/identity/internal-api.ts): each runs in YouEye ID. Caddy, Incus, the install records and
// the app locks above stay the Control Panel's.

async function addMachineCallbackHere(installationId: string, host: string, path: string, method: string): Promise<void> {
  await ensureIdentitySchema();
  await command(`INSERT INTO admission_machine_callbacks (installation_id, host, path, method)
    VALUES (${sql(installationId)}::uuid, ${sql(host)}, ${sql(path)}, ${sql(method)})
    ON CONFLICT DO NOTHING`);
}

/** The share of a shared-group mount, made for `ownerId` when new; a deleted one is not made again. */
async function ensureShareHere(shareKey: string, ownerId: string): Promise<{ id: string; owner_id: string }> {
  await ensureIdentitySchema();
  await command(`INSERT INTO admission_shares (share_key, owner_id)
    VALUES (${sql(shareKey)}, ${sql(ownerId)}::uuid)
    ON CONFLICT (share_key) DO NOTHING`);
  const [share] = await rows<{ id: string; owner_id: string }>(`
    SELECT id::text, owner_id::text FROM admission_shares
    WHERE share_key = ${sql(shareKey)} AND deleted_at IS NULL`);
  if (!share) throw new Error('Deleted share identity cannot be recreated');
  return share;
}

/** A recorded resource's data owner; null when the resource is not recorded. */
async function resourceOwnerHere(installationId: string, resourceId: string): Promise<{ ownerId: string } | null> {
  await ensureIdentitySchema();
  const [row] = await rows<{ owner_id: string }>(`SELECT owner_id::text FROM admission_resources
    WHERE installation_id = ${sql(installationId)}::uuid AND resource_id = ${sql(resourceId)}`);
  return row ? { ownerId: row.owner_id } : null;
}

/** Who installed the app, by its newest baseline audit record (an app removed with its data starts a new one). */
async function installBaselineActorHere(installationId: string): Promise<string | null> {
  await ensureIdentitySchema();
  const [baseline] = await rows<{ actor_id: string }>(`SELECT actor_id::text FROM admission_audit
    WHERE installation_id = ${sql(installationId)}::uuid AND action IN ('owner_only_baseline', 'install_baseline')
    ORDER BY id DESC LIMIT 1`);
  return baseline?.actor_id ?? null;
}

async function installationResourcesHere(installationId: string): Promise<Array<{ resource_id: string; owner_id: string; state: string; declaration: ResourceOwnership }>> {
  await ensureIdentitySchema();
  return rows<{ resource_id: string; owner_id: string; state: string; declaration: ResourceOwnership }>(`
    SELECT resource_id, owner_id::text, state, declaration FROM admission_resources
    WHERE installation_id = ${sql(installationId)}::uuid`);
}

export const retainAdmissionOnUninstall = identityOperation('admission.retainAdmissionOnUninstall', retainAdmissionOnUninstallHere);
export const closeAbandonedAdmission = identityOperation('admission.closeAbandonedAdmission', closeAbandonedAdmissionHere);
export const putBackAbandonedAdmission = identityOperation('admission.putBackAbandonedAdmission', putBackAbandonedAdmissionHere);
export const installationResources = identityOperation('admission.installationResources', installationResourcesHere);
const addMachineCallback = identityOperation('admission.addMachineCallback', addMachineCallbackHere);
const ensureShare = identityOperation('admission.ensureShare', ensureShareHere);
const resourceOwner = identityOperation('admission.resourceOwner', resourceOwnerHere);
const installBaselineActor = identityOperation('admission.installBaselineActor', installBaselineActorHere);
