import { identityOperation } from './internal-api';
import { ensureIdentitySchema, identityRows, identitySqlJson as sqlJson, identityStatementRows } from './store';

/**
 * The apps AI agents may use as the person (docs/youeye-id.md, "AI agents"; docs/app-manifest.md, "Tools for AI
 * agents"): the Control Panel keeps YouEye ID's list of installed apps that offer agent tools (`api.tools`, `api.mcp`)
 * in table identity_agent_apps (`agents.syncApps`, lib/agents/app-catalog.ts), with each app's address on its own
 * network and how it is signed in to. The consent page and Settings → AI agents offer those apps; youeye-api asks
 * `agents.apps` (lib/identity/agents.ts) at each call for the ones a grant may use now.
 */

export type AgentAppAccess = 'read' | 'change';
export type AgentAppGrants = Record<string, AgentAppAccess>;

export interface AgentAppToolInput { type: 'string' | 'integer' | 'number' | 'boolean'; in: 'path' | 'query' | 'body'; description: string; required?: boolean }

/** One `api.tools` entry, as the app's manifest gives it. */
export interface AgentAppTool {
  name: string;
  description: string;
  access: AgentAppAccess;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  input?: Record<string, AgentAppToolInput>;
}

/** One app in the catalog. */
export interface AgentAppEntry {
  id: string;
  name: string;
  /** The app's own address on its network, http://<address>:<port>. */
  url: string;
  /** The `api.auth` entry agents use: the person's key (`setup`, `manual`) or a YouEye ID token (`identity`). */
  auth: { id: string; scheme: string; provision: 'setup' | 'manual' | 'identity' };
  /** The app's sign-in client, for `identity` tokens. */
  clientId?: string | null;
  tools: AgentAppTool[];
  /** The app's own MCP server. */
  mcp?: { url: string } | null;
}

/** What the consent page and Settings offer one person. */
export interface OfferedAgentApp { id: string; name: string; change: boolean }

export const MAX_AGENT_APPS = 200;
const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const AUTH_ID = /^[a-z][a-z0-9-]{0,39}$/;
const SCHEME = /^(bearer|token|basic|header:[A-Za-z0-9-]{1,64})$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,39}$/;
// As the manifest schema takes them (lib/market/app-format/schema.ts, ApiTool).
const QUERY_KEY = /^[A-Za-z0-9_.\-[\]]{1,64}$/;
const BODY_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const INPUT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** PUT, PATCH and DELETE change things: a tool that uses one is a change tool, whatever it says. */
export const AGENT_CHANGE_METHODS: ReadonlySet<string> = new Set(['PUT', 'PATCH', 'DELETE']);
export const MAX_AGENT_APP_NAME = 80;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const TYPES = new Set(['string', 'integer', 'number', 'boolean']);
const PLACES = new Set(['path', 'query', 'body']);
const MAX_ENTRY_BYTES = 64 * 1024;

function plainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** http://<IPv4>:<port>[/path]: an app's address on its own network, never a name or the outside. */
function appAddress(value: unknown, withPath: boolean): string | null {
  if (typeof value !== 'string' || value.length > 300) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname) || !url.port
    || url.username || url.password || url.search || url.hash) return null;
  if (!withPath && url.pathname !== '/') return null;
  return withPath ? `${url.origin}${url.pathname}` : url.origin;
}

