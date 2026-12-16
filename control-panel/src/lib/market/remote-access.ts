/**
 * "Away from home" apps (manifest `remote_access:`: Tailscale, NetBird, Pangolin): the box's home network as app
 * values, the app's two switches, and its connection state (docs/away-from-home.md, docs/app-manifest.md).
 *
 * - Values: `${platform.lan_address}` is the box's address (`HOST_IP`), `${platform.lan_cidr}` the home network (the
 *   address with the prefix Spine reads, `GET /api/appliance/lan`); `${remote_access.routes}` is `<address>/32`, or the
 *   home network while "Your whole home network" is on; `${remote_access.exit_node}` `true` while "Use as exit node"
 *   is on.
 * - Switches: the record's `remoteAccess`. "Your whole home network" is the app's `lanAccess` too (its egress policy):
 *   off, the app reaches the box's own address and nothing else at home, whatever it advertises.
 * - State: the manifest's `status` command, run in the app's main container (the contract in docs/app-manifest.md).
 */

import type {
  AppManifest, ConfigFileSpec, InstallConfig, InstallMetadata, RemoteAccessRecord, RemoteAccessSpec, VariableContext,
} from './types';
import type { InputRender, InputSettingsDeps } from './app-inputs-settings';

// ─── Values ───────────────────────────────────────────────

const HOME_NETWORK_NAME = /^(?:platform\.lan_(?:address|cidr)|remote_access\.(?:routes|exit_node))$/;
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function referencedNames(text: string | undefined): string[] {
  return [...(text ?? '').matchAll(/\$\{([^}]*)\}/g)].map((match) => match[1].trim());
}

/** Whether a template uses the box's home network or an away-from-home switch: what their changes render again. */
export function usesHomeNetwork(text: string | undefined): boolean {
  return referencedNames(text).some((name) => HOME_NETWORK_NAME.test(name));
}

/** Every template the app renders into its containers (env, command, files): where these names may be used. */
function templatesOf(manifest: Pick<AppManifest, 'containers' | 'env_mapping' | 'configFiles'>): string[] {
  return [
    ...Object.values(manifest.env_mapping ?? {}),
    ...(manifest.containers ?? []).flatMap((container) => [...Object.values(container.environment ?? {}), container.command ?? '']),
    ...(manifest.configFiles ?? []).map((file) => file.template),
  ];
}

/** Which of the box's home-network values the app's templates need. */
export function homeNetworkNeeds(manifest: Pick<AppManifest, 'containers' | 'env_mapping' | 'configFiles'>): {
  any: boolean; address: boolean; cidr: boolean;
} {
  const names = new Set(templatesOf(manifest).flatMap(referencedNames));
  const address = names.has('platform.lan_address') || names.has('remote_access.routes');
  const cidr = names.has('platform.lan_cidr');
  return { any: address || cidr || names.has('remote_access.exit_node'), address, cidr };
}

/** The network of an address and prefix in CIDR form (`192.168.1.20`, 24 → `192.168.1.0/24`); null when not valid. */
export function networkOf(address: string, prefix: number): string | null {
  if (!IPV4.test(address) || !Number.isInteger(prefix) || prefix < 1 || prefix > 32) return null;
  const value = address.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
  const block = 2 ** (32 - prefix);
  const network = Math.floor(value / block) * block;
  return `${[24, 16, 8, 0].map((shift) => Math.floor(network / 2 ** shift) % 256).join('.')}/${prefix}`;
}

export interface HomeNetwork {
  /** The box's address on the home network; null when not known. */
  address: string | null;
  /** The home network in CIDR form; null when not known (an older Spine, or Spine answers another address). */
  cidr: string | null;
}

/** The box's home network from its address and Spine's answer (`GET /api/appliance/lan`). */
export function homeNetworkFrom(hostIp: string | undefined, lan: { address?: string; prefix?: number } | null): HomeNetwork {
  const address = (hostIp ?? '').trim();
  if (!IPV4.test(address)) return { address: null, cidr: null };
  // Spine's prefix is the one of its own address: it says the home network only when that is the box's address, or
  // an address in the same network (a second address on the card).
  const prefix = typeof lan?.prefix === 'number' ? lan.prefix : NaN;
  const own = lan?.address && IPV4.test(lan.address) ? networkOf(lan.address, prefix) : null;
  const cidr = networkOf(address, prefix);
  return { address, cidr: own && cidr === own ? cidr : null };
}

