'use client';

/**
 * Away from home (Settings → Apps → an away-from-home app such as Tailscale, NetBird or Pangolin; administrators).
 *
 * One next step at a time, from the app's own state: sign in to the network, approve the box there (or, for a service
 * set up in its own dashboard, the values to enter), then connected with the account. Below: "Your whole home
 * network" and "Use as exit node" (each rendered and the app restarted), Check again, and the app's own words under
 * Details. Nothing here opens the box to the internet.
 */

import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { Check, ChevronRight, Copy, ExternalLink, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { AppSection, groupClass } from '@/components/settings-shell/app-section';
import { UNREAD, useLostAnswer, useReads, useWhileWaiting } from '@/components/settings-shell/section-reads';
import { authenticatedFetch } from '@/lib/api-client';
import type { RemoteAccessView } from '@/lib/market/remote-access';

type View = RemoteAccessView & { restarted?: boolean };

/** Which step is current: 0 sign in, 1 approve, 2 connected (all done); null when the state shows no step. */
export function currentStep(state: RemoteAccessView['status']['state']): 0 | 1 | 2 | null {
  if (state === 'sign-in') return 0;
  if (state === 'waiting') return 1;
  if (state === 'connected') return 2;
  return null;
}

/** What the box offers now: its own address, or the whole home network while the switch is on. */
export function offeredRoute(view: Pick<RemoteAccessView, 'homeNetwork' | 'homeCidr' | 'boxAddress'>): string | null {
  if (view.homeNetwork) return view.homeCidr;
  return view.boxAddress ? `${view.boxAddress}/32` : null;
}

function CopyValue({ value, label }: { value: string; label: string }) {
  const t = useTranslations('awayFromHome');
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 rounded-[.625rem] border bg-background px-3 py-2">
      <span className="min-w-0">
        <span className="block text-[13px] text-muted-foreground">{label}</span>
        <span className="block font-mono text-sm text-foreground [overflow-wrap:anywhere]">{value}</span>
      </span>
      <Button type="button" variant="ghost" size="sm" className="shrink-0"
        aria-label={t('copyLabel', { what: label })}
        onClick={() => navigator.clipboard.writeText(value).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500); }).catch(() => undefined)}>
        {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
        <span aria-live="polite">{copied ? t('copied') : t('copy')}</span>
      </Button>
    </div>
  );
}

function ExternalButton({ href, children, primary = false }: { href: string; children: React.ReactNode; primary?: boolean }) {
  return (
    <Button asChild size="sm" variant={primary ? 'default' : 'outline'}>
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}<ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
      </a>
    </Button>
  );
}

