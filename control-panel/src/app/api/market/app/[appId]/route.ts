/**
 * App detail API.
 *
 * GET /api/market/app/{appId}[?source=<source id>]
 *
 * - `app`: the full MarketApp of the app in the named source (the first enabled market that has it when none is
 *   named), detail included. An app this box cannot install carries `installBlocked` (and `needsYouEye`).
 * - `variants`: every other enabled market, and every app added by URL, that also has this app id (`MarketAppVariant`).
 * - `installed`: for an installed app, where it takes its updates from as its install recorded it (source id, name,
 *   market address, version, `updateBlocked`), kept apart from `app`, which may be another market's variant. Null
 *   when the app is not installed.
 * - `worksWith`: the apps of the box's markets it connects to and that connect to it, each with its state here
 *   (`MarketAppPeer`; which connections are made only for an admin); `packs`: the bundles it is a member of whose other members this box does not all have
 *   (`MarketAppPack`). Both from lib/market/app-peers.ts; empty when they cannot be worked out.
 */

import { NextRequest, NextResponse } from 'next/server';
import { fetchManifestFromSource, fetchAvailableApps, fetchBundles } from '@/lib/market/catalog';
import { appPacks, appPeers, withPeerState, type MadeConnection } from '@/lib/market/app-peers';
import { loadBridges } from '@/lib/bridges/store';
import { loadLinks } from '@/lib/bridges/links';
import { suggestionForPair } from '@/lib/bridges/suggestions';
import { getSession } from '@/lib/auth/session';
import { directMarketAppToMarketApp, getDirectMarketApp, listDirectMarketAppViews } from '@/lib/market/direct-apps';
import { getInstalledApp } from '@/lib/market/installed-apps';
import { marketSourceView } from '@/lib/market/market-store';
import { listReadableInstalledApps, readInstallMetadata } from '@/lib/market/metadata';
import { getConfiguredMarketSources, OFFICIAL_MARKET_NAME, OFFICIAL_MARKET_SOURCE_ID } from '@/lib/market/source';
import { recordedCatalogSourceIds } from '@/lib/market/update-routing';
import type { MarketApp, MarketAppInstalledSource, MarketAppPack, MarketAppPeer, MarketAppVariant } from '@/lib/market/types';
import { signsOutWithAccount } from '@/lib/market/signs-out';

export const dynamic = 'force-dynamic';

function variantOf(app: MarketApp): MarketAppVariant | null {
  if (!app.sourceId) return null;
  return {
    sourceId: app.sourceId,
    sourceName: app.sourceName || app.sourceId,
    version: app.version ?? null,
    ...(app.sourceNotAccepted ? { sourceNotAccepted: true as const } : {}),
    ...(app.installBlocked ? { installBlocked: true as const } : {}),
    ...(app.needsYouEye ? { needsYouEye: app.needsYouEye } : {}),
  };
}

/** Where an installed app takes its updates from, as recorded; null when it is not installed. */
async function installedSource(appId: string): Promise<MarketAppInstalledSource | null> {
  const [metadata, record] = await Promise.all([
    readInstallMetadata(appId).catch(() => null),
    getInstalledApp(appId).catch(() => null),
  ]);
  if (!metadata && !record) return null;
  const sourceId = recordedCatalogSourceIds(record ?? {}, metadata ?? {})[0] ?? null;
  let sourceName = metadata?.sourceName || record?.sourceName || null;
  let sourceAddress = metadata?.sourceRepoUrl || record?.sourceRepoUrl || null;
  if (sourceId === OFFICIAL_MARKET_SOURCE_ID) {
    // The official Market's address follows the box's channel: the one its copy was last read from.
    const official = (await getConfiguredMarketSources()).find((source) => source.id === OFFICIAL_MARKET_SOURCE_ID);
    sourceName = OFFICIAL_MARKET_NAME;
    sourceAddress = official ? (await marketSourceView(official).catch(() => null))?.address ?? null : null;
  } else if (sourceId?.startsWith('direct:')) {
    sourceName = 'Added';
    sourceAddress = sourceAddress || (await getDirectMarketApp(sourceId).catch(() => null))?.manifestUrl || null;
  } else if (sourceId?.startsWith('file:')) {
    const { getFileMarketApp } = await import('@/lib/market/file-apps');
    const entry = await getFileMarketApp(sourceId, appId).catch(() => null);
    sourceName = entry?.draft ? 'Draft' : 'From a file';
    sourceAddress = entry?.fileName ?? null;
  }
  return {
    sourceId,
    sourceName: sourceName || sourceId,
    sourceAddress,
    version: record?.installedVersion || metadata?.installedVersion || null,
    updateBlocked: record?.updateBlocked ?? null,
  };
}

/**
 * What the app works with and the bundles that add to it, with their state on this box. Which connections are made,
 * and which Connect may make (from the installed manifests, `suggestionForPair`), only for an admin: anyone else sees
 * an installed peer as installed. A list that cannot be read leaves both empty: the page then shows neither section,
 * never a wrong state.
 */
