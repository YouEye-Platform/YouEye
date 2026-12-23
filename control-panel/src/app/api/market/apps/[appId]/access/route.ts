import { withAppLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';
import { isLifecycleBusy, lifecycleBusyResponse } from '@/lib/http/lifecycle-busy';
import { NextRequest, NextResponse } from 'next/server';
import { logOperationFailure } from '@/lib/market/install-tracker';
import { requireAdmin } from '@/lib/auth/rbac';
import { verifyCSRFToken } from '@/lib/auth/session';
import { getAdmissionPolicy, updateAdmissionPolicy } from '@/lib/admission/store';
import { admissionAdministrator, admissionManagementData, quarantineAdmissionData } from '@/lib/admission/management';
import { reconcileAdmissionProjections, admissionReconciliationState } from '@/lib/admission/projection';
import { installedAccessFacts, installedGateOnlyReason, recordOnlyUsers } from '@/lib/market/access-switch';

export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ appId: string }> };
export async function GET(_request: NextRequest, context: Context) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (!await admissionAdministrator(auth.session)) return NextResponse.json({ error: 'Active administrator required' }, { status: 403 });
  const { appId } = await context.params;
  return NextResponse.json({ policy: await getAdmissionPolicy(appId),
    reconciliation: await admissionReconciliationState(appId),
    ...await installedAccessFacts(appId),
    ...await admissionManagementData(appId) }, { headers: { 'Cache-Control': 'no-store' } });
}
export async function PUT(request: NextRequest, context: Context) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (!await verifyCSRFToken(request.headers.get('X-CSRF-Token') || '')) {
    return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  const actorId = await admissionAdministrator(auth.session);
  if (!actorId) return NextResponse.json({ error: 'Active administrator required' }, { status: 403 });
  const { appId } = await context.params;
  try {
    const body = await request.json();
    if (body.action === 'youeye_sign_in') {
      // "Sign in with YouEye (the app's own login off)": renders the app again and restarts it.
      if (typeof body.on !== 'boolean') return NextResponse.json({ error: 'on must be true or false' }, { status: 400 });
      const { changeYouEyeSignIn } = await import('@/lib/market/youeye-sign-in');
      const { withAppNetworkOperationLock } = await import('@/lib/incus/app-network-ipam');
      try {
        await withUserOperationLockWait(() => withAppLifecycle(appId,
          () => withAppNetworkOperationLock(appId, 'youeye-sign-in', () => changeYouEyeSignIn(appId, body.on, actorId))));
      } catch (error) {
        const { InputSettingsError } = await import('@/lib/market/app-inputs-settings');
        if (error instanceof InputSettingsError) {
          return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
        }
        throw error;
      }
    } else if (body.action === 'retain_quarantined') {
      await withUserOperationLockWait(() => quarantineAdmissionData({ appId, actorId, principalId: body.principalId, expectedRevision: body.expectedRevision }));
    } else {
      if (body.policy?.appId !== appId) return NextResponse.json({ error: 'Application mismatch' }, { status: 400 });
      // "Only <site> users" stays on for an app without a sign-in of its own: opening it is refused. Checked again
      // while the app is held, right before the write: the sign-in switch or an update may have locked it while
      // this request waited (the policy's revision alone does not show that).
      const lockedReason = async () => body.policy?.publicAccess === true && !(await getAdmissionPolicy(appId))?.publicAccess
        ? await installedGateOnlyReason(appId) : null;
      const refused = (gateOnly: string) => NextResponse.json({ error: gateOnly === 'login-header'
        ? 'This app trusts the YouEye sign-in, so it stays for users only.'
        : gateOnly === 'youeye-sign-in'
          ? 'This app signs in with YouEye only (its own login is off), so it stays for users only.'
          : 'This app has no sign-in of its own, so it stays for users only.', gateOnly }, { status: 409 });
      const gateOnly = await lockedReason();
      if (gateOnly) return refused(gateOnly);
      const lockedMeanwhile = await withUserOperationLockWait(() => withAppLifecycle(appId, async () => {
        const reason = await lockedReason();
        if (reason) return reason;
        await updateAdmissionPolicy({ actorId, policy: body.policy, expectedRevision: body.expectedRevision });
        return null;
      }));
      if (lockedMeanwhile) return refused(lockedMeanwhile);
      // The install record's flag follows the switch for older readers; the policy above is what decides.
      await recordOnlyUsers(appId, body.policy.publicAccess !== true)
        .catch(error => logOperationFailure(`Access record of ${appId}`, error));
    }
    // Drive's config too: someone taken out loses the app there at once, also while the dashboard can't be told.
    void import('@/lib/drive/keeper').then(({ requestDriveReconcile }) => requestDriveReconcile()).catch(() => undefined);
    await reconcileAdmissionProjections().catch(error => logOperationFailure(`Access projection after a change to ${appId}`, error));
    // An app that serves AI models: its provider in YouEye AI goes to the people the app lets in now.
    void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile(appId)).catch(() => undefined);
    const reconciliation = await admissionReconciliationState(appId);
    return NextResponse.json({ policy: await getAdmissionPolicy(appId), reconciliation,
      ...await installedAccessFacts(appId),
      ...await admissionManagementData(appId) }, { status: reconciliation === 'pending' ? 202 : 200 });
  } catch (error) {
    if (!isLifecycleBusy(error)) logOperationFailure(`Access change for ${appId}`, error);
    return lifecycleBusyResponse(error)
      ?? NextResponse.json({ error: error instanceof Error ? error.message : 'Admission update failed' }, { status: 409 });
  }
}
