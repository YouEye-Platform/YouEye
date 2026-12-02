/**
 * GET /api/setup/home-dns
 *
 * Whether the box's name resolves through the home network's DNS servers (Spine's DNS check), for the setup pages'
 * "open your server from this device" step: the browser's own probe cannot tell a router that drops answers pointing
 * at private addresses (DNS rebinding protection) from other failures. On the setup surface before and after setup
 * (the setup-complete page shows it), anywhere else an admin session (`setupProbeRefusal`). A result is reused for
 * 25 s, so the page's poll every 30 s gets a new one but more pages do not make the box ask more; `?fresh=1` asks
 * again.
 */
import { type NextRequest, NextResponse } from 'next/server';
import { setupProbeRefusal } from '@/lib/auth/setup-probe';
import { currentDnsCheck, refreshDnsCheck } from '@/lib/setup/dns-check';

export const dynamic = 'force-dynamic';

const REUSE_MS = 25_000;

export async function GET(request: NextRequest) {
  const refused = await setupProbeRefusal(request, { afterSetup: true });
  if (refused) return refused;
  // "Check again" asks Spine now; checks run one at a time there, so this cannot make the box flood the router.
  const fresh = request.nextUrl.searchParams.get('fresh') === '1';
  const dnsCheck = fresh ? await refreshDnsCheck({ fresh: true }) : await currentDnsCheck(REUSE_MS);
  return NextResponse.json({ dnsCheck }, { headers: { 'Cache-Control': 'no-store' } });
}