/** The box's home network now. */
export async function readHomeNetwork(): Promise<HomeNetwork> {
  const { spineClient } = await import('@/lib/spine/client');
  const lan = await spineClient.getLanParent().catch(() => null);
  return homeNetworkFrom(process.env.HOST_IP, lan);
}

/** The app's switches as its record keeps them; both off when it has none. */
export function remoteAccessRecordOf(meta: Pick<InstallMetadata, 'remoteAccess'> | null | undefined): RemoteAccessRecord {
  const record = meta?.remoteAccess;
  return { homeNetwork: record?.homeNetwork === true, exitNode: record?.exitNode === true };
}

/** A record's switches when it holds them (a restore, a reinstall from kept data); null otherwise. */
export function keptRemoteAccessOf(record: unknown): RemoteAccessRecord | null {
  const value = record && typeof record === 'object' ? (record as { remoteAccess?: unknown }).remoteAccess : undefined;
  if (!value || typeof value !== 'object') return null;
  const { homeNetwork, exitNode } = value as Record<string, unknown>;
  return { homeNetwork: homeNetwork === true, exitNode: exitNode === true };
}

/**
 * An install's choices for an away-from-home app: its switches from a restore or kept data (`kept`), else both off;
 * "Your whole home network" is its home-network reach, and it always reaches the internet (its VPN service), whatever
 * the installer's home-network and internet choices said.
 */
export function applyRemoteAccessInstallChoices(
  config: Pick<InstallConfig, 'remoteAccess' | 'lanAccess' | 'allowInternet' | 'restoredReach'>,
  spec: Pick<RemoteAccessSpec, 'exitNode'>,
  kept: RemoteAccessRecord | null,
): void {
  const record = kept ?? { homeNetwork: false, exitNode: false };
  config.remoteAccess = { homeNetwork: record.homeNetwork, exitNode: record.exitNode && spec.exitNode === true };
  config.allowInternet = true;
  config.lanAccess = record.homeNetwork;
  if (config.restoredReach) config.restoredReach = { ...config.restoredReach, internet: true, lanAccess: record.homeNetwork };
}

/**
 * `${remote_access.*}`: what the app advertises (the box's own address, or the whole home network) and whether it is
 * an exit node (only for an app that says `exit_node: true`). `routes` is absent when the value is not known, so a
 * template that uses it fails to render instead of advertising nothing.
 */
export function remoteAccessVariables(
  spec: Pick<RemoteAccessSpec, 'exitNode'>, record: RemoteAccessRecord, home: HomeNetwork,
): { routes?: string; exit_node: 'true' | 'false' } {
  const routes = record.homeNetwork ? home.cidr : home.address ? `${home.address}/32` : null;
  return { ...(routes ? { routes } : {}), exit_node: spec.exitNode && record.exitNode ? 'true' : 'false' };
}

/** The `platform.lan_*` values a context holds (absent when not known). */
export function homeNetworkPlatform(home: HomeNetwork): Pick<VariableContext['platform'], 'lan_address' | 'lan_cidr'> {
  return { ...(home.address ? { lan_address: home.address } : {}), ...(home.cidr ? { lan_cidr: home.cidr } : {}) };
}

export class RemoteAccessError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'RemoteAccessError';
  }
}

export const UNKNOWN_HOME_NETWORK = 'This server cannot tell its home network yet (its address or the network\'s size), so this app '
  + 'cannot be set up now. Check Settings → Network, then try again.';

/** The problem when the box cannot give the values the app's templates need at install (both switches off); else null. */
export function homeNetworkProblem(
  manifest: Pick<AppManifest, 'containers' | 'env_mapping' | 'configFiles'>, home: HomeNetwork,
): string | null {
  const needs = homeNetworkNeeds(manifest);
  if ((needs.address && !home.address) || (needs.cidr && !home.cidr)) return UNKNOWN_HOME_NETWORK;
  return null;
}

