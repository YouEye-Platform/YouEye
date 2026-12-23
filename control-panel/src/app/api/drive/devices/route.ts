import { NextRequest, NextResponse } from 'next/server';
import { agentPerson } from '@/lib/agents/person';
import { addMyDevice, myDrive } from '@/lib/drive/service';
import { driveErrorResponse } from '@/lib/drive/http';

export const dynamic = 'force-dynamic';

/** The signed-in person's Drive passwords (one per device) and Drive's addresses. */
export async function GET(request: NextRequest) {
  const person = await agentPerson(request);
  if ('error' in person) return person.error;
  try {
    return NextResponse.json(await myDrive(person.userId), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return driveErrorResponse(error);
  }
}

/** A new device password: answered once with the password itself; Drive keeps only its hashes. */
export async function POST(request: NextRequest) {
  const person = await agentPerson(request, true);
  if ('error' in person) return person.error;
  const body = await request.json().catch(() => null) as { name?: unknown } | null;
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Send the device as JSON' }, { status: 400 });
  try {
    const made = await addMyDevice(person.userId, body.name);
    return NextResponse.json(made, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return driveErrorResponse(error);
  }
}
