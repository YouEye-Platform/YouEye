/**
 * GET /api/setup/app-picks/icon/<app id>: the icon of a starter app (`lib/setup/starter-apps.ts`) from the box's copy of
 * the official Market, for the setup's picker (`?dark=1`: the one for dark mode). Only the claimed owner's setup session; only an app of the list whose
 * Market entry names a picture; anything else is 404.
 */
import { NextRequest } from 'next/server';
import { otherSessionRefusal, requireSetupSession } from '@/lib/setup/session';
import { isStarterApp, readStarterMarket } from '@/lib/setup/starter-apps';
import { fileHashOf } from '@/lib/market/market-format';
import { readInstallIconPicture } from '@/lib/market/market-store';
import { OFFICIAL_MARKET_SOURCE_ID } from '@/lib/market/source';

export const dynamic = 'force-dynamic';

// Inert in the box's origin, as /api/market/image answers: an SVG opened directly runs no script.
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'X-Content-Type-Options': 'nosniff',
} as const;

const refused = (status: 404 | 502) => new Response(null, { status, headers: { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' } });

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const other = await otherSessionRefusal();
  if (other) return other;
  const auth = await requireSetupSession(request, { csrf: false });
  if (auth.response) return auth.response;
  const { id } = await params;
  if (!isStarterApp(id)) return refused(404);
  let bytes: Buffer | null;
  let contentType: string;
  try {
    const entry = (await readStarterMarket()).apps.find((candidate) => candidate.id === id);
    const icon = request.nextUrl.searchParams.get('dark') === '1' ? entry?.icon_dark : entry?.icon;
    const named = icon ? fileHashOf(icon) : null;
    if (!icon || !named) return refused(404);
    contentType = named.contentType;
    bytes = await readInstallIconPicture(OFFICIAL_MARKET_SOURCE_ID, icon);
  } catch (error) {
    console.warn(`[setup/app-picks] The icon of ${id} is unavailable:`, error instanceof Error ? error.message : error);
    return refused(502);
  }
  if (!bytes) return refused(404);
  return new Response(new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength), {
    headers: {
      ...SECURITY_HEADERS,
      'Content-Type': contentType,
      'Content-Length': String(bytes.byteLength),
      // Behind a sign-in: kept by this browser only, for a day (the Market may give the app a new picture).
      'Cache-Control': 'private, max-age=86400',
    },
  });
}
