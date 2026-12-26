/**
 * Settings Propagation Engine
 *
 * Writes platform settings into installed apps' container environments and restarts what runs, for the apps
 * whose containers do not hold the values yet:
 *   - SMTP settings (SMTP_*) for apps that declare `capabilities.smtp`;
 *   - site name, timezone, locale and platform version (YOUEYE_*) for every app, after a reconfigure, with the values
 *     the manifest gives from the box's time zone and language (`TZ: ${platform.timezone}`,
 *     `--language ${platform.locale}`);
 *   - the box's time zone alone (`propagateTimezoneToApps`): YOUEYE_TIMEZONE and those values, after a zone change;
 *   - the values from the language alone (`localeEnvironment`), put right at start where an older release broke them
 *     (`startLocaleRepair`). A language change renders each app itself (reconfigure `applyLanguageToApp`: every value
 *     and config file that uses the language, mixed ones too).
 *
 * The reconfigure engine handles domain/subdomain changes itself.
 */

import { settingsService } from '@/lib/settings';
import { readSmtpPassword } from '@/lib/smtp/secrets';
import { incusRequest } from '@/lib/incus/server';
import { containerState, startContainer, stopContainerOrForce, stopTimeoutSec, waitForRunning } from '@/lib/incus/snapshot';
import { containerTargets, orderContainers } from '@/lib/apps/container-order';
import { listInstalledApps, listReadableInstalledApps, readInstallMetadata } from './metadata';
import { platformRenderContext, platformVariables } from './platform-env';
import { readInstalledAppManifest } from './frozen-manifest';
import { withAppLifecycle } from './update-admission';
import { resolveVariables } from './variables';
import { ENVIRONMENT_PREFIX, ownEnvironment, ownEnvironmentPatch } from '../bridges/environment-base';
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

/** Whether the container holds `config` as the app's own values (one a connection covers: under it). */
const holds = (current: Record<string, string>, config: Record<string, string>) =>
  Object.entries(ownEnvironmentPatch(current, config)).every(([key, value]) => current[key] === value);

/**
 * Write `config` (environment keys) to one container unless it already holds every value. true: it was written,
 * and the container is marked as waiting for its restart (`clearEnvRestartPending` after the caller's restart).
 * They are the app's own values: a key a connection sets keeps the connection's value, and the app gets its own back,
 * as written here, when the connection ends (`ownEnvironmentPatch`).
 */
export async function writeContainerEnvironment(containerName: string, config: Record<string, string>): Promise<boolean> {
  const current = await instanceConfig(containerName);
  if (holds(current, config)) return false;
  await patchConfig(containerName, { ...ownEnvironmentPatch(current, config), [ENV_RESTART_PENDING]: '1' });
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
    appFailed(app, err, result);
  }
}