async function peersAndPacks(app: MarketApp, listing: MarketApp[]): Promise<{ worksWith: MarketAppPeer[]; packs: MarketAppPack[] }> {
  try {
    const [installedApps, bridges, links, bundles, admin] = await Promise.all([
      listReadableInstalledApps(), loadBridges(), loadLinks().catch(() => []), fetchBundles(),
      getSession().then((session) => session?.isAdmin === true, () => false),
    ]);
    const installed = new Set(installedApps.map((meta) => meta.appId));
    // A made connection, with the reason its connect file failed when it last ran (Settings shows the same).
    const made = (from: string, to: string): MadeConnection | undefined => {
      const bridge = admin ? bridges.find((b) => b.from === from && b.to === to) : undefined;
      // A link (`connects: - link: true`) is made on its own: an installed pair shows as connected, never Connect
      // (Settings shows whether it is on and how its file went).
      const link = admin && !bridge ? links.find((l) => l.from === from && l.to === to && !l.gone) : undefined;
      if (link) return { bridgeId: link.id };
      if (!bridge) return undefined;
      const failed = bridge.active && bridge.lastWiring?.state === 'failed';
      return { bridgeId: bridge.id, ...(failed ? { setupFailed: { reason: bridge.lastWiring?.reason ?? '' } } : {}) };
    };
    const peers = appPeers(app, listing);
    // The connections Connect may make: both apps installed, not made, and declared by what is installed.
    const connectable = new Set<string>();
    if (admin && installed.has(app.id)) {
      for (const { from, to } of peers.flatMap((peer) => peer.connections)) {
        if (installed.has(from) && installed.has(to) && !made(from, to) && await suggestionForPair(from, to)) {
          connectable.add(`${from}>${to}`);
        }
      }
    }
    return {
      worksWith: withPeerState(app.id, peers, installed, made, (from, to) => connectable.has(`${from}>${to}`)),
      packs: appPacks(app.id, bundles, installed),
    };
  } catch (error) {
    console.warn(`[market] ${app.id}: what it works with could not be read`, error);
    return { worksWith: [], packs: [] };
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ appId: string }> }
) {
  const { appId } = await params;
  const sourceId = request.nextUrl.searchParams.get('source') || undefined;

  if (!appId) {
    return NextResponse.json({ error: 'Missing appId' }, { status: 400 });
  }

  try {
    // The app in every enabled market and among the apps added by URL.
    const [allApps, directApps, fileApps] = await Promise.all([
      fetchAvailableApps(),
      listDirectMarketAppViews().catch(() => [] as MarketApp[]),
      import('@/lib/market/file-apps').then(({ listFileMarketAppViews }) => listFileMarketAppViews()).catch(() => [] as MarketApp[]),
    ]);
    // After the listing: the official Market's address is the one its copy was just read from.
    const installed = await installedSource(appId);
    const candidates = [...allApps, ...directApps, ...fileApps].filter((candidate) => candidate.id === appId);

    let app: MarketApp | undefined;
    if (sourceId?.startsWith('direct:')) {
      const direct = await getDirectMarketApp(sourceId, appId);
      if (!direct) return NextResponse.json({ error: `App "${appId}" not found` }, { status: 404 });
      app = directMarketAppToMarketApp(direct);
    } else if (sourceId?.startsWith('file:')) {
      const files = await import('@/lib/market/file-apps');
      const fromFile = await files.getFileMarketApp(sourceId, appId);
      if (!fromFile) return NextResponse.json({ error: `App "${appId}" not found` }, { status: 404 });
      app = files.fileMarketAppToMarketApp(fromFile);
    } else {
      app = candidates.find((candidate) => !candidate.sourceId?.startsWith('direct:') && !candidate.sourceId?.startsWith('file:')
        && (!sourceId || candidate.sourceId === sourceId))
        // Only added by URL: that app.
        ?? (sourceId ? undefined : candidates[0]);
    }
    const variants = candidates
      .filter((candidate) => candidate.sourceId && candidate.sourceId !== app?.sourceId)
      .map(variantOf)
      .filter((variant): variant is MarketAppVariant => variant !== null);

    if (app) {
      return NextResponse.json({ app, variants, installed, ...await peersAndPacks(app, allApps) });
    }

    // Not listed (its market could not be read just now): the manifest from the named source, with the real reason
    // when that fails too.
    const manifest = await fetchManifestFromSource(appId, sourceId);
    return NextResponse.json({
      app: {
        id: manifest.metadata.id,
        name: manifest.metadata.name,
        description: manifest.metadata.description,
        icon: manifest.metadata.icon,
        iconUrl: manifest.metadata.iconUrl,
        iconDarkUrl: 'tile',
        category: manifest.metadata.category,
        integration: manifest.integration,
        version: manifest.version,
        defaultSubdomain: manifest.metadata.defaultSubdomain,
        supportsSSO: !!manifest.sso,
        signsOutWithAccount: signsOutWithAccount(manifest),
        website: manifest.metadata.website,
        tags: manifest.metadata.tags,
        detail: manifest.detail
          ? {
              longDescription: manifest.detail.longDescription,
              screenshots: manifest.detail.screenshots.map((s) => ({
                url: s.path,
                caption: s.caption,
              })),
            }
          : undefined,
        setups: manifest.setups.map((setup) => ({ name: setup.name, for: setup.for })),
        forwardAuth: manifest.forwardAuth,
      },
      variants,
      installed,
      worksWith: [],
      packs: [],
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    if (/not found in (catalog|Market source)|Market source "[^"]*" not found/.test(message)) {
      return NextResponse.json({ error: `App "${appId}" not found` }, { status: 404 });
    }

    return NextResponse.json(
      { error: `Failed to fetch app details: ${message}` },
      { status: 500 }
    );
  }
}
