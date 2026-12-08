/**
 * POST /api/market/source/preview — { url, homeNetworkAddress? }: what the market at an address the owner typed on
 * Market → Sources says about itself, before it is added (the same answer as the "Add to YouEye" link's preview,
 * `POST /api/market/add/preview`). Admin session with CSRF, or the CLI token. Writes nothing.
 *
 * `homeNetworkAddress: true`: the owner says the market is on their home network (or VPN). Its address may then be a
 * private one, never one of the box's own networks (the core containers' bridge, every app's own, the host's
 * addresses). Adding it is `POST /api/market/source` with the same choice. A link never comes here.
 *
 * Answers: { kind: 'market', address, name, publisher, homepage?, apps, apps_with_setup, native, already_added,
 * home_network_address? }; a bad address: 400 { error }; a market that cannot be read: 502 { error }.
 */
import { NextRequest, NextResponse } from 'next/server';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { checkedMarketAddress } from '@/lib/market/source';
import { marketPreviewAnswer } from '../../add/market-preview-answer';

export const dynamic = 'force-dynamic';

/** Previews that may fetch at the same time in this process (as for links). */
const MAX_RUNNING_PREVIEWS = 2;
let runningPreviews = 0;

export async function POST(request: NextRequest) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || typeof body.url !== 'string' || !body.url.trim()) {
    return NextResponse.json({ error: 'url is required (the address of the market)' }, { status: 400 });
  }
  if (body.homeNetworkAddress !== undefined && typeof body.homeNetworkAddress !== 'boolean') {
    return NextResponse.json({ error: 'homeNetworkAddress must be true or false' }, { status: 400 });
  }
  const scope = { homeNetwork: body.homeNetworkAddress === true };
  let address: string;
  try { address = checkedMarketAddress(body.url, scope); }
  catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'This is not a market address' }, { status: 400 }); }
  // An official lane: the box's own is previewed like any market (it is already a source), the other is refused by
  // previewMarket, as for links.

  if (runningPreviews >= MAX_RUNNING_PREVIEWS) {
    return NextResponse.json({ error: 'Other previews are still being read. Try again in a moment.' }, { status: 429 });
  }
  runningPreviews++;
  try {
    return await marketPreviewAnswer(address, scope);
  } finally {
    runningPreviews--;
  }
}
