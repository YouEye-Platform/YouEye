'use client';

/**
 * An app's Notifications section (Settings → Apps → the app → Connections; docs/app-notifications.md).
 *
 * - Administrators: whether the app's messages come into the notifications of the people here, who gets one that names
 *   no person, a test message, and the app's addresses. An app that is set up by itself shows the addresses on request;
 *   one that is not needs them, so they are open.
 * - Everyone the app admits: whether it was set up for them, or an address of their own to enter in the app. Not to get
 *   an app's messages is a choice of the Notifications page, which the section links to.
 *
 * An address holds the app's token: it is masked until asked for and works only from the app itself.
 */

import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useId, useState } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { CopyButton } from '@/components/keys-access/agent-access-shared';
import { AppSection, groupClass, rowClass, selectClass } from '@/components/settings-shell/app-section';
import { UNREAD, notYet, useLostAnswer, useReads, useWhileWaiting } from '@/components/settings-shell/section-reads';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Switch } from '@/components/ui/switch';
import { authenticatedFetch } from '@/lib/api-client';
import type { AppNotifyStatus, PersonNotifyStatus } from '@/lib/market/managed-notify';

type Addresses = NonNullable<AppNotifyStatus['addresses']>;
type Change = { enabled?: boolean; audience?: AppNotifyStatus['audience'] };

const hint = 'text-[13px] leading-relaxed text-muted-foreground';
const problemText = 'text-[13px] text-destructive [overflow-wrap:anywhere]';

const FAILURES: Record<string, string> = {
  operation_in_progress: 'busy', 'dashboard-unavailable': 'tryAgain', 'network-unavailable': 'tryAgain', 'no-person': 'noPerson', 'not-admitted': 'notAdmitted',
  'notify-off': 'turnedOff',
};

/** What a refusal says in the reader's language; one without words of its own keeps the server's cause. */
function useFailureText() {
  const t = useTranslations('appNotifications');
  return useCallback(async (response: Response | null) => {
    const body = await response?.json().catch(() => null) as { code?: string; error?: string } | null | undefined;
    const known = body?.code ? FAILURES[body.code] : undefined;
    if (known) return t(known);
    return body?.error ? `${t('failed')} ${body.error}` : t('failed');
  }, [t]);
}

/** One address to copy. `secret`: it holds a token, so it stays masked until shown. */
function AddressRow({ label, note, value, secret = false }: { label: string; note?: string; value: string; secret?: boolean }) {
  const t = useTranslations('appNotifications');
  const [shown, setShown] = useState(!secret);
  return (
    <div className="min-w-0 space-y-1">
      <p className="text-[13px] font-medium text-foreground">{label}</p>
      {note && <p className={hint}>{note}</p>}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 basis-48 rounded-md border bg-muted/40 px-3 py-2 font-mono text-[13px] [overflow-wrap:anywhere]">
          {shown ? value : <span aria-label={t('hidden')}>••••••••••••</span>}
        </code>
        {secret && (
          <Button type="button" variant="ghost" size="sm" aria-label={t(shown ? 'hideLabel' : 'showLabel', { what: label })} onClick={() => setShown(!shown)}>
            {t(shown ? 'hide' : 'show')}
          </Button>
        )}
        <CopyButton value={value} label={label} />
      </div>
    </div>
  );
}

function AddressList({ addresses, person = false }: { addresses: Addresses; person?: boolean }) {
  const t = useTranslations('appNotifications');
  return (
    <div className="space-y-4">
      <AddressRow label={t('ntfy')} note={person ? t('ntfyNotePerson') : t('ntfyNote')} value={addresses.ntfy_url} />
      <AddressRow label={t('gotify')} note={t('gotifyNote')} value={addresses.gotify_url} />
      <AddressRow label={t('token')} value={addresses.token} secret />
      <AddressRow label={t('webhook')} note={person ? undefined : t('webhookNote', { example: '?to=' })} value={addresses.webhook_url} secret />
      <AddressRow label={t('apprise')} value={addresses.apprise_url} secret />
      <AddressRow label={t('appriseApi')} value={addresses.apprise_api_url} secret />
    </div>
  );
}

