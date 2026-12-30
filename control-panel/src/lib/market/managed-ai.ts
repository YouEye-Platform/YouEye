import { readInstallMetadata, saveInstallMetadata } from './metadata';
import { randomUUID } from 'crypto';
import type { AppManifest, InstallConfig, InstallMetadata, StorageVolumeMeta, VariableContext } from './types';
import { readInstalledAppManifest } from './frozen-manifest';
import { buildCanonicalContext, generateAppToken, resolveEnvMapping } from './platform-env';
import { resolveUpdateTemplate, withSignInOff } from './update-configuration';
import { readAppInputs } from './app-inputs';
import { enforceConfigFilePermissions, writeConfigFileToStorage } from './config-writer';
import { getAppBridgeGatewayIP } from '@/lib/incus/app-network';
import { restartContainerAndWait } from '@/lib/infrastructure/oci-deployer';
import { containerTargets, orderContainers } from '@/lib/apps/container-order';
import {
  addSystemProxyDevices,
  applyAppEgressAcl,
  appReachOf,
  getSystemServices,
  removeSystemProxyServiceDevices,
} from '@/lib/incus/app-network';
import { incusDownloadFile, incusInspectInstanceFile, incusRequest, incusUploadFile } from '@/lib/incus/server';
import { deleteAppSecret, readAppSecret, writeAppSecret } from '@/lib/infrastructure/secrets';
import {
  acknowledgePointerCredential,
  archivePointerManagedApp,
  archivePointerManagedAppIfPresent,
  changePointerManagedAppGroup,
  ensurePointerManagedApp,
  listPointerActorGroups,
  readPointerManagedApp,
  readPointerModelKinds,
  setPointerManagedAppEnabled,
  takeOverPointerManagedApp,
  type PointerManagedInstallation,
} from '@/lib/pointer/managed-apps';
import type { PointerLifecycleActor } from '@/lib/identity/tokens';
import { getClient, getUserById } from '@/lib/identity/store';
import { withAppLifecycle } from './update-admission';
import { setEnvFileValues } from './app-inputs-settings';
import { aiTurnedOff } from './ai-switch';
import { ENVIRONMENT_BASE_PREFIX, ownEnvironmentPatch } from '../bridges/environment-base';
import {
  aiModelsField, aiModelsFromGroup, appAIJobs, appAIJobStatus, containerAITemplates, leftoverAINames, namesAI, readAIModels, type AIModels,
} from './ai-jobs';
import { aiModelName, firstAIJobModel, groupHasChatModel, readAIJobs, type AIJobKind } from '../pointer/model-jobs';
import { ManagedAIRefusalError } from './managed-ai-refusal';

function managedAIIconUrl(manifest: AppManifest): string | undefined {
  const value = manifest.metadata.iconUrl;
  if (!value) return undefined;
  return /^https:\/\//.test(value) || value.startsWith('/api/market/image?')
    ? value
    : undefined;
}

function containerEntries(meta: InstallMetadata) {
  return meta.containers
    .map((container) => ({ name: container.name, containerName: container.containerName, type: container.type }))
    .filter((container) => Boolean(container.containerName));
}

function connectionFromInstallation(
  ownerUserId: string,
  installation: PointerManagedInstallation
): NonNullable<InstallMetadata['aiConnection']> {
  if (!installation.routingOwner || !installation.selectedGroup || !installation.credential) {
    throw new Error('Pointer returned an incomplete managed application record');
  }
  return {
    externalInstallationId: installation.externalInstallationId,
    pointerInstallationId: installation.pointer.installationId,
    pointerInstanceId: installation.pointer.instanceId,
    ownerUserId,
    pointerOwnerId: installation.routingOwner.id,
    modelGroupId: installation.selectedGroup.id,
    groupName: installation.selectedGroup.name,
    keyPreview: installation.credential.preview,
    credentialSecret: 'pointer_api_key',
    defaultModel: 'default',
    state:
      installation.routingOwner.state !== 'active' || installation.drift.codes.includes('routing_owner_unavailable')
        ? 'needs_attention'
        : installation.state === 'active'
          ? 'active'
          : 'disabled',
  };
}

/**
 * The connection as YouEye AI has it now. Why it is off (`turnedOff`) is kept until AI is on for the app again; a record
 * from before 0.14 says it only by its state, which can become another one here.
 */
