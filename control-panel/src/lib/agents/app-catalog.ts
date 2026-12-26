import type { AppManifest, InstallMetadata } from '@/lib/market/types';
import type { InstanceRound } from '@/lib/incus/instance-round';
import { MAX_AGENT_APP_NAME, type AgentAppEntry, type AgentAppTool } from '@/lib/identity/agent-apps';

/**
 * The installed apps AI agents may use as the person (docs/app-manifest.md, "Tools for AI agents"): for each app whose
 * installed release lists `api.tools` or `api.mcp`, its address on its own network, the sign-in agents' calls carry
 * (the person's own key, or a YouEye ID token) and its tools, sent to YouEye ID (`agents.syncApps`), which offers them
 * on the consent page and answers youeye-api. A pass runs at every app change (with the app-provider pass, which every
 * install, update, removal and restore asks for), at the Control Panel's start and every 10 minutes. An app that has
 * just started has no address yet: a pass follows after 5, 15 and 45 seconds, and one when the app's own check first
 * finds it healthy (`agentCatalogAppHealthy`).
 */

export interface AgentCatalogDeps {
  installed(): Promise<{ apps: InstallMetadata[]; damaged: string[] }>;
  /** The installed release's manifest (frozen at install or update). */
  manifest(meta: InstallMetadata): Promise<AppManifest>;
  /** A container's address on the app's network (`main` or a sidecar; a stopped container keeps its lease). */
  address(meta: InstallMetadata, manifest: AppManifest, container: string): Promise<string>;
  sync(entries: AgentAppEntry[]): Promise<number>;
  log(line: string): void;
  /** Milliseconds on a clock that is never set (a box's own clock may jump just after its start); for tests. */
  now?(): number;
}

/** A name cut to what YouEye ID takes, by whole characters (never half of an emoji's pair). */
function cutName(name: string): string {
  let cut = '';
  for (const char of name) {
    if (cut.length + char.length > MAX_AGENT_APP_NAME) break;
    cut += char;
  }
  return cut;
}

/** The `api.auth` entry agents' calls use: the person's own key first, else a YouEye ID token. */
export function agentAuthOf(api: AppManifest['api']): AgentAppEntry['auth'] | null {
  const entries = api?.auth ?? [];
  const entry = entries.find((item) => item.principal === 'user' && (item.provision === 'setup' || item.provision === 'manual'))
    ?? entries.find((item) => item.principal === 'user' && item.provision === 'identity');
  return entry ? { id: entry.id, scheme: entry.scheme, provision: entry.provision as AgentAppEntry['auth']['provision'] } : null;
}

/**
 * One app's catalog entry, or null when its installed release offers agents nothing they could use (no tools, no MCP
 * server, no sign-in for them, no port). `address` gives a container's address by its manifest name.
 */
export async function agentCatalogEntry(meta: InstallMetadata, manifest: AppManifest,
  address: (container: string) => Promise<string>): Promise<AgentAppEntry | null> {
  const api = manifest.api;
  const tools = (api?.tools ?? []) as AgentAppTool[];
  if (!api || (tools.length === 0 && !api.mcp)) return null;
  const auth = agentAuthOf(api);
  if (!auth) return null;
  const clientId = auth.provision === 'identity' ? meta.ssoClientId || meta.ssoSlug || null : null;
  if (auth.provision === 'identity' && !clientId) return null;
  const main = manifest.containers.find((spec) => spec.primary) ?? manifest.containers[0];
  if (!main?.port) return null;
  const entry: AgentAppEntry = {
    id: meta.appId,
    name: cutName(manifest.metadata?.name?.trim() || meta.appId),
    url: `http://${await address(main.name)}:${main.port}`,
    auth,
    ...(clientId ? { clientId } : {}),
    tools,
  };
  if (api.mcp) {
    const spec = manifest.containers.find((container) => container.name === (api.mcp!.container ?? main.name));
    const port = api.mcp.port ?? spec?.port;
    if (spec && port) entry.mcp = { url: `http://${await address(spec.name)}:${port}${api.mcp.path}` };
  }
  return entry.tools.length || entry.mcp ? entry : null;
}

