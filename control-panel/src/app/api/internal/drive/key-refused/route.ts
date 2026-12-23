/**
 * POST /api/internal/drive/key-refused {app, person, key_sha256}
 *
 * Drive's door (lib/drive/door.ts): the app answered 401 or 403 to the person's key; a key YouEye made is made again
 * once, a pasted one is marked (the person sees "Add key"). Only youeye-drive, from its address, with its key.
 */
import { NextResponse } from 'next/server';
import { driveDoorDeps, driveKeyRefused } from '@/lib/drive/door';
import { doorAnswer, openDoorRequest } from '../handler';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  const args = await openDoorRequest(request);
  if (args instanceof NextResponse) return args;
  if (!args.keySha256) return doorAnswer(400, { error: 'The request names no key', code: 'invalid_body' });
  try {
    return doorAnswer(200, await driveKeyRefused({ app: args.app, person: args.person, keySha256: args.keySha256 }, driveDoorDeps));
  } catch (error) {
    console.error(`[drive-door] ${args.app}: a refused key could not be handled:`, error instanceof Error ? error.message : error);
    return doorAnswer(503, { error: 'Try again in a moment', code: 'busy' });
  }
}