function refreshedConnection(
  meta: InstallMetadata,
  ownerUserId: string,
  installation: PointerManagedInstallation,
): NonNullable<InstallMetadata['aiConnection']> {
  const connection = connectionFromInstallation(ownerUserId, installation);
  if (installation.state === 'active') return connection;
  const before = meta.aiConnection!;
  const turnedOff = before.turnedOff
    ?? (before.state === 'disabled' && connection.state !== 'disabled' ? aiTurnedOff(meta) : undefined);
  return turnedOff === undefined ? connection : { ...connection, turnedOff };
}

/**
 * Restart the app's containers one after another, its database first, so its processes read their AI settings and models
 * again. A stopped app stays stopped (false).
 */
async function restartRunningApp(meta: InstallMetadata): Promise<boolean> {
  if (meta.desiredState === 'stopped' || meta.enabled === false) return false;
  for (const { name, role } of orderContainers(containerTargets(meta.containers), 'start')) {
    await restartContainerAndWait(name, 60, { role });
  }
  return true;
}

async function fetchInstalledAIManifest(meta: InstallMetadata): Promise<AppManifest> {
  const manifest = await readInstalledAppManifest(meta.appId);
  if (manifest.capabilities?.ai_api !== true) {
    throw new Error('This application does not declare AI Settings support');
  }
  return manifest;
}

export async function installedAppSupportsManagedAI(appId: string): Promise<boolean> {
  const meta = await readInstallMetadata(appId);
  if (!meta) throw new Error(`Unknown installed app: ${appId}`);
  const manifest = await readInstalledAppManifest(meta.appId);
  return manifest.capabilities?.ai_api === true;
}

/** What an app's AI values are made of. `models`: what it was given besides chat, the record's `aiModels`. */
interface GivenAI {
  credential: string;
  connection: NonNullable<InstallMetadata['aiConnection']>;
  models: AIModels;
}

/** An app's own environment file, inside a container that is not an image's; written also while the app is stopped. */
async function writeAIEnvironmentFile(containerName: string, values: Record<string, string>, leftover: string[]): Promise<void> {
  const file = `/etc/${containerName}.env`;
  const current = await incusInspectInstanceFile(containerName, file) === null ? ''
    : (await incusDownloadFile(containerName, file)).toString('utf8');
  const kept = current.split('\n').filter((line) => !leftover.some((name) => line.startsWith(`${name}=`))).join('\n');
  await incusUploadFile(containerName, file, Buffer.from(setEnvFileValues(kept, values)), { mode: '0600' });
}

/**
 * What the app's AI values and the files that name them are rendered from. Beside the AI values such a template may hold
 * the app's own credentials (its secrets, database password, sign-in client, gateway token) and the owner's `inputs:`:
 * they come from their stores, as at an install. One the box cannot read refuses here, before anything is written.
 */
async function aiRenderContext(
  meta: InstallMetadata, manifest: AppManifest, config: InstallConfig, templates: string[],
): Promise<Partial<VariableContext>> {
  const names = (variable: string) => templates.some((template) => new RegExp(`\\$\\{\\s*${variable}`).test(template));
  const clientId = meta.ssoClientId || meta.ssoSlug;
  const signIn = (meta.hasSSO ?? meta.enableSSO) === true;
  const client = signIn && clientId && names('sso\\.') ? await getClient(clientId) : null;
  const dbPassword = manifest.database && names('database\\.') ? await readAppSecret(meta.appId, 'db_password') : null;
  let context = await buildCanonicalContext(manifest, config,
    clientId && client?.client_secret ? { clientId, clientSecret: client.client_secret, slug: meta.ssoSlug || clientId,
      publicIssuer: client.public_issuer === true } : undefined,
    dbPassword ?? undefined, names('youeye\\.app_token') ? await generateAppToken(meta.appId) : undefined, true);
  const secret: Record<string, string> = {};
  for (const [, name] of templates.join('\n').matchAll(/\$\{\s*secret\.([a-z0-9_]+)\s*\}/g)) {
    const value = await readAppSecret(meta.appId, name);
    if (!value) throw new Error(`${meta.appId}: the box cannot read a secret it uses, ${name}`);
    secret[name] = value;
  }
  context = { ...context, secret, input: await readAppInputs(meta.appId, manifest) };
  if (!signIn) context = withSignInOff(context);
  for (const template of templates) resolveUpdateTemplate(template, context);
  return context;
}