function AdminPart({ appId, appName, again, onEnabled }: { appId: string; appName: string; again: number; onEnabled: (on: boolean) => void }) {
  const t = useTranslations('appNotifications');
  const failureText = useFailureText();
  const id = useId();
  const [status, setStatus] = useState<AppNotifyStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState<Change | null>(null);
  const [test, setTest] = useState<{ state: 'sending' | 'sent' | 'failed'; text?: string } | null>(null);
  const reads = useReads();
  const [lost, { error, unsure }] = useLostAnswer<AppNotifyStatus>();
  const address = `/api/market/app/${encodeURIComponent(appId)}/notify`;

  const show = useCallback((value: AppNotifyStatus) => {
    setStatus(value);
    onEnabled(value.enabled);
  }, [onEnabled]);
  const load = useCallback(() => {
    const read = reads.begin();
    authenticatedFetch(address, { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('unavailable');
        const value = await response.json() as AppNotifyStatus;
        if (!read.counts()) return;
        setLoadFailed(false);
        show(value);
        lost.seen(value);
      })
      .catch(() => { if (read.failed()) setLoadFailed(true); });
  }, [address, reads, lost, show]);
  useEffect(load, [load, again]);
  useWhileWaiting(pending === null && ((loadFailed && !status) || unsure || !!status?.pending), load, { ...UNREAD, again });

  const change = async (body: Change) => {
    setPending(body);
    setTest(null);
    lost.begin();
    let response: Response | null = null;
    try {
      response = await authenticatedFetch(address, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error('refused');
      const value = await response.json() as AppNotifyStatus;
      reads.changed();
      show(value);
    } catch {
      lost.failed({ error: await failureText(response?.ok ? null : response), answer: response,
        made: (now) => (body.enabled === undefined || now.enabled === body.enabled) && (body.audience === undefined || now.audience === body.audience) });
      load();
    } finally {
      setPending(null);
    }
  };
  const sendTest = async () => {
    setTest({ state: 'sending' });
    const response = await authenticatedFetch(`${address}/test`, { method: 'POST' }).catch(() => null);
    setTest(response?.ok ? { state: 'sent' } : { state: 'failed', text: await failureText(response) });
  };

  if (!status) return loadFailed ? <p className={hint}>{t('loadFailed')}</p> : null;
  const turning = pending?.enabled;
  const audience = pending?.audience ?? status.audience;
  return (
    <div className="space-y-3">
      <div className={groupClass}>
        <div className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5">
          <div className="min-w-0">
            <p id={`${id}-on`} className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{t('switch', { app: appName })}</p>
            <p className={hint}>{t(status.automatic ? 'automaticHint' : 'manualHint', { app: appName })}</p>
          </div>
          <Switch className="shrink-0" aria-labelledby={`${id}-on`} checked={turning ?? status.enabled} disabled={pending !== null}
            onCheckedChange={(enabled) => void change({ enabled })} />
        </div>
        {turning !== undefined && (
          <p role="status" className={`flex items-center gap-1.5 px-4 py-3 ${hint}`}>
            <Loader2 className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />{t(turning ? 'turningOn' : 'turningOff', { app: appName })}
          </p>
        )}
        {status.pending && turning === undefined && (
          <div role="status" className="space-y-1 px-4 py-3">
            <p className={hint}>{t(status.pending === 'setup' ? 'pendingSetup' : 'pendingRemove', { app: appName })}</p>
            {status.problem && <p className={`${hint} [overflow-wrap:anywhere]`}>{t('lastProblem', { problem: status.problem })}</p>}
          </div>
        )}
        {status.enabled && turning === undefined && (
          <>
            <div className={rowClass}>
              <div className="min-w-0">
                <label htmlFor={`${id}-audience`} className="text-sm font-medium text-foreground">{t('audience')}</label>
                <p className={hint}>{t('audienceHint', { app: appName })}</p>
              </div>
              <select id={`${id}-audience`} className={`${selectClass} sm:w-64 sm:shrink-0`} value={audience} disabled={pending !== null}
                onChange={(event) => void change({ audience: event.target.value as AppNotifyStatus['audience'] })}>
                <option value="everyone">{t('everyone', { app: appName })}</option>
                <option value="admins">{t('admins')}</option>
              </select>
            </div>
            <div className={rowClass}>
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{t('test')}</p>
                <p className={hint}>{t('testHint')}</p>
                <p role="status" className={test?.state === 'failed' ? problemText : hint}>
                  {test?.state === 'sent' ? t('testSent') : test?.state === 'failed' ? test.text : ''}
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" className="shrink-0 self-start sm:self-auto" disabled={test?.state === 'sending'} onClick={() => void sendTest()}>
                {test?.state === 'sending' && <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}{t('testSend')}
              </Button>
            </div>
            {status.addresses && (
              <details className="group" open={!status.automatic}>
                <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 text-sm font-medium focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                  <span className="min-w-0 flex-1">{t('addresses', { app: appName })}</span>
                  <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180 motion-reduce:transition-none" aria-hidden />
                </summary>
                <div className="space-y-4 px-4 pb-4">
                  <p className={hint}>{t(status.automatic ? 'addressesHint' : 'addressesHintManual', { app: appName })}</p>
                  <AddressList addresses={status.addresses} />
                </div>
              </details>
            )}
          </>
        )}
      </div>
      {error && <p role="alert" className={problemText}>{error}</p>}
    </div>
  );
}

function PersonPart({ appId, appName, again, alone }: { appId: string; appName: string; again: number; alone: boolean }) {
  const t = useTranslations('appNotifications');
  const failureText = useFailureText();
  const [status, setStatus] = useState<PersonNotifyStatus | null>(null);
  const [unread, setUnread] = useState(false);
  const [busy, setBusy] = useState<'make' | 'remove' | null>(null);
  const [confirm, setConfirm] = useState<'make' | 'remove' | null>(null);
  const reads = useReads();
  const [error, setError] = useState('');
  const address = `/api/market/app/${encodeURIComponent(appId)}/notify/me`;

  const load = useCallback(() => {
    const read = reads.begin();
    authenticatedFetch(address, { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) {
          // Someone without an account of their own here, or one this app does not admit, has nothing to see.
          if (read.failed()) setUnread(notYet(response));
          return;
        }
        const value = await response.json() as PersonNotifyStatus;
        if (!read.counts()) return;
        setUnread(false);
        setStatus(value);
      })
      .catch(() => { if (read.failed()) setUnread(true); });
  }, [address, reads]);
  useEffect(load, [load, again]);
  useWhileWaiting(busy === null && ((unread && !status) || status?.setup === 'waiting'), load, { ...UNREAD, again });

  const act = async (what: 'make' | 'remove') => {
    setConfirm(null);
    setBusy(what);
    setError('');
    const response = await authenticatedFetch(address, { method: what === 'make' ? 'POST' : 'DELETE' }).catch(() => null);
    const value = response?.ok ? await response.json().catch(() => null) as PersonNotifyStatus | null : null;
    if (value) {
      reads.changed();
      setStatus(value);
    } else {
      // An answer that was lost may still have changed it: what the section reads now is what there is.
      setError(await failureText(response?.ok ? null : response));
      load();
    }
    setBusy(null);
  };

  if (!status?.enabled) return null;
  const content = (
    <div className="space-y-3">
      <div className={groupClass}>
        {status.setup ? (
          <p role="status" className="px-4 py-3.5 text-sm text-foreground">{t(status.setup === 'done' ? 'personDone' : 'personWaiting', { app: appName })}</p>
        ) : (
          <div className="space-y-4 px-4 py-3.5">
            <div>
              <p className="text-sm font-medium text-foreground">{t('personAddress')}</p>
              <p className={hint}>{t('personHint', { app: appName })}</p>
            </div>
            {status.addresses && <AddressList addresses={status.addresses} person />}
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => (status.addresses ? setConfirm('make') : void act('make'))}>
                {busy === 'make' && <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}{t(status.addresses ? 'personRenew' : 'personMake')}
              </Button>
              {status.addresses && (
                <Button type="button" variant="ghost" size="sm" disabled={busy !== null} onClick={() => setConfirm('remove')}>
                  {busy === 'remove' && <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}{t('personRemove')}
                </Button>
              )}
            </div>
          </div>
        )}
        {/* The Notifications page is the dashboard's: a plain link leaves Settings for it. */}
        <a href="/notifications#apps" className="flex min-h-11 items-center px-4 py-2.5 text-sm font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
          {t('choose')}
        </a>
      </div>
      {error && <p role="alert" className={problemText}>{error}</p>}
      <ConfirmDialog open={confirm !== null} destructive={confirm === 'remove'}
        title={t(confirm === 'remove' ? 'personRemoveTitle' : 'personRenewTitle')} description={t('personOldStops', { app: appName })}
        confirmLabel={t(confirm === 'remove' ? 'personRemove' : 'personRenew')}
        onConfirm={() => { if (confirm) void act(confirm); }} onCancel={() => setConfirm(null)} />
    </div>
  );
  if (alone) return <AppSection id="notifications" title={t('title')} description={t('introPerson', { app: appName })}>{content}</AppSection>;
  return (
    <div className="space-y-2 pt-1">
      <h3 className="text-sm font-semibold text-foreground">{t('forYou')}</h3>
      {content}
    </div>
  );
}

/** `isAdmin`: the app's own switch too; everyone else sees only what is theirs, and nothing while it is off. */
export function AppNotifications({ appId, appName, isAdmin, again = 0 }: { appId: string; appName: string; isAdmin: boolean; again?: number }) {
  const t = useTranslations('appNotifications');
  const [enabled, setEnabled] = useState(false);
  if (!isAdmin) return <PersonPart appId={appId} appName={appName} again={again} alone />;
  return (
    <AppSection id="notifications" title={t('title')} description={t('intro', { app: appName })}>
      <AdminPart appId={appId} appName={appName} again={again} onEnabled={setEnabled} />
      {enabled && <PersonPart appId={appId} appName={appName} again={again} alone={false} />}
    </AppSection>
  );
}