function validTool(value: unknown): AgentAppTool | null {
  if (!plainObject(value)) return null;
  const { name, description, access, method, path, query, body, input } = value;
  if (typeof name !== 'string' || !TOOL_NAME.test(name) || typeof description !== 'string' || !description || description.length > 500
    || (access !== 'read' && access !== 'change') || typeof method !== 'string' || !METHODS.has(method)
    || typeof path !== 'string' || !path.startsWith('/') || path.length > 500 || /[?#\s]/.test(path)) return null;
  if (access === 'read' && AGENT_CHANGE_METHODS.has(method)) return null;
  if (query !== undefined && !(plainObject(query) && Object.entries(query).every(([key, item]) => QUERY_KEY.test(key) && typeof item === 'string'))) return null;
  if (body !== undefined && !(plainObject(body) && Object.keys(body).every((key) => BODY_KEY.test(key)))) return null;
  if (input !== undefined && !(plainObject(input) && Object.entries(input).every(([key, item]) => INPUT_NAME.test(key) && plainObject(item)
    && TYPES.has(String(item.type)) && PLACES.has(String(item.in)) && typeof item.description === 'string'
    && (item.required === undefined || typeof item.required === 'boolean')))) return null;
  return {
    name, description, access, method: method as AgentAppTool['method'], path,
    ...(query ? { query: query as Record<string, string> } : {}),
    ...(body ? { body } : {}),
    ...(input ? { input: input as Record<string, AgentAppToolInput> } : {}),
  };
}

/** A catalog entry as the Control Panel sends it, checked; null when it is not one. */
export function validAgentAppEntry(value: unknown): AgentAppEntry | null {
  if (!plainObject(value)) return null;
  const text = JSON.stringify(value);
  // A lone surrogate (JSON.stringify writes only those as \ud800–\udfff) is text PostgreSQL's jsonb refuses: one such
  // entry would fail the whole catalog's write.
  if (text.length > MAX_ENTRY_BYTES || /(?<!\\)(?:\\\\)*\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(text)) return null;
  const { id, name, url, auth, clientId, tools, mcp } = value;
  if (typeof id !== 'string' || !APP_ID.test(id) || typeof name !== 'string' || !name.trim() || name.length > MAX_AGENT_APP_NAME) return null;
  const address = appAddress(url, false);
  if (!address || !plainObject(auth) || typeof auth.id !== 'string' || !AUTH_ID.test(auth.id)
    || typeof auth.scheme !== 'string' || !SCHEME.test(auth.scheme)
    || (auth.provision !== 'setup' && auth.provision !== 'manual' && auth.provision !== 'identity')) return null;
  if (clientId !== undefined && clientId !== null && (typeof clientId !== 'string' || !/^[A-Za-z0-9._-]{1,120}$/.test(clientId))) return null;
  if (auth.provision === 'identity' && !clientId) return null;
  const list = tools === undefined ? [] : tools;
  if (!Array.isArray(list) || list.length > 32) return null;
  const checked = list.map(validTool);
  if (checked.some((tool) => !tool) || new Set(checked.map((tool) => tool!.name)).size !== checked.length) return null;
  let server: { url: string } | null = null;
  if (mcp !== undefined && mcp !== null) {
    const mcpUrl = plainObject(mcp) ? appAddress(mcp.url, true) : null;
    if (!mcpUrl) return null;
    server = { url: mcpUrl };
  }
  if (checked.length === 0 && !server) return null;
  return {
    id, name: name.trim(), url: address,
    auth: { id: auth.id, scheme: auth.scheme, provision: auth.provision },
    ...(clientId ? { clientId } : {}),
    tools: checked as AgentAppTool[],
    ...(server ? { mcp: server } : {}),
  };
}

/** May an agent be let change things in this app: it lists a change tool, or it has its own MCP server. */
export function agentAppOffersChange(entry: AgentAppEntry): boolean {
  return Boolean(entry.mcp) || entry.tools.some((tool) => tool.access === 'change');
}

/**
 * The Control Panel's whole list (it sends every app that offers tools, each time): apps no longer in it are removed
 * from the catalog (a grant keeps its tick, which is used again when the app comes back). Returns how many it holds.
 */
async function syncAgentAppsHere(entries: unknown): Promise<number> {
  if (!Array.isArray(entries) || entries.length > MAX_AGENT_APPS) throw new Error('The agent app list is not a list');
  const checked: AgentAppEntry[] = [];
  for (const entry of entries) {
    const valid = validAgentAppEntry(entry);
    if (!valid) {
      console.warn(`[agents] an app's agent tools were left out: ${plainObject(entry) && typeof entry.id === 'string' ? entry.id.slice(0, 64) : 'unknown app'}`);
      continue;
    }
    if (!checked.some((other) => other.id === valid.id)) checked.push(valid);
  }
  await ensureIdentitySchema();
  const ids = checked.map((entry) => entry.id);
  const [row] = await identityStatementRows<{ n: number }>(`
    removed AS (
      DELETE FROM identity_agent_apps WHERE app_id NOT IN (SELECT jsonb_array_elements_text(${sqlJson(ids)})) RETURNING 1
    ),
    kept AS (
      INSERT INTO identity_agent_apps (app_id, entry)
      SELECT value->>'id', value FROM jsonb_array_elements(${sqlJson(checked)})
      ON CONFLICT (app_id) DO UPDATE SET entry = EXCLUDED.entry, updated_at = now()
        WHERE identity_agent_apps.entry IS DISTINCT FROM EXCLUDED.entry
      RETURNING 1
    )`, `SELECT ${checked.length}::int AS n`);
  return row?.n ?? checked.length;
}
export const syncAgentApps = identityOperation('agents.syncApps', syncAgentAppsHere);

/** The catalog as YouEye ID holds it (an entry that no longer reads as one is left out). */
export async function agentAppCatalog(only?: readonly string[]): Promise<AgentAppEntry[]> {
  await ensureIdentitySchema();
  const rows = await identityRows<{ entry: unknown }>(`SELECT entry FROM identity_agent_apps
    ${only ? `WHERE app_id IN (SELECT jsonb_array_elements_text(${sqlJson([...only])}))` : ''} ORDER BY app_id`);
  return rows.map((row) => validAgentAppEntry(row.entry)).filter((entry): entry is AgentAppEntry => Boolean(entry));
}

/** Of the catalog, the apps this person may open now. */
async function admittedApps(userId: string, catalog: AgentAppEntry[]): Promise<AgentAppEntry[]> {
  const { evaluateAppAdmission } = await import('@/lib/admission/store');
  // One app whose admission cannot be read now is left out; the others are still offered.
  const allowed = await Promise.all(catalog.map(async (entry) => {
    try {
      return (await evaluateAppAdmission(entry.id, userId)).allowed;
    } catch (error) {
      console.warn(`[agents] ${entry.id}: who may open it could not be read; agents do not get it now: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`);
      return false;
    }
  }));
  return catalog.filter((_, index) => allowed[index]);
}

/** The apps the consent page and Settings offer this person: those with tools that they may open. */
async function offeredAgentAppsHere(userId: string): Promise<OfferedAgentApp[]> {
  if (typeof userId !== 'string' || !/^[0-9a-f-]{36}$/.test(userId)) return [];
  const apps = await admittedApps(userId, await agentAppCatalog());
  return apps.map((entry) => ({ id: entry.id, name: entry.name, change: agentAppOffersChange(entry) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
export const offeredAgentApps = identityOperation('agents.offeredApps', offeredAgentAppsHere);

/** For `.catch` where apps are offered: no apps when they cannot be read now, and a log line; agents still connect. */
export function offeredAppsUnread(error: unknown): OfferedAgentApp[] {
  console.warn(`[agents] the apps agents may use could not be read: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`);
  return [];
}

/**
 * `requested` (app id → read or change) narrowed to what this person may give: apps in the catalog they may open, change
 * only where the app offers it (read otherwise). Unknown values are dropped.
 */
export async function narrowAgentApps(requested: unknown, userId: string): Promise<AgentAppGrants> {
  if (!plainObject(requested)) return {};
  const wanted = Object.entries(requested).filter(([id, access]) => APP_ID.test(id) && (access === 'read' || access === 'change'));
  if (wanted.length === 0) return {};
  const offered = await admittedApps(userId, await agentAppCatalog(wanted.map(([id]) => id)));
  const narrowed: AgentAppGrants = {};
  for (const entry of offered) {
    const access = requested[entry.id];
    narrowed[entry.id] = access === 'change' && agentAppOffersChange(entry) ? 'change' : 'read';
  }
  return narrowed;
}

/**
 * A change of a grant's apps from the consent page or Settings: `apps` for the apps this person is offered now, and
 * `replaces`, those apps' ids. A tick for an app not offered now (busy with an update, removed for a while, not open
 * to the person for now) is not on the page, so the change keeps it (`shown`: the apps the consent page showed, when
 * it says; an app shown is changed only if it is still offered): the grant's apps become
 * `(apps - replaces) || apps` (agentAppsChangeSql).
 */
export async function agentAppsChange(requested: unknown, userId: string, shown?: unknown): Promise<{ apps: AgentAppGrants; replaces: string[] }> {
  let offered = await admittedApps(userId, await agentAppCatalog());
  // The consent page says which apps it showed: only those change (an app that came back or went away while the
  // page was open, or none at all when the page could not read them, keeps what the grant holds).
  if (shown !== undefined) {
    const showed = new Set(Array.isArray(shown) ? shown.filter((id): id is string => typeof id === 'string') : []);
    offered = offered.filter((entry) => showed.has(entry.id));
  }
  const apps: AgentAppGrants = {};
  if (plainObject(requested)) {
    for (const entry of offered) {
      const access = Object.hasOwn(requested, entry.id) ? requested[entry.id] : undefined;
      if (access !== 'read' && access !== 'change') continue;
      apps[entry.id] = access === 'change' && agentAppOffersChange(entry) ? 'change' : 'read';
    }
  }
  return { apps, replaces: offered.map((entry) => entry.id) };
}

/** SQL for a grant's apps after `change`, from the apps it holds (`current`, a jsonb expression). */
export function agentAppsChangeSql(current: string, change: { apps: AgentAppGrants; replaces: string[] }): string {
  return `((COALESCE(${current}, '{}'::jsonb) - ARRAY(SELECT jsonb_array_elements_text(${sqlJson(change.replaces)}))) || ${sqlJson(change.apps)})`;
}

/** The apps of a grant an agent may use now, with what it may do in each (youeye-api's `agents.apps`). */
export async function usableAgentApps(userId: string, grants: AgentAppGrants, only?: string | null): Promise<(AgentAppEntry & { access: AgentAppAccess })[]> {
  const ids = Object.keys(grants).filter((id) => APP_ID.test(id) && (!only || id === only));
  if (ids.length === 0) return [];
  const apps = await admittedApps(userId, await agentAppCatalog(ids));
  return apps.map((entry) => {
    const access: AgentAppAccess = grants[entry.id] === 'change' && agentAppOffersChange(entry) ? 'change' : 'read';
    return { ...entry, access };
  });
}