function appFailed(app: InstallMetadata, err: unknown, result: PropagationResult): void {
  result.appsFailed.push(app.appId);
  result.errors.push(`${app.appId}: ${err instanceof Error ? err.message : String(err)}`);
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
 * Called when the site name or the address changes (a language change writes `YOUEYE_LOCALE` itself into the
 * containers it restarts: reconfigure `applyLanguageToApp`).
 *
 * Updates these container env vars:
 *   YOUEYE_SITE_NAME, YOUEYE_TIMEZONE, YOUEYE_LOCALE, YOUEYE_PLATFORM_VERSION
 * and the values the manifest gives from the zone and the language (`settingEnvironment`).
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
    let manifest: AppManifest | null;
    try {
      manifest = await installedManifest(app);
    } catch (err) {
      // Not written as an app that declares nothing: the next propagation tries it again.
      appFailed(app, err, result);
      continue;
    }
    const own = platformKeysFor(app, manifest, envUpdates);
    const zone = zoneEnvironment(app, manifest, platform);
    const locale = localeEnvironment(app, manifest, platform);
    await applyToApp(app, (containerName) => ({ ...own(containerName), ...zone.get(containerName), ...locale.get(containerName) }), result);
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
    let config: ContainerConfig;
    try {
      config = await timezoneEnvironmentFor(app, platform);
    } catch (err) {
      appFailed(app, err, result);
      continue;
    }
    await applyToApp(app, config, result);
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

/**
 * The app's frozen manifest, or null when none is kept (no `manifestDigest`: installed from a URL before manifests were
 * kept; the app then declares nothing). Any other read error is thrown (the database still starting, say): an app
 * whose manifest is there but unread is not written as one that declares nothing.
 */
async function installedManifest(app: InstallMetadata): Promise<AppManifest | null> {
  if (!app.manifestDigest) return null;
  return await readInstalledAppManifest(app.appId) ?? null;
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
 * value, as at install. An app with no manifest kept declares none.
 */
function declaredEnvironment(app: InstallMetadata, manifest: AppManifest | null): Map<string, Set<string>> {
  const declared = new Map<string, Set<string>>();
  for (const container of app.containers ?? []) {
    const own = declarations(app, manifest, container.containerName);
    if (own) declared.set(container.containerName, new Set(Object.keys(own)));
  }
  return declared;
}

/**
 * Whether a container gets the platform key `key` (`platformVariables`): every container does, unless the app's
 * manifest declares the key itself (the app's value is kept). The language change's saved tests copy it
 * (tests/fixtures/rename-box.ts): keep them in step.
 */
export function getsPlatformKey(app: InstallMetadata, manifest: AppManifest | null, containerName: string, key: string): boolean {
  return !declaredEnvironment(app, manifest).get(containerName)?.has(key);
}

/** Templates already logged as mixing a box setting with other values (said once, not at every check). */
const mixedTemplates = new Set<string>();
/** The box settings whose values follow a change: what a template names, and what the log calls it. */
const FOLLOWS = {
  timezone: { uses: /\$\{\s*platform\.timezone\s*\}/, said: 'the time zone' },
  locale: { uses: /\$\{\s*platform\.locale\s*\}/, said: 'the language' },
} as const;
/** A value that changes at every release: a template holding it with a setting would restart its app after each. */
const USES_VERSION = /\$\{\s*platform\.version\s*\}/;

/**
 * The values the manifest gives from one box setting (`TZ: ${platform.timezone}`, `--language ${platform.locale}`),
 * rendered whole with the platform values as they are now, as `environment.*` keys by container name: each follows
 * a change of the setting. Only an OCI container's: a native app's env file is out of reach here (its service sees no
 * platform variables yet). A template that mixes the setting with anything but
 * platform values (a credential or the app's address, say), or with the version, keeps what it holds (what the
 * install, an update, an address change or a language change wrote, or a value an older release cut down) until the
 * next app update or address change (or, for the language, the next language change) renders it whole, with the app's
 * own values.
 */
function settingEnvironment(app: InstallMetadata, manifest: AppManifest | null, platform: VariableContext['platform'],
  setting: keyof typeof FOLLOWS): Map<string, Record<string, string>> {
  const found = new Map<string, Record<string, string>>();
  for (const { containerName, key, value } of settingValues(app, manifest, platform, setting)) {
    if (value !== undefined) {
      found.set(containerName, { ...found.get(containerName), [`environment.${key}`]: value });
      continue;
    }
    const logged = `${setting}:${app.appId}:${key}`;
    if (!mixedTemplates.has(logged)) console.warn(`[propagation] ${app.appId}: ${key} uses ${FOLLOWS[setting].said} with other values; not written here, it keeps what it holds until the next app update or address change${setting === 'locale' ? ' or language change' : ''} renders it`);
    mixedTemplates.add(logged);
  }
  return found;
}

/**
 * Every value the manifest gives an OCI container from one box setting: its template, and `value`, what it renders to
 * from the platform values alone (undefined for one that mixes the setting with other values).
 */
function settingValues(app: InstallMetadata, manifest: AppManifest | null, platform: VariableContext['platform'],
  setting: keyof typeof FOLLOWS): Array<{ containerName: string; key: string; template: string; value?: string }> {
  const found: Array<{ containerName: string; key: string; template: string; value?: string }> = [];
  const ctx: Partial<VariableContext> = { platform: { ...platform, domain: platform.domain || app.domain || '' } };
  for (const container of app.containers ?? []) {
    const spec = manifest?.containers?.find(c => c.name === container.name);
    if (!spec || spec.type === 'lxd' || container.type === 'lxd') continue;
    for (const [key, template] of Object.entries(declarations(app, manifest, container.containerName) ?? {})) {
      if (typeof template !== 'string' || !FOLLOWS[setting].uses.test(template)) continue;
      let value: string | undefined;
      try {
        if (!USES_VERSION.test(template)) value = resolveVariables(template, ctx);
      } catch {
        // It needs the app's own values.
      }
      found.push({ containerName: container.containerName, key, template, ...(value !== undefined ? { value } : {}) });
    }
  }
  return found;
}

/**
 * The templates that mix the box language with the app's own values (a password, its address), which are not rendered
 * here, as `environment.*` keys by container name. Throws as `languageEnvironmentFor` does.
 */
export async function mixedLanguageTemplates(app: InstallMetadata, platform: VariableContext['platform']):
  Promise<Map<string, Record<string, string>>> {
  const found = new Map<string, Record<string, string>>();
  for (const { containerName, key, template, value } of settingValues(app, await installedManifest(app), platform, 'locale')) {
    if (value === undefined) found.set(containerName, { ...found.get(containerName), [`environment.${key}`]: template });
  }
  return found;
}

/** Whether `held` has the template's fixed text, in order: a value cut down to the bare language has lost it. */
function holdsFixedText(held: string, template: string): boolean {
  let from = 0;
  for (const part of template.split(/\$\{[^}]*\}/).map((text) => text.trim()).filter(Boolean)) {
    const at = held.indexOf(part, from);
    if (at < 0) return false;
    from = at + part.length;
  }
  return true;
}

function zoneEnvironment(app: InstallMetadata, manifest: AppManifest | null, platform: VariableContext['platform']) {
  return settingEnvironment(app, manifest, platform, 'timezone');
}

/** The values `manifest` gives the app's OCI containers from the box language, rendered with `platform.locale`. */
function localeEnvironment(app: InstallMetadata, manifest: AppManifest | null, platform: VariableContext['platform']) {
  return settingEnvironment(app, manifest, platform, 'locale');
}

/**
 * The values the app's installed manifest gives from the box language (`${platform.locale}` templates of its OCI
 * containers, `settingEnvironment`), rendered with `platform` (its `locale` the language to write), by container
 * name; an empty map for an app with none, or with no manifest kept. Throws when the manifest kept can't be read
 * (the repair then retries the app). The start-up repair's reader.
 */
export async function languageEnvironmentFor(app: InstallMetadata, platform: VariableContext['platform']):
  Promise<Map<string, Record<string, string>>> {
  return localeEnvironment(app, await installedManifest(app), platform);
}

export interface LocaleRepairDeps {
  listApps(): Promise<InstallMetadata[]>;
  platform(): Promise<VariableContext['platform']>;
  values(app: InstallMetadata, platform: VariableContext['platform']): Promise<Map<string, Record<string, string>>>;
  config(containerName: string): Promise<Record<string, string>>;
  /** Writes the values with the mark that a restart is owed (`writeContainerEnvironment`), unless it is stopped. */
  write(containerName: string, config: Record<string, string>): Promise<unknown>;
  lock<T>(appId: string, work: () => Promise<T>): Promise<T>;
  /** Resolves once Incus answers. */
  ready(): Promise<void>;
  /** The templates `values` leaves out: they need the app's own values too (`mixedLanguageTemplates`). */
  mixed(app: InstallMetadata, platform: VariableContext['platform']): Promise<Map<string, Record<string, string>>>;
  /** Renders all the app gets from the language whole, under its own lock (reconfigure `applyLanguageToApp`). */
  renderWhole(appId: string, locale: string): Promise<boolean>;
  /** Starts an app that is stopped, unless its owner turned it off. */
  start(appId: string): Promise<void>;
}

/** Apps put right whose start did not follow yet (a retry starts them). */
const startOwed = new Set<string>();

/**
 * Values from the box language (`languageEnvironmentFor`) that a container holds otherwise, rendered again and written
 * with the mark that a restart is owed (`writeContainerEnvironment`; a stopped container gets none), the restart itself
 * left to the next propagation (the night's time zone pass, a settings or language change): the app reads them at its
 * next start whichever comes first. An older release's address or server name change, and its language change, wrote
 * the bare language over the first such value (FreshRSS's `--user _youeye --language en` became `en`: FreshRSS then
 * stops at its next start, "user cannot be empty"; the watchdog starts it again once this lock is let go).
 * Only a key the container holds is written, never one it never got. An app is taken under its lock only when
 * something differs, and looked at again under it (a language change or an update may have written it meanwhile);
 * one that could not be checked (another operation held it, Incus failed, its installed manifest could not be read) is
 * in `failed`, the others go on.
 * A value that mixes the language with the app's own values and was cut the same way (it lacks the template's fixed
 * text: FreshRSS from before Market 0.6.2, `--user admin --password … --language en` became `en`) is rendered whole as
 * a language change does it, with the saved language, which restarts the app if it runs; one that stopped over the cut
 * value is started, unless its owner turned it off. Only its key is ever logged: the value can hold a password. A value
 * that has the fixed text is left alone.
 * `only`: these apps alone (a retry). Returns the containers written.
 */
export async function repairLocaleValues(deps?: LocaleRepairDeps, only?: string[]): Promise<{ repaired: string[]; failed: string[] }> {
  const use = deps ?? await localeRepairDeps();
  const repaired: string[] = [];
  const failed: string[] = [];
  await use.ready();
  /** The values each container holds otherwise, as the box's settings and the app's installed manifest are now. */
  const stale = async (app: InstallMetadata) => {
    const found = new Map<string, Record<string, string>>();
    for (const [containerName, wanted] of await use.values(app, await use.platform())) {
      const current = await use.config(containerName);
      const differs = Object.fromEntries(Object.entries(wanted)
        .filter(([key, value]) => current[key] !== undefined && current[key] !== value));
      if (Object.keys(differs).length) found.set(containerName, differs);
    }
    return found;
  };
  /** The containers holding a mixed value that was cut down. */
  const cutValues = async (app: InstallMetadata) => {
    const found: string[] = [];
    for (const [containerName, templates] of await use.mixed(app, await use.platform())) {
      const current = await use.config(containerName);
      if (Object.entries(templates).some(([key, template]) => current[key] !== undefined && !holdsFixedText(current[key], template))) {
        found.push(containerName);
      }
    }
    return found;
  };
  for (const app of await use.listApps()) {
    if (only && !only.includes(app.appId)) continue;
    try {
      if ((await stale(app)).size > 0) {
        await use.lock(app.appId, async () => {
          for (const [containerName, differs] of await stale(app)) {
            await use.write(containerName, differs);
            repaired.push(containerName);
          }
        });
      }
      const cut = await cutValues(app);
      if (cut.length) {
        startOwed.add(app.appId);
        if (await use.renderWhole(app.appId, (await use.platform()).locale)) {
          repaired.push(...cut.filter((containerName) => !repaired.includes(containerName)));
        }
      }
      if (startOwed.has(app.appId)) {
        await use.start(app.appId);
        startOwed.delete(app.appId);
      }
    } catch (error) {
      failed.push(app.appId);
      console.warn(`[propagation] ${app.appId}: its values from the language could not be checked: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { repaired, failed };
}

/**
 * At Control Panel start, in the background, once Incus answers: `repairLocaleValues`, the apps that could not be
 * checked tried again every minute, ten tries in all, then at the next start.
 */
export function startLocaleRepair(deps?: LocaleRepairDeps, every = 60_000, tries = 10): void {
  let left = tries;
  const run = (only?: string[]) => {
    left -= 1;
    repairLocaleValues(deps, only).then(({ repaired, failed }) => {
      if (repaired.length) console.log(`[propagation] ${repaired.join(', ')}: values from the language put right; an app that was not restarted for them reads them at its next start`);
      if (failed.length && left > 0) setTimeout(() => run(failed), every).unref?.();
    }).catch((error) => {
      console.warn(`[propagation] values that hold the language could not be checked: ${error instanceof Error ? error.message : String(error)}`);
      if (left > 0) setTimeout(() => run(only), every).unref?.();
    });
  };
  run();
}

async function localeRepairDeps(): Promise<LocaleRepairDeps> {
  return {
    listApps: listReadableInstalledApps,
    platform: () => platformRenderContext(),
    values: languageEnvironmentFor,
    // The app's own values: one a connection sets over is compared under it, as it is written.
    config: async (containerName) => Object.fromEntries(Object.entries(ownEnvironment(await instanceConfig(containerName)))
      .map(([key, value]) => [ENVIRONMENT_PREFIX + key, value])),
    write: async (containerName, config) => {
      await writeContainerEnvironment(containerName, config);
      // A stopped container reads them at its next start (one an earlier start of the cut value stopped, say): no
      // restart is owed. A start between the write and this look reads them too.
      if (await containerState(containerName) === 'Stopped') await clearEnvRestartPending(containerName);
    },
    lock: (appId, work) => withAppLifecycle(appId, work),
    ready: async () => {
      const { waitForIncusReady } = await import('@/lib/incus/readiness');
      await waitForIncusReady();
    },
    mixed: mixedLanguageTemplates,
    renderWhole: async (appId, locale) => (await import('../reconfigure')).applyLanguageToApp(appId, locale),
    // Under the app's lock, as the automatic starts take it: neither starts what the other just started.
    start: (appId) => withAppLifecycle(appId, async () => {
      const { appReconciler, restartApp, shouldSuppressAppRecovery, startOrder } = await import('@/lib/apps/app-reconciler');
      const meta = await readInstallMetadata(appId);
      if (!meta || shouldSuppressAppRecovery(meta)) return;
      const main = startOrder(meta).at(-1);
      if (!main || await containerState(main.name) !== 'Stopped') return;
      // Its starts on the cut value may have paused its automatic starts: what stopped it is gone.
      appReconciler().resetCrashLoop(appId);
      const { restarted, failure } = await restartApp(appId);
      if (failure) throw failure;
      if (restarted) console.log(`[propagation] ${appId}: started, its values from the language are whole again`);
    }),
  };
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