/** An install request's refusal (409 `home-network-unknown`) when the box cannot give the values the app needs. */
export async function homeNetworkInstallRefusal(
  manifest: Pick<AppManifest, 'containers' | 'env_mapping' | 'configFiles'>, read: () => Promise<HomeNetwork> = readHomeNetwork,
): Promise<{ status: number; body: { error: string; code: 'home-network-unknown' } } | null> {
  if (!homeNetworkNeeds(manifest).any) return null;
  const problem = homeNetworkProblem(manifest, await read());
  return problem ? { status: 409, body: { error: problem, code: 'home-network-unknown' } } : null;
}

// ─── State ────────────────────────────────────────────────

export type RemoteAccessState = 'connected' | 'sign-in' | 'waiting' | 'starting' | 'error' | 'stopped' | 'unknown';
const REPORTED_STATES = new Set(['connected', 'sign-in', 'waiting', 'starting', 'error']);

export interface RemoteAccessStatus {
  state: RemoteAccessState;
  /** The app's own words (control characters removed, at most 500 characters). */
  message?: string;
  /** A sign-in or approval link: only an https:// address. */
  url?: string;
  /** The account or network the app is signed in to. */
  account?: string;
  checkedAt: string;
}

export const STATUS_TIMEOUT_MS = 10_000;
export const STATUS_OUTPUT_LIMIT = 4096;
const MESSAGE_LIMIT = 500;

/** Text without control characters (newlines kept as spaces where `oneLine`), at most `limit` characters. */
export function cleanText(text: string, limit: number, oneLine = true): string {
  const cleaned = text.replace(oneLine ? /[\u0000-\u001f\u007f-\u009f]+/g : /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[ \t]+/g, ' ').trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
}

/** An https:// address that is safe to show as a link; null otherwise. */
export function safeLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2000) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return null;
    return url.toString();
  } catch {
    return null;
  }
}

function firstLink(text: string): string | null {
  for (const match of text.matchAll(/https:\/\/[^\s"'<>`]+/g)) {
    const link = safeLink(match[0].replace(/[).,;:!?\]]+$/, ''));
    if (link) return link;
  }
  return null;
}

/**
 * The status command's output as a state. One JSON object (`{"state": …, "message"?, "url"?, "account"?}`) is used
 * as it is; any other output: exit 0 is connected, else not connected with its text, and its first https:// address
 * as the sign-in link. At most STATUS_OUTPUT_LIMIT bytes are read.
 */
export function parseStatusOutput(stdout: string, exitCode: number, now = new Date()): RemoteAccessStatus {
  const checkedAt = now.toISOString();
  const raw = Buffer.from(stdout, 'utf8').subarray(0, STATUS_OUTPUT_LIMIT).toString('utf8').replace(/�+$/, '');
  const text = raw.trim();
  if (text.startsWith('{')) {
    try {
      const value = JSON.parse(text) as Record<string, unknown>;
      if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.state === 'string'
        && REPORTED_STATES.has(value.state)) {
        const message = typeof value.message === 'string' ? cleanText(value.message, MESSAGE_LIMIT) : '';
        const account = typeof value.account === 'string' ? cleanText(value.account, 200) : '';
        const url = safeLink(value.url);
        return {
          state: value.state as RemoteAccessState,
          ...(message ? { message } : {}),
          ...(url ? { url } : {}),
          ...(account ? { account } : {}),
          checkedAt,
        };
      }
    } catch {
      // Not valid JSON: below.
    }
    // It meant to say its state in JSON but the line is broken (cut, a stray character) or names no known state: what
    // it says is not known, never "connected" by its exit code.
    return { state: 'unknown', message: 'The app\'s answer could not be read.', checkedAt };
  }
  const message = cleanText(text, MESSAGE_LIMIT);
  if (exitCode === 0) return { state: 'connected', ...(message ? { message } : {}), checkedAt };
  const url = firstLink(text);
  return { state: url ? 'sign-in' : 'error', ...(message ? { message } : {}), ...(url ? { url } : {}), checkedAt };
}

export interface StatusDeps {
  containerState(name: string): Promise<string>;
  exec(name: string, command: string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string }>;
  now?(): Date;
}

/** The main container's instance name. */
export function mainContainerOf(meta: Pick<InstallMetadata, 'containers'>): string | null {
  const main = meta.containers.find((container) => container.primary) ?? meta.containers.find((container) => container.name === 'main');
  return main?.containerName || null;
}

