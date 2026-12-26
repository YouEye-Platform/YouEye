/**
 * POST /api/tls/youeye-names/start — get a YouEye Name for a box already set up with another address (Settings →
 * Network): the same Names job as setup's (lib/youeye-names/provision.ts: terms, claim after the human check, key
 * and CSR, the certificate, awaited in the background). The box's address does not change here: once the name is
 * ready, POST /api/tls/youeye-names/move moves the box to it.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { settingsService } from '@/lib/settings';
import { namesLogReason } from '@/lib/youeye-names/client';
import { followClaimedNamesJob, followNamesJob, NamesJobError, namesStartFailure, startNamesJob } from '@/lib/youeye-names/provision';

const noStore = { 'cache-control': 'no-store' };

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403, headers: noStore });
  const csrfToken = request.headers.get('X-CSRF-Token');
  if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403, headers: noStore });
  }
  // Before setup the wizard gets the name (POST /api/setup/names/start).
  if ((await settingsService.getRaw()).setup_completed !== true) {
    return NextResponse.json({ error: 'Finish setup first.', code: 'setup_not_completed' }, { status: 409, headers: noStore });
  }
  const body = await request.json().catch(() => ({})) as Record<string, unknown>;
  try {
    const status = await startNamesJob({
      name: typeof body.name === 'string' ? body.name : '',
      fqdn: typeof body.fqdn === 'string' ? body.fqdn : '',
      termsVersion: body.termsVersion,
      ctAccepted: body.ctAccepted,
      humanVerificationProof: body.humanVerificationProof,
      verifiedSetupSession: body.verifiedSetupSession,
      attempt: body.attempt,
    });
    // Outside the request: the wait outlives this response.
    void followNamesJob().catch((error) => {
      console.error('[names start] certificate job failed:', namesLogReason(error));
    });
    return NextResponse.json(status, { headers: noStore });
  } catch (error) {
    console.error('[names start] start failed:', namesLogReason(error));
    // A claimed name whose certificate request failed: the background wait and retry start at once.
    void followClaimedNamesJob().catch((followError) => {
      console.error('[names start] certificate job failed:', namesLogReason(followError));
    });
    if (error instanceof NamesJobError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers: noStore });
    }
    return NextResponse.json({ error: namesStartFailure(error) }, { status: 502, headers: noStore });
  }
}
