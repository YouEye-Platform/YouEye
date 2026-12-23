/**
 * POST /api/internal/drive/key {app, person, make}
 *
 * Drive's door (lib/drive/door.ts): the person's own key for the app, the app's address and its `drive:` with the
 * person's values filled in, or why there is none (`reason`). Only youeye-drive, from its address, with its key.
 */
import { NextResponse } from 'next/server';
import { driveDoorDeps, driveKey } from '@/lib/drive/door';
import { doorAnswer, openDoorRequest } from '../handler';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const args = await openDoorRequest(request);
  if (args instanceof NextResponse) return args;
  try {
    const result = await driveKey(args, driveDoorDeps);
    return 'answer' in result ? doorAnswer(200, { ...result.answer }) : doorAnswer(200, { reason: result.reason, ...(result.hint ? { hint: result.hint } : {}) });
  } catch (error) {
    console.error(`[drive-door] ${args.app}: a key could not be given:`, error instanceof Error ? error.message : error);
    return doorAnswer(200, { reason: 'busy' });
  }
}