/** The app's state now: stopped while main does not run; without `status`, running is "starting" (the app says no more). */
export async function readRemoteAccessStatus(
  meta: Pick<InstallMetadata, 'containers'>, spec: Pick<RemoteAccessSpec, 'status'>, deps?: StatusDeps,
): Promise<RemoteAccessStatus> {
  const call = deps ?? await statusDeps();
  const now = (call.now ?? (() => new Date()))();
  const container = mainContainerOf(meta);
  if (!container) return { state: 'unknown', checkedAt: now.toISOString() };
  const running = await call.containerState(container).catch(() => 'Unknown');
  if (running !== 'Running') return { state: running === 'Unknown' ? 'unknown' : 'stopped', checkedAt: now.toISOString() };
  if (!spec.status?.length) return { state: 'starting', checkedAt: now.toISOString() };
  try {
    const result = await call.exec(container, spec.status, STATUS_TIMEOUT_MS);
    return parseStatusOutput(result.stdout, result.exitCode, now);
  } catch {
    // A timeout, or Incus could not run it: the app says nothing now.
    return { state: 'unknown', message: 'The app did not answer in time.', checkedAt: now.toISOString() };
  }
}

/** The apps whose status command runs now, across the Control Panel's bundles (the watch, the settings route). */
const statusRuns = ((globalThis as unknown as { __youeyeAwayFromHomeStatusRuns?: Set<string> }).__youeyeAwayFromHomeStatusRuns ??= new Set());

async function statusDeps(): Promise<StatusDeps> {
  const [{ containerState }, { execCommand }] = await Promise.all([import('@/lib/incus/snapshot'), import('@/lib/incus/server')]);
  return {
    containerState,
    exec: async (name, command, timeoutMs) => {
      // One status run per app at a time: execCommand stops a run at its timeout (ExecTimeoutError); until that run has
      // ended, later reads say "not known" instead of starting more of them beside it. The race below is a backstop.
      if (statusRuns.has(name)) throw new Error('the last status command is still running');
      const run = execCommand(name, command, { timeout: timeoutMs });
      statusRuns.add(name);
      void run.catch(() => undefined).finally(() => statusRuns.delete(name));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          run,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('status timed out')), timeoutMs + 2_000);
            timer.unref?.();
          }),
        ]);
        return { exitCode: result.exitCode, stdout: result.stdout };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// ─── The app's section ────────────────────────────────────

export interface RemoteAccessView {
  appId: string;
  name: string;
  /** The box's name (its site name), as people know it. */
  box: string;
  network: string;
  routes: RemoteAccessSpec['routes'];
  console: string | null;
  getApp: string | null;
  /** Whether the app offers "Use as exit node". */
  exitNodeOffered: boolean;
  homeNetwork: boolean;
  exitNode: boolean;
  /** The values to enter in the service's dashboard (`routes: dashboard`), and what is advertised now. */
  boxAddress: string | null;
  homeCidr: string | null;
  domain: string | null;
  status: RemoteAccessStatus;
}

export interface RemoteAccessDeps {
  readMetadata(appId: string): Promise<InstallMetadata | null>;
  saveMetadata(meta: InstallMetadata): Promise<void>;
  readManifest(appId: string): Promise<AppManifest>;
  readHomeNetwork(): Promise<HomeNetwork>;
  status(meta: InstallMetadata, spec: RemoteAccessSpec): Promise<RemoteAccessStatus>;
  /** Write the app's egress policy and its bridge's NAT from the record (app-lan-access.ts `applyRecordedReach`). */
  applyReach(meta: InstallMetadata): Promise<void>;
  /** The render side (app-inputs-settings.ts): context, writes and the restart. */
  renders: InputSettingsDeps;
  /** After a change: the watch reads the state again soon. */
  /** After a change: read the app's state again soon, and tell the dashboard the new switch. */
  changed?(appId: string, meta: InstallMetadata): void;
}

function specOf(manifest: AppManifest): RemoteAccessSpec {
  const spec = manifest.capabilities?.remote_access;
  if (!spec) throw new RemoteAccessError(400, 'This app is not an away-from-home app', 'not-remote-access');
  return spec;
}

