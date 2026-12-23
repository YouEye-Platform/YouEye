/**
 * An admin's AI agent's risky actions wait for the person's tap on the box (docs/youeye-api.md, "Managing the box"):
 * removing an app (with or without its data), updating YouEye, and installing or updating an app the Market would ask
 * the person about first (not from a market, so nobody checked it, or with setup files that run inside its containers). The agent's tool answers "waiting for approval" with
 * the request's id; the person gets a notification on the dashboard that opens the request in Settings (Allow / Deny);
 * a request nobody answered ends after 10 minutes. `check_request` reads its outcome. So an agent tricked by something
 * it read cannot remove anything, or run code nobody checked, by itself.
 *
 * A request belongs to one grant and one person: only that person allows it, signed in on the box, while they are an
 * admin and the grant still holds box:manage (asked again at YouEye ID when they tap). It runs then, as that admin
 * (agent-session.ts), in the background; its outcome is kept here for a week.
 *
 * One JSON file in the Control Panel's state (one process writes it; changes are serialised here).
 */
import { randomUUID } from 'node:crypto';
import type { FolderNames } from '@/lib/market/household-dictionary';
import { readJSON, statePath, writeJSON } from '@/lib/storage/json-store';

export const AGENT_REQUEST_MINUTES = 10;
/** Ended requests are kept this long, at most AGENT_REQUESTS_KEPT of them. */
const ENDED_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const AGENT_REQUESTS_KEPT = 200;
/** Requests one grant may have waiting at once. */
export const AGENT_REQUESTS_WAITING_PER_GRANT = 5;

export type AgentRequestAction = 'uninstall_app' | 'start_youeye_update' | 'install_app' | 'update_app';
export type AgentRequestState = 'waiting' | 'denied' | 'expired' | 'running' | 'done' | 'failed';

export interface AgentRequest {
  id: string;
  grantId: string;
  /** The person (YouEye ID id) who allows it, and their user name. */
  userId: string;
  username: string;
  /** The agent's name as its grant shows it ("Claude Code"). */
  clientName: string;
  action: AgentRequestAction;
  /** The app it is about, by id and name. */
  app?: string;
  appName?: string;
  /** uninstall_app: whether the app's data goes too. */
  deleteData?: boolean;
  /** start_youeye_update: the release the person allows (by its manifest) and its version. */
  manifestSha256?: string;
  version?: string;
  /** install_app: where it comes from (a source id) and its address on the box. */
  sourceId?: string;
  sourceName?: string;
  subdomain?: string;
  /** install_app, update_app: not from a market (an Added app or a draft): nobody checked it. */
  unverified?: boolean;
  /** install_app, update_app: the setup files it runs inside its containers (their names). */
  setups?: string[];
  /** install_app, update_app from a file or a draft: the manifest the person allows (a changed draft is refused). */
  manifestDigest?: string;
  /** install_app, update_app: what else the Market's dialog would say of it (images, home network, ports, USB, household folders). */
  cautions?: AgentRequestCaution[];
  /** install_app, update_app: the job the allowed action queued (check_job). */
  job?: string;
  state: AgentRequestState;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
  endedAt?: string;
  /** What happened, in one line (done or failed). */
  outcome?: string;
  /** The notification that asks the person (taken back once answered). */
  notices?: { userId: string; id: string }[];
}

/** One line of what an app runs and asks of the box, as the Market's install dialog says it (the person's language). */
export interface AgentRequestCaution {
  kind: 'image' | 'home_network' | 'home_network_refused' | 'port' | 'usb'
    /** The household folders it sees, changes, changes whole, or sees with the internet at hand (`names`). */
    | 'folders_sees' | 'folders_changes' | 'folders_whole' | 'folders_internet';
  value?: string;
  names?: Partial<FolderNames>[];
}

/** At most this many cautions, each value this long, are kept with a request. */
export const AGENT_REQUEST_CAUTIONS = { count: 30, length: 200 };

/** The first ones that fit. An app may name any number of images, ports and USB devices: they never crowd out the others. */
function keptCautions(cautions: AgentRequestCaution[]): AgentRequestCaution[] {
  const many = (caution: AgentRequestCaution) => caution.kind === 'image' || caution.kind === 'port' || caution.kind === 'usb';
  let room = AGENT_REQUEST_CAUTIONS.count - cautions.filter((caution) => !many(caution)).length;
  return cautions.filter((caution) => !many(caution) || room-- > 0);
}

interface Store { schemaVersion: 1; requests: Record<string, AgentRequest> }

