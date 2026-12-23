import { NextRequest, NextResponse } from 'next/server';
import { agentErrorResponse, agentPerson } from '@/lib/agents/person';
import { allowAgentTimeline, stopAgentTimeline } from '@/lib/identity/agent-timeline';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/**
 * Details → Timeline entries → Let it read the entries: the person's timeline PIN, once, and for how long
 * (`mode` once, expires with `hours`, or always; lib/identity/agent-timeline.ts). Answers what it may read now.
 */
export async function PUT(request: NextRequest, context: Context) {
  const person = await agentPerson(request, true);
  if ('error' in person) return person.error;
  const { id } = await context.params;
  const body = await request.json().catch(() => null) as { pin?: unknown; mode?: unknown; hours?: unknown } | null;
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send the PIN and the mode as JSON' }, { status: 400 });
  try {
    const timeline = await allowAgentTimeline(person.userId, id, { pin: body.pin, mode: body.mode, hours: body.hours });
    return NextResponse.json({ timeline }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return agentErrorResponse(error);
  }
}

/** Stop reading entries: the agent or key sees the counts only again, from its next call. */
export async function DELETE(request: NextRequest, context: Context) {
  const person = await agentPerson(request, true);
  if ('error' in person) return person.error;
  const { id } = await context.params;
  try {
    await stopAgentTimeline(person.userId, id);
    return NextResponse.json({ timeline: null });
  } catch (error) {
    return agentErrorResponse(error);
  }
}
