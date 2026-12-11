import { type NextRequest, NextResponse } from 'next/server';

import { requireAdmin } from '@/lib/auth/rbac';
import { getDirectMarketApp, removeDirectMarketApp } from '@/lib/market/direct-apps';
import { getInstalledApp } from '@/lib/market/installed-apps';

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ sourceId: string }> },
) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const { sourceId } = await params;
  // An app added by URL, or from a file (its loaded image goes with the next image pruning once nothing runs it).
  const files = sourceId.startsWith('file:') ? await import('@/lib/market/file-apps') : null;
  const entry = files ? await files.getFileMarketApp(sourceId) : await getDirectMarketApp(sourceId);
  if (!entry) return NextResponse.json({ error: 'Added app not found' }, { status: 404 });
  const installed = await getInstalledApp(entry.manifest.metadata.id);
  if (installed?.sourceId === sourceId) {
    return NextResponse.json({ error: 'Uninstall this app before removing it from Market' }, { status: 409 });
  }
  if (files) await files.removeFileMarketApp(sourceId);
  else await removeDirectMarketApp(sourceId);
  return NextResponse.json({ status: 'removed' });
}
