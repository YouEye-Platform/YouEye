import { NextRequest, NextResponse } from 'next/server';
import { verifyBridgeToken } from '@/lib/admin/bridge-client';
import { admissionLeases } from '@/lib/admission/store';
import { grantRenewals } from '@/lib/admission/renewals';
import { db, ensureSchema } from '@/db';
import { users, identityDeletions } from '@/db/schema';

export const dynamic = 'force-dynamic';

/** More apps than any box has: a body beyond it is refused whole. */
const MAX_RENEWALS = 2_000;

/**
 * Lease renewals from the Control Panel's admission projection, many apps in one request: each extends the lease of a
 * projection this process holds unchanged, whose people keep their dashboard accounts (`grantRenewals`; the accounts
 * and deletions are read once per request). Nothing is written. The answer names the apps renewed; the Control Panel
 * sends every other one in full (../route.ts), which maps the accounts again or refuses.
 */
export async function POST(request: NextRequest) {
  if (!verifyBridgeToken(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const body = await request.json().catch(() => null) as { schemaVersion?: unknown; challenge?: unknown; leases?: unknown } | null;
  if (!body || body.schemaVersion !== 1 || !Array.isArray(body.leases) || body.leases.length > MAX_RENEWALS) {
    return NextResponse.json({ error: 'invalid_renewal' }, { status: 400 });
  }
  await ensureSchema();
  const [accounts, tombstones] = await Promise.all([
    db.select({ id: users.id, identityId: users.identityId }).from(users),
    db.select({ identityId: identityDeletions.identityId }).from(identityDeletions),
  ]);
  const renewed = grantRenewals(admissionLeases, body.challenge, body.leases, accounts, tombstones.map(row => row.identityId));
  return NextResponse.json({ schemaVersion: 1, challenge: admissionLeases.challenge, renewed },
    { headers: { 'Cache-Control': 'no-store' } });
}
