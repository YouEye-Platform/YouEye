'use client';

/**
 * Managing an installed app, for its page in Settings → Apps. These parts used to sit on the app's Market page; the
 * Market is now a store (browse, read, install, open) and everything that changes an installed app lives in Settings.
 *
 * - AppUpdateSource: which market the app takes its updates from, switching it (with the owner's consent for an app
 *   added by URL), reading its manifest again from that source, and its "Update automatically" switch.
 * - AppDefaultCredentials: the sign-in an app was installed with, for apps that have one; a sign-in the owner chose
 *   and the app renders again (`credentials[].choose`, `change: restart`) is changed here.
 * - AppUninstall: removing the app, keeping or deleting its data.
 */

import { IncompleteData } from './incomplete-data';
import type { MissingAppData } from '@/lib/market/missing-data';
import { useTranslations as useInterfaceTranslations } from 'next-intl';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Copy, Eye, EyeOff, KeyRound, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useAutoUpdateOverview, useAutoUpdateStandingText } from '@/components/market/auto-update-standing';
import { AppSection, groupClass, rowClass } from '@/components/settings-shell/app-section';
import { notYet, UNREAD, useLostAnswer, useReads, useWhileWaiting } from '@/components/settings-shell/section-reads';
import { answerLost, removalOutcome } from '@/components/market/removal-outcome';
import { UninstallDialog } from '@/components/market/uninstall-dialog';
import { UpdateBlockedNote, installBlockedLabel } from '@/components/market/update-blocked';
import { authenticatedFetch } from '@/lib/api-client';
import { SignInFields, signInDraftProblems, signInRequest, type SignInDraft } from '@/components/market/app-sign-in';
import type { SignInPrompt } from '@/lib/market/app-format/sign-in';
import type { MarketApp, MarketAppInstalledSource, MarketAppVariant } from '@/lib/market/types';
import { connectionsLeftFrom, type ConnectionLeft } from '@/lib/market/uninstall-notice';
import { displayAppVersion } from '@/lib/version';

interface MarketAppState {
  app: MarketApp | null;
  variants: MarketAppVariant[];
  installed: MarketAppInstalledSource | null;
  loaded: boolean;
  reload: (fresh?: boolean) => Promise<void>;
}

// One market lookup per app at a time: the Updates and Uninstall sections ask together, and the lookup reads every
// market, which can take a while.
type MarketAppAnswer = { ok: boolean; status: number; data: Record<string, unknown> };
const marketAppRequests = new Map<string, Promise<MarketAppAnswer>>();
/** `fresh`: after a change, when an answer already on its way may be from before it. */
function fetchMarketApp(appId: string, fresh = false) {
  let request = fresh ? undefined : marketAppRequests.get(appId);
  if (!request) {
    const mine: Promise<MarketAppAnswer> = fetch(`/api/market/app/${encodeURIComponent(appId)}`)
      .then(async (res) => ({ ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) }))
      .finally(() => { if (marketAppRequests.get(appId) === mine) marketAppRequests.delete(appId); });
    request = mine;
    marketAppRequests.set(appId, request);
  }
  return request;
}

/**
 * The app as its market lists it, the same markets' other copies, and where the installed copy updates from. `again`:
 * looked up again while there is none (the lookup reads every market, so not each time). `seen` (one that stays the
 * same) is given what each lookup says of the installed copy.
 */
