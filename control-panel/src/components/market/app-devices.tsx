'use client';

/**
 * The home network switch and the USB device pickers, for the install dialog and the app's settings; the app's
 * settings also hold its "Uses the GPU" switch (`app-gpu.tsx`).
 *
 * - "Join your home network" says why the app asks (its manifest's reason), that it gets its own address there and
 *   that its own sign-in protects it there. It is off and locked for an app the YouEye sign-in alone protects, and on
 *   a box that is not wired (with the reason).
 * - "Can reach devices on your home network" (every app, in its settings; in the install dialog for an app that asks):
 *   applied at once, no restart. An app that joined the home network shows "On your home network" instead.
 * - A USB picker per device the app takes: the devices plugged into the box, the kind the app expects first; "Plug in
 *   your device; you can pick it later" when there is none, and "Look again" after plugging one in.
 */

import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw, Usb } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Switch } from '@/components/ui/switch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { AppSection, groupClass } from '@/components/settings-shell/app-section';
import { authenticatedFetch } from '@/lib/api-client';
import { usbChoices, type HostUsbDevice } from '@/lib/market/usb-choices';
import type { AppDeviceStatus } from '@/lib/market/app-device-settings';
import type { AppLanAccessStatus } from '@/lib/market/app-lan-access';
import type { MarketApp } from '@/lib/market/types';
import { AppGpuRow, useAppGpu } from '@/components/market/app-gpu';

/** `unknown`: the box could not tell which network it is on (a passing failure; try again), never "no cable". */
export type HomeNetworkKind = 'wired' | 'wireless' | 'none' | 'unknown';
type Slot = NonNullable<MarketApp['usb']>[number];

/** Radix Select takes no empty value: this one is "no device". */
export const NO_DEVICE = '__none__';

export interface HostDevices {
  devices: HostUsbDevice[];
  homeNetwork: HomeNetworkKind | null;
  loading: boolean;
  error: boolean;
  reload: () => void;
}

/** The box's USB devices and whether it is wired (`GET /api/system/usb`), read only when `enabled`. */
export function useHostDevices(enabled: boolean): HostDevices {
  const [state, setState] = useState<Omit<HostDevices, 'reload'>>({ devices: [], homeNetwork: null, loading: enabled, error: false });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setState((current) => ({ ...current, loading: true }));
    fetch('/api/system/usb', { cache: 'no-store' })
      .then(async (response) => {
        const payload = await response.json() as { devices?: HostUsbDevice[]; homeNetwork?: { kind?: string }; error?: string };
        if (!response.ok) throw new Error(payload.error || 'unavailable');
        const kind = payload.homeNetwork?.kind;
        if (!cancelled) setState({
          devices: payload.devices ?? [],
          homeNetwork: kind === 'wired' || kind === 'wireless' || kind === 'none' ? kind : 'unknown',
          loading: false,
          error: Boolean(payload.error),
        });
      })
      .catch(() => { if (!cancelled) setState({ devices: [], homeNetwork: null, loading: false, error: true }); });
    return () => { cancelled = true; };
  }, [enabled, round]);
  const reload = useCallback(() => setRound((value) => value + 1), []);
  return { ...state, reload };
}

/** The line under "Join your home network". */
export function useHomeNetworkHint() {
  const t = useTranslations('marketStore');
  return (options: { app: string; reason: string; refused: boolean; kind: HomeNetworkKind | null }) => {
    if (options.refused) return t('devices.joinHomeRefused', { app: options.app });
    if (options.kind === 'wireless') return t('devices.joinHomeWifi');
    if (options.kind === 'none') return t('devices.joinHomeNoNetwork');
    if (options.kind === 'unknown') return t('devices.joinHomeUnknown');
    return t('devices.joinHomeHint', { reason: options.reason.trim(), app: options.app });
  };
}

