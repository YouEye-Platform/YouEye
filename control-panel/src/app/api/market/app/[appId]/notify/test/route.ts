/** "Send a test": a message from the app, as it would send one itself, to the administrator who asks. */
import { NextRequest, NextResponse } from 'next/server';
import { getTranslations } from 'next-intl/server';
import { evaluateAppAdmission } from '@/lib/admission/store';
import { requireAdminCsrf } from '@/lib/auth/rbac';
import { boxManagedNotify, ManagedNotifyError } from '@/lib/market/managed-notify';
import { notifyAnswer } from '@/lib/market/notify-http';
import { requestNotifyPass } from '@/lib/market/notify-keeper';
import { sessionPerson } from '@/lib/vault/http';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, { params }: { params: Promise<{ appId: string }> }) {
  const auth = await requireAdminCsrf(request);
  if (auth.error) return auth.error;
  const person = await sessionPerson(auth.session);
  if (!person) return NextResponse.json({ error: 'Sign in with your YouEye account to get a test message', code: 'no-person' }, { status: 409 });
  return notifyAnswer('Sending a test message', params, async (appId) => {
    if (!(await evaluateAppAdmission(appId, person)).allowed) {
      throw new ManagedNotifyError(409, 'You may not open this app, so its messages do not reach you', 'not-admitted');
    }
    const t = await getTranslations('appNotifications');
    try {
      await (await boxManagedNotify()).test(appId, auth.session.username, (app) => ({ title: t('testTitle'), message: t('testMessage', { app }) }));
    } catch (error) {
      // The dashboard may not know this person yet: it is told now, and the next try works.
      requestNotifyPass();
      throw error;
    }
    return { sent: true };
  });
}
