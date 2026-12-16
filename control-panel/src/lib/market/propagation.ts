/**
 * Settings Propagation Engine
 *
 * Writes platform settings into installed apps' container environments and restarts what runs, for the apps
 * whose containers do not hold the values yet:
 *   - SMTP settings (SMTP_*) for apps that declare `capabilities.smtp`;
 *   - site name, timezone, locale and platform version (YOUEYE_*) for every app, after a reconfigure, with the values
 *     the manifest gives from the box's time zone (`TZ: ${platform.timezone}`);
 *   - the box's time zone alone (`propagateTimezoneToApps`): YOUEYE_TIMEZONE and those values, after a zone change.
 *
 * The reconfigure engine handles domain/subdomain changes itself.
 */

import { settingsService } from '@/lib/settings';
import { readSmtpPassword } from '@/lib/smtp/secrets';
import { incusRequest } from '@/lib/incus/server';
import { containerState, startContainer, stopContainerOrForce, stopTimeoutSec, waitForRunning } from '@/lib/incus/snapshot';
import { containerTargets, orderContainers } from '@/lib/apps/container-order';
import { listInstalledApps } from './metadata';
import { platformRenderContext, platformVariables } from './platform-env';
import { readInstalledAppManifest } from './frozen-manifest';
import { withAppLifecycle } from './update-admission';
import { resolveVariables } from './variables';
import type { AppManifest, InstallMetadata, VariableContext } from './types';

export interface PropagationResult {
  appsUpdated: string[];
  appsFailed: string[];
  errors: string[];
}

/**
 * Set on a container in the same write as new environment values, and cleared once the container has been stopped
 * (its next start reads them) or restarted. While it is set, the container's process may still run with the old
 * values, whatever its config says: a write whose restart never happened (the Control Panel died, a stop failed, a
 * URL change threw after its first step) is finished by the next propagation instead of being taken for done.
 */
export const ENV_RESTART_PENDING = 'user.youeye.env-restart-pending';

type InstanceConfig = { config?: Record<string, string> };

async function instanceConfig(containerName: string): Promise<Record<string, string>> {
  const instance = await incusRequest<InstanceConfig>('GET', `/1.0/instances/${encodeURIComponent(containerName)}`);
  if (instance.type === 'error') throw new Error(`${containerName}: ${instance.error || instance.status}`);
  return instance.metadata?.config ?? {};
}

async function patchConfig(containerName: string, config: Record<string, string>): Promise<void> {
  const patched = await incusRequest('PATCH', `/1.0/instances/${encodeURIComponent(containerName)}`, { config });
  if (patched.type === 'error') throw new Error(`${containerName}: ${patched.error || patched.status}`);
}

const holds = (current: Record<string, string>, config: Record<string, string>) =>
  Object.entries(config).every(([key, value]) => current[key] === value);

/**
 * Write `config` (environment keys) to one container unless it already holds every value. true: it was written,
 * and the container is marked as waiting for its restart (`clearEnvRestartPending` after the caller's restart).
 */
export async function writeContainerEnvironment(containerName: string, config: Record<string, string>): Promise<boolean> {
  if (holds(await instanceConfig(containerName), config)) return false;
  await patchConfig(containerName, { ...config, [ENV_RESTART_PENDING]: '1' });
  return true;
}

/** Mark a container whose environment was changed by other means (its env file) as waiting for its restart. */
export async function markEnvRestartPending(containerName: string): Promise<void> {
  await patchConfig(containerName, { [ENV_RESTART_PENDING]: '1' });
}

/** The container was stopped or restarted after its environment was written (an empty value unsets the key). */
export async function clearEnvRestartPending(containerName: string): Promise<void> {
  if ((await instanceConfig(containerName))[ENV_RESTART_PENDING] !== '1') return;
  await patchConfig(containerName, { [ENV_RESTART_PENDING]: '' });
}

/**
 * Clear a stopped container's mark without failing the restart around it: the containers stopped so far must still
 * be started. A mark that could not be cleared costs one more restart at the next propagation.
 */
async function restartDone(appId: string, containerName: string): Promise<void> {
  try {
    await clearEnvRestartPending(containerName);
  } catch (err) {
    console.warn(`[propagation] ${appId}: restart mark not cleared on ${containerName}:`, err);
  }
}