function viewOf(meta: InstallMetadata, manifest: AppManifest, spec: RemoteAccessSpec, home: HomeNetwork,
  status: RemoteAccessStatus, box: string): RemoteAccessView {
  const record = remoteAccessRecordOf(meta);
  return {
    appId: meta.appId,
    name: manifest.metadata.name,
    box,
    network: spec.network,
    routes: spec.routes,
    console: safeLink(spec.console),
    getApp: safeLink(spec.getApp),
    exitNodeOffered: spec.exitNode === true,
    homeNetwork: record.homeNetwork,
    exitNode: spec.exitNode === true && record.exitNode,
    boxAddress: home.address,
    homeCidr: home.cidr,
    domain: meta.domain || null,
    status,
  };
}

async function boxName(call: RemoteAccessDeps): Promise<string> {
  return (await call.renders.siteName().catch(() => '')) || 'YouEye';
}

/** The app's section: its switches, what to enter in the service's dashboard and its state now. */
export async function remoteAccessView(appId: string, deps?: RemoteAccessDeps): Promise<RemoteAccessView> {
  const call = deps ?? await serverDeps();
  const meta = await call.readMetadata(appId);
  if (!meta) throw new RemoteAccessError(404, 'Installed app not found', 'not-found');
  const manifest = await call.readManifest(appId);
  const spec = specOf(manifest);
  const [home, status, box] = await Promise.all([call.readHomeNetwork(), call.status(meta, spec), boxName(call)]);
  return viewOf(meta, manifest, spec, home, status, box);
}

/** The context to render the app with: its own (credentials as installed, inputs) with these switches. */
async function contextWith(
  meta: InstallMetadata, manifest: AppManifest, spec: RemoteAccessSpec, record: RemoteAccessRecord, home: HomeNetwork,
  call: RemoteAccessDeps,
): Promise<Partial<VariableContext>> {
  const [{ withInputs }, { readStoredInputs }] = await Promise.all([import('./app-inputs-settings'), import('./app-inputs')]);
  const base = withInputs(manifest, await call.renders.context(meta, manifest), await readStoredInputs(meta.appId, manifest, call.renders.store));
  return {
    ...base,
    platform: { ...(base.platform as VariableContext['platform']), ...homeNetworkPlatform(home) },
    remote_access: remoteAccessVariables(spec, record, home),
  };
}

/**
 * The owner's switches: `{ homeNetwork?, exitNode? }`. "Your whole home network" changes the app's egress policy with
 * what it advertises; the env, command and files that use the values are rendered again and the app restarts. When
 * that fails, the old choice is written back, rendered and started again. The caller holds the app
 * (`withAppLifecycle`, then `withAppNetworkOperationLock`).
 */
