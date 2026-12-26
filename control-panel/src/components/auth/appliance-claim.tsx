'use client';

import { useTranslations as useInterfaceTranslations } from "next-intl";
import { FormEvent, useEffect, useState } from 'react';
import { AlertCircle, Loader2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { askBox } from '@/lib/setup/ask-box';
import { IDENTITY_PASSWORD_MAX_LENGTH, IDENTITY_PASSWORD_MIN_LENGTH } from '@/lib/identity/password-policy';
import SetupSecureConnection from '@/components/setup/SetupSecureConnection';
import { FirstRunActions, FirstRunFrame, FirstRunHeader, FirstRunLoading, SETUP_JOURNEY } from '@/components/first-run/first-run';

type ClaimState = {
  claimed: boolean;
  operationActive: boolean;
  csrfToken: string;
};

export function ApplianceClaim() {
  const translateInterface = useInterfaceTranslations("interface");

  const [state, setState] = useState<ClaimState | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    askBox('/api/appliance/claim')
      .then(async response => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || translateInterface("m781199706a50"));
        setState(body);
        setError(null);
      })
      .catch(reason => setError(translateInterface("m781199706a50")))
      .finally(() => setLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once per try; the words are read when it fails
  }, [attempt]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!state) return;
    setError(null);
    setSubmitting(true);
    const form = new FormData(event.currentTarget);
    const answer = await askBox('/api/appliance/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrfToken },
      body: JSON.stringify({
        action: state.claimed ? 'resume' : 'claim',
        username: form.get('username'),
        password: form.get('password'),
        repeatPassword: form.get('repeatPassword'),
        firstName: form.get('firstName'),
        lastName: form.get('lastName'),
        email: form.get('email'),
      }),
    }, 60_000).then(async (response) => ({ response, body: await response.json() })).catch(() => null);
    if (!answer) {
      // The account may be there by now: then the next try signs in with it instead of asking for a new one.
      const now = await askBox('/api/appliance/claim')
        .then(async (response) => response.ok ? await response.json() as ClaimState : null).catch(() => null);
      if (now) setState(now);
      setError(translateInterface("macb428772ef9"));
      setSubmitting(false);
      return;
    }
    const { response, body } = answer;
    if (!response.ok) {
      setError(body.error || translateInterface("mebd15d646165"));
      setSubmitting(false);
      if (response.status === 409) window.location.reload();
      return;
    }
    window.location.assign(body.next || '/setup');
  }

  // Without the state there is nothing to fill in yet: only another try.
  if (!loading && !state) {
    return (
      <main className="onboarding-shell first-run-page">
        <FirstRunFrame journey={SETUP_JOURNEY} current="account">
          <FirstRunHeader title={translateInterface("m522b1511b2bd")} />
          <p role="alert" className="first-run-note" data-tone="danger">{error}</p>
          <FirstRunActions>
            <Button type="button" className="first-run-primary" onClick={() => { setLoading(true); setAttempt((value) => value + 1); }}>{translateInterface("m942087cc2d41")}</Button>
          </FirstRunActions>
        </FirstRunFrame>
      </main>
    );
  }

  if (loading) {
    return (
      <main className="onboarding-shell first-run-page">
        <FirstRunFrame journey={SETUP_JOURNEY} current="account">
          <FirstRunLoading label={translateInterface("m99dffbe6bc08")} />
        </FirstRunFrame>
      </main>
    );
  }

  return (
    <main className="onboarding-shell first-run-page">
      <FirstRunFrame journey={SETUP_JOURNEY} current="account">
        <form onSubmit={submit}>
          <FirstRunHeader
            title={state?.claimed ? translateInterface("m28e14d5f8603") : translateInterface("m299765892600")}
            lead={state?.claimed
              ? translateInterface("applianceHasAdmin")
              : translateInterface("mc595401544ae")}
          />

          <div className="first-run-body">
            {error && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            {!state?.claimed && (
              <div className="grid gap-5 sm:grid-cols-2 sm:gap-4">
                <div className="first-run-field">
                  <Label htmlFor="firstName">{translateInterface("m702ef921ed1d")}</Label>
                  <Input id="firstName" name="firstName" autoComplete="given-name" maxLength={100} required />
                </div>
                <div className="first-run-field">
                  <Label htmlFor="lastName">{translateInterface("m7b4888049459")}{" "}<span className="font-normal text-muted-foreground">{translateInterface("m0059798b7f70")}</span></Label>
                  <Input id="lastName" name="lastName" autoComplete="family-name" maxLength={100} />
                </div>
              </div>
            )}
            <div className="first-run-field">
              <Label htmlFor="username">{translateInterface("me3b89e9d33f8")}</Label>
              <Input
                id="username"
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                pattern="[a-z][a-z0-9._-]{2,31}"
                required
              />
            </div>
            {!state?.claimed && (
              <div className="first-run-field">
                <Label htmlFor="email">{translateInterface("m969ccbd3cf63")}</Label>
                <Input id="email" name="email" type="email" autoComplete="email" maxLength={254} required />
              </div>
            )}
            <div className="first-run-field">
              <Label htmlFor="password">{translateInterface("me7cf3ef4f17c")}</Label>
              <Input
                id="password"
                name="password"
                type="password"
                autoComplete={state?.claimed ? 'current-password' : 'new-password'}
                minLength={IDENTITY_PASSWORD_MIN_LENGTH}
                maxLength={IDENTITY_PASSWORD_MAX_LENGTH}
                required
              />
            </div>
            {!state?.claimed && (
              <div className="first-run-field">
                <Label htmlFor="repeatPassword">{translateInterface("mb74070f90e8c")}</Label>
                <Input
                  id="repeatPassword"
                  name="repeatPassword"
                  type="password"
                  autoComplete="new-password"
                  minLength={IDENTITY_PASSWORD_MIN_LENGTH}
                  maxLength={IDENTITY_PASSWORD_MAX_LENGTH}
                  required
                />
              </div>
            )}
            {state?.operationActive && (
              <p role="status" className="first-run-note">{translateInterface("m1b3650fe2b8f")}</p>
            )}
          </div>

          <FirstRunActions>
            <Button type="submit" className="first-run-primary" disabled={submitting || !state}>
              {submitting && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
              {state?.claimed ? translateInterface("mc5702c19da53") : translateInterface("m75d8201c860a")}
            </Button>
          </FirstRunActions>
        </form>
      </FirstRunFrame>
      <SetupSecureConnection />
    </main>
  );
}
