import { NextRequest, NextResponse } from 'next/server';
import { getLocale } from 'next-intl/server';
import { getSession } from '@/lib/auth';
import { spineClient } from '@/lib/spine/client';
import { getUserByUsername } from '@/lib/identity/store';
import { parseReleaseVersion } from '@/lib/version';
import {
  installedLineNotes, linesForHistory, linesForUpdate, readSeenVersion, readSpineReleaseNotes, releaseNotesUnread,
} from '@/lib/releases/release-notes';
export const dynamic = 'force-dynamic';

/**
 * The release notes of the box's channel in the signed-in admin's language (docs/release-notes.md): with
 * `?candidate=<version>` the lines that update brings (`update`), always the installed line (`current`), the history
 * and whether this person has unread notes of the installed version. Never an error for missing notes: no lines.
 */
export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const candidate = request.nextUrl.searchParams.get('candidate');
  if (candidate !== null && !parseReleaseVersion(candidate)) return NextResponse.json({ error: 'candidate must be a release version' }, { status: 400 });
  const [locale, notes, status] = await Promise.all([
    getLocale().catch(() => 'en'),
    spineClient.getReleaseNotes().then(readSpineReleaseNotes, () => ({ lines: [], unavailable: true })),
    spineClient.getCoreUpdateStatus().catch(() => null),
  ]);
  const installed = status?.installed?.release.version ?? null;
  const userId = session.identityId || (await getUserByUsername(session.username).catch(() => null))?.id || null;
  const seen = userId ? await readSeenVersion(userId) : null;
  return NextResponse.json({
    language: locale,
    installed,
    unavailable: notes.unavailable,
    ...(candidate !== null ? { update: installed ? linesForUpdate(notes.lines, installed, candidate, locale) : [] } : {}),
    current: installed ? installedLineNotes(notes.lines, installed, locale) : null,
    history: installed ? linesForHistory(notes.lines, installed, locale) : [],
    unread: !!userId && !!status && releaseNotesUnread(status, notes.lines, seen),
  }, { headers: { 'Cache-Control': 'no-store' } });
}