/**
 * Writes the app's AI values, each container's own only (`containerAITemplates`), and the files that name them, then
 * restarts the app unless it is stopped. Without `given` they are what an app without AI has.
 */
async function applyAIEnvironment(
  meta: InstallMetadata,
  manifest: AppManifest,
  actor: PointerLifecycleActor,
  given: GivenAI | null,
) {
  const gateway = await getAppBridgeGatewayIP(meta.appId);
  if (!gateway) throw new Error('The application network gateway is unavailable');
  const config: InstallConfig = {
    appId: meta.appId,
    subdomain: meta.subdomain,
    domain: meta.domain,
    aiSettings: given ? {
      enabled: true,
      modelGroupId: given.connection.modelGroupId,
      ownerUserId: actor.id,
      ownerDisplayName: actor.name,
      runtimeCredential: given.credential,
    } : { enabled: false },
    aiModels: given?.models,
  };
  const containers = containerEntries(meta);
  const aiFiles = manifest.configFiles.filter((file) => namesAI([file.path, file.template]));
  if (!aiFiles.length && !containers.some(({ name }) => Object.keys(containerAITemplates(manifest, name)).length)) {
    throw new Error('The application manifest has no AI environment mapping');
  }
  const context = await aiRenderContext(meta, manifest, config, [
    ...aiFiles.flatMap((file) => [file.path, file.template]),
    ...containers.flatMap(({ name }) => Object.values(containerAITemplates(manifest, name))),
  ]);

  await addSystemProxyDevices(
    meta.appId,
    await getSystemServices({
      needsSharedDb: meta.databaseMode === 'shared',
      needsSSO: meta.hasSSO ?? meta.enableSSO,
      needsAI: given !== null,
    })
  );
  await applyAppEgressAcl(
    meta.appId,
    containers.map((container) => container.containerName),
    {
      needsSharedDb: meta.databaseMode === 'shared',
      needsSSO: meta.hasSSO ?? meta.enableSSO,
      needsAI: given !== null,
      ...appReachOf(meta),
    }
  );

  for (const container of containers) {
    const environment = resolveEnvMapping(containerAITemplates(manifest, container.name), context);
    const leftover = leftoverAINames(manifest, container.name);
    if (container.type === 'lxd') {
      if (!Object.keys(environment).length && !leftover.length) continue;
      await writeAIEnvironmentFile(container.containerName, environment, leftover);
    } else {
      const response = await incusRequest<{ config?: Record<string, string> }>(
        'GET',
        `/1.0/instances/${container.containerName}`
      );
      if (response.type === 'error') throw new Error('The application container configuration is unavailable');
      const held = response.metadata?.config ?? {};
      const patch = {
        // The app's own values: one a connection sets keeps the connection's (bridges/environment-base.ts).
        ...ownEnvironmentPatch(held, Object.fromEntries(
          Object.entries(environment).map(([name, value]) => [`environment.${name}`, value]))),
        // An empty value takes the name out; under a connection's value, the app has none of its own.
        ...Object.fromEntries(leftover.flatMap((name): [string, string][] => held[ENVIRONMENT_BASE_PREFIX + name]
          ? [[ENVIRONMENT_BASE_PREFIX + name, 'null']]
          : Object.hasOwn(held, `environment.${name}`) ? [[`environment.${name}`, '']] : [])),
      };
      if (!Object.keys(patch).length) continue;
      const updated = await incusRequest(
        'PATCH',
        `/1.0/instances/${container.containerName}`,
        { config: patch }
      );
      if (updated.type === 'error') throw new Error('The application AI environment could not be updated');
    }
  }

  const updatedConfigFiles: Array<{
    containerName: string;
    configFile: AppManifest['configFiles'][number];
    volumes?: StorageVolumeMeta[];
  }> = [];
  for (const configFile of aiFiles) {
    const target = containers.find((container) => container.name === configFile.container);
    if (!target) throw new Error('The application configuration targets an unknown container');
    await writeConfigFileToStorage(
      target.containerName,
      configFile,
      context,
      target.type === 'oci'
        ? meta.storageVolumes?.filter((volume) => volume.containerName === target.containerName)
        : undefined,
    );
    updatedConfigFiles.push({
      containerName: target.containerName,
      configFile,
      volumes: target.type === 'oci'
        ? meta.storageVolumes?.filter((volume) => volume.containerName === target.containerName)
        : undefined,
    });
  }

  if (await restartRunningApp(meta)) {
    for (const configFile of updatedConfigFiles) {
      await enforceConfigFilePermissions(configFile.containerName, configFile.configFile, context, configFile.volumes);
    }
  }
}

