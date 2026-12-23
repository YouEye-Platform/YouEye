/**
 * The person's side of an agent's waiting request (requests.ts): the notification that asks them, their answer in
 * Settings, and the action itself once they allow it: run as them, in the background, through the route Settings uses.
 * Each answer and outcome is a line in the agent's activity.
 */
import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { actAsAgentAdmin } from '@/lib/auth/agent-session';
import {
  AGENT_REQUEST_MINUTES, AgentRequestRefusal, agentRequestWhat, decideAgentRequest, endAgentRequest, getAgentRequest,
  type AgentRequest,
} from './requests';
import { BOX_MANAGE_SCOPE } from './door';
import type { AgentCaller } from '@/lib/identity/agents';

/** Where Settings shows one request (the notification's link). */
export function agentRequestPath(id: string): string {
  return `/settings/keys/requests/${id}`;
}

/**
 * The notification's title: "Your AI agent Claude Code wants to uninstall Jellyfin". The agent named itself, so the
 * title says it is the person's agent asking, whatever name it gave.
 */
export function agentRequestTitle(request: AgentRequest): string {
  return `Your AI agent ${request.clientName} wants to ${agentRequestWhat(request)}`;
}

/** What Settings shows of a request: the agent's name, the action in words and where it stands. */
export function agentRequestPersonView(request: AgentRequest) {
  return {
    id: request.id,
    clientName: request.clientName,
    action: request.action,
    what: agentRequestWhat(request),
    ...(request.app ? { app: request.app } : {}),
    ...(request.appName ? { appName: request.appName } : {}),
    ...(request.deleteData !== undefined ? { deleteData: request.deleteData } : {}),
    ...(request.version ? { version: request.version } : {}),
    ...(request.sourceName ? { sourceName: request.sourceName } : {}),
    ...(request.unverified ? { unverified: true } : {}),
    ...(request.setups?.length ? { setups: request.setups } : {}),
    ...(request.cautions?.length ? { cautions: request.cautions } : {}),
    state: request.state,
    createdAt: request.createdAt,
    expiresAt: request.expiresAt,
    ...(request.decidedAt ? { decidedAt: request.decidedAt } : {}),
    ...(request.endedAt ? { endedAt: request.endedAt } : {}),
    ...(request.outcome ? { outcome: request.outcome } : {}),
  };
}

export type AgentRequestPersonView = ReturnType<typeof agentRequestPersonView>;

/** Ask the person on the dashboard; the notification is taken back once the request is answered or expired. */
export async function notifyAgentRequest(request: AgentRequest): Promise<{ userId: string; id: string }[]> {
  const { sendNotificationToUI, withdrawNotificationsInUI } = await import('@/lib/health/notification-bridge');
  const sent = await sendNotificationToUI({
    userId: request.userId,
    title: agentRequestTitle(request),
    message: `Your AI agent asks for this through Manage the box. Nothing happens unless you allow it here; it expires in ${AGENT_REQUEST_MINUTES} minutes.`,
    type: 'warning',
    source: 'system',
    actionUrl: agentRequestPath(request.id),
    actionLabel: 'Allow or deny',
  });
  if (sent.notices.length) {
    // An unanswered request's notification goes when the request does (a restart in between leaves it; its page
    // then says the request expired).
    const timer = setTimeout(() => {
      void getAgentRequest(request.id).then((now) => {
        if (now && now.state !== 'running') return withdrawNotificationsInUI(sent.notices);
      }).catch(() => undefined);
    }, Date.parse(request.expiresAt) - Date.now() + 1_000);
    timer.unref?.();
  }
  return sent.notices;
}

const ACTIVITY_ACTION: Record<AgentRequest['action'], string> = {
  uninstall_app: 'uninstall', start_youeye_update: 'update YouEye', install_app: 'install', update_app: 'update',
};

async function record(request: AgentRequest, outcome: 'ok' | 'error' | 'refused', detail: string): Promise<void> {
  try {
    const { recordAgentActivity } = await import('@/lib/identity/agents');
    await recordAgentActivity({ grantId: request.grantId, activity: {
      tool: request.action, app: request.app, action: ACTIVITY_ACTION[request.action], outcome, detail,
    } });
  } catch (error) {
    console.warn('[agent-requests] Activity line not written:', error instanceof Error ? error.message : error);
  }
}

