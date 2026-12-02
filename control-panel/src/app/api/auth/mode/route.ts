/**
 * Auth Mode API
 *
 * GET /api/auth/mode - Returns the auth mode for the current request context
 *
 * - The setup surface (the box IP, youeye.local) and loopback over the container's own loopback → PAM login
 * - Every other request (named hosts, a loopback Host through Caddy) → SSO redirect, once YouEye ID is set up
 * - `passwordRefused`: PAM, but the proxy refuses its POST here (before YouEye ID, a Host that is neither)
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthModeForRequest, passwordSignInRefused } from '@/lib/auth/mode';
import { isSSOConfigured } from '@/lib/auth/oauth';

export async function GET(request: NextRequest) {
  const host = request.headers.get('host') || '';
  const ssoConfigured = isSSOConfigured();
  const mode = getAuthModeForRequest(request.headers);

  return NextResponse.json({ mode, host, ssoConfigured, passwordRefused: passwordSignInRefused(request.headers) });
}
