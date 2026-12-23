import { NextRequest, NextResponse } from 'next/server';
import { agentPerson } from '@/lib/agents/person';
import { listAgentRequests } from '@/lib/agents/requests';
import { agentRequestPersonView } from '@/lib/agents/request-runner';

export const dynamic = 'force-dynamic';

/** Settings → AI agents, "Waiting for you": what the person's agents asked to do on the box, newest first. */
export async function GET(request: NextRequest) {
  const person = await agentPerson(request);
  if ('error' in person) return person.error;
  const requests = await listAgentRequests(person.userId);
  return NextResponse.json({ requests: requests.map(agentRequestPersonView) }, { headers: { 'Cache-Control': 'no-store' } });
}
