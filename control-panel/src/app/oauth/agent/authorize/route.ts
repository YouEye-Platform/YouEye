import { NextRequest, NextResponse } from 'next/server';
import { getIdentityConfig } from '@/lib/identity/config';
import { getIdentitySession } from '@/lib/identity/http';
import { isSameOriginFormPost } from '@/lib/identity/same-origin';
import { renderIdentityErrorPage } from '@/lib/identity/error-page';
import { settingsService } from '@/lib/settings';
import { isIdentityAdmin } from '@/lib/identity/tokens';
import {
  AGENT_SCOPE, ADMIN_OFFERED_AGENT_SCOPES, OFFERED_AGENT_SCOPES, agentAuthorizationError, agentRedirectAllowed, agentRedirectMatches, agentSite, allowAgent, getAgentClient,
  isAgentClientId, isAgentRefusal, listAgentGrants, narrowAgentScopes, type AgentClient, type AgentGrantView,
} from '@/lib/identity/agents';
import { offeredAgentApps, offeredAppsUnread, type AgentAppGrants, type OfferedAgentApp } from '@/lib/identity/agent-apps';
import { AGENT_TIMELINE_ERRORS, agentConsentPage, type ConsentTimeline } from '@/lib/identity/agent-consent';
import { timelineStatus } from '@/lib/identity/agent-timeline-dashboard';
import { agentTimelineChoice } from '../../../../../../shared/agent-timeline-seal';
import type { IdentityUser } from '@/lib/identity/store';

export const dynamic = 'force-dynamic';

/**
 * An AI agent's authorization request (OAuth 2.1 with PKCE S256 and RFC 8707's `resource`; lib/identity/agents.ts).
 * GET shows the consent page to the signed-in person (sign-in first); the page posts here. Until the agent and its
 * return address are known, problems show YouEye ID's error page; after that they go back to the agent.
 */

interface AgentRequest {
  client: AgentClient;
  redirectUri: string;
  state: string;
  scopes: string[];
  resource: string;
  codeChallenge: string;
  query: string;
}

