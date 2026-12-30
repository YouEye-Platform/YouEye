/**
 * Connections API — returns connection requirements for an app.
 *
 * GET /api/market/app/{appId}/connections
 * Returns outgoing wants (this app → others), incoming wants (others → this app),
 * and internet access requirements. Used by the install dialog to show
 * connection toggles.
 *
 * For an administrator, `connectNow` also lists the connections an install of the app can make right away, both ways
 * (`connectionsToOfferAtInstall`): the install dialog's "Connect to". Anyone else gets no `connectNow`.
 *
 * `?source=<id>`: the Market the app would be installed from (its manifest decides what it connects to and whether it
 * needs the internet). Without it, or for an app added by URL or file, the official Market's, as before.
 * `?kept=1` (administrators): the version its kept data comes back in, under the source the app had.
 */

import { NextRequest, NextResponse } from 'next/server';
import { fetchManifest, fetchManifestFromSource, fetchAvailableApps } from '@/lib/market/catalog';
import { installedOrCatalogManifest } from '@/lib/market/frozen-manifest';
import { getAllInstalledApps } from '@/lib/market/installed-apps';
import { getSession } from '@/lib/auth/session';
import { connectionsToOfferAtInstall, type InstallConnectionOffer } from '@/lib/bridges/suggestions';
import type { FolderProblem } from '@/lib/market/household-dictionary';
import type { HouseholdFolderView } from '@/lib/market/household-lines';

export const dynamic = 'force-dynamic';

export interface ConnectionInfo {
  targetAppId: string;
  targetAppName: string;
  description?: string;
  installed: boolean;
  defaultPort?: number;
}

export interface ConnectionsResponse {
  outgoing: ConnectionInfo[];
  incoming: ConnectionInfo[];
  internet: {
    /** UI-gateway proxy scopes: the only per-host internet mechanism. */
    proxy: Array<{ host: string; paths: string[]; methods: string[] }>;
    /** `internet: true`: the app network's NAT is on (no per-host allowlist). */
    needsInternet: boolean;
  };
  /**
   * Administrators only: the connections the install can make now, this app with the installed ones, both ways. Each
   * is ticked in the dialog unless `dismissed` or `offAtInstall`; the ticked ones go with the install request
   * (`connections`).
   */
  connectNow?: InstallConnectionOffer[];
  /**
   * The household folders the app would see (docs/market.md "Household folders"), with their names; `problems` are
   * the sentences that would refuse the install (`refusals`: the same with codes). Absent for an app with no household or shared folders.
   */
  householdFolders?: { view: HouseholdFolderView; problems: string[]; refusals: FolderProblem[] };
}

/** The version the app's kept data comes back in; null without kept data, or when it can't come back now. */
async function keptVersion(appId: string, source: string) {
  const { keptInstallVersion, readKeptRecord } = await import('@/lib/market/install-source');
  const { OFFICIAL_MARKET_SOURCE_ID } = await import('@/lib/market/source');
  const record = await readKeptRecord(appId);
  return record ? keptInstallVersion(record, source || OFFICIAL_MARKET_SOURCE_ID).catch(() => null) : null;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ appId: string }> }
) {
  const { appId } = await params;

  if (!appId) {
    return NextResponse.json({ error: 'Missing appId' }, { status: 400 });
  }

  try {
    const source = request.nextUrl?.searchParams.get('source') ?? '';
    const fromSource = source && !/^(direct|file):/.test(source) ? source : undefined;
    const admin = (await getSession())?.isAdmin === true;
    const kept = admin && request.nextUrl?.searchParams.get('kept') === '1' ? await keptVersion(appId, source) : null;
    const manifest = await installedOrCatalogManifest(appId, async () => kept?.manifest ?? (fromSource
      ? await fetchManifestFromSource(appId, fromSource).catch(() => fetchManifest(appId))
      : await fetchManifest(appId)));
    const installedApps = await getAllInstalledApps().catch(() => []);
    const installedIds = new Set(installedApps.map(a => a.appId));

    // Outgoing: this app's wants (appId-based only — type-based resolved via /api/market/providers)
    const outgoing: ConnectionInfo[] = (manifest.wants ?? [])
      .filter(w => !!w.appId)
      .map(w => ({
        targetAppId: w.appId!,
        targetAppName: w.name,
        description: w.description,
        installed: installedIds.has(w.appId!),
        defaultPort: w.defaultPort,
      }));

    // Incoming: other apps whose wants include this app (by appId or by matching provides.type)
    const incoming: ConnectionInfo[] = [];
    const thisProvides = manifest.provides ?? [];
    const thisProvideTypes = new Set(thisProvides.map(p => p.type));
    try {
      const allApps = await fetchAvailableApps();
      for (const app of allApps) {
        if (app.id === appId) continue;
        try {
          const otherManifest = installedIds.has(app.id)
            ? await installedOrCatalogManifest(app.id, () => fetchManifest(app.id))
            : await fetchManifest(app.id);
          const wantsThis = (otherManifest.wants ?? []).find(
            w => w.appId === appId || (w.type && thisProvideTypes.has(w.type))
          );
          if (wantsThis) {
            incoming.push({
              targetAppId: app.id,
              targetAppName: app.name,
              description: wantsThis.description,
              installed: installedIds.has(app.id),
            });
          }
        } catch {
          // Skip apps whose manifests can't be fetched
        }
      }
    } catch {
      // Skip incoming check if catalog fetch fails
    }

    // Internet access requirements
    const proxy = (manifest.internet?.proxy ?? []).map((scope) => ({
      host: scope.host,
      paths: scope.paths,
      methods: scope.methods?.length ? scope.methods : ['GET'],
    }));
    const internet = {
      proxy,
      needsInternet: manifest.containers.some(c => c.network === 'internet'),
    };

    // What the install can connect now reads the installed apps: for an administrator only (the only one who installs).
    // The rest of the answer is anyone's (no admin check for the route: a standard user's, tests/route-auth.spec.ts).
    let connectNow: InstallConnectionOffer[] | undefined;
    if (admin) {
      connectNow = await connectionsToOfferAtInstall(manifest).catch((error) => {
        console.warn(`[connections] What ${appId} can connect to now could not be read: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      });
    }

    // Its market's dictionary names its folders (an app by URL or from a file: the official Market's).
    const { previewHouseholdFolders } = await import('@/lib/market/household-folders');
    const { OFFICIAL_MARKET_SOURCE_ID } = await import('@/lib/market/source');
    const marketOf = (id: string) => /^(direct|file):/.test(id) ? null : id || OFFICIAL_MARKET_SOURCE_ID;
    const householdFolders = await previewHouseholdFolders(manifest, marketOf(kept?.source.sourceId ?? source))
      .catch((error) => { console.warn(`[Market] household folders of ${appId}:`, error); return null; });
    return NextResponse.json({ outgoing, incoming, internet, ...(connectNow ? { connectNow } : {}),
      ...(householdFolders ? { householdFolders } : {}) } satisfies ConnectionsResponse);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes('not found in catalog')) {
      return NextResponse.json({ error: `App "${appId}" not found` }, { status: 404 });
    }
    return NextResponse.json(
      { error: `Failed to fetch connections: ${message}` },
      { status: 500 }
    );
  }
}
