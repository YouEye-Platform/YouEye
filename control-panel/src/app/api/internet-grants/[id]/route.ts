/**
 * Internet Grant by ID
 *
 * DELETE /api/internet-grants/:id — revoke a grant (Settings → Apps → the app → Connections)
 */

import { NextResponse } from 'next/server';
import { getInternetGrant, deleteInternetGrant } from '@/lib/bridges/internet-store';
import { getAppBridgeName, setAppNetworkNAT } from '@/lib/incus/app-network';
import { readInstalledAppManifest } from '@/lib/market/frozen-manifest';
import { readInstallMetadata, saveInstallMetadata } from '@/lib/market/metadata';
import { withAppLifecycle } from '@/lib/market/update-admission';
import { applyRecordedReach } from '@/lib/market/app-lan-access';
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
    // A record that holds the internet choice (an app installed, or switched, since the home network switch) only
    // ever loses the internet here, never gains it: the record first, then its policy and NAT, so the reconciler
    // keeps them; NAT stays on for an app allowed on the home network, whose policy then rejects the internet.
    const asks = await asksForInternet(grant.appId);
    const internet = await withAppLifecycle(grant.appId, async () => {
      const meta = await readInstallMetadata(grant.appId).catch(() => null);
      if (meta && typeof meta.internet === 'boolean') {
        if (meta.internet && !asks) {
          meta.internet = false;
          await saveInstallMetadata(meta);
          if (await getAppBridgeName(grant.appId)) await applyRecordedReach(meta);
        }
        return meta.internet;
      }
      if (!asks && await getAppBridgeName(grant.appId)) {
        await setAppNetworkNAT(grant.appId, false);
      }
      return asks;
    });
    await deleteInternetGrant(id);
    pushConnectionsToUI(grant.appId).catch(() => {});

    return NextResponse.json({ ok: true, internet });
  });
}