/** Installed and settled: an install under way or a removal pending keeps the entry it had. */
function settled(app: Pick<InstallMetadata, 'lifecycleState' | 'cleanupPending'>) {
  return (app.lifecycleState ?? 'active') === 'active' && !app.cleanupPending;
}

/** Not turned off, by its record: its address is on its way. */
function shouldRun(app: Pick<InstallMetadata, 'enabled' | 'desiredState'>) {
  return app.enabled !== false && app.desiredState !== 'stopped';
}

/** A container of the app has no address (yet). */
class AgentAppAddressError extends Error {}

/** Passes after the first one that found something missing (an app's address, YouEye ID), counted from it. */
export const AGENT_CATALOG_RETRY_MS = [5_000, 15_000, 45_000];

const clock = (deps?: AgentCatalogDeps) => (deps?.now ? deps.now() : performance.now());

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

interface CatalogState {
  /** The last entry built for each app: kept while the app is busy (an update) or its facts cannot be read. */
  last: Map<string, AgentAppEntry>;
  pass: Promise<void> | null;
  again: boolean;
  logged: Set<string>;
  sweep: ReturnType<typeof setInterval> | null;
  /** Apps that should run and had no address, since when; `asked`: their healthy check asked for a pass already. */
  waiting: Map<string, { since: number; asked: boolean }>;
  /** Since when the list could not be sent. */
  unsent: number | null;
  retry: ReturnType<typeof setTimeout> | null;
}
const stateKey = Symbol.for('youeye.agent-app-catalog');
const stateGlobal = globalThis as typeof globalThis & { [stateKey]?: CatalogState };
const state: CatalogState = stateGlobal[stateKey] ??= {
  last: new Map(), pass: null, again: false, logged: new Set(), sweep: null, waiting: new Map(), unsent: null, retry: null,
};

/** For tests. */
export function resetAgentCatalogStateForTest() {
  if (state.retry) clearTimeout(state.retry);
  Object.assign(state, { last: new Map(), pass: null, again: false, logged: new Set(), waiting: new Map(), unsent: null, retry: null });
}

function logOnce(deps: AgentCatalogDeps, key: string, line: string) {
  if (state.logged.has(key)) return;
  state.logged.add(key);
  deps.log(line);
}

/** So many apps are read at the same time: one slow app doesn't hold up the list of all. */
const READ_AT_ONCE = 6;

/** One pass: every installed app's entry, sent to YouEye ID as the whole list. Returns what was sent. */
export async function syncAgentCatalog(deps: AgentCatalogDeps): Promise<AgentAppEntry[]> {
  const { apps, damaged } = await deps.installed();
  const read: Array<AgentAppEntry | null> = apps.map(() => null);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, apps.length) }, async () => {
    while (next < apps.length) {
      const index = next++;
      read[index] = await catalogEntryNow(deps, apps[index], damaged.includes(apps[index].appId));
    }
  }));
  const entries = read.filter((entry): entry is AgentAppEntry => entry !== null);
  const seen = new Set(apps.map((app) => app.appId));
  for (const appId of [...state.last.keys()]) if (!seen.has(appId)) state.last.delete(appId);
  for (const appId of [...state.waiting.keys()]) if (!seen.has(appId)) state.waiting.delete(appId);
  await deps.sync(entries);
  return entries;
}

/** The app's entry as it is now; the last one while it is busy or its facts cannot be read; null when it has none. */
async function catalogEntryNow(deps: AgentCatalogDeps, meta: InstallMetadata, damaged: boolean): Promise<AgentAppEntry | null> {
  if (!shouldRun(meta)) state.waiting.delete(meta.appId);
  if (!settled(meta) || damaged) return state.last.get(meta.appId) ?? null;
  try {
    const manifest = await deps.manifest(meta);
    const entry = await agentCatalogEntry(meta, manifest, async (container) => {
      try {
        return await deps.address(meta, manifest, container);
      } catch (error) {
        throw new AgentAppAddressError(errorText(error));
      }
    });
    state.waiting.delete(meta.appId);
    if (entry) state.last.set(meta.appId, entry);
    else state.last.delete(meta.appId);
    return entry;
  } catch (error) {
    if (error instanceof AgentAppAddressError && shouldRun(meta) && !state.waiting.has(meta.appId)) {
      state.waiting.set(meta.appId, { since: clock(deps), asked: false });
    }
    logOnce(deps, `${meta.appId}:${errorText(error)}`, `[agent-apps] ${meta.appId}: its tools for agents could not be read: ${errorText(error)}`);
    return state.last.get(meta.appId) ?? null;
  }
}

