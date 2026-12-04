import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { spineClient } from '@/lib/spine/client';
import { getUserByUsername } from '@/lib/identity/store';
import { markReleaseNotesSeen } from '@/lib/releases/release-notes';
export const dynamic = 'force-dynamic';

/** The signed-in admin has seen the notes of the installed version: the dot and the quiet line go, for them only. */
export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  if (!await verifyCSRFToken(request.headers.get('X-CSRF-Token') ?? '')) return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  const userId = session.identityId || (await getUserByUsername(session.username).catch(() => null))?.id || null;
  // A console or CLI session is no person: there is nothing to remember for it.
  if (!userId) return NextResponse.json({ unread: false });
  const installed = (await spineClient.getCoreUpdateStatus().catch(() => null))?.installed?.release.version;
  if (!installed) return NextResponse.json({ error: 'The installed version is unknown' }, { status: 503 });
  try { await markReleaseNotesSeen(userId, installed); }
  catch { return NextResponse.json({ error: 'Could not remember that the notes were seen' }, { status: 503 }); }
  return NextResponse.json({ unread: false, seen: installed });
}