/** The section; renders nothing for an app that is not an away-from-home app. */
export function AppRemoteAccess({ appId, appName, again = 0 }: { appId: string; appName: string; again?: number }) {
  const t = useTranslations('awayFromHome');
  const [view, setView] = useState<View | null>(null);
  const [absent, setAbsent] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState<'homeNetwork' | 'exitNode' | null>(null);
  // A switch just turned on: the service may need to approve (or be told about) what the box offers now.
  const [turnedOn, setTurnedOn] = useState(false);

  // State is set only once the answer is in (the first read runs from an effect); Check again marks itself first.
  const reads = useReads();
  const [lost, { error, unsure }] = useLostAnswer<View>();
  const read = useCallback(() => {
    const mine = reads.begin();
    authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/remote-access`)
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (response.status === 400 && payload.code === 'not-remote-access') { setAbsent(true); return; }
        if (!response.ok) throw new Error('unavailable');
        if (!mine.counts()) return;
        setView(payload as View);
        lost.seen(payload as View);
      })
      .catch(() => { if (mine.failed()) setLoadFailed(true); })
      .finally(() => setChecking(false));
  }, [appId, reads, lost]);
  // (`again`: the app was started, stopped or restarted, or the tab was opened.)
  useEffect(read, [read, again]);
  // (Just after a start its own word on it can be an error, or none.)
  useWhileWaiting(view !== null && ['starting', 'unknown', 'error'].includes(view.status.state), read, { every: 5000, times: 36, again });
  useWhileWaiting(((loadFailed && !view) || unsure) && pending === null, read, { ...UNREAD, again });
  const load = () => { setChecking(true); read(); };

  const refusal = (payload: { code?: string; error?: string }) => {
    switch (payload.code) {
      case 'home-network-unknown': return t('errors.homeNetworkUnknown');
      case 'render-failed': return t('errors.renderFailed');
      case 'busy': return t('errors.busy', { app: appName });
      case 'installing': return t('errors.installing', { app: appName });
      default: return payload.error || t('errors.failed');
    }
  };

  const change = async (key: 'homeNetwork' | 'exitNode', value: boolean) => {
    setPending(key);
    setTurnedOn(false);
    lost.begin(key);
    let response: Response | null = null;
    try {
      response = await authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/remote-access`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [key]: value }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(refusal(payload));
      reads.changed();
      setView(payload as View);
      setTurnedOn(value && (payload as View).restarted === true);
    } catch (failure) {
      // (Turned on through the app itself, it restarts under the answer.)
      lost.failed({ key, error: failure instanceof Error ? failure.message : String(failure), answer: response, made: (now) => now[key] === value });
      read();
    } finally {
      setPending(null);
    }
  };

  if (absent) return null;
  if (!view) {
    if (!loadFailed) return null;
    return (
      <AppSection id="away-from-home" title={t('title')}>
        <p className="text-[13px] text-muted-foreground">{t('loadFailed')}</p>
        <Button type="button" variant="outline" size="sm" onClick={load}>{t('checkAgain')}</Button>
      </AppSection>
    );
  }

  const { status, network, box } = view;
  const step = currentStep(status.state);
  const route = offeredRoute(view);
  const names = view.domain ? `*.${view.domain}` : null;
  const steps = [
    t('steps.signIn', { network }),
    view.routes === 'dashboard' ? t('steps.add', { network, box }) : t('steps.approve', { network, box }),
    t('steps.connected'),
  ];
  const stepState = (index: number) => step === null ? null : index < step || step === 2 ? 'done' : index === step ? 'now' : null;

  return (
    <AppSection id="away-from-home" title={t('title')}
      description={t('intro', { app: appName, network, box })}
      action={(
        <Button type="button" variant="outline" size="sm" disabled={checking} onClick={load}>
          {checking && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}{t('checkAgain')}
        </Button>
      )}>
      {step === null && (
        <p role="status" className="text-sm text-foreground">
          {status.state === 'stopped' ? t('state.stopped', { app: appName })
            : status.state === 'error' ? t('state.error', { network })
            : status.state === 'starting' ? t('state.starting', { app: appName })
            : t('state.unknown', { app: appName })}
          {status.state === 'error' && status.message ? ` ${status.message}` : ''}
        </p>
      )}
      {status.state === 'error' && status.url && (
        <ExternalButton href={status.url} primary>{t('signInButton', { network })}</ExternalButton>
      )}

      <ol className={groupClass} aria-label={t('stepsLabel')}>
        {steps.map((label, index) => {
          const state = stepState(index);
          return (
            <li key={label} className="min-w-0 px-4 py-3.5" aria-current={state === 'now' ? 'step' : undefined}>
              <div className="flex min-w-0 items-baseline justify-between gap-4">
                <p className={`text-sm ${state === 'now' ? 'font-semibold text-foreground' : state === 'done' ? 'text-foreground' : 'text-muted-foreground'}`}>
                  <span className="tabular-nums">{index + 1}.</span> {label}
                </p>
                {state === 'done' && (
                  <span className="flex shrink-0 items-center gap-1 text-[13px] text-muted-foreground">
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />{index === 2 ? t('connected') : t('done')}
                  </span>
                )}
              </div>

              {state === 'now' && index === 0 && (
                <div className="mt-2 space-y-3">
                  <p className="text-[13px] leading-relaxed text-muted-foreground">{t('signInHint', { network, box })}</p>
                  {status.url
                    ? <ExternalButton href={status.url} primary>{t('signInButton', { network })}</ExternalButton>
                    : <p className="text-[13px] text-foreground">{t('signInNoLink', { app: appName })}</p>}
                </div>
              )}

              {state === 'now' && index === 1 && view.routes === 'advertised' && (
                <div className="mt-2 space-y-3">
                  <p className="text-[13px] leading-relaxed text-muted-foreground">{t('approveHint', { network, box })}</p>
                  {route && <CopyValue value={route} label={view.homeNetwork ? t('values.homeNetwork') : t('values.boxAddress')} />}
                  {view.console && <ExternalButton href={view.console} primary>{t('consoleButton', { network })}</ExternalButton>}
                </div>
              )}

              {/* Connected only says the tunnel is up; some services' clients (Pangolin's Newt) can't see whether the
                  resource exists, so the values stay here as a check once connected. */}
              {index === 1 && view.routes === 'dashboard' && (state === 'now' || step === 2) && (
                <div className="mt-2 space-y-3">
                  <p className="text-[13px] leading-relaxed text-muted-foreground">
                    {state === 'now' ? t('addHint', { network, box }) : t('checkHint', { network, box, app: appName })}
                  </p>
                  {route && <CopyValue value={view.homeNetwork ? route : view.boxAddress ?? route} label={view.homeNetwork ? t('values.homeNetwork') : t('values.boxAddress')} />}
                  {names && <CopyValue value={names} label={t('values.names')} />}
                  {view.console && <ExternalButton href={view.console} primary={state === 'now'}>{t('dashboardButton', { network })}</ExternalButton>}
                </div>
              )}

              {state === 'done' && index === 2 && (
                <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
                  {status.account ? t('connectedAs', { account: status.account, network }) : t('connectedHint', { network, box })}
                </p>
              )}
              {state === 'now' && status.message && index !== 2 && (
                <p className="mt-2 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{t('appSays', { app: appName, message: status.message })}</p>
              )}
            </li>
          );
        })}
      </ol>

      <ul className={groupClass}>
        <li className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">{t('homeNetwork')}</p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
              {view.homeNetwork ? t('homeNetworkOn', { box, app: appName }) : t('homeNetworkOff', { box, app: appName })}
            </p>
          </div>
          <Switch className="shrink-0" checked={view.homeNetwork} disabled={pending !== null || (!view.homeNetwork && !view.homeCidr)}
            aria-label={t('homeNetwork')} onCheckedChange={(on) => void change('homeNetwork', on)} />
        </li>
        {view.exitNodeOffered && (
          <li className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{t('exitNode')}</p>
              <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{t('exitNodeHint', { box, network })}</p>
            </div>
            <Switch className="shrink-0" checked={view.exitNode} disabled={pending !== null}
              aria-label={t('exitNode')} onCheckedChange={(on) => void change('exitNode', on)} />
          </li>
        )}
      </ul>
      {pending && (
        <p role="status" className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />{t('saving', { app: appName })}
        </p>
      )}
      {!pending && !view.homeNetwork && !view.homeCidr && (
        <p className="text-[13px] text-muted-foreground">{t('homeNetworkUnknown')}</p>
      )}
      {!pending && turnedOn && (
        <p role="status" className="text-[13px] text-foreground">
          {view.routes === 'dashboard' ? t('changedDashboard', { network }) : t('changedApprove', { network })}
        </p>
      )}
      {error && <p role="alert" className="text-[13px] text-destructive">{error}</p>}

      <details className="group">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm text-[13px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <ChevronRight className="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden="true" />{t('details')}
        </summary>
        <dl className="mt-2 grid gap-x-4 gap-y-1.5 text-[13px] sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted-foreground">{t('values.boxAddress')}</dt>
          <dd className="font-mono text-foreground">{view.boxAddress ?? t('values.notKnown')}</dd>
          <dt className="text-muted-foreground">{t('values.homeNetwork')}</dt>
          <dd className="font-mono text-foreground">{view.homeCidr ?? t('values.notKnown')}</dd>
          <dt className="text-muted-foreground">{t('values.offered')}</dt>
          <dd className="font-mono text-foreground">{route ?? t('values.notKnown')}</dd>
          {names && <><dt className="text-muted-foreground">{t('values.names')}</dt><dd className="font-mono text-foreground">{names}</dd></>}
          <dt className="text-muted-foreground">{t('values.checked')}</dt>
          <dd className="text-foreground">{new Date(status.checkedAt).toLocaleString()}</dd>
          {status.message && <><dt className="text-muted-foreground">{t('values.appSays', { app: appName })}</dt>
            <dd className="text-foreground [overflow-wrap:anywhere]">{status.message}</dd></>}
        </dl>
        {view.getApp && (
          <p className="mt-3 text-[13px] text-muted-foreground">
            {t('getAppHint', { network })}{' '}
            <a href={view.getApp} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline-offset-4 hover:underline">{t('getApp', { network })}</a>
          </p>
        )}
      </details>
    </AppSection>
  );
}