function backToAgent(redirectUri: string, values: Record<string, string>): NextResponse {
  const target = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) if (value) target.searchParams.set(key, value);
  // A 303 so the browser follows a POST with a GET.
  return NextResponse.redirect(target.toString(), { status: 303, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

async function readRequest(request: NextRequest, userId: string): Promise<{ error: Response } | { ok: AgentRequest }> {
  const params = request.nextUrl.searchParams;
  const clientId = params.get('client_id') || '';
  const redirectUri = params.get('redirect_uri') || '';
  const config = await getIdentityConfig();
  const homeUrl = config.dashboardUrl;
  const client = isAgentClientId(clientId) ? await getAgentClient(clientId) : null;
  if (!client) {
    return { error: await renderIdentityErrorPage({ code: 'invalid_client', status: 400, technical: `client_id=${clientId.slice(0, 80) || '(none)'}`, homeUrl, userId }) };
  }
  // The rules of today also for an agent registered before them (a browser's scheme registered then is refused now).
  if (!agentRedirectAllowed(redirectUri) || !agentRedirectMatches(client.redirect_uris, redirectUri)) {
    return { error: await renderIdentityErrorPage({ code: 'invalid_redirect_uri', status: 400, technical: `${client.client_id} asked to return to an address it did not register`, homeUrl, userId }) };
  }
  const state = params.get('state') || '';
  const iss = config.issuer;
  if (params.get('response_type') !== 'code') {
    return { error: backToAgent(redirectUri, { error: 'unsupported_response_type', state, iss }) };
  }
  const codeChallenge = params.get('code_challenge') || '';
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || params.get('code_challenge_method') !== 'S256') {
    return { error: backToAgent(redirectUri, { error: 'invalid_request', error_description: 'PKCE with S256 is required', state, iss }) };
  }
  const site = await agentSite();
  const resources = params.getAll('resource');
  if (resources.length > 1 || (resources.length === 1 && resources[0].replace(/\/$/, '') !== site.resource)) {
    return { error: backToAgent(redirectUri, { error: 'invalid_target', error_description: `This box's agent address is ${site.resource}`, state, iss }) };
  }
  const scopes = (params.get('scope') || '').split(/\s+/).filter(Boolean);
  return { ok: { client, redirectUri, state, scopes, resource: site.resource, codeChallenge, query: params.toString() } };
}

async function siteName(): Promise<string> {
  const raw = await settingsService.getRaw().catch(() => null);
  return typeof raw?.site_name === 'string' && raw.site_name.trim() ? raw.site_name.trim() : 'YouEye';
}

function signIn(request: NextRequest, externalUrl: string): NextResponse {
  const returnUrl = new URL(`${request.nextUrl.pathname}?${request.nextUrl.searchParams.toString()}`, externalUrl);
  return NextResponse.redirect(`${externalUrl}/identity/login?return_to=${encodeURIComponent(returnUrl.toString())}`);
}

/**
 * What is ticked when the page opens. An agent allowed before: what its grant holds (managing the box is asked again).
 * A new one: what it asked for (everything offered when it asked for none of it) and every app to read, but never the
 * timeline (the person ticks that themselves), managing the box or changes in an app.
 * Agents register anew at every sign-in, so a new one may be one the person knows: when they have an agent of that name
 * (`sameName`), what they took away from it does not come back by itself. Its name is its own claim, so it never opens
 * with more ticked than another new agent.
 */
function openingTicks(requested: string[], apps: OfferedAgentApp[], before: AgentGrantView | undefined, sameName: AgentGrantView | undefined): {
  ticked: string[]; apps: AgentAppGrants;
} {
  if (before) return { ticked: before.scopes.filter(scope => (OFFERED_AGENT_SCOPES as readonly string[]).includes(scope)), apps: before.apps };
  const asked = narrowAgentScopes(requested, false);
  return {
    ticked: (asked.length ? asked : [...OFFERED_AGENT_SCOPES])
      .filter(scope => scope !== AGENT_SCOPE.timelineRead && (!sameName || sameName.scopes.includes(scope))),
    apps: Object.fromEntries(apps.filter(app => !sameName || Object.hasOwn(sameName.apps, app.id)).map(app => [app.id, 'read' as const])),
  };
}

/** The consent page; after a refused timeline answer (`again`), with the person's ticks and what went wrong. */
async function consentPage(user: IdentityUser, request: AgentRequest, again?: {
  ticked: string[]; apps: Record<string, 'read' | 'change'>; timeline: Pick<ConsentTimeline, 'entries' | 'mode' | 'hours' | 'error'>;
}): Promise<Response> {
  const [apps, grants, pin] = await Promise.all([
    offeredAgentApps(user.id).catch(offeredAppsUnread),
    listAgentGrants(user.id),
    // Only to say "set a PIN first": when the dashboard does not answer, the page asks for the PIN anyway.
    timelineStatus(user.id, 2_000).catch(() => null),
  ]);
  const before = grants.find(grant => grant.kind === 'agent' && grant.clientId === request.client.client_id);
  // The newest of that name (the list is newest first).
  const sameName = grants.find(grant => grant.kind === 'agent' && grant.name === request.client.name);
  const opening = again ?? openingTicks(request.scopes, apps, before, sameName);
  return agentConsentPage({
    agentName: request.client.name,
    user,
    offered: [...OFFERED_AGENT_SCOPES],
    powerful: isIdentityAdmin(user) ? [...ADMIN_OFFERED_AGENT_SCOPES] : [],
    ticked: opening.ticked,
    action: `/oauth/agent/authorize?${request.query}`,
    redirectUri: request.redirectUri,
    siteName: await siteName(),
    apps,
    appsTicked: opening.apps,
    timeline: { pinSet: pin ? pin.pinSet : null, current: before?.timeline ?? null, ...again?.timeline },
    status: again ? 400 : 200,
  });
}

export async function GET(request: NextRequest) {
  const user = await getIdentitySession(request);
  if (!user) return signIn(request, (await getIdentityConfig()).externalUrl);
  const read = await readRequest(request, user.id);
  if ('error' in read) return read.error;
  const { redirectUri, state } = read.ok;
  if (!user.is_active) return backToAgent(redirectUri, { error: 'access_denied', state, iss: (await getIdentityConfig()).issuer });
  return consentPage(user, read.ok);
}

export async function POST(request: NextRequest) {
  // Only the consent page itself may answer: another page could otherwise allow an agent with the person's cookie.
  if (!isSameOriginFormPost(request)) return NextResponse.json({ error: 'cross_origin_request_refused' }, { status: 403 });
  const user = await getIdentitySession(request);
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const read = await readRequest(request, user.id);
  if ('error' in read) return read.error;
  const { client, redirectUri, state, resource, codeChallenge } = read.ok;
  const iss = (await getIdentityConfig()).issuer;
  const form = await request.formData();
  if (String(form.get('decision') || '') !== 'approve') return backToAgent(redirectUri, { error: 'access_denied', state, iss });
  const chosen = form.getAll('scope').map(value => String(value));
  // An app ticked is read; "also make changes" is change (YouEye ID keeps only what the person may give).
  const apps: Record<string, 'read' | 'change'> = {};
  for (const app of form.getAll('app')) if (/^[a-z0-9][a-z0-9-]{0,62}$/.test(String(app))) apps[String(app)] = 'read';
  for (const app of form.getAll('app-change')) if (Object.hasOwn(apps, String(app))) apps[String(app)] = 'change';
  // Only the apps the page showed change: one that was away when it opened keeps its tick.
  const shownApps = form.getAll('shown-app').map(value => String(value));
  // The timeline entries: only under a ticked timeline, with the PIN typed once and the mode.
  const entries = form.get('timeline-entries') === '1' && chosen.includes(AGENT_SCOPE.timelineRead);
  const pin = typeof form.get('timeline-pin') === 'string' ? String(form.get('timeline-pin')) : '';
  const mode = String(form.get('timeline-mode') || '');
  const hours = String(form.get('timeline-hours') || '');
  const picked = agentTimelineChoice(mode, hours);
  const again = (error: string) => consentPage(user, read.ok, {
    ticked: chosen, apps, timeline: { entries: true, mode: picked?.mode, hours: picked?.hours ?? null, error },
  });
  if (entries && !pin) return again('timeline_pin_missing');
  try {
    const code = await allowAgent({
      userId: user.id, clientId: client.client_id, scopes: chosen, apps, shownApps, redirectUri, resource, codeChallenge,
      timeline: entries ? { pin, mode, hours } : null,
    });
    return backToAgent(redirectUri, { code, state, iss });
  } catch (error) {
    // A wrong PIN (or the dashboard away a moment) asks again on the page; nothing changed.
    if (isAgentRefusal(error) && Object.hasOwn(AGENT_TIMELINE_ERRORS, error.code)) return again(error.code);
    if (isAgentRefusal(error)) return backToAgent(redirectUri, { error: agentAuthorizationError(error.code), state, iss });
    throw error;
  }
}
