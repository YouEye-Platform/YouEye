/**
 * Settings → Apps → the app: the values the owner typed (`inputs:`), seen and changed after the install. A change is
 * written to the store, every env value, `command` and file that uses `${input.…}` is rendered again, and the app
 * is restarted unless it was stopped. Setup files are not run again. When anything fails after the first write, the
 * old values are written back, rendered and the app restarted again, so it keeps working with what it had.
 *
 * Only what uses an input is rendered; every other value (credentials the install made, tokens) stays as it is in
 * the containers. A template that mixes an input with a credential takes the credential from the installed
 * environment, as an update does, and refuses before any change when it cannot.
 */

import { resolveCommand } from './app-format/command';
import { InputValueError, usesInput } from './app-format/inputs';
import {
  appInputStore, inputViews, planInputChange, readStoredInputs, type AppInputStore, type InputView,
} from './app-inputs';
import { aiSettingsOn, resolveUpdateTemplate, updateConfigurationContext } from './update-configuration';
import { withAIModels } from './ai-jobs';
import { ownEnvironment } from '../bridges/environment-base';
import type { SsoClient } from './setup-context';
import type { AppManifest, ConfigFileSpec, InstallMetadata, StorageVolumeMeta, VariableContext } from './types';

export class InputSettingsError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'InputSettingsError';
  }
}


/** One container's share of a change: its env values and entrypoint that use an input, and its files that do. */
export interface InputRender {
  containerName: string;
  type: 'oci' | 'lxd';
  env: Record<string, string>;
  /** OCI only: the container's resolved `command` when it uses an input. */
  entrypoint?: string;
  files: ConfigFileSpec[];
  volumes?: StorageVolumeMeta[];
}

/**
 * What a change renders, resolved against `ctx` before anything is written: a template that cannot be resolved (an
 * unknown credential, say) throws here, while the app is still as it was.
 */
export function inputRenders(
  manifest: AppManifest, meta: Pick<InstallMetadata, 'containers' | 'storageVolumes'>, ctx: Partial<VariableContext>,
  /** Only what uses one of these inputs (the changed ones); all inputs when absent. */
  names?: readonly string[],
): InputRender[] {
  return templateRenders(manifest, meta, ctx, (text) => usesInput(text, names));
}

/** `inputRenders` for any change: the env values, entrypoints and files whose template `uses` says need it. */
export function templateRenders(
  manifest: AppManifest, meta: Pick<InstallMetadata, 'containers' | 'storageVolumes'>, ctx: Partial<VariableContext>,
  uses: (text: string | undefined) => boolean,
): InputRender[] {
  const renders: InputRender[] = [];
  for (const spec of manifest.containers) {
    const installed = meta.containers.find((container) => container.name === spec.name);
    if (!installed?.containerName) continue;
    const declarations = { ...(spec.primary ? manifest.env_mapping : {}), ...spec.environment };
    const env = Object.fromEntries(Object.entries(declarations)
      .filter(([, template]) => uses(template))
      .map(([key, template]) => [key, resolveUpdateTemplate(template, ctx)]));
    const entrypoint = spec.type === 'oci' && spec.command && uses(spec.command)
      ? resolveCommand(spec.command, (word) => resolveUpdateTemplate(word, ctx))
      : undefined;
    const files = (manifest.configFiles ?? []).filter((file) => file.container === spec.name && uses(file.template));
    for (const file of files) resolveUpdateTemplate(file.template, ctx);
    if (!Object.keys(env).length && !entrypoint && !files.length) continue;
    renders.push({
      containerName: installed.containerName,
      type: spec.type === 'oci' ? 'oci' : 'lxd',
      env,
      ...(entrypoint ? { entrypoint } : {}),
      files,
      volumes: spec.type === 'oci' ? meta.storageVolumes?.filter((volume) => volume.containerName === installed.containerName) : undefined,
    });
  }
  return renders;
}

/** The render context of an installed app with the given inputs (stored, else default, else ''). */
export function withInputs(manifest: AppManifest, ctx: Partial<VariableContext>, stored: Record<string, string | null>): Partial<VariableContext> {
  return { ...ctx, input: Object.fromEntries((manifest.inputs ?? []).map((input) => [input.name, stored[input.name] ?? input.default ?? ''])) };
}

