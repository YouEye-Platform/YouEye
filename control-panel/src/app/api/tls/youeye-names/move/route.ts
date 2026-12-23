/**
 * POST /api/tls/youeye-names/move — move a box to the YouEye Name it got in Settings (POST
 * /api/tls/youeye-names/start), once its certificate is installed: the same server address change as applying a
 * saved name, built from this box's own identity, name and certificate (nothing passes through the browser).
 * Streams the change as Server-Sent Events.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth';
import { settingsService } from '@/lib/settings';
import { exportBundle } from '@/lib/youeye-names/bundle';
import { keptForMove } from '@/lib/youeye-names/kept';
import { namesBundleChangeResponse } from '@/lib/youeye-names/change-stream';
import { readNamesLifecycleState } from '@/lib/youeye-names/state';

const noStore = { 'cache-control': 'no-store' };

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403, headers: noStore });
  const csrfToken = request.headers.get('X-CSRF-Token');
  if (!csrfToken || !(await verifyCSRFToken(csrfToken))) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403, headers: noStore });
  }
  const [settings, state] = await Promise.all([settingsService.getRaw(), readNamesLifecycleState()]);
  if (settings.setup_completed !== true) {
    return NextResponse.json({ error: 'Finish setup first.', code: 'setup_not_completed' }, { status: 409, headers: noStore });
  }
  if (state?.status === 'renewing') {
    // The renewed certificate goes into the kept copy when it arrives; a move now would carry the old one.
    return NextResponse.json({ error: `The certificate for ${state.fqdn} is being renewed. Try again in a few minutes.`, code: 'names_renewing' }, { status: 409, headers: noStore });
  }
  if (!state || state.status === 'released' || state.status === 'provisioning' || !state.certificate) {
    return NextResponse.json({ error: 'This box has no YouEye Name with a certificate yet.', code: 'names_not_ready' }, { status: 409, headers: noStore });
  }
  if (settings.domain === state.fqdn) {
    return NextResponse.json({ error: `The box already uses ${state.fqdn}.`, code: 'names_in_use' }, { status: 409, headers: noStore });
  }
  // Only a name got in Settings, whose certificate is kept for this move (lib/youeye-names/kept.ts).
  let bundle: Awaited<ReturnType<typeof exportBundle>> | null = null;
  if (await keptForMove(state.fqdn).catch(() => null)) {
    try {
      bundle = await exportBundle();
    } catch (error) {
      // Expired or unreadable: renewals failed while the name waited. A check renews it; else get a name again.
      console.error('[names move] the kept certificate cannot be moved:', error instanceof Error ? error.message : 'unknown');
      return NextResponse.json({
        error: `The certificate for ${state.fqdn} has expired or cannot be read. Press Check now under YouEye Names below; if it stays, release the name and get a name again.`,
        code: 'names_certificate_unusable',
      }, { status: 409, headers: noStore });
    }
  }
  if (!bundle || bundle.fqdn !== state.fqdn) {
    return NextResponse.json({
      error: `The certificate for ${state.fqdn} is not on this box. Release the name under YouEye Names below, then get a name again.`,
      code: 'names_certificate_missing',
    }, { status: 409, headers: noStore });
  }
  return namesBundleChangeResponse(bundle, '[names move]');
}
