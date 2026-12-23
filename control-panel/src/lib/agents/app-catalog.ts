import type { AppManifest, InstallMetadata } from '@/lib/market/types';
import { MAX_AGENT_APP_NAME, type AgentAppEntry, type AgentAppTool } from '@/lib/identity/agent-apps';

/**
 * The installed apps AI agents may use as the person (docs/app-manifest.md, "Tools for AI agents"): for each app whose
 * installed release lists `api.tools` or `api.mcp`, its address on its own network, the sign-in agents' calls carry
 * (the person's own key, or a YouEye ID token) and its tools, sent to YouEye ID (`agents.syncApps`), which offers them
 * on the consent page and answers youeye-api. A pass runs at every app change (with the app-provider pass, which every
 * install, update, removal and restore asks for), at the Control Panel's start and every 10 minutes.
 */

export interface AgentCatalogDeps {
  installed(): Promise<{ apps: InstallMetadata[]; damaged: string[] }>;
  /** The installed release's manifest (frozen at install or update). */
  manifest(meta: InstallMetadata): Promise<AppManifest>;
  /** A container's address on the app's network (`main` or a sidecar; a stopped container keeps its lease). */
  address(meta: InstallMetadata, manifest: AppManifest, container: string): Promise<string>;
  sync(entries: AgentAppEntry[]): Promise<number>;
  log(line: string): void;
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

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

interface CatalogState {
  /** The last entry built for each app: kept while the app is busy (an update) or its facts cannot be read. */
  last: Map<string, AgentAppEntry>;
  pass: Promise<void> | null;
  again: boolean;
  logged: Set<string>;
  sweep: ReturnType<typeof setInterval> | null;
}
const stateKey = Symbol.for('youeye.agent-app-catalog');
const stateGlobal = globalThis as typeof globalThis & { [stateKey]?: CatalogState };
const state: CatalogState = stateGlobal[stateKey] ??= { last: new Map(), pass: null, again: false, logged: new Set(), sweep: null };

/** For tests. */
export function resetAgentCatalogStateForTest() {
  Object.assign(state, { last: new Map(), pass: null, again: false, logged: new Set() });
}

function logOnce(deps: AgentCatalogDeps, key: string, line: string) {
  if (state.logged.has(key)) return;
  state.logged.add(key);
  deps.log(line);
}

/** One pass: every installed app's entry, sent to YouEye ID as the whole list. Returns what was sent. */
export async function syncAgentCatalog(deps: AgentCatalogDeps): Promise<AgentAppEntry[]> {
  const { apps, damaged } = await deps.installed();
  const entries: AgentAppEntry[] = [];
  const seen = new Set<string>();
  for (const meta of apps) {
    seen.add(meta.appId);
    if (!settled(meta) || damaged.includes(meta.appId)) {
      const kept = state.last.get(meta.appId);
      if (kept) entries.push(kept);
      continue;
    }
    try {
      const manifest = await deps.manifest(meta);
      const entry = await agentCatalogEntry(meta, manifest, (container) => deps.address(meta, manifest, container));
      if (entry) {
        entries.push(entry);
        state.last.set(meta.appId, entry);
      } else {
        state.last.delete(meta.appId);
      }
    } catch (error) {
      const kept = state.last.get(meta.appId);
      if (kept) entries.push(kept);
      logOnce(deps, `${meta.appId}:${errorText(error)}`, `[agent-apps] ${meta.appId}: its tools for agents could not be read: ${errorText(error)}`);
    }
  }
  for (const appId of [...state.last.keys()]) if (!seen.has(appId)) state.last.delete(appId);
  await deps.sync(entries);
  return entries;
}

function defaultDeps(): AgentCatalogDeps {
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
      return appContainerAddress(setupContainers(manifest, meta)[container], meta.appId, 'eth0', { allowStopped: true });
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
      } catch (error) {
        logOnce(resolved, `sync:${errorText(error)}`, `[agent-apps] The apps agents may use could not be sent to YouEye ID; tried again within 10 minutes: ${errorText(error)}`);
      }
    } while (state.again);
  })().finally(() => { if (state.pass === pass) state.pass = null; });
  state.pass = pass;
  return pass;
}

/** A pass now (Control Panel start) and every 10 minutes after. */
export function startAgentCatalogSync() {
  void requestAgentCatalogSync();
  if (state.sweep) return;
  state.sweep = setInterval(() => { void requestAgentCatalogSync(); }, 10 * 60_000);
  state.sweep.unref?.();
}
