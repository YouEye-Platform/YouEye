/**
 * What a bundle's apps would get of the household folders (docs/market.md "Bundles").
 *
 * GET /api/market/bundles/[id]/folders: for an administrator, each member the bundle would install that uses household
 * folders or shared folders, or is refused over them: `{ apps: BundleMemberFolders[] }`, in the order they install. The Market
 * shows it before the bundle installs; the install refuses on the same answer. Nothing is written.
 *
 * `?source=<id>` names the bundle's Market source, as the install route.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { fetchBundle } from '@/lib/market/catalog';
import { bundleFolders } from '@/lib/market/bundle-installer';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { isMarketSourceConsentError, usableMarketSource } from '@/lib/market/source';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const { id } = await params;
  const sourceId = request.nextUrl?.searchParams.get('source') || undefined;
  try {
    await usableMarketSource(sourceId);
    const bundle = await fetchBundle(id, sourceId);
    if (!bundle) return NextResponse.json({ error: `Bundle "${id}" not found` }, { status: 404 });
    return NextResponse.json({ apps: await bundleFolders(bundle) });
  } catch (error) {
    if (isMarketSourceConsentError(error)) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.code === 'source-unavailable' ? 400 : 403 });
    }
    logOperationFailure(`Reading the household folders of bundle ${id}`, error);
    return NextResponse.json({ error: 'What the apps would see of the household folders could not be read' }, { status: 500 });
  }
}
