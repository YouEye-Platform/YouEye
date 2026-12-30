/**
 * An app's notifications into YouEye (docs/app-notifications.md), administrators only: GET says whether they are on,
 * who gets a message that names no person, and the app's addresses; PUT `{ enabled?, audience? }` changes them. Turning
 * them on or off writes the app's settings again and restarts it when it has any that use them.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { requireAdmin, requireAdminCsrf } from '@/lib/auth/rbac';
import { withAppNetworkOperationLock } from '@/lib/incus/app-network-ipam';
import { boxManagedNotify } from '@/lib/market/managed-notify';
import { notifyAnswer } from '@/lib/market/notify-http';
import { requestNotifyPass } from '@/lib/market/notify-keeper';
import { withAppLifecycle, withUserOperationLockWait } from '@/lib/market/update-admission';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ appId: string }> };

const Change = z.object({ enabled: z.boolean().optional(), audience: z.enum(['everyone', 'admins']).optional() }).strict()
  .refine((change) => change.enabled !== undefined || change.audience !== undefined);

export async function GET(_request: NextRequest, { params }: Params) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  return notifyAnswer('Reading an app\'s notifications', params, async (appId) => (await boxManagedNotify()).status(appId));
}

export async function PUT(request: NextRequest, { params }: Params) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const parsed = Change.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: 'Send { enabled: true | false } and/or { audience: "everyone" | "admins" }', code: 'notify-invalid' }, { status: 400 });
  }
  return notifyAnswer('Changing an app\'s notifications', params, async (appId) => {
    const notify = await boxManagedNotify();
    try {
      // As a change of inputs: it may restart the app's containers.
      return await withUserOperationLockWait(() => withAppLifecycle(appId,
        () => withAppNetworkOperationLock(appId, 'notify', () => notify.change(appId, parsed.data))));
    } finally {
      requestNotifyPass();
    }
  });
}
