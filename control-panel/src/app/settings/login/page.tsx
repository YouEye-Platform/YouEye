import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { LoginForm } from '@/components/auth/login-form';
import { PasswordSignInUnavailable } from '@/components/auth/password-sign-in-unavailable';
import { IdentityNotAnswering } from '@/components/auth/identity-not-answering';
import { identityAnswersWithin } from '@/lib/identity/ping';
import { getAuthModeForRequest, passwordSignInRefusal } from '@/lib/auth/mode';

interface SettingsLoginPageProps {
  searchParams: Promise<{ error?: string; redirect?: string }>;
}

/** How long the sign-in page waits for YouEye ID's answer (app/login/page.tsx). */
const IDENTITY_ANSWER_MS = 3_000;

function safeRelativeRedirect(value: string | undefined, fallback: string): string {
  if (!value || !value.startsWith('/') || value.startsWith('//')) return fallback;
  return value;
}

export default async function SettingsLoginPage({ searchParams }: SettingsLoginPageProps) {
  const headerStore = await headers();
  const params = await searchParams;

  if (!params.error && getAuthModeForRequest(headerStore) === 'sso') {
    const returnTo = safeRelativeRedirect(params.redirect, '/settings');
    // YouEye ID's sign-in would end on an error page while it does not answer: say so here instead (app/login).
    if (!await identityAnswersWithin(IDENTITY_ANSWER_MS)) {
      return <IdentityNotAnswering retryHref={`/settings/login?redirect=${encodeURIComponent(returnTo)}`} />;
    }
    redirect(`/settings/api/auth/sso?redirect=${encodeURIComponent(returnTo)}`);
  }

  // Before YouEye ID is set up, a loopback Host through Caddy or a named Host: the password form would be refused;
  // the notice says why.
  const refusal = passwordSignInRefusal(headerStore);
  if (refusal) return <PasswordSignInUnavailable reason={refusal} />;

  return <LoginForm initialError={params.error ?? null} settingsFlow />;
}