export async function getManagedAIStatus(
  appId: string,
  actor: PointerLifecycleActor
) {
  const first = await readManagedAIStatus(appId, actor);
  // Something changed the connection while YouEye AI was asked: it is asked once more.
  return first.current ? first.status : (await readManagedAIStatus(appId, actor)).status;
}

/** YouEye AI is asked before the app's lock is taken: one that is slow to answer never holds up the app's own work. */
async function readManagedAIStatus(appId: string, actor: PointerLifecycleActor) {
  const asked = await readInstallMetadata(appId);
  if (!asked) throw new Error(`Unknown installed app: ${appId}`);
  const manifest = await fetchInstalledAIManifest(asked);
  const [groups, modelKinds, installation] = await Promise.all([
    listPointerActorGroups(actor).then((items) => items.map((group) => ({ ...group, jobs: readAIJobs(group.jobs) }))),
    readPointerModelKinds(actor).catch(() => null),
    asked.aiConnection ? readPointerManagedApp(asked.aiConnection.externalInstallationId, actor) : null,
  ]);
  return withAppLifecycle(appId, async () => {
    const meta = await readInstallMetadata(appId);
    if (!meta) throw new Error(`Unknown installed app: ${appId}`);
    const current = JSON.stringify(meta.aiConnection) === JSON.stringify(asked.aiConnection);
    const common = {
      supported: true, groups, appJobs: appAIJobs(manifest), modelKinds,
      // The search model its data was made with stays, whatever group it is connected to next.
      keptEmbedding: readAIModels(meta.aiModels).embedding ?? null,
    };
    if (!meta.aiConnection || !installation) {
      return { current, status: { ...common, enabled: false, connection: null, installation: null, jobs: null } };
    }
    if (current) {
      const connection = refreshedConnection(meta, meta.aiConnection.ownerUserId, installation);
      if (JSON.stringify(connection) !== JSON.stringify(meta.aiConnection)) {
        meta.aiConnection = connection;
        await saveInstallMetadata(meta);
      }
    }
    return { current, status: {
      ...common,
      enabled: aiSwitchOn(meta),
      connection: meta.aiConnection,
      installation,
      // What the app has, by the group of whoever connected it: another administrator's groups are not that one.
      jobs: appAIJobStatus(common.appJobs, meta.aiModels, readAIJobs(installation.selectedGroup?.jobs)),
    } };
  });
}

/**
 * The app's AI switch as a person left it, also while whoever connected the app is away (`needs_attention`). An older
 * YouEye turned the key of an app it stopped off, and the app's next start turns it on (lib/apps/lifecycle.ts).
 */
function aiSwitchOn(meta: InstallMetadata): boolean {
  const connection = meta.aiConnection;
  if (!connection) return false;
  if (connection.state === 'active') return true;
  return connection.turnedOff !== true
    && (connection.state === 'needs_attention' || meta.enabled === false || meta.desiredState === 'stopped');
}

/** Records what the app was given; nothing besides chat leaves the field out. */
function recordAIModels(meta: InstallMetadata, models: AIModels): void {
  delete meta.aiModels;
  Object.assign(meta, aiModelsField(models));
}

/** Every app needs a chat model: turning AI on and picking another group ask for one. A group of others is Pointer's to refuse. */
async function assertGroupChats(actor: PointerLifecycleActor, groupId: string): Promise<void> {
  const group = (await listPointerActorGroups(actor)).find((candidate) => candidate.id === groupId);
  if (group && !groupHasChatModel(group)) throw new ManagedAIRefusalError('ai-no-model', 'connect');
}

export async function enableManagedAI(
  appId: string,
  actor: PointerLifecycleActor,
  groupId: string
) {
  return withAppLifecycle(appId, () => enableManagedAILocked(appId, actor, groupId));
}

