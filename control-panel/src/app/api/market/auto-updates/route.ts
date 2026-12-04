/**
 * Automatic app updates, as the owner sees them: GET (administrators) gives the box's switch, the window, tonight's
 * window and, per installed app with an update, where it stands (`due` tonight, `waiting` for a later night, `held`,
 * `skipped`, `failed`, `off`, `box-off`, `pending`) with the reason of a held, skipped or failed one.
 */

import { requireAdmin } from '@/lib/auth/rbac';
import { logOperationFailure } from '@/lib/market/install-tracker';

export const dynamic = 'force-dynamic';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  try {
    const { appAutoUpdateViews } = await import('@/lib/market/auto-update/server');
    return Response.json(await appAutoUpdateViews(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const requestId = logOperationFailure('Reading the automatic app updates', error);
    return Response.json({ error: 'Reading the automatic app updates failed; the cause is in the Control Panel journal.', request_id: requestId },
      { status: 500 });
  }
}