/** The environment keys one container gets: the same for every container, or each its own. */
type ContainerConfig = Record<string, string> | ((containerName: string) => Record<string, string>);
const configOf = (config: ContainerConfig, containerName: string) => typeof config === 'function' ? config(containerName) : config;

/** Every container holds every value, and none waits for a restart after an earlier write. */
async function holdsEnvironment(containerNames: string[], config: ContainerConfig): Promise<boolean> {
  for (const containerName of containerNames) {
    let current: Record<string, string>;
    try {
      current = await instanceConfig(containerName);
    } catch {
      return false;
    }
    if (current[ENV_RESTART_PENDING] === '1' || !holds(current, configOf(config, containerName))) return false;
  }
  return true;
}

/**
 * Write `config` (environment keys) to every container of one app and restart what runs, under the app's lock.
 * An app whose containers all hold every value already, with no restart owed, is left alone: no lock, no write,
 * no restart.
 * The restart is the app's as a whole: clean stops in stop order (forced only after each role's timeout, logged),
 * then starts in start order. A stopped container is not started: it reads the new environment at its next start.
 * A container stops waiting for its restart as soon as it is stopped; one that could not be stopped keeps the mark,
 * and the next propagation restarts the app again. A mark only on containers that neither run nor are stopped
 * (Frozen, or their state can't be read) restarts nothing: they take it at their own next start.
 */