/** After a change that failed: the values the app had before it (`given`, null: without AI), and it starts with them. */
async function putAIEnvironmentBack(
  meta: InstallMetadata, manifest: AppManifest, actor: PointerLifecycleActor, given: GivenAI | null,
): Promise<void> {
  await applyAIEnvironment(meta, manifest, actor, given).catch((error: unknown) => {
    console.error(`[managed-ai] ${meta.appId}: its earlier AI values could not be put back:`, error instanceof Error ? error.message : error);
  });
}

/** An app connected again after a restore. */
interface ConnectedAgain {
  /** It gets what it had, never a new job. */
  models: AIModels;
  /** Its key is off before the app starts with it; `turnedOff`: why, as in the record. */
  off?: { turnedOff?: boolean };
}

async function enableManagedAILocked(
  appId: string,
  actor: PointerLifecycleActor,
  groupId: string,
  again?: ConnectedAgain
) {
  const meta = await readInstallMetadata(appId);
  if (!meta) throw new Error(`Unknown installed app: ${appId}`);
  const manifest = await fetchInstalledAIManifest(meta);
  if (meta.aiConnection) {
    const credential = await readAppSecret(appId, 'pointer_api_key');
    if (!credential) throw new Error('The protected application AI credential needs recovery');
    let installation = await readPointerManagedApp(meta.aiConnection.externalInstallationId, actor);
    if (installation.routingOwner?.externalSubject !== actor.id) {
      throw new Error('Take over this app’s AI connection before enabling it');
    }
    await assertGroupChats(actor, groupId);
    if (installation.selectedGroup?.id !== groupId) {
      installation = await changePointerManagedAppGroup({
        actor,
        externalInstallationId: meta.aiConnection.externalInstallationId,
        groupId,
      });
    }
    const models = aiModelsFromGroup(manifest, installation.selectedGroup, meta.aiModels);
    // The key first: an app reads its models as it starts, and with the key still off it got none until its next restart.
    const wasOn = installation.state === 'active';
    let writing = false;
    try {
      installation = await setPointerManagedAppEnabled(meta.aiConnection.externalInstallationId, true, actor);
      // Re-enabling an existing connection must also converge its current AI
      // mapping, including distinct utility aliases, without replacing its key.
      writing = true;
      await applyAIEnvironment(meta, manifest, actor,
        { credential, connection: connectionFromInstallation(actor.id, installation), models });
    } catch (error) {
      // Not on after all: the key goes off again, unless AI was on before.
      if (!wasOn) {
        await setPointerManagedAppEnabled(meta.aiConnection.externalInstallationId, false, actor)
          .catch((failure: unknown) => console.warn(`[managed-ai] ${appId}: its AI key could not be turned off again: ${
            failure instanceof Error ? failure.message : String(failure)}`));
      }
      if (writing) {
        await putAIEnvironmentBack(meta, manifest, actor,
          { credential, connection: meta.aiConnection, models: readAIModels(meta.aiModels) });
      }
      throw error;
    }
    recordAIModels(meta, models);
    meta.aiConnection = connectionFromInstallation(actor.id, installation);
    await saveInstallMetadata(meta);
    return meta.aiConnection;
  }

  const groups = await listPointerActorGroups(actor);
  const group = groups.find((candidate) => candidate.id === groupId);
  if (!group || group.enabledModelCount === 0) throw new Error('The selected AI model group is unavailable');
  if (!again && !groupHasChatModel(group)) throw new ManagedAIRefusalError('ai-no-model', 'connect');
  const models = again?.models ?? aiModelsFromGroup(manifest, group, meta.aiModels);
  // What an earlier try that was cut off left in YouEye AI: nothing holds its key.
  if (meta.aiConnectionPending) {
    await archivePointerManagedAppIfPresent(meta.aiConnectionPending.externalInstallationId).catch((error: unknown) =>
      console.warn(`[managed-ai] ${appId}: an AI connection that was never finished stays in YouEye AI: ${error instanceof Error ? error.message : String(error)}`));
  }
  const externalInstallationId = `market:${appId}:${randomUUID()}`;
  meta.aiConnectionPending = { externalInstallationId, ownerUserId: actor.id };
  await saveInstallMetadata(meta);
  let provisioned = false;
  let writing = false;
  try {
    const ensured = await ensurePointerManagedApp({
      actor,
      externalInstallationId,
      appId,
      displayName: manifest.metadata.name,
      appVersion: manifest.version,
      groupId,
      iconUrl: managedAIIconUrl(manifest),
    });
    provisioned = true;
    const delivery = ensured.credentialDelivery;
    if (!delivery?.credential) throw new Error('Pointer did not provide the application credential');
    await writeAppSecret(appId, 'pointer_api_key', delivery.credential);
    if (await readAppSecret(appId, 'pointer_api_key') !== delivery.credential) {
      throw new Error('The protected application credential did not read back exactly');
    }
    await acknowledgePointerCredential({ actor, externalInstallationId, deliveryId: delivery.id });
    const activated = again?.off
      ? await setPointerManagedAppEnabled(externalInstallationId, false, actor)
      : await readPointerManagedApp(externalInstallationId, actor);
    const connection = { ...connectionFromInstallation(actor.id, activated),
      ...(again?.off?.turnedOff === undefined ? {} : { turnedOff: again.off.turnedOff }) };
    writing = true;
    await applyAIEnvironment(meta, manifest, actor, { credential: delivery.credential, connection, models });
    meta.aiConnection = connection;
    recordAIModels(meta, models);
    delete meta.aiConnectionPending;
    await saveInstallMetadata(meta);
    return connection;
  } catch (error) {
    if (provisioned) await archivePointerManagedApp(externalInstallationId, actor).catch(() => undefined);
    await deleteAppSecret(appId, 'pointer_api_key').catch(() => undefined);
    // Its key opens nothing any more: the app goes on as one without AI.
    if (writing) await putAIEnvironmentBack(meta, manifest, actor, null);
    await removeSystemProxyServiceDevices(appId, ['pointer-inference-proxy']).catch(() => undefined);
    delete meta.aiConnectionPending;
    await saveInstallMetadata(meta).catch(() => undefined);
    throw error;
  }
}

