import { NextRequest, NextResponse } from 'next/server';
import { getIdentitySession } from '@/lib/identity/http';
import { getSession, verifyCSRFToken } from '@/lib/auth/session';
import { getAppConsent, getUserByUsername, revokeAppConsent, type IdentityUser } from '@/lib/identity/store';
import { getIdentityProviderConfig } from '@/lib/identity/provider';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';

/** The answer `work` gives; 503 "YouEye ID is not answering" while it does not answer. */
async function answer(work: () => Promise<NextResponse>): Promise<NextResponse> {
  try {
    return await work();
  } catch (error) {
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    throw error;
  }
}

function clientIdForApp(appId: string): string {
  return appId.startsWith('youeye-app-') ? appId : `youeye-app-${appId}`;
}

async function permissionRow(appId: string, consent: Awaited<ReturnType<typeof getAppConsent>>) {
  if (!consent) return [];
  const provider = await getIdentityProviderConfig();
  return [{
    id: `identity-consent:${consent.client_id}`,
    appId,
    permission: 'identity:youeye-id:sign-in',
    descriptor: {
      permission: 'identity:youeye-id:sign-in',
      title: `Sign in with ${provider.name}`,
      description: `Lets this app use your ${provider.name} profile to sign you in.`,
      category: 'identity',
      risk: 'low',
    },
    granted: true,
    grantType: 'first-launch',
    grantedAt: consent.granted_at,
    scopes: consent.scopes,
  }];
}

async function getConsentUser(request: NextRequest): Promise<IdentityUser | null> {
  const identityUser = await getIdentitySession(request);
  if (identityUser) return identityUser;

  const session = await getSession();
  if (!session || session.authMethod === 'pam' || session.authMethod === 'cli') return null;
  return getUserByUsername(session.username);
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ appId: string }> },
) {
  return answer(async () => {
    const user = await getConsentUser(_request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { appId } = await params;
    const consent = await getAppConsent(user.id, clientIdForApp(appId));
    return NextResponse.json({ app_id: appId, permissions: await permissionRow(appId, consent) });
  });
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ appId: string }> },
) {
  return answer(async () => {
    const user = await getConsentUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    // A change: the CSRF token, as sign-out-everywhere asks for it.
    if (!await verifyCSRFToken(request.headers.get('X-CSRF-Token') || '')) {
      return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });
    }

    const { appId } = await params;
    await revokeAppConsent(user.id, clientIdForApp(appId));
    return NextResponse.json({ success: true });
  });
}