export interface DecideDeps {
  /** Whether the grant still holds box:manage for this person (YouEye ID, now). */
  grantHolds(request: AgentRequest): Promise<boolean>;
  /** Run the allowed action; resolves with its outcome line (and the job it queued), rejects with why it failed. */
  run(request: AgentRequest): Promise<string | { outcome: string; job?: string }>;
  /** Write a line in the agent's activity (never throws). */
  record(request: AgentRequest, outcome: 'ok' | 'error' | 'refused', detail: string): Promise<void>;
}

export const decideDeps: DecideDeps = {
  grantHolds: async (request) => {
    const { agentGrantHolds } = await import('@/lib/identity/agents');
    return (await agentGrantHolds({ grantId: request.grantId, userId: request.userId, scope: BOX_MANAGE_SCOPE })) !== null;
  },
  run: (request) => actAsAgentAdmin({ userId: request.userId, username: request.username }, () => runAction(request)),
  record,
};

/**
 * The person's answer (Settings). `person`: who is signed in, as an admin; only the person the request asked may
 * answer it. Allow checks again that the grant still holds box:manage, then starts the action and answers at once.
 */
export async function decideAgentRequestAs(person: { userId: string; isAdmin: boolean }, id: string, decision: 'allow' | 'deny',
  deps: DecideDeps = decideDeps): Promise<AgentRequest> {
  const before = await getAgentRequest(id);
  if (!before || before.userId !== person.userId) throw new AgentRequestRefusal('not_found', 'No such request');
  if (decision === 'allow') {
    if (!person.isAdmin) throw new AgentRequestRefusal('admin_required', 'Only an admin can allow this');
    if (!(await deps.grantHolds(before))) {
      throw new AgentRequestRefusal('grant_gone', 'This agent may no longer manage the box (its access was removed or narrowed)');
    }
  }
  const decided = await decideAgentRequest(id, person.userId, decision);
  void withdraw(decided);
  if (decision === 'deny') {
    await deps.record(decided, 'refused', `denied on the box: ${agentRequestWhat(decided)}`);
    return decided;
  }
  await deps.record(decided, 'ok', `allowed on the box: ${agentRequestWhat(decided)}`);
  void deps.run(decided).then(
    async (done) => {
      const { outcome, job } = typeof done === 'string' ? { outcome: done, job: undefined } : done;
      const ended = await endAgentRequest(id, true, outcome, Date.now(), job);
      if (ended) await deps.record(ended, 'ok', outcome);
    },
    async (error) => {
      const message = error instanceof Error ? error.message : String(error);
      const ended = await endAgentRequest(id, false, message);
      if (ended) await deps.record(ended, 'error', message);
    },
  ).catch((error) => console.warn('[agent-requests] Ending a request failed:', error));
  return decided;
}

async function withdraw(request: AgentRequest): Promise<void> {
  if (!request.notices?.length) return;
  const { withdrawNotificationsInUI } = await import('@/lib/health/notification-bridge');
  await withdrawNotificationsInUI(request.notices).catch(() => undefined);
}

const STAGE_ATTEMPTS = 3;
/** Tests: no wait between attempts. */
export const runnerTiming = { stageRetryMs: 5_000 };

