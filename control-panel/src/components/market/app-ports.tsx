'use client';

/**
 * Host ports: what an app opens on the box's own address (voice chat, MQTT, a game server), for the install dialog,
 * the app's Ports section and Settings → Network.
 *
 * - Each port says what it is for, its protocol and the box's port. Devices in the home connect to it and sign in
 *   with the app's own login: the YouEye sign-in does not cover ports, and the dialog and the section say so.
 * - A port another app already holds names that app. A fixed one asks for another number (or to leave it closed)
 *   before Install; a flexible one moves to the next free port by itself.
 * - In the Ports section: open, close, another number, and "Open another port" for a port the app's manifest does
 *   not list. Closing the last port of an app with no web page says nobody can connect to it then.
 */

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ChevronRight, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { AppSection, groupClass, selectClass } from '@/components/settings-shell/app-section';
import { UNREAD, useLostAnswer, useReads, useWhileWaiting } from '@/components/settings-shell/section-reads';
import { authenticatedFetch } from '@/lib/api-client';
import { holderOf, installPortProblem, typedPort, type PortChoices } from '@/lib/market/port-choices';
import type { AppPortsStatus, BoxOpenPorts } from '@/lib/market/app-ports';
import type { MarketApp } from '@/lib/market/types';

type Protocol = 'tcp' | 'udp' | 'both';
export type { PortChoices };
export { installPortChoices, installPortsReady, keptOwnerPorts, keptPortChoices, type KeptPort } from '@/lib/market/port-choices';

/** "TCP", "UDP" or "TCP and UDP". */
export function useProtocolText() {
  const t = useTranslations('marketStore');
  return (protocol: Protocol) => (protocol === 'both' ? t('ports.both') : protocol === 'udp' ? t('ports.udp') : t('ports.tcp'));
}

/** Every port the box's apps hold (`GET /api/market/ports`), read only when `enabled`. */
export function useBoxPorts(enabled: boolean): { box: BoxOpenPorts | null; loading: boolean; error: boolean } {
  const [state, setState] = useState<{ box: BoxOpenPorts | null; loading: boolean; error: boolean }>({ box: null, loading: enabled, error: false });
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    fetch('/api/market/ports', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('unavailable');
        const box = await response.json() as BoxOpenPorts;
        if (!cancelled) setState({ box, loading: false, error: false });
      })
      .catch(() => { if (!cancelled) setState({ box: null, loading: false, error: true }); });
    return () => { cancelled = true; };
  }, [enabled]);
  return state;
}

/** The install dialog's ports: one row per port, with its switch, and another number when the port is taken. */
export function InstallPorts({ app, choices, onChange, box, loading, explicit = false }: {
  app: Pick<MarketApp, 'id' | 'name' | 'ports'>;
  choices: PortChoices;
  onChange: (next: PortChoices) => void;
  box: BoxOpenPorts | null;
  loading: boolean;
  /** Taking kept data back: a port turned on is sent with its number (an unnamed port would stay as it was kept). */
  explicit?: boolean;
}) {
  const t = useTranslations('marketStore');
  const protocolText = useProtocolText();
  const id = useId();
  const set = (name: string, choice: string | undefined) => {
    const next = { ...choices };
    if (choice === undefined) delete next[name];
    else next[name] = choice;
    onChange(next);
  };
  return (
    <>
      {(app.ports ?? []).map((port) => {
        const choice = choices[port.name];
        const open = choice !== 'closed';
        const problem = loading ? null : installPortProblem(app, port, choice, box);
        const defaultHolder = holderOf(box, port.host, port.protocol, app.id);
        const label = port.description || port.name;
        const fieldId = `${id}-${port.name}`;
        const asksNumber = open && (choice !== undefined || problem?.kind === 'taken');
        return (
          <li key={`port-${port.name}`} className="settings-item">
            <span className="settings-item-text">
              <span className="settings-item-label">{label}</span>
              <span className="settings-item-hint">
                {t('ports.line', { protocol: protocolText(port.protocol), port: choice !== undefined && choice !== 'closed' ? choice : port.host })}
                {open && defaultHolder && port.flexible && choice === undefined ? ` ${t('ports.takenMoves', { port: port.host, holder: defaultHolder.name, app: app.name })}` : ''}
                {!open ? ` ${t('ports.closedInstall', { app: app.name })}` : ''}
              </span>
            </span>
            <Switch className="shrink-0" checked={open} aria-label={t('ports.openLabel', { port: label })}
              onCheckedChange={(on) => set(port.name, on ? (explicit ? String(port.host) : undefined) : 'closed')} />
            {asksNumber && (
              <div className="basis-full space-y-1.5 pt-1">
                {defaultHolder && !port.flexible && (
                  <p className="text-[13px] text-foreground">{t('ports.taken', { port: port.host, holder: defaultHolder.name })} {t('ports.takenChoose')}</p>
                )}
                <div className="flex items-center gap-2">
                  <Label htmlFor={fieldId} className="shrink-0 text-[13px] text-muted-foreground">{t('ports.boxPort')}</Label>
                  <Input id={fieldId} inputMode="numeric" className="w-28" value={choice ?? ''} placeholder={String(port.host)}
                    aria-invalid={problem ? true : undefined} aria-describedby={problem ? `${fieldId}-problem` : undefined}
                    onChange={(event) => set(port.name, event.target.value)} />
                </div>
                {problem && problem.kind !== 'taken' && (
                  <p id={`${fieldId}-problem`} className="text-[13px] text-destructive">
                    {problem.kind === 'invalid' ? t('ports.invalid') : t('ports.taken', { port: choice ?? '', holder: problem.holder })}
                  </p>
                )}
              </div>
            )}
          </li>
        );
      })}
    </>
  );
}