export async function changeRemoteAccess(
  appId: string, change: { homeNetwork?: unknown; exitNode?: unknown }, deps?: RemoteAccessDeps,
): Promise<RemoteAccessView & { restarted: boolean }> {
  const call = deps ?? await serverDeps();
  if (change.homeNetwork !== undefined && typeof change.homeNetwork !== 'boolean') {
    throw new RemoteAccessError(400, 'Give homeNetwork: true or false', 'remote-access-invalid');
  }
  if (change.exitNode !== undefined && typeof change.exitNode !== 'boolean') {
    throw new RemoteAccessError(400, 'Give exitNode: true or false', 'remote-access-invalid');
  }
  const meta = await call.readMetadata(appId);
  if (!meta) throw new RemoteAccessError(404, 'Installed app not found', 'not-found');
  if (meta.lifecycleState === 'installing') throw new RemoteAccessError(409, 'The app is still being installed', 'installing');
  const manifest = await call.readManifest(appId);
  const spec = specOf(manifest);
  if (change.exitNode === true && !spec.exitNode) {
    throw new RemoteAccessError(400, `${manifest.metadata.name} cannot be used as an exit node`, 'no-exit-node');
  }
  const before = remoteAccessRecordOf(meta);
  const next: RemoteAccessRecord = {
    homeNetwork: typeof change.homeNetwork === 'boolean' ? change.homeNetwork : before.homeNetwork,
    exitNode: typeof change.exitNode === 'boolean' ? change.exitNode : before.exitNode,
  };
  const home = await call.readHomeNetwork();
  // The same choice again is applied again too: it is how a change cut short (a failed restart) is finished.
  if (next.homeNetwork && !home.cidr) throw new RemoteAccessError(409, UNKNOWN_HOME_NETWORK, 'home-network-unknown');

  // Everything is rendered before the first change: a template that cannot be rendered changes nothing.
  const { templateRenders, applyRenders } = await import('./app-inputs-settings');
  const nextCtx = await contextWith(meta, manifest, spec, next, home, call);
  let renders: InputRender[];
  try {
    renders = templateRenders(manifest, meta, nextCtx, usesHomeNetwork);
  } catch (error) {
    console.warn(`[remote-access] ${appId}: a template could not be rendered:`, error instanceof Error ? error.message : error);
    throw new RemoteAccessError(409, 'A file or setting of this app could not be written with the new choice, so nothing was '
      + 'changed. An update of the app applies it instead.', 'render-failed');
  }

  const record = async (value: RemoteAccessRecord) => {
    meta.remoteAccess = value;
    // One switch: the app reaches the whole home network exactly while it advertises it.
    meta.lanAccess = value.homeNetwork;
    if (typeof meta.internet !== 'boolean') meta.internet = true;
    await call.saveMetadata(meta);
    await call.applyReach(meta);
  };
  let restarted: boolean;
  try {
    await record(next);
    restarted = await applyRenders(meta, renders, nextCtx, call.renders);
  } catch (error) {
    try {
      await record(before);
      const oldCtx = await contextWith(meta, manifest, spec, before, home, call);
      await applyRenders(meta, templateRenders(manifest, meta, oldCtx, usesHomeNetwork), oldCtx, call.renders);
    } catch (restoreError) {
      console.error(`[remote-access] ${appId}: the earlier choice could not be applied again:`, restoreError);
    }
    throw error;
  }
  call.changed?.(appId, meta);
  return { ...viewOf(meta, manifest, spec, home, await call.status(meta, spec), await boxName(call)), restarted };
}

export interface RemoteAccessAppLine {
  appId: string;
  name: string;
  network: string;
  state: RemoteAccessState;
}

/** Settings → Network → Away from home: every installed away-from-home app with its state now. */
export async function remoteAccessApps(deps?: Pick<RemoteAccessDeps, 'readManifest' | 'status'> & {
  installedApps(): Promise<InstallMetadata[]>;
}): Promise<RemoteAccessAppLine[]> {
  const call = deps ?? await (async () => {
    const [{ scanInstalledApps }, { readInstalledAppManifest }] = await Promise.all([import('./metadata'), import('./frozen-manifest')]);
    return {
      installedApps: async () => (await scanInstalledApps()).apps,
      readManifest: readInstalledAppManifest,
      status: (meta: InstallMetadata, spec: RemoteAccessSpec) => readRemoteAccessStatus(meta, spec),
    };
  })();
  const lines = await Promise.all((await call.installedApps()).map(async (meta): Promise<RemoteAccessAppLine | null> => {
    if (meta.lifecycleState === 'installing') return null;
    const manifest = await call.readManifest(meta.appId).catch(() => null);
    const spec = manifest?.capabilities?.remote_access;
    if (!manifest || !spec) return null;
    const status = await call.status(meta, spec).catch(() => ({ state: 'unknown' as const }));
    return { appId: meta.appId, name: manifest.metadata.name, network: spec.network, state: status.state };
  }));
  return lines.filter((line): line is RemoteAccessAppLine => line !== null).sort((a, b) => a.name.localeCompare(b.name));
}

// ─── The box's address or network changed ─────────────────

export interface KeepDeps {
  installedApps(): Promise<InstallMetadata[]>;
  readApp(appId: string): Promise<InstallMetadata | null>;
  readManifest(appId: string): Promise<AppManifest>;
  withApp<T>(appId: string, work: () => Promise<T>): Promise<T>;
  readHomeNetwork(): Promise<HomeNetwork>;
  /** What the app's containers hold now: env per container, OCI entrypoints, and a file's content (null: unreadable). */
  installed(meta: InstallMetadata, manifest: AppManifest): Promise<{
    env: Record<string, Record<string, string>>;
    entrypoint: Record<string, string | undefined>;
  }>;
  readFile(render: InputRender, file: ConfigFileSpec, ctx: Partial<VariableContext>): Promise<string | null>;
  renders: InputSettingsDeps;
}

