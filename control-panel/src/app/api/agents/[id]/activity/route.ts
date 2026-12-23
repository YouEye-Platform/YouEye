import { NextRequest, NextResponse } from 'next/server';
import { agentErrorResponse, agentPerson } from '@/lib/agents/person';
import { agentActivity } from '@/lib/identity/agents';

export const dynamic = 'force-dynamic';

/** Lines answered at first, and for each "Show older". */
const NEWEST = 20;
const OLDER = 50;

/**
 * "Lately": what one of the person's agents or keys did, newest first, and whether there is more; `?before=<line id>`
 * for the lines before that one.
 */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const person = await agentPerson(request);
  if ('error' in person) return person.error;
  const { id } = await context.params;
  const before = request.nextUrl.searchParams.get('before');
  const count = before ? OLDER : NEWEST;
  try {
    const lines = await agentActivity(person.userId, id, count + 1, before);
    return NextResponse.json({ activity: lines.slice(0, count), more: lines.length > count }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return agentErrorResponse(error);
  }
}
