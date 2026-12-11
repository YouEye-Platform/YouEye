import { ensureIdentitySchema, identityCommand as command, identityRows as rows, identitySql as sql } from '@/lib/identity/store';
import { identityOperation } from '@/lib/identity/internal-api';
import { isAppId, isUuid, type ResourceOwnership } from '../../../../shared/admission';

/**
 * Small reads (and one reset) of YouEye ID's admission and copy rows that Control Panel code outside YouEye ID needs:
 * restores, shared folders, app updates, copies. Each is an operation of YouEye ID's internal API
 * (lib/identity/internal-api.ts), so the Control Panel holds no login on YouEye ID's database for them.
 */

function uuid(value: string, what: string): string {
  if (!isUuid(value)) throw new Error(`Invalid ${what}`);
  return value;
}

/** The machine callbacks (signed back-channel logout) an installation may receive on `host`, without a session. */
async function machineCallbacksHere(installationId: string, host: string): Promise<Array<{ method: string; path: string }>> {
  await ensureIdentitySchema();
  return rows<{ method: string; path: string }>(`SELECT method, path FROM admission_machine_callbacks
    WHERE installation_id = ${sql(uuid(installationId, 'installation'))}::uuid AND host = ${sql(host)}`);
}

/** The installation a YouEye ID client is bound to; null when none. */
async function clientInstallationHere(clientId: string): Promise<string | null> {
  await ensureIdentitySchema();
  const [binding] = await rows<{ installation_id: string }>(`SELECT installation_id::text
    FROM admission_clients WHERE client_id = ${sql(clientId)}`);
  return binding?.installation_id ?? null;
}

/** The installation the root route of `host` is bound to; null when none. */
async function routeInstallationHere(host: string): Promise<string | null> {
  await ensureIdentitySchema();
  const [binding] = await rows<{ installation_id: string }>(`SELECT installation_id::text
    FROM admission_routes WHERE host = ${sql(host.toLowerCase())} AND path_prefix = '/'`);
  return binding?.installation_id ?? null;
}

/** Apps whose policy is retained (removed, data kept). */
async function retainedPolicyAppsHere(): Promise<string[]> {
  await ensureIdentitySchema();
  return (await rows<{ app_id: string }>(`SELECT app_id FROM admission_policies WHERE state='retained'`)).map(row => row.app_id);
}

/** The box's current share of a shared-folder group; null when there is none yet. */
async function currentShareHere(group: string): Promise<{ id: string; ownerId: string } | null> {
  await ensureIdentitySchema();
  const [share] = await rows<{ id: string; owner_id: string }>(`SELECT id::text, owner_id::text FROM admission_shares
    WHERE share_key = ${sql(group)} AND deleted_at IS NULL`);
  return share ? { id: share.id, ownerId: share.owner_id } : null;
}

/** Apps whose admission (installed or kept data) still counts the share of `group`. */
async function shareConsumersHere(group: string): Promise<string[]> {
  await ensureIdentitySchema();
  const found = await rows<{ app_id: string }>(`SELECT DISTINCT p.app_id FROM admission_resources r
    JOIN admission_policies p USING (installation_id)
    JOIN admission_shares s ON s.id::text = r.declaration->>'shareId'
    WHERE s.share_key = ${sql(group)} AND r.state <> 'deleted'`);
  return found.map(row => row.app_id).filter(Boolean);
}

/** An app's resources that are not one person's, in a stable order (an app update's security digest). */
async function appWideResourcesHere(appId: string): Promise<Array<{ resource_id: string; declaration: ResourceOwnership; owner_id: string; state: string }>> {
  if (!isAppId(appId)) throw new Error('Invalid app');
  await ensureIdentitySchema();
  return rows(`SELECT r.resource_id, r.declaration, r.owner_id, r.state
    FROM admission_resources r JOIN admission_policies p USING (installation_id)
    WHERE p.app_id = ${sql(appId)} AND r.private_user_id IS NULL ORDER BY r.resource_id`);
}

/** Every resource of an installation with its data owner. */
async function installationOwnersHere(installationId: string): Promise<Array<{ resource_id: string; owner_id: string }>> {
  await ensureIdentitySchema();
  return rows<{ resource_id: string; owner_id: string }>(`SELECT resource_id, owner_id::text FROM admission_resources
    WHERE installation_id = ${sql(uuid(installationId, 'installation'))}::uuid`);
}

/** The Control Panel starts, or a restore put rows back: no projection counts as applied until the UI acknowledges it again. */
async function resetProjectionAcknowledgementsHere(): Promise<void> {
  await ensureIdentitySchema();
  await command(`UPDATE admission_outbox SET acknowledged_revision = 0`);
}

/** Every YouEye ID client, by id (a copy's inventory). */
async function clientIdsHere(): Promise<string[]> {
  await ensureIdentitySchema();
  return (await rows<{ client_id: string }>('SELECT client_id FROM identity_clients ORDER BY client_id')).map(row => row.client_id);
}

/** The fingerprints recorded for a copy request's identity step (none, or one). */
async function copyPreparationsHere(requestId: string): Promise<string[]> {
  await ensureIdentitySchema();
  return (await rows<{ fingerprint: string }>(`SELECT fingerprint FROM identity_copy_preparations
    WHERE request_id = ${sql(requestId)}`)).map(row => row.fingerprint);
}

/** A copy request's completed binding of one app; null when there is none. */
async function completedCopyBindingHere(requestId: string, appId: string): Promise<{
  app_id: string; source_installation_id: string; destination_installation_id: string;
} | null> {
  await ensureIdentitySchema();
  const [binding] = await rows<{ app_id: string; source_installation_id: string; destination_installation_id: string }>(`
    SELECT app_id, source_installation_id::text, destination_installation_id::text FROM admission_copy_bindings
    WHERE request_id = ${sql(requestId)} AND app_id = ${sql(appId)} AND completed_at IS NOT NULL`);
  return binding ?? null;
}

export const machineCallbacks = identityOperation('admission.machineCallbacks', machineCallbacksHere);
export const clientInstallation = identityOperation('admission.clientInstallation', clientInstallationHere);
export const routeInstallation = identityOperation('admission.routeInstallation', routeInstallationHere);
export const retainedPolicyApps = identityOperation('admission.retainedPolicyApps', retainedPolicyAppsHere);
export const currentShare = identityOperation('admission.currentShare', currentShareHere);
export const shareConsumers = identityOperation('admission.shareConsumers', shareConsumersHere);
export const appWideResources = identityOperation('admission.appWideResources', appWideResourcesHere);
export const installationOwners = identityOperation('admission.installationOwners', installationOwnersHere);
export const resetProjectionAcknowledgements = identityOperation('admission.resetProjectionAcknowledgements', resetProjectionAcknowledgementsHere);
export const clientIds = identityOperation('identity.clientIds', clientIdsHere);
export const copyPreparations = identityOperation('identity.copyPreparations', copyPreparationsHere);
export const completedCopyBinding = identityOperation('admission.completedCopyBinding', completedCopyBindingHere);