/** A refusal from the ports API, in the owner's language. */
function useRefusalText() {
  const t = useTranslations('marketStore');
  return (payload: { code?: string; error?: string; holder?: { name: string } }, port: number | string) => {
    if (payload.code === 'port-taken' && payload.holder) return t('ports.taken', { port, holder: payload.holder.name });
    if (payload.code === 'port-reserved') return t('ports.invalid');
    if (payload.code === 'busy') return t('ports.busy');
    return payload.error || t('ports.failed');
  };
}

type PortChange =
  | { action: 'open' | 'close'; name: string; host?: number }
  | { action: 'add'; container: string; protocol: Protocol; containerPort: number; host: number; name?: string };

/** The box has what the change asked for. */
function portChanged(now: AppPortsStatus, change: PortChange): boolean {
  // (A port the admin added leaves the list when it is closed.)
  if (change.action === 'close') return !now.ports.some((port) => port.name === change.name && port.open);
  return now.ports.some((port) => port.open && (change.host === undefined || port.host === change.host)
      && (change.action === 'add' ? port.containerPort === change.containerPort && port.protocol === change.protocol : port.name === change.name));
}

/** The app's Ports section (Settings → Apps → app; administrators). */
export function AppPorts({ appId, appName, again = 0 }: { appId: string; appName: string; again?: number }) {
  const t = useTranslations('marketStore');
  const protocolText = useProtocolText();
  const refusal = useRefusalText();
  const id = useId();
  const [status, setStatus] = useState<AppPortsStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ name: string; value: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState({ container: '', protocol: 'tcp' as Protocol, containerPort: '', host: '', name: '' });

  const reads = useReads();
  const [lost, { error, unsure }] = useLostAnswer<AppPortsStatus>();
  // What the forms say now, for an answer that comes later.
  const forms = useRef({ editing, draft });
  useEffect(() => { forms.current = { editing, draft }; }, [editing, draft]);
  const load = useCallback(() => {
    const read = reads.begin();
    authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/ports`)
      .then(async (response) => {
        if (!response.ok) throw new Error('unavailable');
        const value = await response.json() as AppPortsStatus;
        if (!read.counts()) return;
        setStatus(value);
        lost.seen(value);
      })
      .catch(() => { if (read.failed()) setLoadFailed(true); });
  }, [appId, reads, lost]);
  useEffect(load, [load, again]);
  useWhileWaiting(((loadFailed && !status) || unsure) && pending === null, load, { ...UNREAD, again });

  const change = async (key: string, body: PortChange, port: number | string): Promise<boolean> => {
    setPending(key);
    lost.begin(key);
    let response: Response | null = null;
    try {
      response = await authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/ports`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(refusal(payload, port));
      reads.changed();
      setStatus(payload as AppPortsStatus);
      return true;
    } catch (failure) {
      lost.failed({ key, error: failure instanceof Error ? failure.message : String(failure), answer: response, made: (now) => portChanged(now, body),
        turned: (made) => {
          const form = forms.current;
          if (!made) return;
          if (body.action === 'add') {
            if (form.draft.containerPort === String(body.containerPort)) setAdding(false);
          } else if (form.editing?.name === body.name && (body.host === undefined || form.editing.value === String(body.host))) setEditing(null);
        } });
      load();
      return false;
    } finally {
      setPending(null);
    }
  };

  if (loadFailed && !status) {
    return (
      <AppSection id="ports" title={t('ports.title')}>
        <p className="text-[13px] text-muted-foreground">{t('ports.loadFailed')}</p>
      </AppSection>
    );
  }
  if (!status) return null;
  const openCount = status.ports.filter((port) => port.open).length;
  const where = (host: number) => [status.hostname, status.boxAddress].filter(Boolean).map((address) => `${address}:${host}`).join(' · ');
  const editValue = editing ? typedPort(editing.value) : null;
  const addReady = typedPort(draft.host) !== null && Number.isInteger(Number(draft.containerPort)) && Number(draft.containerPort) >= 1
    && Number(draft.containerPort) <= 65535 && (draft.name === '' || /^[a-z][a-z0-9-]{0,23}$/.test(draft.name));
  const containers = status.containers.length ? status.containers : ['main'];

  return (
    <AppSection id="ports" title={t('ports.title')} description={t('ports.intro', { app: appName })}>
      {status.ports.length > 0 ? (
        <ul className={groupClass}>
          {status.ports.map((port) => {
            const label = port.description || port.name;
            const lastOne = status.noWebAddress && port.open && openCount === 1;
            return (
              <li key={port.name} className="min-w-0 px-4 py-3.5">
                <div className="flex min-w-0 items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">{label}</p>
                    <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
                      {port.open ? t('ports.openOn', { protocol: protocolText(port.protocol), port: port.host }) : t('ports.closed', { protocol: protocolText(port.protocol), port: port.host })}
                    </p>
                    {port.open && where(port.host) && <p className="mt-1 font-mono text-[13px] text-foreground [overflow-wrap:anywhere]">{where(port.host)}</p>}
                    {lastOne && <p className="mt-1 text-[13px] text-foreground">{t('ports.lastOne', { app: appName })}</p>}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {port.open && editing?.name !== port.name && (
                      <Button type="button" variant="ghost" size="sm" disabled={pending !== null}
                        onClick={() => { lost.quiet(); setEditing({ name: port.name, value: String(port.host) }); }}>{t('ports.change')}</Button>
                    )}
                    <Switch checked={port.open} disabled={pending !== null} aria-label={t('ports.openLabel', { port: label })}
                      onCheckedChange={(on) => void change(port.name, on ? { action: 'open', name: port.name } : { action: 'close', name: port.name }, port.host)} />
                  </div>
                </div>
                {editing?.name === port.name && (
                  <form className="mt-3 flex flex-wrap items-center gap-2" onSubmit={async (event) => {
                    event.preventDefault();
                    if (editValue === null) return;
                    if (await change(port.name, { action: 'open', name: port.name, host: editValue }, editValue)) setEditing(null);
                  }}>
                    <Label htmlFor={`${id}-edit`} className="text-[13px] text-muted-foreground">{t('ports.boxPort')}</Label>
                    <Input id={`${id}-edit`} inputMode="numeric" className="w-28" value={editing.value} autoFocus
                      aria-invalid={editValue === null ? true : undefined}
                      onChange={(event) => setEditing({ name: port.name, value: event.target.value })} />
                    <Button type="submit" size="sm" disabled={editValue === null || pending !== null}>{t('ports.save')}</Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => { lost.quiet(); setEditing(null); }}>{t('ports.cancel')}</Button>
                    {editValue === null && <p className="basis-full text-[13px] text-destructive">{t('ports.invalid')}</p>}
                  </form>
                )}
                {pending === port.name && (
                  <p className="mt-2 flex items-center gap-1.5 text-[13px] text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t('ports.saving')}</p>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-[13px] text-muted-foreground">{t('ports.none', { app: appName })}</p>
      )}

      {!adding ? (
        <Button type="button" variant="outline" size="sm" onClick={() => { lost.quiet(); setAdding(true); setDraft((current) => ({ ...current, container: containers[0] })); }}>
          {t('ports.add')}
        </Button>
      ) : (
        <form className={`${groupClass} space-y-3 p-4`} onSubmit={async (event) => {
          event.preventDefault();
          if (!addReady) return;
          const host = typedPort(draft.host)!;
          const ok = await change('add', { action: 'add', container: draft.container || containers[0], protocol: draft.protocol,
            containerPort: Number(draft.containerPort), host, ...(draft.name ? { name: draft.name } : {}) }, host);
          if (ok) { setAdding(false); setDraft({ container: '', protocol: 'tcp', containerPort: '', host: '', name: '' }); }
        }}>
          <p className="text-sm font-medium text-foreground">{t('ports.add')}</p>
          <p className="text-[13px] text-muted-foreground">{t('ports.addHint', { app: appName })}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {containers.length > 1 && (
              <div className="space-y-1.5">
                <Label htmlFor={`${id}-container`}>{t('ports.container')}</Label>
                <select id={`${id}-container`} className={selectClass} value={draft.container}
                  onChange={(event) => setDraft({ ...draft, container: event.target.value })}>
                  {containers.map((container) => <option key={container} value={container}>{container}</option>)}
                </select>
              </div>
            )}
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-protocol`}>{t('ports.protocol')}</Label>
              <select id={`${id}-protocol`} className={selectClass} value={draft.protocol}
                onChange={(event) => setDraft({ ...draft, protocol: event.target.value as Protocol })}>
                {(['tcp', 'udp', 'both'] as const).map((protocol) => <option key={protocol} value={protocol}>{protocolText(protocol)}</option>)}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-app-port`}>{t('ports.appPort', { app: appName })}</Label>
              <Input id={`${id}-app-port`} inputMode="numeric" value={draft.containerPort}
                onChange={(event) => setDraft({ ...draft, containerPort: event.target.value })} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-box-port`}>{t('ports.boxPort')}</Label>
              <Input id={`${id}-box-port`} inputMode="numeric" value={draft.host}
                aria-invalid={draft.host && typedPort(draft.host) === null ? true : undefined}
                onChange={(event) => setDraft({ ...draft, host: event.target.value })} />
              {draft.host && typedPort(draft.host) === null && <p className="text-[13px] text-destructive">{t('ports.invalid')}</p>}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-name`}>{t('ports.name')}</Label>
              <Input id={`${id}-name`} value={draft.name} placeholder={`${draft.protocol}-${draft.containerPort || '…'}`}
                onChange={(event) => setDraft({ ...draft, name: event.target.value.toLowerCase() })} />
            </div>
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={!addReady || pending !== null}>
              {pending === 'add' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{t('ports.open')}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => { lost.quiet(); setAdding(false); }}>{t('ports.cancel')}</Button>
          </div>
        </form>
      )}
      {error && <p role="alert" className="text-[13px] text-destructive">{error}</p>}
    </AppSection>
  );
}

/** Settings → Network (one of its sections): every app's open ports, each linking to its app's Ports section. */
export function OpenPorts() {
  const t = useTranslations('marketStore');
  const protocolText = useProtocolText();
  const { box, loading, error } = useBoxPorts(true);
  return (
    <section aria-labelledby="open-ports-heading" className="min-w-0 space-y-3 py-7 first:pt-0 last:pb-0">
      <div>
        <h2 id="open-ports-heading" className="text-[15px] font-semibold">{t('ports.networkTitle')}</h2>
        <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{t('ports.networkIntro')}</p>
      </div>
      {loading ? (
        <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t('ports.loading')}</p>
      ) : error || !box ? (
        <p className="text-[13px] text-muted-foreground">{t('ports.loadFailed')}</p>
      ) : box.apps.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{t('ports.networkNone')}</p>
      ) : (
        <ul className={groupClass}>
          {box.apps.map((app) => (
            <li key={app.appId}>
              <Link href={`/settings/apps/${encodeURIComponent(app.appId)}#ports`}
                className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5 hover:bg-accent/40 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring">
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-foreground">{app.name}</span>
                  <span className="mt-0.5 block text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
                    {app.ports.map((port) => `${port.host} ${protocolText(port.protocol)}`).join(' · ')}
                  </span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
