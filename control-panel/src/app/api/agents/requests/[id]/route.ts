import { NextRequest, NextResponse } from 'next/server';
import { agentErrorResponse, agentPerson } from '@/lib/agents/person';
import { AgentRequestRefusal, getAgentRequest } from '@/lib/agents/requests';
import { agentRequestPersonView, decideAgentRequestAs } from '@/lib/agents/request-runner';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** One request, as the notification's page shows it. */
export async function GET(request: NextRequest, context: Context) {
  const person = await agentPerson(request);
  if ('error' in person) return person.error;
  const { id } = await context.params;
  const found = await getAgentRequest(id);
  if (!found || found.userId !== person.userId) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return NextResponse.json({ request: agentRequestPersonView(found) }, { headers: { 'Cache-Control': 'no-store' } });
}

/** Allow or Deny: `{ decision: 'allow' | 'deny' }`. Allow starts the action at once, as the person. */
export async function POST(request: NextRequest, context: Context) {
  const person = await agentPerson(request, true);
  if ('error' in person) return person.error;
  const { id } = await context.params;
  const body = await request.json().catch(() => null) as { decision?: unknown } | null;
  const decision = body?.decision;
  if (decision !== 'allow' && decision !== 'deny') {
    return NextResponse.json({ error: 'Send { "decision": "allow" } or { "decision": "deny" }' }, { status: 400 });
  }
  try {
    const decided = await decideAgentRequestAs(person, id, decision);
    return NextResponse.json({ request: agentRequestPersonView(decided) });
  } catch (error) {
    if (error instanceof AgentRequestRefusal) {
      const status = error.code === 'not_found' ? 404 : error.code === 'admin_required' ? 403 : 409;
      return NextResponse.json({ error: error.message, code: error.code }, { status });
    }
    return agentErrorResponse(error);
  }
}
