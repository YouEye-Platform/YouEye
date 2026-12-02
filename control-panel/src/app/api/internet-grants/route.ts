/**
 * Internet Grants API
 *
 * GET /api/internet-grants?appId= — list grants (optionally filtered)
 *
 * A grant turned NAT on for an app's bridge. Grants are no longer made (nothing ever called the POST that
 * made them); one a box still holds is listed in the app's Connections section and revoked there
 * (`DELETE /api/internet-grants/:id`). An app's internet access is its manifest's `internet:` (NAT at install).
 */

import { NextResponse } from 'next/server';
import { listInternetGrants } from '@/lib/bridges/internet-store';
import { requireAdmin } from '@/lib/auth/rbac';

export async function GET(request: Request) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  const url = new URL(request.url);
  const appId = url.searchParams.get('appId') ?? undefined;
  const grants = await listInternetGrants(appId);
  return NextResponse.json(grants);
}
