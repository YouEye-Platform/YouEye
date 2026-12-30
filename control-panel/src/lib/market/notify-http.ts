/** What the routes of an app's notifications share (docs/app-notifications.md): the app's name and every refusal as JSON. */
import { NextResponse } from 'next/server';
import { lifecycleRefusalResponse } from '@/lib/http/lifecycle-busy';
import { logOperationFailure } from './install-tracker';
import { ManagedNotifyError } from './managed-notify';

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export async function notifyAnswer(what: string, params: Promise<{ appId: string }>, work: (appId: string) => Promise<unknown>): Promise<NextResponse> {
  const { appId } = await params;
  if (!APP_ID.test(appId)) return NextResponse.json({ error: 'Invalid app name' }, { status: 400 });
  try {
    return NextResponse.json(await work(appId), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof ManagedNotifyError) {
      return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
    }
    const refused = lifecycleRefusalResponse(error);
    if (refused) return refused;
    // The message may name a step or a container, never a value: a setup step's failure is redacted where it is made.
    logOperationFailure(`${what} (${appId})`, error);
    return NextResponse.json({ error: error instanceof Error ? error.message : what, code: 'notify-failed' }, { status: 500 });
  }
}