function useMarketApp(appId: string, again = 0, seen?: (installed: MarketAppInstalledSource | null) => void): MarketAppState {
  const [app, setApp] = useState<MarketApp | null>(null);
  const [variants, setVariants] = useState<MarketAppVariant[]>([]);
  const [installed, setInstalled] = useState<MarketAppInstalledSource | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [unread, setUnread] = useState(false);
  const reads = useReads();
  const reload = useCallback(async (fresh = false) => {
    const read = reads.begin();
    try {
      const { ok, status, data } = await fetchMarketApp(appId, fresh);
      if (ok ? !read.counts() : !read.failed()) return;
      setUnread(!ok && notYet({ status }));
      if (ok) {
        setApp((data.app as MarketApp | undefined) ?? null);
        setVariants(Array.isArray(data.variants) ? data.variants as MarketAppVariant[] : []);
        setInstalled((data.installed as MarketAppInstalledSource | undefined) ?? null);
        seen?.((data.installed as MarketAppInstalledSource | undefined) ?? null);
      }
    } catch {
      if (read.failed()) setUnread(true);
      // The network failed: the sections show what they can without the listing.
    } finally {
      setLoaded(true);
    }
  }, [appId, reads, seen]);
  const found = useRef(false);
  useEffect(() => { found.current = !!app && !!installed; }, [app, installed]);
  useEffect(() => { if (!found.current) void reload(); }, [reload, again]);
  useWhileWaiting(unread && !(app && installed), () => void reload(), { ...UNREAD, again });
  return { app, variants, installed, loaded, reload };
}

/** How often the page looks what a new update source offers, when the switch's answer didn't wait for it. */
const NEW_SOURCE_LOOKS = 6;

