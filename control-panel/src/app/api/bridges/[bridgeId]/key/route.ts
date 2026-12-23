/**
 * PUT /api/bridges/:bridgeId/key { key } — the signed-in person adds their key for a connection whose file needed it
 * (`keyNeeded` in `GET /api/bridges`): kept in their vault for the connection's target, tried on the app's check
 * first, then the connection's file runs again. Answers `wiring` (how that run went) and `unchecked` (the app did not
 * answer the check). A key the app refuses is 422 `refused`; only the connection's own person may add it (403).
 */

import { NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { userOperationResponse } from '@/lib/http/lifecycle-busy';
import { addConnectionKey } from '@/lib/bridges/connection-keys';
import { keysAnswer, sessionPerson } from '@/lib/vault/http';

export const dynamic = 'force-dynamic';

export async function PUT(request: Request, { params }: { params: Promise<{ bridgeId: string }> }) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const { bridgeId } = await params;
  const body = await request.json().catch(() => null) as { key?: unknown } | null;
  if (!body || typeof body.key !== 'string') return NextResponse.json({ error: 'refused', message: 'Paste the key' }, { status: 400 });
  const key = body.key;
  // A known refusal (the app refused the key, a busy app) answers its code; anything else is logged.
  return userOperationResponse('Adding a key for a connection', () => keysAnswer(async () => {
    const person = await sessionPerson(auth.session);
    if (!person) {
      return NextResponse.json({ error: 'no_person', message: 'Sign in with your YouEye account to add your key' }, { status: 403 });
    }
    const result = await addConnectionKey(bridgeId, person, key);
    if (result.outcome === 'refused') return NextResponse.json({ error: result.code, message: result.error }, { status: result.status });
    return NextResponse.json({
      added: true, bridge: result.bridge,
      ...(result.unchecked ? { unchecked: result.unchecked } : {}), ...(result.wiring ? { wiring: result.wiring } : {}),
    });
  }));
}
