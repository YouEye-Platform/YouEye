/**
 * Who may call the setup probes (`/api/setup/check-dns`, `/api/setup/profile`, `/api/setup/home-dns`).
 *
 * They are public in the proxy so the setup wizard can use them before anyone has an account, but each runs an Incus
 * read in a system container (Pi-hole's config, Caddy's CA). Before 0.6.21 they answered anyone, on any Host, after
 * setup too. Now:
 * - on the setup surface (box IP or `youeye.local`): before setup completes; `profile` also after it, because the
 *   setup-complete page (SetupDnsExplainer) offers the device profiles there (the proxy's `setupHostAllows` keeps the
 *   rest of that surface closed);
 * - anywhere else (the platform domain, the raw port): an admin session only.
 */
import { NextResponse } from 'next/server';
import { isLocalSetupHost } from '@/lib/auth/mode';
import { getSession } from '@/lib/auth';
import { settingsService } from '@/lib/settings';

const noStore = { 'Cache-Control': 'no-store' };

/** The refusal for this request, or null when it may go on. */
export async function setupProbeRefusal(
  request: { headers: Pick<Headers, 'get'> },
  { afterSetup }: { afterSetup: boolean },
): Promise<NextResponse | null> {
  if (isLocalSetupHost(request.headers.get('host') || '')) {
    if (afterSetup || !(await settingsService.getRaw()).setup_completed) return null;
    return NextResponse.json({ error: 'Not available on the setup address.' }, { status: 404, headers: noStore });
  }
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: noStore });
  if (!session.isAdmin) return NextResponse.json({ error: 'Admin access required' }, { status: 403, headers: noStore });
  return null;
}
