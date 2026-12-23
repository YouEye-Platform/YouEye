/**
 * POST /api/bridges/switch { from, replaces, to } — let `from` use `to` instead of `replaces` for a want by type.
 * One request: the new connection first, the old one removed only once the new one is active, so a failure
 * leaves the app with the provider it had (lib/bridges/providers.ts).
 */

import { NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { lifecycleBusyResponse, userOperationResponse } from '@/lib/http/lifecycle-busy';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { switchProvider } from '@/lib/bridges/providers';
import { sessionPerson } from '@/lib/vault/http';

export async function POST(request: Request) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const body = await request.json().catch(() => null);
  const field = (name: string) => (typeof body?.[name] === 'string' && body[name] ? body[name] as string : null);
  const from = field('from');
  const replaces = field('replaces');
  const to = field('to');
  if (!from || !replaces || !to) {
    return NextResponse.json({ error: 'from, replaces and to are required' }, { status: 400 });
  }
  return userOperationResponse('Switching a provider', async () => {
    const person = await sessionPerson(auth.session);
    const result = await switchProvider(from, replaces, to, person ? { person } : {});
    switch (result.outcome) {
      case 'switched':
        return NextResponse.json({ ok: true, bridgeId: result.bridgeId, suggested: result.suggested });
      case 'refused':
        return NextResponse.json({ error: result.error }, { status: result.status });
      case 'not-connected': {
        logOperationFailure(`Connecting ${from} → ${to} in place of ${replaces}`, result.cause);
        const busy = lifecycleBusyResponse(result.cause);
        return NextResponse.json({ error: result.error, code: busy ? 'operation_in_progress' : 'not_connected',
          ...(result.needsKey ? { needsKey: result.needsKey } : {}) }, { status: busy ? 409 : 500 });
      }
      case 'previous-kept':
        logOperationFailure(`Disconnecting ${from} → ${replaces} after connecting ${to}`, result.cause);
        return NextResponse.json({ error: result.error, code: 'previous_still_connected', bridgeId: result.bridgeId }, { status: 500 });
    }
  });
}
