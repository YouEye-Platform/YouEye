/**
 * What a market at an address says about itself, as the Market's add screens show it before the owner adds it: the
 * "Add to YouEye" link's preview (`POST /api/market/add/preview`, public addresses only, whatever the request says)
 * and the address the owner typed on Market → Sources (`POST /api/market/source/preview`, which may be on the home
 * network when the owner says so). Reads only; writes nothing.
 */
import { NextResponse } from 'next/server';
import { previewMarket } from '@/lib/market/market-store';
import { getConfiguredMarketSources, isOfficialMarketAddress, OFFICIAL_MARKET_SOURCE_ID } from '@/lib/market/source';
import type { AddressScope } from '@/lib/market/url-app';

/** A market's homepage, only when it is a plain https address. */
function httpsHomepage(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** A market or app that cannot be read: 502 with the reason (and the manifest's issues, when there are). */
export const previewFailure = (error: unknown) => {
  const details = (error as { details?: unknown })?.details;
  return NextResponse.json({
    error: error instanceof Error ? error.message : 'It could not be read',
    ...(Array.isArray(details) && details.length ? { details: details.filter((detail) => typeof detail === 'string').slice(0, 20) } : {}),
  }, { status: 502 });
};

/**
 * { kind: 'market', address, name, publisher, homepage? (only an https address), apps, apps_with_setup, native,
 * already_added: <source id> | null, home_network_address? }; a market that cannot be read: 502.
 */
export async function marketPreviewAnswer(address: string, scope: AddressScope = {}): Promise<Response> {
  let summary: Awaited<ReturnType<typeof previewMarket>>;
  try { summary = await previewMarket(address, undefined, { scope }); }
  catch (error) { return previewFailure(error); }
  // previewMarket reads an official lane only when it is the box's own (another lane is refused there).
  const official = isOfficialMarketAddress(summary.address);
  const existing = official
    ? OFFICIAL_MARKET_SOURCE_ID
    : (await getConfiguredMarketSources()).find((source) => source.url === summary.address)?.id ?? null;
  const homepage = httpsHomepage(summary.homepage);
  return NextResponse.json({
    kind: 'market',
    address: summary.address,
    name: summary.name,
    publisher: summary.publisher,
    ...(homepage ? { homepage } : {}),
    apps: summary.apps,
    apps_with_setup: summary.apps_with_setup,
    native: summary.native,
    already_added: existing,
    ...(scope.homeNetwork ? { home_network_address: true } : {}),
  });
}