function defaultDeps(): AgentCatalogDeps {
  // One list of the containers for every address a pass asks (read again once it is a few seconds old).
  const round: InstanceRound = {};
  return {
    async installed() {
      return (await import('@/lib/market/metadata')).scanInstalledApps();
    },
    async manifest(meta) {
      return (await import('@/lib/market/frozen-manifest')).readFrozenUpdateManifest(meta.appId, meta.installedVersion);
    },
    async address(meta, manifest, container) {
      const [{ setupContainers }, { appContainerAddress }] = await Promise.all([
        import('@/lib/market/setup-context'), import('@/lib/incus/app-network'),
      ]);
      return appContainerAddress(setupContainers(manifest, meta)[container], meta.appId, 'eth0',
        { allowStopped: true, round });
    },
    async sync(entries) {
      return (await import('@/lib/identity/agent-apps')).syncAgentApps(entries);
    },
    log: (line) => console.warn(line),
  };
}

/** An app changed: bring YouEye ID's list up to date in the background (one pass at a time). Never rejects. */
export function requestAgentCatalogSync(deps?: AgentCatalogDeps): Promise<void> {
  if (state.pass) {
    state.again = true;
    return state.pass;
  }
  const pass: Promise<void> = (async () => {
    const resolved = deps ?? defaultDeps();
    do {
      state.again = false;
      try {
        await syncAgentCatalog(resolved);
        state.unsent = null;
      } catch (error) {
        state.unsent ??= clock(resolved);
        logOnce(resolved, `sync:${errorText(error)}`, `[agent-apps] The apps agents may use could not be sent to YouEye ID; tried again within 10 minutes: ${errorText(error)}`);
      }
    } while (state.again);
  })().finally(() => {
    if (state.pass === pass) state.pass = null;
    scheduleRetry(deps);
  });
  state.pass = pass;
  return pass;
}

/** The next pass for what is still missing, if one is left (AGENT_CATALOG_RETRY_MS); the sweep comes after that. */
function scheduleRetry(deps?: AgentCatalogDeps) {
  if (state.retry) clearTimeout(state.retry);
  state.retry = null;
  const now = clock(deps);
  const delays = [...[...state.waiting.values()].map((entry) => entry.since), ...(state.unsent === null ? [] : [state.unsent])]
    .flatMap((since) => AGENT_CATALOG_RETRY_MS.map((after) => since + after - now).filter((delay) => delay > 0).slice(0, 1));
  if (!delays.length) return;
  state.retry = setTimeout(() => {
    state.retry = null;
    void requestAgentCatalogSync(deps);
  }, Math.min(...delays));
  state.retry.unref?.();
}

/**
 * The app's own check found it healthy (lib/market/app-prober.ts, each time): one more pass when the last one had no
 * address for it, which covers an app that took longer than the passes above and one Incus started by itself.
 */
export function agentCatalogAppHealthy(appId: string, deps?: AgentCatalogDeps): void {
  const waiting = state.waiting.get(appId);
  if (!waiting || waiting.asked) return;
  waiting.asked = true;
  void requestAgentCatalogSync(deps);
}

/** A pass now (Control Panel start) and every 10 minutes after. */
export function startAgentCatalogSync() {
  void requestAgentCatalogSync();
  if (state.sweep) return;
  state.sweep = setInterval(() => { void requestAgentCatalogSync(); }, 10 * 60_000);
  state.sweep.unref?.();
}