export interface InputSettingsDeps {
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  readManifest(appId: string): Promise<AppManifest>;
  store: AppInputStore;
  siteName(): Promise<string>;
  /** The app's render context without inputs: canonical values, its secrets, credentials from its environment. */
  context(meta: InstallMetadata, manifest: AppManifest,
    normalize?: Parameters<typeof updateConfigurationContext>[3]): Promise<Partial<VariableContext>>;
  /** Write one container's env values (and entrypoint), marked as waiting for its restart. */
  writeContainer(render: InputRender): Promise<void>;
  writeFile(render: InputRender, file: ConfigFileSpec, ctx: Partial<VariableContext>): Promise<void>;
  /** Restart the app's containers that run (stop order, then start order); clear their restart marks. */
  restart(meta: InstallMetadata, originalRunning?: readonly string[]): Promise<void>;
  /** After the restart: the files' owners and modes. */
  enforceFile(render: InputRender, file: ConfigFileSpec, ctx: Partial<VariableContext>): Promise<void>;
}

/** The app's inputs as Settings and the CLI show them: a secret one's value never. */
export async function appInputStatus(appId: string, deps?: InputSettingsDeps): Promise<{ appId: string; inputs: InputView[] }> {
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new InputSettingsError(404, 'Installed app not found');
  const manifest = await call.readManifest(appId);
  return { appId, inputs: await viewsOf(meta, manifest, call) };
}

async function viewsOf(meta: InstallMetadata, manifest: AppManifest, call: InputSettingsDeps): Promise<InputView[]> {
  const stored = await readStoredInputs(meta.appId, manifest, call.store);
  const siteName = await call.siteName().catch(() => 'YouEye');
  return inputViews(manifest, stored, { subdomain: meta.subdomain, domain: meta.domain, siteName });
}

/**
 * Render every container's share with `ctx` and restart the app, unless the owner stopped it or nothing it runs uses
 * an input (an input only a setup file uses: setup files are not run again). True when it restarted.
 */
export async function applyRenders(meta: InstallMetadata, renders: InputRender[], ctx: Partial<VariableContext>, call: InputSettingsDeps,
  originalRunning?: readonly string[]): Promise<boolean> {
  for (const render of renders) {
    if (Object.keys(render.env).length || render.entrypoint) await call.writeContainer(render);
    for (const file of render.files) await call.writeFile(render, file, ctx);
  }
  if (!renders.length || originalRunning?.length === 0 || meta.desiredState === 'stopped' || meta.enabled === false) return false;
  await call.restart(meta, originalRunning);
  for (const render of renders) {
    for (const file of render.files) await call.enforceFile(render, file, ctx);
  }
  return true;
}

/**
 * The owner's change: name → new value (null or '' clears an optional input; a name not sent stays). The caller holds
 * the app (`withAppLifecycle`, then `withAppNetworkOperationLock`). Returns the inputs as they are after the change.
 */
export async function changeAppInputs(
  appId: string, values: Record<string, string | null>, deps?: InputSettingsDeps,
): Promise<{ appId: string; inputs: InputView[]; restarted: boolean }> {
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new InputSettingsError(404, 'Installed app not found');
  if (meta.lifecycleState === 'installing') throw new InputSettingsError(409, 'The app is still being installed');
  const manifest = await call.readManifest(appId);
  if (!manifest.inputs?.length) throw new InputSettingsError(400, 'This app asks for no values');

  const stored = await readStoredInputs(appId, manifest, call.store);
  let change: ReturnType<typeof planInputChange>;
  try {
    change = planInputChange(manifest, stored, values);
  } catch (error) {
    if (error instanceof InputValueError) throw new InputSettingsError(400, error.message, error.code);
    throw error;
  }
  if (!change.changed.length) return { appId, inputs: await viewsOf(meta, manifest, call), restarted: false };

  // Everything is resolved before the first write: a template that cannot be rendered changes nothing.
  const base = await call.context(meta, manifest);
  const nextCtx = withInputs(manifest, base, change.next);
  let renders: InputRender[];
  try {
    renders = inputRenders(manifest, meta, nextCtx, change.changed);
  } catch (error) {
    console.warn(`[app-inputs] ${appId}: a template could not be rendered:`, error instanceof Error ? error.message : error);
    throw new InputSettingsError(409, 'A file or setting that uses these values also needs a credential this box cannot read back, '
      + 'so nothing was changed. An update of the app sets the values instead.', 'input-render-failed');
  }

  const write = async (state: Record<string, string | null>, names: string[]) => {
    for (const name of names) {
      const value = state[name];
      if (value) await call.store.write(appId, name, value);
      else await call.store.remove(appId, name);
    }
  };
  await write(change.next, change.changed);
  let restarted: boolean;
  try {
    restarted = await applyRenders(meta, renders, nextCtx, call);
  } catch (error) {
    // Back to what the app had: the old values, rendered and started again. The owner sees the first failure.
    try {
      await write(stored, change.changed);
      const oldCtx = withInputs(manifest, base, stored);
      await applyRenders(meta, inputRenders(manifest, meta, oldCtx, change.changed), oldCtx, call);
    } catch (restoreError) {
      console.error(`[app-inputs] ${appId}: the old values could not be applied again:`, restoreError);
    }
    throw error;
  }
  return {
    appId,
    inputs: await viewsOf(meta, manifest, call),
    restarted,
  };
}

