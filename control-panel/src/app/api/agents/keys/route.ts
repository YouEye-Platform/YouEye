import { NextRequest, NextResponse } from 'next/server';
import { agentErrorResponse, agentPerson } from '@/lib/agents/person';
import { createPersonalKey } from '@/lib/identity/agents';

export const dynamic = 'force-dynamic';

/** New key: answered once with the key itself; YouEye keeps only its fingerprint. */
export async function POST(request: NextRequest) {
  const person = await agentPerson(request, true);
  if ('error' in person) return person.error;
  const body = await request.json().catch(() => null) as { name?: unknown; scopes?: unknown; days?: unknown; apps?: unknown } | null;
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send the key as JSON' }, { status: 400 });
  try {
    const made = await createPersonalKey(person.userId, { name: body.name, scopes: body.scopes, days: body.days ?? null, apps: body.apps });
    return NextResponse.json(made, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return agentErrorResponse(error);
  }
}
