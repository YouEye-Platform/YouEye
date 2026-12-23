import { NextRequest, NextResponse } from 'next/server';
import { agentErrorResponse, agentPerson } from '@/lib/agents/person';
import { revokeAgentGrant, updateAgentGrant } from '@/lib/identity/agents';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** Details → Save changes: what one of the person's agents or keys may do (its scopes, its apps), or its name. */
export async function PATCH(request: NextRequest, context: Context) {
  const person = await agentPerson(request, true);
  if ('error' in person) return person.error;
  const { id } = await context.params;
  const body = await request.json().catch(() => null) as { scopes?: unknown; name?: unknown; apps?: unknown; shownApps?: unknown } | null;
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send the change as JSON' }, { status: 400 });
  try {
    const grant = await updateAgentGrant(person.userId, id, { scopes: body.scopes, name: body.name, apps: body.apps, shownApps: body.shownApps });
    return grant ? NextResponse.json({ grant }) : NextResponse.json({ error: 'Not found' }, { status: 404 });
  } catch (error) {
    return agentErrorResponse(error);
  }
}

/** Remove (an agent) or Revoke (a key): refused from its next call. */
export async function DELETE(request: NextRequest, context: Context) {
  const person = await agentPerson(request, true);
  if ('error' in person) return person.error;
  const { id } = await context.params;
  try {
    return (await revokeAgentGrant(person.userId, id))
      ? NextResponse.json({ removed: true })
      : NextResponse.json({ error: 'Not found' }, { status: 404 });
  } catch (error) {
    return agentErrorResponse(error);
  }
}
