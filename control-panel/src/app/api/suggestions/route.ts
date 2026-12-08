/**
 * Suggestions API
 *
 * GET  /api/suggestions — list active suggestions
 * POST /api/suggestions — actions: dismiss, remove, approve. `{ action, id }` names a stored suggestion; `approve`
 * also takes `{ action: 'approve', from, to }`, the pair (the Market's Connect on an app's page): its stored
 * suggestion, dismissed or not, else the connection `from`'s installed `connects:` asks for (404 when it asks for none).
 */

import { NextResponse } from 'next/server';
import { listSuggestions, dismissSuggestion, removeSuggestion, suggestionForPair } from '@/lib/bridges/suggestions';
import { connectApps, loadBridges } from '@/lib/bridges/manager';
import { requireAdminCsrf, requireAdmin } from '@/lib/auth/rbac';
import { withUserOperationLockWait } from '@/lib/market/update-admission';
import { lifecycleBusyResponse } from '@/lib/http/lifecycle-busy';
import { logOperationFailure } from '@/lib/market/install-tracker';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  const suggestions = await listSuggestions();
  return NextResponse.json(suggestions);
}

export async function POST(request: Request) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  const { action, id, suggestionId, from, to } = body;
  const sid = id || suggestionId;
  const appIdPattern = /^[a-z0-9][a-z0-9-]{0,62}$/;
  const pair = !sid && action === 'approve' && typeof from === 'string' && typeof to === 'string';

  if (pair && (!appIdPattern.test(from) || !appIdPattern.test(to))) {
    return NextResponse.json({ error: 'from and to must be app ids' }, { status: 400 });
  }
  if (!sid && !pair) {
    return NextResponse.json({ error: 'id or suggestionId is required' }, { status: 400 });
  }

  if (action === 'dismiss') {
    await dismissSuggestion(sid);
    return NextResponse.json({ ok: true });
  }

  if (action === 'remove') {
    await removeSuggestion(sid);
    return NextResponse.json({ ok: true });
  }

  if (action === 'approve') {
    // An approved pair has no suggestion any more: approving it again sets it up again (`youeye app connect` after a
    // failed setup), through the same activation. App ids hold dashes, so the id alone can name two pairs (a → b-c and
    // a-b → c): the pair is taken from `from` and `to` when the caller sends them (the CLI does), else only when one
    // connection has that id. The pair alone (the Market's Connect) is looked up by its two apps.
    let connected: Awaited<ReturnType<typeof loadBridges>>[number] | undefined;
    let suggestion;
    if (pair) {
      suggestion = await suggestionForPair(from, to);
    } else {
      const all = await listSuggestions(true);
      const named = typeof from === 'string' && typeof to === 'string' && `bridge-${from}-${to}` === sid
        ? { from: from as string, to: to as string } : undefined;
      const matches = all.some(s => s.id === sid) ? []
        : (await loadBridges()).filter((b) => named ? b.from === named.from && b.to === named.to : `bridge-${b.from}-${b.to}` === sid);
      connected = matches.length === 1 ? matches[0] : undefined;
      suggestion = all.find(s => s.id === sid)
        ?? (connected ? { id: sid, type: 'bridge' as const, fromAppId: connected.from, targetAppId: connected.to } : undefined);
    }
    if (!suggestion) {
      return NextResponse.json({ error: pair ? `${from} does not connect to ${to}` : 'Suggestion not found' }, { status: 404 });
    }

    if (suggestion.type !== 'bridge' || !suggestion.targetAppId) {
      return NextResponse.json({ error: 'Only bridge suggestions can be approved' }, { status: 400 });
    }
    const targetAppId = suggestion.targetAppId;

    try {
      // A user operation: every lifecycle and network lock below waits (up to 30 s) for a busy holder (another
      // app's install, a probe, a backup) instead of failing, and the whole approval runs as one operation.
      return await withUserOperationLockWait(async () => {
        // Activation (when the target is installed) also runs the consumer's connect setup file (non-fatal). `state`
        // says whether it is wired now, or waits for an app to start or the target to be installed, or is
        // connected but its setup failed (`setup-failed` with `step` and `reason`).
        const { bridge, waitingFor, setupFailed, restarted } = await connectApps(suggestion.fromAppId, targetAppId, 'settings');
        if (!connected) await removeSuggestion(suggestion.id);
        const state = waitingFor ? 'waiting-start' : !bridge.active ? 'waiting-install' : setupFailed ? 'setup-failed' : 'connected';
        // `restarted`: the apps restarted to finish the connection (an image with no DHCP client takes its connection
        // NIC at its start); `youeye app connect` and Settings say so.
        return NextResponse.json({
          ok: true, bridgeId: bridge.id, state,
          ...(restarted ? { restarted } : {}),
          ...(state === 'waiting-start' || state === 'waiting-install' ? { waitingFor: waitingFor ?? targetAppId } : {}),
          ...(state === 'setup-failed' && setupFailed ? setupFailed : {}),
        });
      });
    } catch (err) {
      logOperationFailure(`Approving connection ${suggestion.fromAppId} → ${suggestion.targetAppId}`, err);
      return lifecycleBusyResponse(err)
        ?? NextResponse.json({ error: 'The connection could not be set up; the cause is in the Control Panel journal' }, { status: 500 });
    }
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
}