/** `updateInfo`: what the waiting update is, when there is one (the update itself is started from Settings → Apps). */
export function AppUpdateSource({ appId, updateInfo, blocked, again = 0, onSwitched }: {
  appId: string; updateInfo?: string | null; again?: number;
  /** The code of what the app list says keeps updates away (null: nothing; undefined: not known). */
  blocked?: string | null;
  /** The app has another source now, and with it another update on offer, or none. */
  onSwitched?: () => void;
}) {
  const translateInterface = useInterfaceTranslations('interface');
  const t = useInterfaceTranslations('settingsApps');
  const [lost, { error: switchError, unsure }] = useLostAnswer<MarketAppInstalledSource | null>();
  const { app, variants, installed, loaded, reload } = useMarketApp(appId, again, lost.seen);
  const [choosing, setChoosing] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [consent, setConsent] = useState<Record<string, boolean>>({});
  const [syncing, setSyncing] = useState(false);
  useWhileWaiting(unsure && switching === null, () => void reload(), { ...UNREAD, again });
  // The box may still be asking the new source what it offers: looked at this many times more.
  const [looks, setLooks] = useState(0);
  useWhileWaiting(looks > 0 && switching === null, () => { setLooks((left) => left - 1); onSwitched?.(); }, UNREAD);
  const [message, setMessage] = useState<string | null>(null);
  // The list changed its word (a market came back, or went): looked up again, once for each change.
  const saysBlocked = useRef<string | null>(null);
  useEffect(() => { if (installed) saysBlocked.current = installed.updateBlocked?.code ?? null; }, [installed]);
  useEffect(() => {
    if (loaded && blocked !== undefined && blocked !== saysBlocked.current) void reload();
  }, [blocked, loaded, reload]);

  if (!loaded) return <p role="status" className="text-sm text-muted-foreground">{translateInterface('m47d2a515ef2f')}</p>;
  if (!app || !installed) {
    return (
      <AppSection id="updates" title={t('updates.title')}>
        <div className={groupClass}>
          <div className={rowClass}>
            <p role="status" className="text-sm">{t('updates.sourceUnavailable')}</p>
            <Button variant="outline" size="sm" onClick={() => void reload()}>{translateInterface('md8b8392e2c54')}</Button>
          </div>
          <AppAutoUpdateRow appId={appId} again={again} />
        </div>
      </AppSection>
    );
  }

  const shown: MarketAppVariant | null = app.sourceId ? {
    sourceId: app.sourceId, sourceName: app.sourceName || app.sourceId, version: app.version ?? null,
    ...(app.sourceNotAccepted ? { sourceNotAccepted: true as const } : {}),
    ...(app.installBlocked ? { installBlocked: true as const } : {}),
    ...(app.needsYouEye ? { needsYouEye: app.needsYouEye } : {}),
  } : null;
  const targets = [...(shown ? [shown] : []), ...variants].filter((variant) => variant.sourceId !== installed.sourceId);
  const blockedReason = (variant: MarketAppVariant) => variant.installBlocked
    ? installBlockedLabel(translateInterface, { installBlocked: { code: 'requires-newer-youeye', message: '' }, needsYouEye: variant.needsYouEye })
    : variant.sourceNotAccepted ? translateInterface('m8ba391628be0') : null;

  // Change where the installed app takes its updates from: only on the owner's choice, with their consent.
  const switchTo = async (target: MarketAppVariant) => {
    setSwitching(target.sourceId);
    setMessage(null);
    lost.begin();
    let res: Response | null = null;
    const switched = (name?: unknown, checked = false) => {
      setMessage(translateInterface('me1c329162f46', { source: String(name || target.sourceName || target.sourceId) }));
      setChoosing(false);
      setLooks(checked ? 0 : NEW_SOURCE_LOOKS);
      onSwitched?.();
    };
    try {
      const agreed = consent[target.sourceId] === true;
      res = await authenticatedFetch(`/api/market/app/${encodeURIComponent(appId)}/source`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(target.sourceId.startsWith('direct:')
          ? { sourceId: target.sourceId, acceptUnverifiedPublisher: agreed, allowSetup: agreed }
          : { sourceId: target.sourceId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || translateInterface('m5aa40c1a8a54'));
      switched(data.sourceName, data.checking !== true);
      await reload(true);
    } catch (err) {
      lost.failed({ error: err instanceof Error ? err.message : translateInterface('m5aa40c1a8a54'), answer: res,
        made: (now) => now?.sourceId === target.sourceId, turned: (made) => made ? switched() : setMessage(null) });
      await reload(true);
    } finally {
      setSwitching(null);
    }
  };

  const syncManifest = async () => {
    setSyncing(true);
    setMessage(null);
    lost.dropRefusals();
    try {
      const res = await authenticatedFetch(`/api/market/app/${encodeURIComponent(appId)}/manifest-sync`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.status !== 'ok') throw new Error(data.error || translateInterface('m1264a555555b'));
      const source = data.sourceId || installed.sourceName || app.sourceName || app.sourceId || translateInterface('m97fc597a6e34');
      const surfaces = Number.isFinite(data.surfaces)
        ? translateInterface('mcef48023dc9a', { count: Number(data.surfaces) })
        : translateInterface('m2e1444edc0e2');
      setMessage(translateInterface('m915c8bdb5720', { app: app.name, source, surfaces }));
      await reload(true);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : translateInterface('m1264a555555b'));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <AppSection id="updates" title={t('updates.title')}>
      <div className={groupClass}>
        {updateInfo != null && (
          <div className={rowClass}>
            <p className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">{updateInfo || translateInterface('mff8b555d818f')}</p>
            <Button variant="outline" size="sm" asChild>
              <Link href="/settings/apps">{t('updates.seeUpdates')}</Link>
            </Button>
          </div>
        )}
        <div className={rowClass}>
          <div className="min-w-0">
            <p className="text-[13px] text-muted-foreground">{translateInterface('m2c0729afc9a9')}</p>
            <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{installed.sourceName || '—'}</p>
            {installed.sourceAddress && (
              <p className="truncate font-mono text-[12px] text-muted-foreground" title={installed.sourceAddress}>{installed.sourceAddress}</p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={syncManifest} disabled={syncing}>
              {syncing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {translateInterface('m1119b6d92587')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setChoosing((open) => !open)} aria-expanded={choosing}>
              {t('updates.changeSource')}
            </Button>
          </div>
        </div>
        <AppAutoUpdateRow appId={appId} again={again} />
        {installed.updateBlocked && (
          <div className="px-4 py-3.5"><UpdateBlockedNote blocked={installed.updateBlocked} appId={appId} /></div>
        )}
        {choosing && (
          <>
            <p className="px-4 py-3.5 text-[13px] leading-relaxed text-muted-foreground">
              {translateInterface('m4a8878ba958d')}
              {targets.length === 0 && (
                <span className="mt-1 block text-foreground">
                  {translateInterface('m5eda0c99287d')}{' '}
                  <Link href="/market/sources" className="font-medium text-primary hover:underline">{translateInterface('mbc5015d35cc2')}</Link>
                </span>
              )}
            </p>
            {targets.map((variant) => {
              const blocked = blockedReason(variant);
              const direct = variant.sourceId.startsWith('direct:');
              return (
                <div key={variant.sourceId} className="flex min-w-0 flex-wrap items-center gap-3 px-4 py-3.5">
                  <div className="min-w-0 flex-1 basis-40">
                    <p className="truncate text-sm font-medium text-foreground">{variant.sourceName}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {variant.version ? `v${displayAppVersion(variant.version, app.integration === 'native')}` : ''}
                      {blocked ? `${variant.version ? ' · ' : ''}${blocked}` : ''}
                    </p>
                  </div>
                  {direct && !blocked && (
                    <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 text-[13px] text-foreground">
                      <input
                        type="checkbox"
                        className="size-4 shrink-0"
                        checked={consent[variant.sourceId] === true}
                        onChange={(event) => setConsent((current) => ({ ...current, [variant.sourceId]: event.target.checked }))}
                      />
                      {translateInterface('m5ae862f2c24b')}
                    </label>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => switchTo(variant)}
                    disabled={switching !== null || !!blocked || (direct && consent[variant.sourceId] !== true)}
                    title={blocked ?? undefined}
                  >
                    {switching === variant.sourceId ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                    {translateInterface('m9d19bd2659fc')}
                  </Button>
                </div>
              );
            })}
          </>
        )}
        {[switchError, message].map((text, index) => text && <p key={index} role="status" className="px-4 py-3.5 text-sm text-foreground">{text}</p>)}
      </div>
    </AppSection>
  );
}

/**
 * The app's "Update automatically" switch (on: it follows the box's automatic app updates; off: only the owner
 * updates it), and where its waiting update stands with them.
 */
function AppAutoUpdateRow({ appId, again }: { appId: string; again: number }) {
  const t = useInterfaceTranslations('appAutoUpdates');
  const standingText = useAutoUpdateStandingText();
  const { overview, reload: reloadOverview } = useAutoUpdateOverview();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const reads = useReads();
  const [lost, { error, unsure }] = useLostAnswer<boolean>();
  const load = useCallback(async () => {
    const read = reads.begin();
    try {
      const res = await fetch(`/api/apps/${encodeURIComponent(appId)}/auto-update`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data.autoUpdate !== 'boolean') throw new Error();
      if (!read.counts()) return;
      setEnabled(data.autoUpdate);
      setFailed(false);
      lost.seen(data.autoUpdate);
    } catch {
      if (read.failed()) setFailed(true);
    }
  }, [appId, reads, lost]);
  useEffect(() => { void load(); }, [load, again]);
  useWhileWaiting((failed || unsure) && !busy, () => void load(), { ...UNREAD, again });

  const save = async (next: boolean) => {
    if (busy) return;
    setBusy(true);
    setNote(null);
    lost.begin();
    let res: Response | null = null;
    try {
      res = await authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/auto-update`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoUpdate: next }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || typeof data.autoUpdate !== 'boolean') throw new Error(typeof data.error === 'string' ? data.error : '');
      reads.changed();
      setFailed(false);
      setEnabled(data.autoUpdate);
      setNote(data.autoUpdate ? t('turnedOn') : t('turnedOff'));
      await reloadOverview();
    } catch (error) {
      lost.failed({ error: error instanceof Error && error.message ? error.message : t('saveFailed'), answer: res, made: (now) => now === next,
        turned: () => void reloadOverview() });
      void load();
    } finally {
      setBusy(false);
    }
  };

  const view = overview?.items.find((item) => item.appId === appId);
  const boxOff = overview ? !overview.apps : false;
  const standing = enabled && view ? standingText(view) : null;
  return (
    <div className="min-w-0">
      <label className={`${rowClass} cursor-pointer`}>
        <span className="min-w-0">
          <span className="block text-sm font-medium text-foreground">{t('switchLabel')}</span>
          <span className="block text-[13px] leading-relaxed text-muted-foreground">{boxOff ? t('boxOff') : t('switchHint')}</span>
        </span>
        <Switch
          checked={enabled ?? false}
          disabled={enabled === null || busy}
          onCheckedChange={(next) => void save(next)}
          aria-label={t('switchLabel')}
        />
      </label>
      {(failed || boxOff || standing || error || note) && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 pb-3.5">
          {standing && !boxOff && <p className="min-w-0 flex-1 basis-60 text-[13px] text-foreground [overflow-wrap:anywhere]">{standing}</p>}
          {(error || note) && <p role="status" className="min-w-0 flex-1 basis-60 text-[13px] text-muted-foreground">{error || note}</p>}
          {failed && (
            <>
              <p className="min-w-0 flex-1 text-[13px] text-muted-foreground">{t('loadFailed')}</p>
              <Button variant="outline" size="sm" onClick={() => void load()}>{t('retry')}</Button>
            </>
          )}
          {boxOff && (
            <Button variant="outline" size="sm" asChild>
              <Link href="/settings/updates">{t('openUpdates')}</Link>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

type CredentialView = {
  label: string;
  username: string;
  password: string;
  notSetUp?: boolean;
  /** An entry whose sign-in the owner chose (`credentials[].choose`): its id and what may be chosen. */
  id?: string;
  choose?: SignInPrompt['choose'];
  /** It can be changed here (`change: restart`, and set up on this box). */
  canChange?: boolean;
  /** A new password also sets the apps connected to this one up again. */
  rewires?: boolean;
};

/** `again` changes when the tab was opened, the app was started or its sign-in was switched: read again then. */
export function AppDefaultCredentials({ appId, appName, again = 0 }: { appId: string; appName: string; again?: number }) {
  const translateInterface = useInterfaceTranslations('interface');
  const t = useInterfaceTranslations('settingsApps');
  const [credentials, setCredentials] = useState<CredentialView[]>([]);
  const [visible, setVisible] = useState<Set<number>>(new Set());
  const listed = useRef('');
  // The entry being changed (its id), what was typed, and the answer of the last change.
  const [changing, setChanging] = useState<string | null>(null);
  const [draft, setDraft] = useState<SignInDraft>({});
  const [pending, setPending] = useState(false);
  const [nothingChanged, setNothingChanged] = useState(false);
  const [notice, setNotice] = useState('');
  const [unread, setUnread] = useState(false);
  const [lost, { error, unsure }] = useLostAnswer<CredentialView[]>();
  // What the form says now, for an answer that comes later.
  const form = useRef(draft);
  useEffect(() => { form.current = draft; }, [draft]);

  const reads = useReads();
  const load = useCallback(() => {
    const read = reads.begin();
    authenticatedFetch(`/api/market/credentials?app=${encodeURIComponent(appId)}`)
      .then(async (res) => {
        if (!res.ok) {
          if (read.failed()) setUnread(notYet(res));
          return;
        }
        const next: CredentialView[] = (await res.json()).credentials ?? [];
        if (!read.counts()) return;
        setUnread(false);
        // (A password shown on request is of the entry at its place: other entries, none shown.)
        if (next.map((entry) => entry.id).join() !== listed.current) setVisible(new Set());
        listed.current = next.map((entry) => entry.id).join();
        setCredentials(next);
        lost.seen(next);
      })
      .catch(() => { if (read.failed()) setUnread(true); }); // (what is shown stays)
  }, [appId, reads, lost]);
  useEffect(load, [load, again]);
  useWhileWaiting((unread || unsure) && !pending, load, { ...UNREAD, again });

  if (credentials.length === 0) return null;
  const copyButton = (value: string, title: string) => (
    <button
      type="button"
      onClick={() => navigator.clipboard.writeText(value)}
      className="grid size-8 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:size-11"
      title={title}
      aria-label={title}
    >
      <Copy className="h-3.5 w-3.5" />
    </button>
  );

  const quiet = () => { setNothingChanged(false); lost.quiet(); };
  const startChange = (cred: CredentialView) => {
    setChanging(cred.id ?? null);
    setDraft({});
    quiet();
    setNotice('');
  };
  const change = async (cred: CredentialView, prompt: SignInPrompt) => {
    const request = signInRequest([prompt], { [prompt.id]: draft }, () => cred.username)[prompt.id];
    if (!request) {
      setNothingChanged(true);
      return;
    }
    setPending(true);
    setNothingChanged(false);
    lost.begin(prompt.id);
    let res: Response | null = null;
    try {
      res = await authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/sign-in`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: prompt.id, ...request }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload.error || res.statusText);
      setChanging(null);
      setDraft({});
      setNotice([
        t(payload.restarted ? 'defaultSignIn.changedRestarted' : 'defaultSignIn.changed', { app: appName }),
        ...(payload.rewired ? [t('defaultSignIn.rewired', { app: appName })] : []),
      ].join(' '));
      load();
    } catch (failure) {
      // The typed values stay, so the owner can fix one and try again.
      lost.failed({ key: prompt.id, error: t('defaultSignIn.failed', { error: failure instanceof Error ? failure.message : String(failure) }), answer: res,
        made: (now) => now.some((entry) => entry.id === prompt.id && (request.username === undefined || entry.username === request.username)
          && (request.password === undefined || entry.password === request.password)),
        turned: (made) => {
          setNotice(made ? t('defaultSignIn.changed', { app: appName }) : '');
          if (!made || form.current !== draft) return;
          setChanging((id) => id === prompt.id ? null : id);
          setDraft({});
        } });
      load();
    } finally {
      setPending(false);
    }
  };

  return (
    <AppSection id="default-sign-in" title={t('defaultSignIn.title')} description={translateInterface('mfbb85e515554')}>
      <div className={groupClass}>
        {credentials.map((cred, i) => {
          const prompt: SignInPrompt | null = cred.id && cred.choose
            ? { id: cred.id, label: cred.label, username: cred.username, choose: cred.choose } : null;
          const editing = prompt !== null && changing === prompt.id;
          return (
          <div key={i} className="min-w-0 px-4 py-3.5">
            <div className="mb-2 flex min-h-8 items-center justify-between gap-3">
              <p className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground"><KeyRound className="h-3.5 w-3.5 shrink-0" />{cred.label}</p>
              {prompt && cred.canChange && !editing && (
                <Button variant="outline" size="sm" className="shrink-0" onClick={() => startChange(cred)}
                  aria-label={t('defaultSignIn.changeLabel', { label: cred.label })}>
                  {t('defaultSignIn.change')}
                </Button>
              )}
            </div>
            {editing ? (
              <form className="space-y-3" onSubmit={(event) => {
                event.preventDefault();
                if (!pending && signInDraftProblems(prompt, draft).length === 0) void change(cred, prompt);
              }}>
                <SignInFields prompt={prompt} draft={draft} idPrefix={`app-sign-in-${appId}`} disabled={pending}
                  usernameShown={cred.username} passwordHint={t('defaultSignIn.passwordKeep')}
                  onChange={(next) => { setDraft(next); quiet(); }} />
                <div className="flex flex-wrap items-center gap-3">
                  <Button type="submit" disabled={pending || signInDraftProblems(prompt, draft).length > 0}>
                    {pending ? <><Loader2 className="size-4 animate-spin" aria-hidden />{t('defaultSignIn.saving', { app: appName })}</> : t('defaultSignIn.save')}
                  </Button>
                  <Button type="button" variant="ghost" disabled={pending} onClick={() => { setChanging(null); setDraft({}); quiet(); }}>
                    {t('defaultSignIn.cancel')}
                  </Button>
                  {!pending && <p className="text-[13px] text-muted-foreground">
                    {t(cred.rewires && draft.password ? 'defaultSignIn.restartRewireNote' : 'defaultSignIn.restartNote', { app: appName })}
                  </p>}
                </div>
                {(error || nothingChanged) && <p role="alert" className="text-[13px] text-destructive">{error || t('defaultSignIn.nothingChanged')}</p>}
              </form>
            ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{translateInterface('me3b89e9d33f8')}</p>
                <div className="flex items-center gap-1">
                  <code className="min-w-0 truncate font-mono text-sm text-foreground">{cred.username}</code>
                  {copyButton(cred.username, translateInterface('m7ba3cdab9a58'))}
                </div>
              </div>
              {cred.notSetUp ? (
                <p className="min-w-0 text-sm text-muted-foreground">{t('defaultSignIn.notSetUp')}</p>
              ) : (
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{translateInterface('me7cf3ef4f17c')}</p>
                <div className="flex items-center gap-1">
                  <code className="min-w-0 truncate font-mono text-sm text-foreground">{visible.has(i) ? cred.password : '•'.repeat(12)}</code>
                  <button
                    type="button"
                    onClick={() => setVisible((prev) => { const next = new Set(prev); if (next.has(i)) next.delete(i); else next.add(i); return next; })}
                    className="grid size-8 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:size-11"
                    title={visible.has(i) ? translateInterface('ma60a56c584b3') : translateInterface('m6aeaa6a53d09')}
                    aria-label={visible.has(i) ? translateInterface('ma60a56c584b3') : translateInterface('m6aeaa6a53d09')}
                  >
                    {visible.has(i) ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                  {copyButton(cred.password, translateInterface('me8cd8b5d57c9'))}
                </div>
              </div>
              )}
            </div>
            )}
            {/* Chosen at install and kept by the app itself: changed there, not here. */}
            {prompt && prompt.choose.change !== 'restart' && !cred.notSetUp && (
              <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">{t('defaultSignIn.chosenAtInstall', { app: appName })}</p>
            )}
          </div>
          );
        })}
      </div>
      <div aria-live="polite">
        {notice && <p className="mt-2 px-1 text-[13px] text-foreground">{notice}</p>}
        {error && changing === null && <p role="alert" className="mt-2 px-1 text-[13px] text-destructive">{error}</p>}
      </div>
    </AppSection>
  );
}

/** `appName`: the installed app's own name, so an app its market no longer lists can still be removed. */
export function AppUninstall({ appId, appName, recovery, onRemoved, onRunning, onLeft }: {
  appId: string; appName: string; recovery?: boolean; onRemoved?: () => void;
  /** The removal runs (`true`), or did not go through (`false`). One that did goes on as `true`: the app is gone. */
  onRunning?: (running: boolean) => void;
  /** The app is gone and this section says what is left of it: the page brings it into view. */
  onLeft?: () => void;
}) {
  const translateInterface = useInterfaceTranslations('interface');
  const t = useInterfaceTranslations('settingsApps');
  const router = useRouter();
  const { app: listed } = useMarketApp(appId);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set when the app is uninstalled but a connected app may still list it: shown before leaving the page.
  const [missingData, setMissingData] = useState<MissingAppData>();
  const [connectionsLeft, setConnectionsLeft] = useState<ConnectionLeft[] | null>(null);
  // The page was left: a removal whose answer got lost is looked after no longer.
  const left = useRef(false);
  useEffect(() => { left.current = false; return () => { left.current = true; }; }, []);

  // Shown at once, without waiting for the market listing. The dialog needs the id, the name and whether the app
  // signs in with YouEye ID; until the listing is there (or when its market is gone or no longer has it) the
  // installed app's own name stands in, and the sign-in line is left out.
  const app = listed ?? ({ id: appId, name: appName, supportsSSO: false } as MarketApp);

  const uninstall = async (id: string, keepData: boolean) => {
    setOpen(false);
    setPending(true);
    setError(null);
    onRunning?.(true);
    try {
      const res = await authenticatedFetch('/api/market/uninstall', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: id, keepData }),
      }).catch(() => null);
      if (!res || answerLost(res)) {
        // No answer is no failure: the removal goes on without this page.
        const outcome = await removalOutcome(id, { stopped: () => left.current });
        if (left.current) return;
        if (outcome === 'unknown') throw new Error(t('uninstall.finishRemoval'));
        if (onRemoved) onRemoved();
        else router.push('/settings/apps');
        return;
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        // Said to a repeat of this same removal (removal-outcome.ts)?
        if (['operation_in_progress', 'broken_install'].includes(data.code)
          && await removalOutcome(id, { refused: true, stopped: () => left.current }) === 'removed') {
          if (onRemoved) onRemoved();
          else router.push('/settings/apps');
          return;
        }
        // The route says why in `errors` (busy, cleanup not finished, …).
        const reasons = Array.isArray(data.errors) ? data.errors.filter((e: unknown) => typeof e === 'string' && e) : [];
        throw new Error(reasons.join('; ') || data.error || `HTTP ${res.status}`);
      }
      const outcome = await res.json().catch(() => null);
      const stillListed = connectionsLeftFrom(outcome);
      if (stillListed.length > 0 || outcome?.missingData) {
        setMissingData(outcome?.missingData);
        setConnectionsLeft(stillListed);
        setPending(false);
        onLeft?.();
        return;
      }
      if (onRemoved) onRemoved();
      else router.push('/settings/apps');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPending(false);
      onRunning?.(false);
    }
  };

  if (recovery && !connectionsLeft) return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outline" size="sm" className="min-h-11 text-destructive" disabled={pending} onClick={() => setOpen(true)}>
        {pending ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
        {t('uninstall.remove')}
      </Button>
      {error && <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">{error}</p>}
      {open && <UninstallDialog app={app} onUninstall={uninstall} onClose={() => setOpen(false)} />}
    </div>
  );

  if (connectionsLeft) {
    return (
      <AppSection id="uninstall" title={translateInterface('mfe199528850a')}>
        <div className={groupClass}>
          <div className={rowClass} role="status">
            <div className="min-w-0 space-y-1 text-sm">
              <p className="font-medium">{t('uninstall.done', { app: app.name })}</p>
              {missingData && <IncompleteData missing={missingData} />}
              {connectionsLeft.map((left) => (
                <p key={left.appId ?? ''} className="text-muted-foreground">
                  {left.appId
                    ? t('uninstall.leftIn', { app: app.name, other: left.name ?? left.appId })
                    : t('uninstall.leftSomewhere', { app: app.name })}
                </p>
              ))}
            </div>
            <Button variant="outline" size="sm" className="shrink-0" asChild>
              <Link href="/settings/apps">{t('uninstall.backToApps')}</Link>
            </Button>
          </div>
        </div>
      </AppSection>
    );
  }

  return (
    <AppSection id="uninstall" title={translateInterface('mfe199528850a')}>
      <div className={groupClass}>
        <div className={rowClass}>
          <div className="min-w-0">
            <p className="text-sm text-muted-foreground">{t('uninstall.hint', { app: app.name })}</p>
            {error && <p role="alert" className="mt-1 text-[13px] text-destructive">{error}</p>}
          </div>
          <Button variant="outline" className="shrink-0 text-destructive hover:text-destructive" onClick={() => setOpen(true)} disabled={pending}>
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
            {t('uninstall.action')}
          </Button>
        </div>
      </div>
      {open && <UninstallDialog app={app} onUninstall={uninstall} onClose={() => setOpen(false)} />}
    </AppSection>
  );
}
