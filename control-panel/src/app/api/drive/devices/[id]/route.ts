import { NextRequest, NextResponse } from 'next/server';
import { agentPerson } from '@/lib/agents/person';
import { revokeMyDevice } from '@/lib/drive/service';
import { driveErrorResponse } from '@/lib/drive/http';

export const dynamic = 'force-dynamic';

/** Removes one of the signed-in person's device passwords: it stops working at once, also on open connections. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const person = await agentPerson(request, true);
  if ('error' in person) return person.error;
  const { id } = await params;
  try {
    await revokeMyDevice(person.userId, id);
    return NextResponse.json({ success: true });
  } catch (error) {
    return driveErrorResponse(error);
  }
}
