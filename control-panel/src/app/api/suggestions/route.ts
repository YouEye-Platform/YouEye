/**
 * Suggestions API
 *
 * GET  /api/suggestions — list active suggestions
 * POST /api/suggestions — actions: dismiss, remove, approve
 */

import { NextResponse } from 'next/server';
import { listSuggestions, dismissSuggestion, removeSuggestion } from '@/lib/bridges/suggestions';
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

  const body = await request.json();
  const { action, id, suggestionId } = body;
  const sid = id || suggestionId;

  if (!sid) {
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
    // Find the suggestion
    const all = await listSuggestions(true);
    // An approved pair has no suggestion any more: approving it again sets it up again (`youeye app connect` after a
    // failed setup), through the same activation. App ids hold dashes, so the id alone can name two pairs (a → b-c and
    // a-b → c): the pair is taken from `from` and `to` when the caller sends them (the CLI does), else only when one
    // connection has that id.
    const named = typeof body.from === 'string' && typeof body.to === 'string' && `bridge-${body.from}-${body.to}` === sid
      ? { from: body.from as string, to: body.to as string } : undefined;
    const matches = all.some(s => s.id === sid) ? []
      : (await loadBridges()).filter((b) => named ? b.from === named.from && b.to === named.to : `bridge-${b.from}-${b.to}` === sid);
    const connected = matches.length === 1 ? matches[0] : undefined;
    const suggestion = all.find(s => s.id === sid)
      ?? (connected ? { id: sid, type: 'bridge' as const, fromAppId: connected.from, targetAppId: connected.to } : undefined);
    if (!suggestion) {
      return NextResponse.json({ error: 'Suggestion not found' }, { status: 404 });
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
        const { bridge, waitingFor, setupFailed } = await connectApps(suggestion.fromAppId, targetAppId, 'settings');
        if (!connected) await removeSuggestion(sid);
        const state = waitingFor ? 'waiting-start' : !bridge.active ? 'waiting-install' : setupFailed ? 'setup-failed' : 'connected';
        return NextResponse.json({
          ok: true, bridgeId: bridge.id, state,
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
