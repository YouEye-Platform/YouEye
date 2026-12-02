/**
 * GET /api/bridges/providers?appId= — the app's wants by type and the installed apps that provide each, with those it
 * is connected to: the Connections section offers "Use <other>" from it.
 */

import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { providerChoices } from '@/lib/bridges/providers';
import { logOperationFailure } from '@/lib/market/install-tracker';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  const appId = new URL(request.url).searchParams.get('appId');
  if (!appId) return NextResponse.json({ error: 'appId is required' }, { status: 400 });
  try {
    return NextResponse.json({ choices: await providerChoices(appId) });
  } catch (error) {
    logOperationFailure(`Listing the providers ${appId} can use`, error);
    return NextResponse.json({ error: 'The providers could not be listed; the cause is in the Control Panel journal.' }, { status: 500 });
  }
}
