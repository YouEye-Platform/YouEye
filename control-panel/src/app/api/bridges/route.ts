/**
 * Bridge Management API
 *
 * GET  /api/bridges — list all bridges (optional ?appId= filter), each with how its setup last went (`lastWiring`)
 *      and, when that run needed its person's key, `keyNeeded` ({ app, name, hint?, mine })
 * POST /api/bridges — create a new bridge
 */

import { userOperationResponse } from '@/lib/http/lifecycle-busy';
import { NextResponse } from 'next/server';
import {
  createBridge,
  activateBridge,
  loadBridges,
  getBridgesForApp,
  withWaitingFor,
} from '@/lib/bridges/manager';
import { SYSTEM_APP_IDS } from '@/lib/incus/app-network';
import { requireAdminCsrf, requireAdmin } from '@/lib/auth/rbac';
import { withKeyNeeds } from '@/lib/bridges/connection-keys';
import { forgetBridgeSuggestion } from '@/lib/bridges/suggestions';
import { sessionPerson } from '@/lib/vault/http';

export async function GET(request: Request) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  const url = new URL(request.url);
  const appId = url.searchParams.get('appId');

  const bridges = appId
    ? await getBridgesForApp(appId)
    : await loadBridges();

  // A connection that waits for a stopped app names it (`waitingFor`); one whose file needed its person's key says
  // whose app's key, and whether the person asking can add it (`keyNeeded`).
  const person = await sessionPerson(auth.session).catch(() => null);
  return NextResponse.json({ bridges: await withKeyNeeds(await withWaitingFor(bridges), person) });
}

export async function POST(request: Request) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  return userOperationResponse('Creating a connection', async () => {

    const body = await request.json();
    // One-way only: nothing makes a both-ways connection any more; one a box holds is still served.
    const { from, to, envMappings, approvedBy, activate } = body;

    if (!from || !to) {
      return NextResponse.json(
        { error: 'from and to are required' },
        { status: 400 },
      );
    }

    if (SYSTEM_APP_IDS.includes(to)) {
      return NextResponse.json(
        { error: 'Cannot create bridge to system containers' },
        { status: 400 },
      );
    }

    const bridge = await createBridge({
      from,
      to,
      envMappings: envMappings || [],
      approvedBy: approvedBy || 'admin',
    });

    if (activate) {
      const { bridge: activated, wiring, restarted } = await activateBridge(bridge.id);
      await forgetBridgeSuggestion(from, to);
      return NextResponse.json({ bridge: activated, ...(wiring ? { wiring } : {}), ...(restarted ? { restarted } : {}) });
    }

    return NextResponse.json({ bridge });
  });
}
