import { NextRequest, NextResponse } from 'next/server';
import { getSession, verifyCSRFToken } from '@/lib/auth/session';
import { ensureClient, ensureUser } from '@/lib/identity/store';
import { validateIdentityPassword } from '@/lib/identity/password-policy';
import { personRefusal } from '@/lib/identity/refusals';
import { identityUnavailableResponse } from '@/lib/identity/unavailable';
import { sessionUnvouchedResponse } from '@/lib/auth/rbac';

export async function POST(request: NextRequest) {
  const session = await getSession();
  const unvouched = session ? null : await sessionUnvouchedResponse();
  if (unvouched) return unvouched;
  if (!session?.isAdmin) {
    return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  }
	const csrf = request.headers.get('X-CSRF-Token');
	if (!csrf || !(await verifyCSRFToken(csrf))) return NextResponse.json({ error: 'Invalid CSRF token' }, { status: 403 });

  const body = await request.json();
  const required = ['username', 'password', 'clientId', 'clientSecret', 'redirectUri'];
  for (const key of required) {
    if (!body[key] || typeof body[key] !== 'string') {
      return NextResponse.json({ error: `Missing required field: ${key}` }, { status: 400 });
    }
  }
	const passwordError = validateIdentityPassword(body.password);
	if (passwordError) return NextResponse.json({ error: passwordError }, { status: 400 });

  let user: Awaited<ReturnType<typeof ensureUser>>;
  try {
    user = await ensureUser({
      username: body.username,
      password: body.password,
      name: body.name || body.username,
      email: body.email || '',
      groups: Array.isArray(body.groups) ? body.groups : ['youeye-users'],
      isAdmin: body.isAdmin === true,
    });
  } catch (error) {
    // A removed person, or a removed person's held name: 409 with the reason, not a 500.
    const unavailable = identityUnavailableResponse(error);
    if (unavailable) return unavailable;
    const refusal = personRefusal(error);
    if (refusal) return NextResponse.json(refusal.body, { status: refusal.status });
    throw error;
  }
  // A person added: apps that serve AI models and let them in give them their models.
  void import('@/lib/pointer/app-providers').then(({ requestAppProviderReconcile }) => requestAppProviderReconcile()).catch(() => undefined);

  const client = await ensureClient({
    clientId: body.clientId,
    clientSecret: body.clientSecret,
    name: body.clientName || body.clientId,
    redirectUris: [body.redirectUri],
    scopes: ['openid', 'profile', 'email', 'groups'],
  });

  return NextResponse.json({
    ok: true,
    user: {
      id: user.id,
      username: user.username,
      groups: user.groups,
      isAdmin: user.is_admin,
    },
    client: {
      clientId: client.client_id,
      redirectUris: client.redirect_uris,
      scopes: client.scopes,
    },
  });
}
