/**
 * Bridge Management API — Single Bridge
 *
 * GET    /api/bridges/:bridgeId — get bridge details
 * PATCH  /api/bridges/:bridgeId — activate or deactivate ({ action }); a direction is no longer changed.
 *        Activate answers `wiring`: how the connect file went in that run.
 * DELETE /api/bridges/:bridgeId — delete bridge
 */

import { userOperationResponse } from '@/lib/http/lifecycle-busy';
import { NextResponse } from 'next/server';
import {
  activateBridge,
  deactivateBridge,
  deleteBridge,
  pushConnectionsToUI,
} from '@/lib/bridges/manager';
import { endConnection } from '@/lib/bridges/disconnect';
import { getBridge } from '@/lib/bridges/store';
import { forgetBridgeSuggestion, suggestAgainAfterDisconnect } from '@/lib/bridges/suggestions';
import { requireAdminCsrf, requireAdmin } from '@/lib/auth/rbac';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ bridgeId: string }> },
) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  const { bridgeId } = await params;
  const bridge = await getBridge(bridgeId);
  if (!bridge) {
    return NextResponse.json({ error: 'not found' }, { status: 404 });
  }
  return NextResponse.json({ bridge });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ bridgeId: string }> },
) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  return userOperationResponse('Changing a connection', async () => {

    const { bridgeId } = await params;
    const body = await request.json();

    if (body.action === 'activate') {
      // Still 200 when the connect file failed: the connection is active. `wiring` says how its setup went in this
      // run (`ok`, `failed` with the step and reason, or `waiting-start` for a stopped app). `restarted`: the apps
      // restarted to finish it (an image with no DHCP client takes its connection NIC at its start).
      const { bridge, wiring, restarted } = await activateBridge(bridgeId);
      if (!bridge) return NextResponse.json({ error: 'not found' }, { status: 404 });
      // Connected again: no longer remembered as disconnected.
      await forgetBridgeSuggestion(bridge.from, bridge.to);
      return NextResponse.json({ bridge, ...(wiring ? { wiring } : {}), ...(restarted ? { restarted } : {}) });
    }

    if (body.action === 'deactivate') {
      const connected = await getBridge(bridgeId);
      const bridge = connected ? await endConnection(connected, deactivateBridge) : null;
      if (bridge) await pushConnectionsToUI(bridge.from);
      if (!bridge) return NextResponse.json({ error: 'not found' }, { status: 404 });
      return NextResponse.json({ bridge });
    }

    return NextResponse.json({ error: 'invalid action' }, { status: 400 });
  });
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ bridgeId: string }> },
) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  return userOperationResponse('Removing a connection', async () => {

    const { bridgeId } = await params;
    const bridge = await getBridge(bridgeId);
    const deleted = bridge ? await endConnection(bridge, deleteBridge) : await deleteBridge(bridgeId);
    if (!deleted) {
      return NextResponse.json({ error: 'not found' }, { status: 404 });
    }
    // The connection can be approved again from the app's page; the disconnect stands if this fails.
    let suggested = false;
    if (bridge) {
      try {
        suggested = await suggestAgainAfterDisconnect(bridge.from, bridge.to);
      } catch (err) {
        console.error(`[bridges] Could not suggest ${bridge.from} → ${bridge.to} again:`, err);
      }
      // Before the answer: the deletion told the dashboard in the background.
      await pushConnectionsToUI(bridge.from);
    }
    return NextResponse.json({ ok: true, suggested });
  });
}