/** Whether what the app's containers hold differs from `renders` (an env value, an entrypoint or a file). */
async function rendersDiffer(
  meta: InstallMetadata, manifest: AppManifest, renders: InputRender[], ctx: Partial<VariableContext>, call: KeepDeps,
): Promise<boolean> {
  const installed = await call.installed(meta, manifest);
  const { resolveVariables } = await import('./variables');
  for (const render of renders) {
    const spec = meta.containers.find((container) => container.containerName === render.containerName);
    const env = installed.env[spec?.name ?? ''] ?? {};
    if (Object.entries(render.env).some(([key, value]) => env[key] !== value)) return true;
    if (render.entrypoint !== undefined && installed.entrypoint[render.containerName] !== render.entrypoint) return true;
    for (const file of render.files) {
      if (await call.readFile(render, file, ctx) !== resolveVariables(file.template, ctx)) return true;
    }
  }
  return false;
}

/**
 * Keep every app that renders the box's home network on its current values. A pass runs at start (Spine restarts the
 * Control Panel with the new `HOST_IP` when the address changes), after each host-IP move Spine sends (a network
 * change that only changes the network size keeps the address), and every 15 minutes (a DHCP lease that changes
 * only the mask moves nothing). An app whose containers
 * already hold the values is left alone; one that differs is rendered again and restarted. Returns the apps it could
 * not fix (busy, or the values unknown now), for a later try.
 */
export async function keepHomeNetworkValues(deps?: KeepDeps): Promise<string[]> {
  const call = deps ?? await keepDeps();
  const failed: string[] = [];
  let home: HomeNetwork | null = null;
  for (const listed of await call.installedApps()) {
    if (listed.lifecycleState === 'installing') continue;
    let manifest: AppManifest;
    try {
      manifest = await call.readManifest(listed.appId);
    } catch {
      continue;
    }
    if (!homeNetworkNeeds(manifest).any) continue;
    home ??= await call.readHomeNetwork();
    try {
      await call.withApp(listed.appId, async () => {
        const meta = await call.readApp(listed.appId);
        if (!meta || meta.lifecycleState === 'installing') return;
        const spec = manifest.capabilities?.remote_access;
        const { templateRenders, applyRenders, withInputs } = await import('./app-inputs-settings');
        const { readStoredInputs } = await import('./app-inputs');
        const base = withInputs(manifest, await call.renders.context(meta, manifest),
          await readStoredInputs(meta.appId, manifest, call.renders.store));
        const ctx: Partial<VariableContext> = {
          ...base,
          platform: { ...(base.platform as VariableContext['platform']), ...homeNetworkPlatform(home!) },
          ...(spec ? { remote_access: remoteAccessVariables(spec, remoteAccessRecordOf(meta), home!) } : {}),
        };
        // Throws when a value is not known now: the app keeps what it has, and is tried again.
        const renders = templateRenders(manifest, meta, ctx, usesHomeNetwork);
        if (!renders.length || !await rendersDiffer(meta, manifest, renders, ctx, call)) return;
        console.log(`[remote-access] ${meta.appId}: the box's home network changed; its settings follow`);
        await applyRenders(meta, renders, ctx, call.renders);
      });
    } catch (error) {
      console.warn(`[remote-access] ${listed.appId} could not follow the box's home network: ${error instanceof Error ? error.message : String(error)}`);
      failed.push(listed.appId);
    }
  }
  return failed;
}

async function keepDeps(): Promise<KeepDeps> {
  const [{ scanInstalledApps, readInstallMetadata }, { readInstalledAppManifest }, { withAppLifecycle }, { withAppNetworkOperationLock },
    inputs, { incusRequest }, { readConfigFile }] = await Promise.all([
    import('./metadata'), import('./frozen-manifest'), import('./update-admission'), import('@/lib/incus/app-network-ipam'),
    import('./app-inputs-settings'), import('@/lib/incus/server'), import('./config-writer'),
  ]);
  return {
    installedApps: async () => (await scanInstalledApps()).apps,
    readApp: readInstallMetadata,
    readManifest: readInstalledAppManifest,
    withApp: (appId, work) => withAppLifecycle(appId, () => withAppNetworkOperationLock(appId, 'home-network', work)),
    readHomeNetwork,
    installed: async (meta, manifest) => {
      const env = await inputs.installedEnvironments(meta, manifest);
      const entrypoint: Record<string, string | undefined> = {};
      for (const container of meta.containers) {
        if (!container.containerName) continue;
        const instance = await incusRequest<{ config?: Record<string, string> }>('GET', `/1.0/instances/${encodeURIComponent(container.containerName)}`);
        entrypoint[container.containerName] = instance.metadata?.config?.['oci.entrypoint'];
      }
      return { env, entrypoint };
    },
    readFile: async (render, file, ctx) => {
      try {
        return (await readConfigFile(render.containerName, file, ctx, render.volumes)).toString('utf8');
      } catch {
        return null;
      }
    },
    renders: await inputs.serverDeps(),
  };
}