/** The line under "Can reach devices on your home network". */
export function useLanAccessHint() {
  const t = useTranslations('marketStore');
  return (options: { app: string; asks: boolean; reason?: string | null; joined?: boolean; old?: boolean }) => {
    if (options.joined) return t('devices.lanAccessJoined', { app: options.app });
    const why = options.asks
      ? (options.reason?.trim() || t('devices.lanAccessAsks', { app: options.app }))
      : t('devices.lanAccessOff', { app: options.app });
    const old = options.old ? ` ${t('devices.lanAccessOld', { app: options.app })}` : '';
    return `${why}${old} ${t('devices.lanAccessKept', { app: options.app })}`;
  };
}

/**
 * A home network refusal from the API (`code`) in the owner's language; null for any other error, which keeps
 * the API's own words.
 */
export function useHomeNetworkError() {
  const t = useTranslations('marketStore');
  return (code: unknown, app: string): string | null => {
    if (code === 'home-network-wireless') return t('devices.joinHomeWifi');
    if (code === 'home-network-none') return t('devices.joinHomeNoNetwork');
    if (code === 'home-network-unknown') return t('devices.joinHomeUnknown');
    if (code === 'home-network-refused') return t('devices.joinHomeRefused', { app });
    return null;
  };
}

/** One USB device the app takes: its label, the picker and what to do when nothing is plugged in. */
export function UsbSlotPicker({ slot, app, host, value, onChange, disabled, noneLabel }: {
  slot: Pick<Slot, 'name' | 'label' | 'kind'> & { match?: Slot['match'] };
  app: string;
  host: HostDevices;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** "Pick later" in the install dialog, "None" in the settings. */
  noneLabel: string;
}) {
  const t = useTranslations('marketStore');
  const choices = usbChoices(slot, host.devices);
  const id = `usb-${slot.name}`;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Usb className="h-3.5 w-3.5 text-muted-foreground" aria-hidden />{slot.label}
        </label>
        <Button type="button" variant="ghost" size="sm" className="h-8 gap-1.5 px-2 text-[13px] pointer-coarse:h-11"
          onClick={host.reload} disabled={host.loading}>
          {host.loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <RefreshCw className="h-3.5 w-3.5" aria-hidden />}
          {t('devices.usbLookAgain')}
        </Button>
      </div>
      <Select value={value} onValueChange={onChange} disabled={disabled || host.loading}>
        <SelectTrigger id={id}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={NO_DEVICE}>{noneLabel}</SelectItem>
          {choices.map((choice) => (
            <SelectItem key={choice.value} value={choice.value}>
              {choice.matches ? choice.label : t('devices.usbOther', { device: choice.label, app })}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        {host.error ? t('devices.usbLoadFailed') : choices.length === 0 ? `${t('devices.usbNoDevices')} ${t('devices.usbHint')}` : t('devices.usbHint')}
      </p>
    </div>
  );
}

/** The app's settings: home network reach, the home network switch with its address, and its USB devices (Settings → Apps → app). */
export function AppDevices({ appId, appName }: { appId: string; appName: string }) {
  const t = useTranslations('marketStore');
  const hint = useHomeNetworkHint();
  const homeNetworkError = useHomeNetworkError();
  const lanAccessHint = useLanAccessHint();
  const [status, setStatus] = useState<AppDeviceStatus | null>(null);
  const [networkStatus, setNetwork] = useState<AppLanAccessStatus | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const gpu = useAppGpu(appId);
  const wantsDevices = Boolean(status && (status.lan || status.usb.length)) || Boolean(gpu.status);
  const host = useHostDevices(Boolean(status?.usb.length));

  const load = useCallback(() => {
    authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/devices`)
      .then(async (response) => { if (response.ok) setStatus(await response.json()); })
      .catch(() => { /* nothing is shown */ });
    authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/network`)
      .then(async (response) => { if (response.ok) setNetwork(await response.json()); })
      .catch(() => { /* nothing is shown */ });
  }, [appId]);
  useEffect(load, [load]);

  // "Can reach devices on your home network": applied at once, no restart.
  const changeLanAccess = async (lanAccess: boolean) => {
    setPending(true);
    setError('');
    try {
      const response = await authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/network`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lanAccess }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || response.statusText);
      setNetwork(payload as AppLanAccessStatus);
    } catch (failure) {
      setError(t('devices.saveFailed', { error: failure instanceof Error ? failure.message : String(failure) }));
    } finally {
      setPending(false);
    }
  };

  const change = async (body: { joinHomeNetwork?: boolean; usb?: Record<string, string | null> }) => {
    setPending(true);
    setError('');
    try {
      const response = await authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/devices`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(homeNetworkError(payload.code, appName) ?? (payload.error || response.statusText));
      setStatus(payload as AppDeviceStatus);
      host.reload();
      // Joining or leaving the home network changes what the reach row says.
      if (body.joinHomeNetwork !== undefined) load();
    } catch (failure) {
      setError(t('devices.saveFailed', { error: failure instanceof Error ? failure.message : String(failure) }));
    } finally {
      setPending(false);
    }
  };

  // An away-from-home app has its own "Your whole home network" switch (app-remote-access.tsx).
  const network = networkStatus?.awayFromHome ? null : networkStatus;
  if (!network && !wantsDevices) return null;
  const lan = status?.lan ?? null;
  return (
    <AppSection id="devices" title={t('devices.title')}>
      <div className={groupClass}>
        {network && (
          <div className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">
                {network.joined ? t('devices.lanAccessOnHome') : t('devices.lanAccess')}
              </p>
              <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
                {lanAccessHint({ app: appName, asks: network.asks, reason: network.reason, joined: network.joined,
                  old: !network.recorded && network.lanAccess })}
              </p>
            </div>
            {!network.joined && (
              <Switch className="shrink-0" checked={network.lanAccess} disabled={pending || network.internet === null}
                onCheckedChange={(enabled) => void changeLanAccess(enabled)} aria-label={t('devices.lanAccess')} />
            )}
          </div>
        )}
        {lan && (
          <div className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{t('devices.joinHome')}</p>
              <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
                {hint({ app: appName, reason: lan.reason, refused: lan.refused, kind: lan.homeNetwork.kind })}
                {' '}{t('devices.joinHomeRestart', { app: appName })}
              </p>
              {lan.enabled && (
                <p className="mt-1 text-[13px] text-foreground">
                  {lan.address ? t('devices.lanAddress', { address: lan.address }) : t('devices.lanNoAddress', { app: appName })}
                </p>
              )}
            </div>
            <Switch className="shrink-0" checked={lan.enabled}
              disabled={pending || lan.refused || (!lan.enabled && lan.homeNetwork.kind !== 'wired')}
              onCheckedChange={(enabled) => void change({ joinHomeNetwork: enabled })} aria-label={t('devices.joinHome')} />
          </div>
        )}
        {gpu.status && (
          <AppGpuRow status={gpu.status} appName={appName} pending={gpu.pending} onChange={(on) => void gpu.change(on)} />
        )}
        {(status?.usb ?? []).map((slot) => (
          <div key={slot.name} className="min-w-0 space-y-2 px-4 py-3.5">
            <UsbSlotPicker slot={slot} app={appName} host={host}
              value={slot.assigned?.present ? slot.assigned.value : NO_DEVICE}
              onChange={(value) => void change({ usb: { [slot.name]: value === NO_DEVICE ? null : value } })}
              disabled={pending} noneLabel={t('devices.usbNone')} />
            {slot.assigned && !slot.assigned.present && (
              <Alert><AlertDescription>{t('devices.usbMissing', { device: slot.assigned.product || slot.label, app: appName })}</AlertDescription></Alert>
            )}
          </div>
        ))}
      </div>
      {pending && <p className="mt-2 flex items-center gap-1.5 text-[13px] text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t('devices.saving')}</p>}
      {error && <p role="alert" className="mt-2 text-[13px] text-destructive">{error}</p>}
      {gpu.error && <p role="alert" className="mt-2 text-[13px] text-destructive">{gpu.error}</p>}
    </AppSection>
  );
}
