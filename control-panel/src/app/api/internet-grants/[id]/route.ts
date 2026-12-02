/**
 * Internet Grant by ID
 *
 * DELETE /api/internet-grants/:id — revoke a grant (Settings → Apps → the app → Connections)
 */

import { NextResponse } from 'next/server';
import { getInternetGrant, deleteInternetGrant } from '@/lib/bridges/internet-store';
import { getAppBridgeName, setAppNetworkNAT } from '@/lib/incus/app-network';
import { readInstalledAppManifest } from '@/lib/market/frozen-manifest';
import { pushConnectionsToUI } from '@/lib/bridges/manager';
import { userOperationResponse } from '@/lib/http/lifecycle-busy';
import { requireAdminCsrf } from '@/lib/auth/rbac';

/**
 * Whether an app's installed containers ask for the internet themselves (`network: internet`, from `internet: true`
 * in the manifest): the install leaves NAT on for them, so revoking a grant must not take it away. An app whose
 * installed copy cannot be read is treated as not asking (NAT goes off, as before 0.6.21).
 */
async function asksForInternet(appId: string): Promise<boolean> {
  try {
    return (await readInstalledAppManifest(appId)).containers.some((container) => container.network === 'internet');
  } catch {
    return false;
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const { id } = await params;
  return userOperationResponse('Revoking internet access', async () => {
    const grant = await getInternetGrant(id);
    if (!grant) {
      return NextResponse.json({ error: 'Grant not found' }, { status: 404 });
    }

    // NAT first: a failure leaves the grant recorded, so it can be revoked again. An app with no bridge (removed)
    // has no NAT to change. An app whose own containers ask for the internet keeps it.
    const keepsInternet = await asksForInternet(grant.appId);
    if (!keepsInternet && await getAppBridgeName(grant.appId)) {
      await setAppNetworkNAT(grant.appId, false);
    }
    await deleteInternetGrant(id);
    pushConnectionsToUI(grant.appId).catch(() => {});

    return NextResponse.json({ ok: true, internet: keepsInternet });
  });
}
