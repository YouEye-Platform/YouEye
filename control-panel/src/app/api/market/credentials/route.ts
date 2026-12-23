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
 * An entry the owner may choose (`credentials[].choose`) answers its id, the user name chosen (from the app's sign-in
 * store, else the manifest's), what may be chosen and `canChange` (changed later: `PUT /api/apps/<id>/sign-in`);
 * `rewires: true` when a new password also sets the app's connections up again (its API key, or a password its own
 * connect files use), so the Change form can say so before Save.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/rbac';
import { readInstallMetadata } from '@/lib/market/metadata';
import { youeyeSignInOn } from '@/lib/market/public-access';
import { isAppSecretName, readAppSecret } from '@/lib/infrastructure/secrets';
import { passwordReachesConnections, signInPrompt } from '@/lib/market/app-format/sign-in';
import { readInstalledAppManifest } from '@/lib/market/frozen-manifest';
import { signInUsername } from '@/lib/market/app-sign-in';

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
  // The installed manifest only when an entry can be changed: which passwords reach the app's connections.
  const changeable = metadata.credentials.some((cred) => signInPrompt(cred)?.choose.change === 'restart');
  const manifest = changeable ? await readInstalledAppManifest(appId).catch(() => null) : null;
  const credentials = await Promise.all(
    metadata.credentials.map(async (cred) => {
      const username = await signInUsername(appId, cred).catch(() => cred.username);
      // What the owner may choose (never a value): the Change button and its dialog's rules.
      const prompt = signInPrompt(cred);
      const choice = prompt ? { id: prompt.id, choose: prompt.choose } : {};
      if (late.has(cred.passwordSecret)) {
        return { label: cred.label, username, password: '', notSetUp: true, ...choice, ...(prompt ? { canChange: false } : {}) };
      }
      const password = isAppSecretName(cred.passwordSecret)
        ? await readAppSecret(appId, cred.passwordSecret)
        : null;
      return {
        label: cred.label,
        username,
        password: password ?? '(not found)',
        ...choice,
        // A password that can be chosen must exist to be changed; a user name alone needs no password file.
        ...(prompt ? { canChange: prompt.choose.change === 'restart' && (!prompt.choose.password || password !== null) } : {}),
        ...(prompt?.choose.password && prompt.choose.change === 'restart' && manifest
          && passwordReachesConnections(manifest, cred.passwordSecret) ? { rewires: true } : {}),
      };
    })
  );

  return NextResponse.json({ credentials });
}