async function applyToApp(app: InstallMetadata, config: ContainerConfig, result: PropagationResult): Promise<void> {
  try {
    if (await writeAppEnvironment(app, config)) result.appsUpdated.push(app.appId);
  } catch (err) {
    result.appsFailed.push(app.appId);
    result.errors.push(`${app.appId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * `applyToApp` for one app, throwing what went wrong (a busy app lock too: a background caller fails at once on it).
 * true: values were written or a restart was owed and done; false: the app held them all already.
 */
export async function writeAppEnvironment(app: InstallMetadata, config: ContainerConfig): Promise<boolean> {
  const containers = app.containers ?? [];
  if (containers.length === 0) return false;
  let changed = false;
  if (await holdsEnvironment(containers.map(container => container.containerName), config)) return false;
  await withAppLifecycle(app.appId, async () => {
    const owed = new Set<string>();
    for (const { containerName } of containers) {
      if (await writeContainerEnvironment(containerName, configOf(config, containerName))) changed = true;
      if ((await instanceConfig(containerName))[ENV_RESTART_PENDING] === '1') owed.add(containerName);
    }
    // Another operation wrote the same values, and restarted, before this one got the app.
    if (owed.size === 0) return;
    // Only a container that runs or is stopped can take its restart. One that is Frozen, or whose state can't be
    // read, keeps its mark, and restarting the app's other containers for it at every propagation would not help.
    let settled = false;
    for (const name of owed) {
      if (['Running', 'Stopped'].includes(await containerState(name))) settled = true;
    }
    if (!settled) return;
    changed = true;
    const restarted: string[] = [];
    for (const { name, role } of orderContainers(containerTargets(containers), 'stop')) {
      const state = await containerState(name);
      if (state === 'Running') {
        await stopContainerOrForce(name, { timeoutSec: stopTimeoutSec(role) });
        restarted.push(name);
      } else if (state !== 'Stopped') {
        // Frozen, or its state could not be read: it keeps the mark for the next propagation.
        continue;
      }
      if (owed.has(name)) await restartDone(app.appId, name);
    }
    for (const name of restarted.reverse()) {
      await startContainer(name);
      await waitForRunning(name, 60);
    }
  });
  return changed;
}

/** The platform keys every app container gets: site name, timezone, locale and platform version, as they are now. */
export async function platformEnvironment(): Promise<Record<string, string>> {
  return Object.fromEntries(Object.entries(await platformVariables()).map(([key, value]) => [`environment.${key}`, value]));
}

/**
 * Propagate platform env vars to all installed apps.
 * Called when site name, timezone, or locale changes.
 *
 * Updates these container env vars:
 *   YOUEYE_SITE_NAME, YOUEYE_TIMEZONE, YOUEYE_LOCALE, YOUEYE_PLATFORM_VERSION
 *
 * Only an app that does not hold all four values yet, or whose restart after an earlier write never happened
 * (`ENV_RESTART_PENDING`), is written and restarted, so a reconfigure that changed none of them restarts no app, and
 * one that already wrote them with its own restart (a domain change) restarts none twice.
 */
export async function propagateSettingsToApps(): Promise<PropagationResult> {
  const result: PropagationResult = { appsUpdated: [], appsFailed: [], errors: [] };
  const envUpdates = await platformEnvironment();
  const platform = await platformRenderContext();
  for (const app of await listInstalledApps()) {
    const manifest = await installedManifest(app);
    const own = platformKeysFor(app, manifest, envUpdates);
    const zone = zoneEnvironment(app, manifest, platform);
    await applyToApp(app, (containerName) => ({ ...own(containerName), ...zone.get(containerName) }), result);
  }
  return result;
}

/**
 * The box's time zone, to every app whose containers don't hold it yet: `YOUEYE_TIMEZONE` (unless the manifest
 * declares it) and the values its manifest gives from `${platform.timezone}`, written in one go and the app restarted
 * once (a stopped app reads them at its next start). An app that holds them is left alone. Apps one at a time, in
 * the order given (all installed apps when none are).
 */
export async function propagateTimezoneToApps(apps?: InstallMetadata[]): Promise<PropagationResult> {
  const result: PropagationResult = { appsUpdated: [], appsFailed: [], errors: [] };
  const platform = await platformRenderContext();
  for (const app of apps ?? await listInstalledApps()) {
    await applyToApp(app, await timezoneEnvironmentFor(app, platform), result);
  }
  return result;
}

/** Whether every container of the app holds the box's zone (`platform`), with no restart owed. */
export async function appHoldsTimezone(app: InstallMetadata, platform: VariableContext['platform']): Promise<boolean> {
  return holdsEnvironment((app.containers ?? []).map(container => container.containerName), await timezoneEnvironmentFor(app, platform));
}

/** What `propagateTimezoneToApps` writes to each of the app's containers. */
export async function timezoneEnvironmentFor(app: InstallMetadata, platform: VariableContext['platform']):
  Promise<(containerName: string) => Record<string, string>> {
  const manifest = await installedManifest(app);
  const own = platformKeysFor(app, manifest, { 'environment.YOUEYE_TIMEZONE': platform.timezone });
  const zone = zoneEnvironment(app, manifest, platform);
  // A native app's service sees no platform variables: it isn't restarted for one (install and reconfigure still
  // write it to the instance, as before).
  return (containerName) => (native(app, manifest, containerName) ? {} : { ...own(containerName), ...zone.get(containerName) });
}

function native(app: InstallMetadata, manifest: AppManifest | null, containerName: string): boolean {
  const container = (app.containers ?? []).find(c => c.containerName === containerName);
  if (!container) return false;
  return container.type === 'lxd' || manifest?.containers?.find(c => c.name === container.name)?.type === 'lxd';
}

/**
 * The platform keys (`platformEnvironment()`) for each of the app's containers, less the ones its manifest declares
 * for that container: those keep the app's value. Every writer of the platform keys uses it (this propagation and a
 * domain change's own restart), so neither overwrites what the other keeps.
 */
export async function platformEnvironmentFor(app: InstallMetadata, envUpdates: Record<string, string>):
  Promise<(containerName: string) => Record<string, string>> {
  return platformKeysFor(app, await installedManifest(app), envUpdates);
}

function platformKeysFor(app: InstallMetadata, manifest: AppManifest | null, envUpdates: Record<string, string>):
  (containerName: string) => Record<string, string> {
  const declared = declaredEnvironment(app, manifest);
  return (containerName) => Object.fromEntries(Object.entries(envUpdates)
    .filter(([key]) => !declared.get(containerName)?.has(key.slice('environment.'.length))));
}

/** The app's frozen manifest, or null when it can't be read (the app then declares nothing). */
async function installedManifest(app: InstallMetadata): Promise<AppManifest | null> {
  try {
    return await readInstalledAppManifest(app.appId) ?? null;
  } catch {
    return null;
  }
}

/** The environment templates the manifest gives one installed container, by key. */
function declarations(app: InstallMetadata, manifest: AppManifest | null, containerName: string): Record<string, string> | null {
  const container = (app.containers ?? []).find(c => c.containerName === containerName);
  const spec = container && manifest?.containers?.find(c => c.name === container.name);
  if (!manifest || !spec) return null;
  return {
    ...(spec.primary || manifest.containers.length === 1 ? manifest.env_mapping ?? {} : {}),
    ...(spec.environment ?? {}),
  };
}

/**
 * The environment keys the app's manifest gives each of its containers (the app's own container: its env mapping
 * and environment; a sidecar: its environment), by container name. A platform variable among them keeps the app's
 * value, as at install. An app whose manifest can't be read declares none.
 */
function declaredEnvironment(app: InstallMetadata, manifest: AppManifest | null): Map<string, Set<string>> {
  const declared = new Map<string, Set<string>>();
  for (const container of app.containers ?? []) {
    const own = declarations(app, manifest, container.containerName);
    if (own) declared.set(container.containerName, new Set(Object.keys(own)));
  }
  return declared;
}

/** Templates already logged as mixing the zone with other values (said once, not at every check). */
const mixedZoneTemplates = new Set<string>();
const USES_ZONE = /\$\{\s*platform\.timezone\s*\}/;
/** A value that changes at every release: a template holding it with the zone would restart its app after each. */
const USES_VERSION = /\$\{\s*platform\.version\s*\}/;

/**
 * The values the manifest gives from the box's zone (`TZ: ${platform.timezone}`, say), rendered with the platform
 * values as they are now, as `environment.*` keys by container name. Fixed at install until now, they follow the
 * zone like `YOUEYE_TIMEZONE`. Only an OCI container's: a native app's env file is out of reach here (its service
 * sees no platform variables yet). A template that mixes the zone with anything but platform values (a credential,
 * say), or with the version, keeps what the install wrote.
 */
function zoneEnvironment(app: InstallMetadata, manifest: AppManifest | null, platform: VariableContext['platform']):
  Map<string, Record<string, string>> {
  const zone = new Map<string, Record<string, string>>();
  const ctx: Partial<VariableContext> = { platform: { ...platform, domain: platform.domain || app.domain || '' } };
  for (const container of app.containers ?? []) {
    const spec = manifest?.containers?.find(c => c.name === container.name);
    if (!spec || spec.type === 'lxd' || container.type === 'lxd') continue;
    const values: Record<string, string> = {};
    for (const [key, template] of Object.entries(declarations(app, manifest, container.containerName) ?? {})) {
      if (typeof template !== 'string' || !USES_ZONE.test(template)) continue;
      try {
        if (USES_VERSION.test(template)) throw new Error('mixed with the version');
        values[`environment.${key}`] = resolveVariables(template, ctx);
      } catch {
        const said = `${app.appId}:${key}`;
        if (!mixedZoneTemplates.has(said)) console.warn(`[propagation] ${app.appId}: ${key} uses the time zone with other values; it keeps its install value`);
        mixedZoneTemplates.add(said);
      }
    }
    if (Object.keys(values).length) zone.set(container.containerName, values);
  }
  return zone;
}

/**
 * Propagate SMTP credential changes to apps that declared capabilities.smtp.
 * Only updates apps whose manifest declares SMTP capability — others are skipped.
 * Restarts affected containers so they pick up the new env vars; an app that holds every value already is left alone.
 */
export async function propagateSmtpToApps(): Promise<PropagationResult> {
  const result: PropagationResult = { appsUpdated: [], appsFailed: [], errors: [] };

  const settings = await settingsService.getAll();
  const smtpPassword = await readSmtpPassword();
  const smtpConfigured = !!(settings.smtpHost && smtpPassword);

  const envUpdates: Record<string, string> = {
    'environment.SMTP_HOST': settings.smtpHost || '',
    'environment.SMTP_PORT': String(settings.smtpPort || 587),
    'environment.SMTP_USERNAME': settings.smtpUsername || '',
    'environment.SMTP_PASSWORD': smtpPassword,
    'environment.SMTP_FROM': settings.smtpFrom || '',
    'environment.SMTP_TLS': String(settings.smtpRequireTls ?? true),
    'environment.SMTP_CONFIGURED': String(smtpConfigured),
  };

  for (const app of await listInstalledApps()) {
    // Check if this app declared SMTP capability
    let hasSmtp = false;
    try {
      const manifest = await readInstalledAppManifest(app.appId);
      hasSmtp = !!manifest?.capabilities?.smtp;
    } catch {
      // Can't fetch manifest — skip
      continue;
    }
    if (hasSmtp) await applyToApp(app, envUpdates, result);
  }

  return result;
}