// ─── The box ──────────────────────────────────────────────

/** Each container's own environment, by its manifest name: a value a connection sets counts as the app's own under it. */
export async function installedEnvironments(meta: InstallMetadata, manifest: AppManifest): Promise<Record<string, Record<string, string>>> {
  const { incusRequest, incusDownloadFile } = await import('@/lib/incus/server');
  const environments: Record<string, Record<string, string>> = {};
  for (const spec of manifest.containers) {
    const name = meta.containers.find((container) => container.name === spec.name)?.containerName;
    if (!name) continue;
    if (spec.type === 'oci') {
      const instance = await incusRequest<{ config?: Record<string, string> }>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
      if (instance.type === 'error') throw new Error(`${name}: ${instance.error || instance.status}`);
      environments[spec.name] = ownEnvironment(instance.metadata?.config ?? {});
    } else {
      environments[spec.name] = parseEnvFile((await incusDownloadFile(name, `/etc/${name}.env`).catch(() => Buffer.from(''))).toString('utf8'));
    }
  }
  return environments;
}

export function parseEnvFile(content: string): Record<string, string> {
  return Object.fromEntries(content.split('\n').filter((line) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(line))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

/** An env file with `values` set: lines of other keys stay as they are, new keys are added at the end. */
export function setEnvFileValues(content: string, values: Record<string, string>): string {
  const pending = new Map(Object.entries(values));
  const lines = content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const next = lines.map((line) => {
    const key = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1];
    if (!key || !pending.has(key)) return line;
    const value = pending.get(key)!;
    pending.delete(key);
    return `${key}=${value}`;
  });
  for (const [key, value] of pending) next.push(`${key}=${value}`);
  return `${next.join('\n')}\n`;
}

async function observedContainerState(name: string): Promise<'Running' | 'Stopped'> {
  const { containerState } = await import('@/lib/incus/snapshot');
  const state = await containerState(name);
  if (state === 'Running' || state === 'Stopped') return state;
  throw new InputSettingsError(503, 'YouEye could not confirm the app’s container state. Retry in a moment.', 'app-state-unavailable');
}

/** Snapshot before a change can stop a container, for recovery if a subsequent start fails. */
export async function runningAppContainers(meta: InstallMetadata): Promise<string[]> {
  if (meta.desiredState === 'stopped' || meta.enabled === false) return [];
  const { containerTargets } = await import('@/lib/apps/container-order');
  const names: string[] = [];
  for (const { name } of containerTargets(meta.containers)) if (await observedContainerState(name) === 'Running') names.push(name);
  return names;
}

export async function serverDeps(): Promise<InputSettingsDeps> {
  const { readInstallMetadata } = await import('./metadata');
  const { readInstalledAppManifest } = await import('./frozen-manifest');
  const { buildCanonicalContext } = await import('./platform-env');
  const { readAppSecret } = await import('@/lib/infrastructure/secrets');
  const { settingsService } = await import('@/lib/settings');
  const { writeConfigFileToStorage, enforceConfigFilePermissions } = await import('./config-writer');
  const { writeContainerEnvironment, markEnvRestartPending, clearEnvRestartPending } = await import('./propagation');
  const { incusDownloadFile, incusUploadFile } = await import('@/lib/incus/server');
  const { startContainer, stopContainerOrForce, stopTimeoutSec, waitForRunning } = await import('@/lib/incus/snapshot');
  const { containerTargets, orderContainers } = await import('@/lib/apps/container-order');
  return {
    readMetadata: readInstallMetadata,
    readManifest: readInstalledAppManifest,
    store: appInputStore,
    siteName: async () => {
      const raw = await settingsService.getRaw() as Record<string, unknown>;
      return typeof raw.site_name === 'string' && raw.site_name ? raw.site_name : 'YouEye';
    },
    context: async (meta, manifest, normalize) => {
      // The app's own credentials as the install made them: its OAuth client and its database password.
      let sso: SsoClient | undefined;
      const clientId = meta.ssoClientId || meta.ssoSlug;
      if (clientId && (meta.hasSSO ?? meta.enableSSO)) {
        const { getClient } = await import('@/lib/identity/store');
        const client = await getClient(clientId).catch(() => null);
        if (client?.client_secret) sso = { clientId, clientSecret: client.client_secret, slug: meta.ssoSlug || clientId,
          publicIssuer: client.public_issuer === true, callbackUrl: client.redirect_uris?.[0] };
      }
      const dbPassword = manifest.database ? await readAppSecret(meta.appId, 'db_password').catch(() => null) ?? undefined : undefined;
      // AI Settings on: the values the app got when they were turned on, with its stored key. Without the key, only a
      // value that needs it refuses.
      const aiKey = meta.aiConnection ? await readAppSecret(meta.appId, 'pointer_api_key').catch(() => null) : null;
      const canonical = await buildCanonicalContext(manifest, { appId: meta.appId, subdomain: meta.subdomain, domain: meta.domain,
        ...(aiKey ? { aiSettings: { enabled: true, runtimeCredential: aiKey } } : {}) }, sso, dbPassword, undefined, meta.usePerAppBridge === true);
      const secret: Record<string, string> = {};
      for (const spec of manifest.secrets ?? []) {
        const value = await readAppSecret(meta.appId, spec.name);
        if (value) secret[spec.name] = value;
      }
      return updateConfigurationContext(manifest, await installedEnvironments(meta, manifest), { ...withAIModels(canonical, meta), secret },
        normalize, aiSettingsOn(meta));
    },
    writeContainer: async (render) => {
      if (render.type === 'oci') {
        const config = Object.fromEntries(Object.entries(render.env).map(([key, value]) => [`environment.${key}`, value]));
        if (render.entrypoint) config['oci.entrypoint'] = render.entrypoint;
        await writeContainerEnvironment(render.containerName, config);
        return;
      }
      const file = `/etc/${render.containerName}.env`;
      const current = (await incusDownloadFile(render.containerName, file).catch(() => Buffer.from(''))).toString('utf8');
      await markEnvRestartPending(render.containerName);
      await incusUploadFile(render.containerName, file, Buffer.from(setEnvFileValues(current, render.env)), { mode: '0600' });
    },
    writeFile: (render, file, ctx) => writeConfigFileToStorage(render.containerName, file, ctx, render.volumes),
    restart: async (meta, originalRunning) => {
      const restarting = new Set(originalRunning ?? await runningAppContainers(meta));
      const targets = containerTargets(meta.containers).filter(({ name }) => restarting.has(name));
      if (targets.length !== restarting.size) throw new Error('The app’s containers changed during the restart');
      for (const { name, role } of orderContainers(targets, 'stop')) {
        if (await observedContainerState(name) === 'Running') await stopContainerOrForce(name, { timeoutSec: stopTimeoutSec(role) });
      }
      for (const { name } of orderContainers(targets, 'start')) {
        await startContainer(name);
        await waitForRunning(name, 60);
        await clearEnvRestartPending(name).catch(() => undefined);
      }
    },
    enforceFile: (render, file, ctx) => enforceConfigFilePermissions(render.containerName, file, ctx, render.volumes),
  };
}