/** An allowed install or update: queued with the person's consent; the agent follows its job (check_job). */
async function runAppJob(request: AgentRequest): Promise<{ outcome: string; job?: string }> {
  const { queueAgentInstall, queueAgentUpdate, AgentActionRefusal } = await import('./admin-actions');
  // The request's own grant and person; with the person's consent nothing asks again, so no credential is needed here.
  const caller: AgentCaller = { subject: request.userId, username: request.username, name: request.username, admin: true, kind: 'agent',
    grantId: request.grantId, clientId: '', clientName: request.clientName, scopes: [BOX_MANAGE_SCOPE], apps: {}, expiresAt: null };
  const context = { caller, admin: { userId: request.userId, username: request.username } };
  const consent = { acceptUnverifiedPublisher: true, allowSetup: true, ...(request.manifestDigest ? { manifestDigest: request.manifestDigest } : {}),
    ...(request.cautions ? { cautions: request.cautions } : {}) };
  const app = request.app ?? '';
  let answer;
  try {
    answer = request.action === 'install_app'
      ? await queueAgentInstall({ app, ...(request.sourceId ? { sourceId: request.sourceId } : {}), ...(request.subdomain ? { subdomain: request.subdomain } : {}) }, context, consent)
      : await queueAgentUpdate(app, context, consent);
  } catch (error) {
    if (error instanceof AgentActionRefusal) throw new Error(error.message);
    throw error;
  }
  if ('waiting' in answer) throw new Error('The box asked again; nothing was started');
  const result = (answer.result ?? {}) as { job?: unknown; message?: unknown };
  const job = typeof result.job === 'string' ? result.job : undefined;
  const name = request.appName ?? app;
  const verb = request.action === 'install_app' ? 'install' : 'update';
  return { outcome: job ? `The ${verb} of ${name} is queued (job ${job}); check_job tells how it goes` : `The ${verb} of ${name} is queued`, ...(job ? { job } : {}) };
}

async function routeAnswer(response: Response): Promise<Record<string, unknown>> {
  const body = await response.json().catch(() => ({}));
  return body && typeof body === 'object' ? body as Record<string, unknown> : {};
}

/** The allowed action, as Settings runs it (inside the acting admin's session). */
async function runAction(request: AgentRequest): Promise<string | { outcome: string; job?: string }> {
  if (request.action === 'install_app' || request.action === 'update_app') return runAppJob(request);
  if (request.action === 'uninstall_app') {
    const { POST } = await import('@/app/api/market/uninstall/route');
    const response = await POST(new NextRequest('http://youeye-control.internal/api/market/uninstall', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appId: request.app, keepData: request.deleteData !== true }),
    }));
    const body = await routeAnswer(response);
    if (!response.ok || body.success !== true) {
      const errors = Array.isArray(body.errors) ? body.errors.filter((line): line is string => typeof line === 'string') : [];
      throw new Error(typeof body.error === 'string' ? body.error : errors[0] ?? `The removal answered ${response.status}`);
    }
    return request.deleteData ? `${request.appName ?? request.app} was removed with its data` : `${request.appName ?? request.app} was removed; its data is kept`;
  }
  // The YouEye update: the release the person allowed, nothing newer that appeared meanwhile.
  const { spineClient } = await import('@/lib/spine/client');
  const candidate = await spineClient.checkCoreUpdate();
  if (candidate.manifest_sha256 !== request.manifestSha256) {
    throw new Error('The release on offer changed since the agent asked; nothing was started');
  }
  const { POST } = await import('@/app/api/appliance/core-update/[action]/route');
  // One update and delivery id for the whole action: a stage Spine answered with "needs reconciliation" (5xx) is
  // sent again with the same ids, as Settings does, so Spine settles it instead of seeing a second update.
  const ids = { request_id: `update-${randomUUID()}`, manifest_sha256: request.manifestSha256, command_id: randomUUID() };
  let response: Response | null = null;
  let body: Record<string, unknown> = {};
  for (let attempt = 0; attempt < STAGE_ATTEMPTS; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, runnerTiming.stageRetryMs));
    response = await POST(new NextRequest('http://youeye-control.internal/api/appliance/core-update/stage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ids),
    }), { params: Promise.resolve({ action: 'stage' }) });
    body = await routeAnswer(response);
    if (response.ok || response.status < 500) break;
  }
  if (!response?.ok) {
    const why = typeof body.error === 'string' ? body.error : `The update answered ${response?.status}`;
    throw new Error((response?.status ?? 500) >= 500 ? `${why} Settings → System → Updates shows where it stands.` : why);
  }
  return candidate.restart_required
    ? `The update to ${request.version} is prepared; it waits for a restart, which you start in Settings → System → Updates`
    : `The update to ${request.version} started`;
}
