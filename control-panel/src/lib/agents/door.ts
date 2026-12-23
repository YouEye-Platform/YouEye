/**
 * The Control Panel's agent door: how youeye-api's box-management tools (api/internal/admintools) reach the box for
 * an admin's AI agent (docs/youeye-api.md, "Managing the box"). youeye-api holds no Incus certificate, no Spine socket
 * and no shell; it may call only `POST /api/internal/agent-admin/<action>`, one of a fixed list of actions
 * (admin-actions.ts), and every request must pass all of these here:
 *
 * - it came straight over the container network, not through one of Caddy's routes;
 * - from youeye-api's own address (the launcher's peer, never a header a client sets), the only address its network
 *   rule lets reach this port from youeye-api's side;
 * - with youeye-api's key for this door (Spine writes it, `/etc/youeye/agent-door-token`; read at each call);
 * - for an agent on the home network (the client address Caddy saw, as youeye-api forwards it), never one of the box's
 *   own addresses (an app's container, or the host itself, reaching the box's Name);
 * - with the agent's own credential, checked again at YouEye ID: valid for this box's /mcp, its person an admin now,
 *   its grant holding box:manage now.
 *
 * Then the action runs as that admin would in Settings (agent-session.ts).
 */
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { cameThroughProxy, normalizeAddress, PEER_HEADER, PEER_HEADER_FLAG } from '@/lib/auth/peer';
import type { AgentCaller } from '@/lib/identity/agents';
import { isBoxOwnAddress, type BoxNetworks } from '../../../../shared/public-address';

export const AGENT_DOOR_TOKEN_PATH = '/etc/youeye/agent-door-token';
/** The agent's bearer credential, as youeye-api received it. */
export const AGENT_CREDENTIAL_HEADER = 'x-youeye-agent-credential';
/** The address the agent connected from, as Caddy forwarded it to youeye-api. */
export const AGENT_CLIENT_HEADER = 'x-youeye-agent-client';
export const BOX_MANAGE_SCOPE = 'box:manage';

export interface AgentDoorDeps {
  /** youeye-api's key for this door; '' when Spine has not written it. */
  token(): Promise<string>;
  /** youeye-api's static address. */
  apiAddress(): Promise<string | null>;
  /** The credential checked at YouEye ID for this box's /mcp. */
  check(credential: string): Promise<AgentCaller | null>;
  /** The box's own networks (its host addresses and bridges); null when they cannot be read. */
  boxNetworks(): Promise<BoxNetworks | null>;
}

/** The box's networks are read again at most this often (an app's new bridge is there within it). */
const BOX_NETWORKS_MS = 30_000;
let keptBoxNetworks: { at: number; networks: BoxNetworks } | null = null;

export const agentDoorDeps: AgentDoorDeps = {
  token: async () => (await readFile(AGENT_DOOR_TOKEN_PATH, 'utf8').catch(() => '')).trim(),
  apiAddress: async () => (await import('@/lib/incus/static-ips')).getSystemStaticIP('youeye-api'),
  check: async (credential) => {
    const { agentSite, checkAgentCredential } = await import('@/lib/identity/agents');
    return checkAgentCredential({ credential, resource: (await agentSite()).resource });
  },
  boxNetworks: async () => {
    if (keptBoxNetworks && Date.now() - keptBoxNetworks.at < BOX_NETWORKS_MS) return keptBoxNetworks.networks;
    const { readBoxNetworks } = await import('@/lib/incus/box-networks');
    const networks = await readBoxNetworks().catch(() => null);
    if (networks) keptBoxNetworks = { at: Date.now(), networks };
    return networks;
  },
};

/** A refusal: its status, code and a line the agent may show. */
export interface DoorRefusal { status: number; code: string; error: string }

function refuse(status: number, code: string, error: string): { refusal: DoorRefusal } {
  return { refusal: { status, code, error } };
}

/**
 * Whether an address is on a home network: the private IPv4 ranges (10/8, 172.16/12, 192.168/16), IPv4 link-local, and
 * IPv6 unique-local (fc00::/7) and link-local (fe80::/10). Never loopback (Caddy's own view when it could not see the
 * client), shared address space (100.64/10, a carrier's or a tunnel's) or a public address.
 */
export function isHomeNetworkAddress(raw: string | null | undefined): boolean {
  const address = normalizeAddress(raw);
  if (!address) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if ([a, b, Number(v4[3]), Number(v4[4])].some((part) => part > 255)) return false;
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (!address.includes(':')) return false;
  const first = Number.parseInt(address.split(':')[0] || '0', 16);
  if (!Number.isFinite(first)) return false;
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

function sameKey(given: string, want: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(want)) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(want, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The admin behind a door request, or why it is refused (see the file's note for the order of the checks). */
export async function openAgentDoor(request: Request, deps: AgentDoorDeps = agentDoorDeps):
  Promise<{ caller: AgentCaller; client: string } | { refusal: DoorRefusal }> {
  const headers = request.headers;
  // Not a route of Caddy's, and only over the container network from youeye-api: anything else never learns the door is here.
  if (cameThroughProxy(headers) || process.env[PEER_HEADER_FLAG] !== '1') return refuse(404, 'not_found', 'Not found');
  const peer = normalizeAddress(headers.get(PEER_HEADER));
  const api = normalizeAddress(await deps.apiAddress().catch(() => null));
  if (!peer || !api || peer !== api) return refuse(404, 'not_found', 'Not found');
  const want = await deps.token();
  if (!want) return refuse(503, 'door_not_ready', 'The agent door has no key yet');
  const given = /^Bearer ([0-9a-f]{64})$/.exec(headers.get('authorization') ?? '')?.[1] ?? '';
  if (!sameKey(given, want)) return refuse(401, 'door_key', 'Not youeye-api');
  const client = normalizeAddress(headers.get(AGENT_CLIENT_HEADER) ?? '');
  if (!client || !isHomeNetworkAddress(client)) {
    return refuse(403, 'not_home_network', 'Managing the box is only for agents on the home network');
  }
  // An app on the box reaching its Name comes from one of the box's own addresses: never an agent's device.
  const box = await deps.boxNetworks().catch(() => null);
  if (!box) return refuse(503, 'unavailable', 'The box\'s own networks could not be read; try again in a moment');
  if (isBoxOwnAddress(client, box)) {
    return refuse(403, 'not_home_network', 'Managing the box is only for agents on a device of the home network, not from the box itself');
  }
  const credential = headers.get(AGENT_CREDENTIAL_HEADER) ?? '';
  if (!credential) return refuse(401, 'no_credential', 'No agent credential');
  const caller = await deps.check(credential);
  if (!caller) return refuse(401, 'invalid_credential', 'The agent\'s sign-in is no longer valid');
  if (!caller.admin) return refuse(403, 'admin_required', 'Only an admin\'s agent can manage the box');
  if (caller.kind !== 'agent') {
    return refuse(403, 'agent_required', 'Managing the box needs an agent signed in with YouEye ID, not a personal key');
  }
  if (!caller.scopes.includes(BOX_MANAGE_SCOPE)) {
    return refuse(403, 'scope_required', 'This agent may not manage the box (Settings → Keys and access)');
  }
  return { caller, client };
}
