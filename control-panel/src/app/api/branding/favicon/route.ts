/**
 * Favicon Proxy — CP fetches the rendered favicon from UI via bridge.
 *
 * GET /api/branding/favicon?size=32
 *
 * Caches the response for 1 hour.
 */

import { NextRequest, NextResponse } from 'next/server';
import { readFileSync } from 'fs';
import { CONTAINER_DOMAIN } from '@/lib/market/constants';
import { YOUEYE_SYMBOL_SVG } from '@/lib/youeye-symbol';
import { identityStandalone } from '@/lib/identity/standalone';

const TOKEN_FILE_PATH = '/etc/youeye/ui-bridge-token';
const UI_BASE = `http://youeye-ui.${CONTAINER_DOMAIN}:3000`;

let cachedToken: string | null = null;

/** No icon of its own yet: the YouEye symbol from the logo kit, unchanged (it was a blue "Y"). */
function fallbackIcon(): NextResponse {
  return new NextResponse(YOUEYE_SYMBOL_SVG, {
    headers: {
      'Content-Type': 'image/svg+xml',
      'Cache-Control': 'public, max-age=3600, s-maxage=3600',
    },
  });
}

function getBridgeToken(): string | null {
  if (cachedToken) return cachedToken;
  try {
    cachedToken = readFileSync(TOKEN_FILE_PATH, 'utf-8').trim();
    return cachedToken;
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  const size = request.nextUrl.searchParams.get('size') || '32';
  const maskable = request.nextUrl.searchParams.get('maskable');
  // The icon is the dashboard's public one. YouEye ID in its own container has no bridge token and asks for it all the same.
  if (!identityStandalone() && !getBridgeToken()) {
    return fallbackIcon();
  }

  try {
    const params = new URLSearchParams({ size });
    if (maskable) params.set('maskable', maskable);
    const res = await fetch(
      `${UI_BASE}/api/v1/branding/icon?${params}`,
      { signal: AbortSignal.timeout(5000) }
    );

    if (!res.ok) {
      return fallbackIcon();
    }

    const buf = Buffer.from(await res.arrayBuffer());
    return new NextResponse(buf, {
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=3600, s-maxage=3600',
      },
    });
  } catch {
    return fallbackIcon();
  }
}
