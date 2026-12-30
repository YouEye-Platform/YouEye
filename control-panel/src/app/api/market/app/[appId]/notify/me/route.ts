/**
 * The signed-in person's own address for an app (docs/app-notifications.md): what is sent to it reaches only them,
 * whatever name the message has. GET shows it, POST makes a new one (the old one stops working), DELETE takes it away.
 * For everyone the app admits, about themselves only.
 */
import { NextRequest, NextResponse } from 'next/server';
import { evaluateAppAdmission } from '@/lib/admission/store';
import { requireAuth } from '@/lib/auth/rbac';
import { boxManagedNotify, ManagedNotifyError } from '@/lib/market/managed-notify';
import { notifyAnswer } from '@/lib/market/notify-http';
import { checkCsrf, sessionPerson } from '@/lib/vault/http';

export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ appId: string }> };

async function answer(request: NextRequest, { params }: Params, what: string, change: boolean, work: (appId: string, person: string) => Promise<unknown>) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  if (change && !await checkCsrf(request)) return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
  const person = await sessionPerson(auth.session);
  if (!person) return NextResponse.json({ error: 'Sign in with your YouEye account', code: 'no-person' }, { status: 403 });
  return notifyAnswer(what, params, async (appId) => {
    // The same answer for an app that is not here and one this person may not open.
    if (!(await evaluateAppAdmission(appId, person)).allowed) throw new ManagedNotifyError(404, 'Installed app not found');
    return work(appId, person);
  });
}

export async function GET(request: NextRequest, context: Params) {
  return answer(request, context, 'Reading a person\'s address for an app', false, async (appId, person) => (await boxManagedNotify()).personAddress(appId, person));
}

export async function POST(request: NextRequest, context: Params) {
  return answer(request, context, 'Making a person\'s address for an app', true, async (appId, person) => {
    const notify = await boxManagedNotify();
    await notify.makePersonAddress(appId, person);
    return notify.personAddress(appId, person);
  });
}

export async function DELETE(request: NextRequest, context: Params) {
  return answer(request, context, 'Removing a person\'s address for an app', true, async (appId, person) => {
    const notify = await boxManagedNotify();
    await notify.removePersonAddress(appId, person);
    return notify.personAddress(appId, person);
  });
}