export interface ManagedAITurnedOff {
  connection: NonNullable<InstallMetadata['aiConnection']>;
  /** AI is off, but the app could not be restarted: until it is, it still shows the AI it had. */
  restartFailed?: true;
}

export async function disableManagedAI(appId: string, actor: PointerLifecycleActor): Promise<ManagedAITurnedOff> {
  return withAppLifecycle(appId, () => disableManagedAILocked(appId, actor));
}

async function disableManagedAILocked(appId: string, actor: PointerLifecycleActor): Promise<ManagedAITurnedOff> {
  const meta = await readInstallMetadata(appId);
  if (!meta?.aiConnection) throw new Error('This app has no AI Settings connection');
  const installation = await setPointerManagedAppEnabled(
    meta.aiConnection.externalInstallationId,
    false,
    actor
  );
  const connection = { ...connectionFromInstallation(meta.aiConnection.ownerUserId, installation), turnedOff: true as const };
  meta.aiConnection = connection;
  await saveInstallMetadata(meta);
  // The app keeps its AI values (turning AI on again needs them), but its models were read as it started.
  try {
    await restartRunningApp(meta);
    return { connection };
  } catch (error) {
    console.error(`[managed-ai] ${appId}: AI is off, but the app could not be restarted:`, error);
    return { connection, restartFailed: true };
  }
}

export async function changeManagedAIGroup(
  appId: string,
  actor: PointerLifecycleActor,
  groupId: string
) {
  return withAppLifecycle(appId, () => changeManagedAIGroupLocked(appId, actor, groupId));
}

async function changeManagedAIGroupLocked(
  appId: string,
  actor: PointerLifecycleActor,
  groupId: string
) {
  const meta = await readInstallMetadata(appId);
  if (!meta?.aiConnection) throw new Error('This app has no AI Settings connection');
  await assertGroupChats(actor, groupId);
  const installation = await changePointerManagedAppGroup({
    actor,
    externalInstallationId: meta.aiConnection.externalInstallationId,
    groupId,
  });
  meta.aiConnection = refreshedConnection(meta, meta.aiConnection.ownerUserId, installation);
  await saveInstallMetadata(meta);
  return meta.aiConnection;
}

export async function takeOverManagedAI(
  appId: string,
  actor: PointerLifecycleActor,
  groupId: string
) {
  return withAppLifecycle(appId, () => takeOverManagedAILocked(appId, actor, groupId));
}

