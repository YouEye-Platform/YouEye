/**
 * App Credentials API
 *
 * GET /api/market/credentials?app={appId}
 *
 * Returns admin-visible default credentials for an installed app.
 * Administrators only: these are the apps' generated admin passwords.
 * Reads credential definitions from install.json and secret values from disk. A credential whose password an update
 * generated late (install.json `lateSecrets`) answers `notSetUp: true` and no password: the account was never made.
 * An app that signs in with YouEye only (its own login off) answers none.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { readInstallMetadata } from '@/lib/market/metadata';
import { youeyeSignInOn } from '@/lib/market/public-access';
import { isAppSecretName, readAppSecret } from '@/lib/infrastructure/secrets';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;

  const appId = request.nextUrl.searchParams.get('app');
  if (!appId) {
    return NextResponse.json({ error: 'Missing app parameter' }, { status: 400 });
  }

  const metadata = await readInstallMetadata(appId);
  if (!metadata) {
    return NextResponse.json({ error: 'App not installed' }, { status: 404 });
  }

  // An app that signs in with YouEye only has its own login off: no account of its own to show.
  if (!metadata.credentials || metadata.credentials.length === 0 || youeyeSignInOn(metadata)) {
    return NextResponse.json({ credentials: [] });
  }

  // A credential on a secret an update generated late (`lateSecrets`) was never set up: the install setup that
  // makes the account never ran with it on this box. Its password is not sent; the card says so.
  const late = new Set(metadata.lateSecrets ?? []);
  const credentials = await Promise.all(
    metadata.credentials.map(async (cred) => {
      if (late.has(cred.passwordSecret)) {
        return { label: cred.label, username: cred.username, password: '', notSetUp: true };
      }
      const password = isAppSecretName(cred.passwordSecret)
        ? await readAppSecret(appId, cred.passwordSecret)
        : null;
      return {
        label: cred.label,
        username: cred.username,
        password: password ?? '(not found)',
      };
    })
  );

  return NextResponse.json({ credentials });
}
