/**
 * POST /api/internal/drive/app-started {app}
 *
 * Drive's door (lib/drive/door.ts): when an office app Drive opens files in was last started (`started`, null while not
 * known). Only youeye-drive, from its address, with its key.
 */
import { NextResponse } from 'next/server';
import { driveAppStarted, driveDoorDeps, readStartedRequest } from '@/lib/drive/door';
import { doorAnswer, openDoor } from '../handler';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const args = await openDoor(request, readStartedRequest, 'The request names no app');
  if (args instanceof NextResponse) return args;
  const answer = await driveAppStarted(args, driveDoorDeps);
  return answer ? doorAnswer(200, answer) : doorAnswer(404, { error: 'Not found', code: 'not_found' });
}
