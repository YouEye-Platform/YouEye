/**
 * Drive's door (lib/drive/door.ts): youeye-drive's only way into the Control Panel, for a person's own key to an app
 * whose files Drive shows, and for when an office app was last started. The door checks who knocks (the container
 * network, Drive's address and key, each time); anything else gets 404.
 */
import { NextResponse } from 'next/server';
import { driveDoorDeps, openDriveDoor, readDoorRequest, type DriveDoorDeps } from '@/lib/drive/door';

/** A door request names an app and a person (and a key's sha256): a few hundred bytes. */
const MAX_BODY_BYTES = 4096;

export function doorAnswer(status: number, body: Record<string, unknown>): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

/** The checked request's arguments, or the answer that refuses it. */
export function openDoorRequest(request: Request, deps: DriveDoorDeps = driveDoorDeps) {
  return openDoor(request, readDoorRequest, 'The request names no app and person', deps);
}

/** The same for a request that `read` reads; `missing` says what one lacks that it can't. */
export async function openDoor<T extends object>(request: Request, read: (body: unknown) => T | null, missing: string,
  deps: DriveDoorDeps = driveDoorDeps): Promise<T | NextResponse> {
  const opened = await openDriveDoor(request.headers, deps);
  if ('refusal' in opened) return doorAnswer(opened.refusal.status, { error: opened.refusal.error, code: opened.refusal.code });
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return doorAnswer(413, { error: 'The request is too large', code: 'too_large' });
  const text = await request.text().catch(() => null);
  if (text === null || Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return doorAnswer(400, { error: 'The request could not be read', code: 'invalid_body' });
  let body: unknown = null;
  try { body = JSON.parse(text); } catch { /* answered below */ }
  const args = read(body);
  if (!args) return doorAnswer(400, { error: missing, code: 'invalid_body' });
  return args;
}