async function takeOverManagedAILocked(
  appId: string,
  actor: PointerLifecycleActor,
  groupId: string
) {
  const meta = await readInstallMetadata(appId);
  if (!meta?.aiConnection) throw new Error('This app has no AI Settings connection');
  const installation = await takeOverPointerManagedApp({
    actor,
    externalInstallationId: meta.aiConnection.externalInstallationId,
    groupId,
  });
  meta.aiConnection = refreshedConnection(meta, actor.id, installation);
  await saveInstallMetadata(meta);
  return meta.aiConnection;
}

/**
 * Gives a connected app jobs its model group has models for now, or another embedding model: the buttons of its AI
 * settings. It writes the app's values, restarts it once and then records them; a stopped app gets the values and stays
 * stopped. When that fails, the values go back to what they were.
 */
export async function giveManagedAIJobs(
  appId: string,
  actor: PointerLifecycleActor,
  jobs: AIJobKind[],
  embeddingModel?: string
) {
  return withAppLifecycle(appId, async () => {
    const meta = await readInstallMetadata(appId);
    if (!meta?.aiConnection) throw new Error('This app has no AI Settings connection');
    const manifest = await fetchInstalledAIManifest(meta);
    const installation = await readPointerManagedApp(meta.aiConnection.externalInstallationId, actor);
    if (installation.routingOwner?.externalSubject !== actor.id) {
      throw new Error('Take over this app’s AI connection before changing what it uses');
    }
    if (!aiSwitchOn(meta)) throw new Error('Turn on AI Settings for this app first');
    const credential = await readAppSecret(appId, 'pointer_api_key');
    if (!credential) throw new Error('The protected application AI credential needs recovery');
    const offered = readAIJobs(installation.selectedGroup?.jobs);
    const uses = appAIJobs(manifest);
    const before = readAIModels(meta.aiModels);
    const models = { ...before };
    for (const kind of jobs) {
      if (kind === 'chat' || !uses.includes(kind) || !firstAIJobModel(offered, kind)) {
        throw new Error('The model group has no model for this any more');
      }
      if (kind !== 'embedding') models[kind] = 'default';
      else {
        // The one the person was shown: a search index is built again for it.
        const chosen = offered?.find((job) => job.kind === kind)?.models.find((model) => model.model === aiModelName(embeddingModel));
        if (!chosen) throw new Error('The model group does not have this embedding model any more');
        models.embedding = chosen.model;
      }
    }
    const connection = connectionFromInstallation(meta.aiConnection.ownerUserId, installation);
    try {
      await applyAIEnvironment(meta, manifest, actor, { credential, connection, models });
    } catch (error) {
      await putAIEnvironmentBack(meta, manifest, actor, { credential, connection, models: before });
      throw error;
    }
    recordAIModels(meta, models);
    await saveInstallMetadata(meta);
    return meta.aiConnection;
  });
}

/** Whose connection an app gets again, and in which group: the one it had, or its owner's default group when that is gone. */
async function ownerAndGroup(
  appId: string,
  choice: { ownerUserId: string; modelGroupId: string },
): Promise<{ actor: PointerLifecycleActor; groupId: string }> {
  const user = await getUserById(choice.ownerUserId);
  if (!user?.is_active) throw new Error(`The owner of ${appId}'s AI connection is not on this server`);
  const actor: PointerLifecycleActor = { id: user.id, name: user.name || user.username, isAdmin: user.is_admin };
  const groups = await listPointerActorGroups(actor);
  const group = groups.find((candidate) => candidate.id === choice.modelGroupId && candidate.enabledModelCount > 0)
    ?? groups.find((candidate) => candidate.isDefault && candidate.enabledModelCount > 0);
  if (!group) throw new Error(`No AI model group is available for ${appId}`);
  return { actor, groupId: group.id };
}

/**
 * An app restored from its backup whose AI connection YouEye AI does not have any more (backup/app-restore-ai.ts): a new
 * one, with a new key written into the app. Never fails the restore: null when the app is connected, else why it is back
 * with AI off. `archive`: connections whose keys nothing holds any more.
 */