let storePath = statePath('agent-requests.json');
/** Tests: another file. */
export function setAgentRequestStorePathForTests(path: string): void { storePath = path; }

/**
 * When this process started (a request still "running" from before was cut off by a restart), and the chain that
 * serialises changes: kept on globalThis, so every copy of this module Next loads (one per route bundle) shares them.
 */
const SHARED = Symbol.for('youeye.agentRequests');
const shared = ((globalThis as Record<symbol, unknown>)[SHARED] ??= { started: new Date().toISOString(), chain: Promise.resolve() }) as {
  started: string; chain: Promise<unknown>;
};
const PROCESS_STARTED = shared.started;

/** Changes one after another (a read-modify-write each). */
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = shared.chain.then(work, work);
  shared.chain = next.catch(() => undefined);
  return next;
}

async function load(): Promise<Store> {
  const requests = (await readJSON<Partial<Store>>(storePath))?.requests;
  return { schemaVersion: 1, requests: requests && typeof requests === 'object' && !Array.isArray(requests) ? requests : {} };
}

/** A waiting request past its time is expired; one running from before this process started was cut off. */
function settle(request: AgentRequest, now: number): boolean {
  if (request.state === 'waiting' && Date.parse(request.expiresAt) <= now) {
    request.state = 'expired';
    request.endedAt = request.expiresAt;
    return true;
  }
  if (request.state === 'running' && (request.decidedAt ?? '') < PROCESS_STARTED) {
    request.state = 'failed';
    request.endedAt = new Date(now).toISOString();
    request.outcome = 'The Control Panel restarted while it ran; check the app in Settings';
    return true;
  }
  return false;
}

function prune(store: Store, now: number): void {
  const ended = Object.values(store.requests).filter((request) => request.state !== 'waiting' && request.state !== 'running');
  for (const request of ended) {
    if (now - Date.parse(request.endedAt ?? request.createdAt) > ENDED_KEPT_MS) delete store.requests[request.id];
  }
  const all = Object.values(store.requests).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const request of all.slice(AGENT_REQUESTS_KEPT)) {
    if (request.state !== 'waiting' && request.state !== 'running') delete store.requests[request.id];
  }
}

export class AgentRequestRefusal extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'AgentRequestRefusal';
  }
}

/** A new waiting request (the notification is sent by the caller). */
export function createAgentRequest(input: Omit<AgentRequest, 'id' | 'state' | 'createdAt' | 'expiresAt'>, now = Date.now()): Promise<AgentRequest> {
  return serial(async () => {
    const store = await load();
    for (const request of Object.values(store.requests)) settle(request, now);
    const waiting = Object.values(store.requests).filter((request) => request.grantId === input.grantId && request.state === 'waiting');
    if (waiting.length >= AGENT_REQUESTS_WAITING_PER_GRANT) {
      throw new AgentRequestRefusal('too_many_waiting', `${waiting.length} requests of this agent already wait for an answer on the box`);
    }
    const request: AgentRequest = {
      ...input,
      ...(input.cautions ? { cautions: keptCautions(input.cautions).map((caution) => ({
        kind: caution.kind, ...(caution.value !== undefined ? { value: caution.value.slice(0, AGENT_REQUEST_CAUTIONS.length) } : {}),
        ...(caution.names ? { names: caution.names } : {}),
      })) } : {}),
      id: randomUUID(),
      state: 'waiting',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + AGENT_REQUEST_MINUTES * 60_000).toISOString(),
    };
    store.requests[request.id] = request;
    prune(store, now);
    await writeJSON(storePath, store);
    return request;
  });
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One request as it stands now (expired when its time passed), or null. */
export function getAgentRequest(id: string, now = Date.now()): Promise<AgentRequest | null> {
  if (!ID.test(id)) return Promise.resolve(null);
  return serial(async () => {
    const store = await load();
    const request = store.requests[id];
    if (!request) return null;
    if (settle(request, now)) await writeJSON(storePath, store);
    return request;
  });
}

/** A person's requests, newest first (the waiting ones first). */
export function listAgentRequests(userId: string, now = Date.now()): Promise<AgentRequest[]> {
  return serial(async () => {
    const store = await load();
    let changed = false;
    for (const request of Object.values(store.requests)) changed = settle(request, now) || changed;
    if (changed) await writeJSON(storePath, store);
    return Object.values(store.requests).filter((request) => request.userId === userId)
      .sort((a, b) => Number(b.state === 'waiting') - Number(a.state === 'waiting') || b.createdAt.localeCompare(a.createdAt));
  });
}

