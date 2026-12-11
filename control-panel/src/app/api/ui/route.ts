/**
 * UI Management API
 *
 * GET  /api/ui - Get UI status
 * POST /api/ui - Enable UI (configure YouEye ID, Caddy, and service)
 * DELETE /api/ui - Disable UI (remove YouEye ID client, stop service, remove Caddy route)
 */

import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { getUIStatus, enableUI, disableUI, ensureUIDatabase } from '@/lib/ui/manager';
import { who } from "@/lib/log";
import { identityUnavailableResponse } from '@/lib/identity/unavailable';

/**
 * GET /api/ui - Get UI installation and service status
 */
export async function GET() {
  try {
    const session = await getSession();
    if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });

    const status = await getUIStatus();
    return NextResponse.json(status);
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    console.error('Error getting UI status:', error);
    return NextResponse.json(
      { error: 'Failed to get UI status', details: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/ui - Enable the YouEye UI
 * 
 * Body: { domain: string }
 * 
 * This will:
 * 1. Ensure the youeye_ui database exists
 * 2. Create the UI OAuth2 client in YouEye ID
 * 3. Configure Caddy route for the UI subdomain
 * 4. Set environment variables in UI container
 * 5. Start the UI service
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!session.isAdmin) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    const csrfToken = request.headers.get('X-CSRF-Token');
    if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
      return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
    }

    const body = await request.json();
    const { domain } = body;

    if (!domain || typeof domain !== 'string') {
      return NextResponse.json({ error: 'Domain is required (e.g., youeye.local)' }, { status: 400 });
    }

    const { getIdentityProviderConfig } = await import('@/lib/identity/provider');
    await getIdentityProviderConfig();

    console.log(`[UI] Enabling UI at domain: ${domain} by ${who(session.username)}`);

    // Step 1: Ensure database exists
    try {
      await ensureUIDatabase();
      console.log('[UI] Database youeye_ui ensured');
    } catch (e) {
      const unavailable = identityUnavailableResponse(e);
      if (unavailable) return unavailable;
      console.error('[UI] Failed to ensure database:', e);
      return NextResponse.json(
        { error: 'Failed to create UI database', details: e instanceof Error ? e.message : 'Unknown error' },
        { status: 500 }
      );
    }

    // Step 2-5: enable UI through identity, Caddy, and Spine
    const result = await enableUI({ domain });

    return NextResponse.json({
      success: result.success,
      message: result.message,
      domain,
    });
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    console.error('Error enabling UI:', error);
    return NextResponse.json(
      { error: 'Failed to enable UI', details: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/ui - Disable the YouEye UI
 */
export async function DELETE(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!session.isAdmin) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    const csrfToken = request.headers.get('X-CSRF-Token');
    if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
      return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
    }

    console.log(`[UI] Disabling UI by ${who(session.username)}`);

    await disableUI();

    return NextResponse.json({
      success: true,
      message: 'UI has been disabled',
    });
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    console.error('Error disabling UI:', error);
    return NextResponse.json(
      { error: 'Failed to disable UI', details: error instanceof Error ? error.message : 'Unknown error' },
      { status: 500 }
    );
  }
}