export async function connectRestoredManagedAI(
  appId: string,
  choice: { on: boolean; ownerUserId: string; modelGroupId: string },
  archive: string[] = [],
): Promise<string | null> {
  return withAppLifecycle(appId, async () => {
    for (const id of archive) {
      await archivePointerManagedAppIfPresent(id).catch((error: unknown) =>
        console.warn(`[managed-ai] ${appId}: its earlier AI connection stays in YouEye AI: ${error instanceof Error ? error.message : String(error)}`));
    }
    try {
      // The backup's key opens nothing any more.
      await deleteAppSecret(appId, 'pointer_api_key');
      const { actor, groupId } = await ownerAndGroup(appId, choice);
      const meta = await readInstallMetadata(appId);
      await enableManagedAILocked(appId, actor, groupId, { models: readAIModels(meta?.aiModels),
        ...(choice.on ? {} : { off: { turnedOff: true } }) });
      return null;
    } catch (error) {
      console.error(`[managed-ai] ${appId}: restored without its AI connection:`, error);
      return error instanceof Error ? error.message : String(error);
    }
  });
}

/**
 * A kept app after a server restore. The restore put the backup's Pointer database back but did not reinstall the
 * app, so the app still holds the AI key it was given last, and Pointer keeps only key hashes. A connection made
 * (or made again) after the backup is unknown to the restored Pointer, and the app's AI requests are refused.
 *
 * - Pointer still has the app's key: the model group and the enabled state the owner chose after the backup are
 *   applied again (the group only while it exists with models).
 * - Otherwise the backup's record (if any) is archived and the app gets a new connection for the same owner, in
 *   its group (or the owner's default group when that one is gone), in the state it had: a new key is written
 *   into the app.
 */
export async function reconcileKeptManagedAI(appId: string): Promise<'none' | 'kept' | 'reconnected'> {
  return withAppLifecycle(appId, async () => {
    const meta = await readInstallMetadata(appId);
    const saved = meta?.aiConnection;
    if (!meta || !saved) return 'none';
    // Also a person's choice whose owner is away since: its state no longer says it.
    const off = saved.state === 'disabled' || aiTurnedOff(meta);
    const credential = await readAppSecret(appId, 'pointer_api_key');
    const current = await readPointerManagedApp(saved.externalInstallationId).catch((error: unknown) => {
      if (error instanceof Error && error.message.includes('(installation_not_found)')) return null;
      throw error;
    });
    if (current && credential && current.app.id === appId && current.state !== 'archived'
      && current.pointer.installationId === saved.pointerInstallationId
      && current.credential && !current.credential.revoked && current.credential.preview === saved.keyPreview) {
      if (current.selectedGroup?.id !== saved.modelGroupId) {
        // The model group the owner chose after the backup. Still there with models: chosen again. Gone (or its owner
        // gone): the restored group stays, which answers the app's requests.
        const user = await getUserById(saved.ownerUserId);
        const actor: PointerLifecycleActor | null = user?.is_active
          ? { id: user.id, name: user.name || user.username, isAdmin: user.is_admin } : null;
        const group = actor && (await listPointerActorGroups(actor))
          .find((candidate) => candidate.id === saved.modelGroupId && candidate.enabledModelCount > 0);
        if (actor && group) {
          await changePointerManagedAppGroup({ actor, externalInstallationId: saved.externalInstallationId, groupId: group.id });
        } else {
          console.warn(`[managed-ai] ${appId}: AI model group ${saved.modelGroupId} is not available; it keeps the restored one`);
        }
      }
      if (off && current.state === 'active') {
        await setPointerManagedAppEnabled(saved.externalInstallationId, false);
      } else if (saved.state === 'active' && current.state === 'disabled') {
        await setPointerManagedAppEnabled(saved.externalInstallationId, true);
      }
      return 'kept';
    }
    const { actor, groupId } = await ownerAndGroup(appId, saved);
    if (current && current.state !== 'archived') await archivePointerManagedApp(saved.externalInstallationId);
    delete meta.aiConnection;
    await saveInstallMetadata(meta);
    // Off as it was: by a person, or by an older YouEye's stop, whose app's next start turns it on.
    await enableManagedAILocked(appId, actor, groupId, { models: readAIModels(meta.aiModels),
      ...(off ? { off: { turnedOff: saved.turnedOff } } : {}) });
    return 'reconnected';
  });
}