/**
 * The person's answer: a waiting request of theirs becomes denied, or running (the caller runs it then). Refused when
 * it is not theirs, no longer waiting or expired.
 */
export function decideAgentRequest(id: string, userId: string, decision: 'allow' | 'deny', now = Date.now()): Promise<AgentRequest> {
  return serial(async () => {
    const store = await load();
    const request = ID.test(id) ? store.requests[id] : undefined;
    if (!request || request.userId !== userId) throw new AgentRequestRefusal('not_found', 'No such request');
    if (settle(request, now)) await writeJSON(storePath, store);
    if (request.state !== 'waiting') {
      throw new AgentRequestRefusal('not_waiting', request.state === 'expired' ? 'This request expired' : 'This request was already answered');
    }
    request.decidedAt = new Date(now).toISOString();
    request.state = decision === 'allow' ? 'running' : 'denied';
    if (decision === 'deny') {
      request.endedAt = request.decidedAt;
      request.outcome = 'Denied on the box';
    }
    await writeJSON(storePath, store);
    return { ...request };
  });
}

/** A running request's end (`job`: the install or update it queued). */
export function endAgentRequest(id: string, ok: boolean, outcome: string, now = Date.now(), job?: string): Promise<AgentRequest | null> {
  return serial(async () => {
    const store = await load();
    const request = store.requests[id];
    if (!request || request.state !== 'running') return null;
    request.state = ok ? 'done' : 'failed';
    request.endedAt = new Date(now).toISOString();
    request.outcome = outcome.slice(0, 500);
    if (job) request.job = job;
    await writeJSON(storePath, store);
    return { ...request };
  });
}

/** Note the notification that asks for it. */
export function noteAgentRequestNotices(id: string, notices: { userId: string; id: string }[]): Promise<void> {
  return serial(async () => {
    const store = await load();
    const request = store.requests[id];
    if (!request) return;
    request.notices = notices;
    await writeJSON(storePath, store);
  });
}

/** What an agent may read of a request (`check_request`): never another grant's. */
export function agentRequestView(request: AgentRequest) {
  return {
    request_id: request.id,
    action: request.action,
    ...(request.app ? { app: request.app } : {}),
    ...(request.deleteData !== undefined ? { delete_data: request.deleteData } : {}),
    ...(request.version ? { version: request.version } : {}),
    ...(request.sourceId ? { source: request.sourceId } : {}),
    ...(request.unverified ? { not_from_a_market: true } : {}),
    ...(request.setups?.length ? { setup_files: request.setups } : {}),
    state: request.state,
    created_at: request.createdAt,
    expires_at: request.expiresAt,
    ...(request.decidedAt ? { decided_at: request.decidedAt } : {}),
    ...(request.endedAt ? { ended_at: request.endedAt } : {}),
    ...(request.outcome ? { outcome: request.outcome } : {}),
    ...(request.job ? { job: request.job } : {}),
  };
}

/** The request in one plain line, as the notification and Settings say it ("uninstall Jellyfin and delete its data"). */
export function agentRequestWhat(request: Pick<AgentRequest, 'action' | 'appName' | 'app' | 'deleteData' | 'version' | 'unverified'>): string {
  if (request.action === 'install_app' || request.action === 'update_app') {
    // An app nobody checked named itself: its id goes beside the name it gave ("Memo draft (memo-draft)").
    const name = request.appName || request.app || 'an app';
    const shown = request.unverified && request.app && request.appName && request.appName !== request.app ? `${name} (${request.app})` : name;
    if (request.action === 'install_app') return `install ${shown}`;
    return request.version ? `update ${shown} to ${request.version}` : `update ${shown}`;
  }
  if (request.action === 'uninstall_app') {
    const name = request.appName || request.app || 'an app';
    return request.deleteData ? `uninstall ${name} and delete its data` : `uninstall ${name}`;
  }
  return request.version ? `update YouEye to ${request.version}` : 'update YouEye';
}

/** A waiting or running install or update of `app` (a draft of it is not saved again meanwhile), or null. */
export function openAppAgentRequest(app: string, now = Date.now()): Promise<AgentRequest | null> {
  return serial(async () => {
    const store = await load();
    let changed = false;
    for (const request of Object.values(store.requests)) changed = settle(request, now) || changed;
    if (changed) await writeJSON(storePath, store);
    return Object.values(store.requests).find((request) => request.app === app
      && (request.action === 'install_app' || request.action === 'update_app')
      && (request.state === 'waiting' || request.state === 'running')) ?? null;
  });
}
