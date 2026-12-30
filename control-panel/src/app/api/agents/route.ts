import { NextRequest, NextResponse } from 'next/server';
import { agentErrorResponse, agentPerson } from '@/lib/agents/person';
import { PERSONAL_KEY_DAYS, agentSite, grantableAgentScopes, listAgentGrants } from '@/lib/identity/agents';
import { offeredAgentApps, offeredAppsUnread } from '@/lib/identity/agent-apps';
import { boxCertificate } from '@/lib/agents/box-certificate';
import { spineClient } from '@/lib/spine/client';

export const dynamic = 'force-dynamic';

/**
 * Settings → Keys and access: the signed-in person's AI agents and personal keys, the address agents connect to
 * and the box's name, whether the agent's computer has to trust the box's certificate first, whether the agent server
 * runs, and the apps agents may use as the person.
 */
export async function GET(request: NextRequest) {
  const person = await agentPerson(request);
  if ('error' in person) return person.error;
  try {
    const [grants, site, apps] = await Promise.all([listAgentGrants(person.userId), agentSite(), offeredAgentApps(person.userId).catch(offeredAppsUnread)]);
    const [certificate, server] = await Promise.all([
      boxCertificate(site),
      spineClient.agentServerStatus().catch(() => null),
    ]);
    // The state is everyone's (Settings says when agents cannot connect); Spine's error text is for admins only.
    const shown = server && !person.isAdmin ? { state: server.state } : server;
    return NextResponse.json({
      address: site.resource,
      siteName: site.name || 'YouEye',
      certificate,
      admin: person.isAdmin,
      server: shown,
      scopes: grantableAgentScopes(person.isAdmin),
      keyScopes: grantableAgentScopes(person.isAdmin, 'key'),
      keyDays: PERSONAL_KEY_DAYS,
      apps,
      agents: grants.filter(grant => grant.kind === 'agent'),
      keys: grants.filter(grant => grant.kind === 'key'),
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return agentErrorResponse(error);
  }
}