/** How often the keeper looks again by itself (a DHCP lease that changes only the network size). */
export const HOME_NETWORK_PASS_EVERY_MS = 15 * 60_000;

/** One keeper pass at a time; a pass asked for while one runs runs once more after it (it may read newer values). */
const homeNetworkPasses = Symbol.for('youeye.remote-access.home-network-passes');

/**
 * Run a keeper pass now (after a host-IP move, and the keeper's own passes). Returns the apps that could not follow;
 * never throws.
 */
export function runHomeNetworkPass(keep: () => Promise<string[]> = () => keepHomeNetworkValues()): Promise<string[]> {
  const state = globalThis as unknown as Record<symbol, { running: Promise<string[]> | null; again: Promise<string[]> | null } | undefined>;
  const passes = (state[homeNetworkPasses] ??= { running: null, again: null });
  const once = (): Promise<string[]> => keep().catch((error) => {
    console.warn(`[remote-access] keeping apps on the box's home network failed: ${error instanceof Error ? error.message : String(error)}`);
    return ['*'];
  });
  if (passes.running) {
    passes.again ??= passes.running.then(() => {
      passes.again = null;
      passes.running = once().finally(() => { passes.running = null; });
      return passes.running;
    });
    return passes.again;
  }
  passes.running = once().finally(() => { passes.running = null; });
  return passes.running;
}

/**
 * At start: once Incus answers, then again for the apps that could not follow (up to 10 tries, a minute apart), and
 * a pass every 15 minutes after that.
 */
export function startHomeNetworkKeeper(): void {
  const state = globalThis as unknown as { __youeyeHomeNetworkKeeper?: boolean };
  if (state.__youeyeHomeNetworkKeeper) return;
  state.__youeyeHomeNetworkKeeper = true;
  let tries = 0;
  const run = async () => {
    tries++;
    const failed = await runHomeNetworkPass();
    if (failed.length && tries < 10) setTimeout(() => { void run(); }, 60_000).unref?.();
  };
  setTimeout(() => { void run(); }, 30_000).unref?.();
  setInterval(() => { void runHomeNetworkPass(); }, HOME_NETWORK_PASS_EVERY_MS).unref?.();
}

// ─── Server wiring ────────────────────────────────────────

async function serverDeps(): Promise<RemoteAccessDeps> {
  const [{ readInstallMetadata, saveInstallMetadata }, { readInstalledAppManifest }, { applyRecordedReach }, inputs] = await Promise.all([
    import('./metadata'), import('./frozen-manifest'), import('./app-lan-access'), import('./app-inputs-settings'),
  ]);
  return {
    readMetadata: readInstallMetadata,
    saveMetadata: saveInstallMetadata,
    readManifest: readInstalledAppManifest,
    readHomeNetwork,
    status: (meta, spec) => readRemoteAccessStatus(meta, spec),
    applyReach: applyRecordedReach,
    renders: await inputs.serverDeps(),
    changed: (appId) => {
      void import('./remote-access-watch').then(({ nudgeRemoteAccessWatch }) => nudgeRemoteAccessWatch()).catch(() => undefined);
      void Promise.all([import('./ui-manifest-sync'), readInstalledAppManifest(appId)])
        .then(([{ syncAppManifestObjectToUI }, manifest]) => syncAppManifestObjectToUI(appId, manifest as unknown as Record<string, unknown>))
        .catch((error) => console.warn(`[remote-access] the dashboard could not learn ${appId}'s new choice: ${error instanceof Error ? error.message : error}`));
    },
  };
}
