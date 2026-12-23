'use client';

/**
 * "Uses the GPU": the install dialog's row and the switch in the app's settings.
 *
 * - On a box with a GPU (AMD or Intel) the switch starts on and says what the app does with it.
 * - On a box without one it is off and locked: "This box has no GPU; <app> uses the processor". An app that needs a
 *   GPU cannot be installed there.
 * - When the box could not tell (a passing failure), the install decides by itself.
 * - On a box with less memory than a container needs to use the GPU (`gpu.memory`), the line says which use stays on
 *   the processor (Immich's machine learning on a 4 GB box).
 */

import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { notYet, UNREAD, useLostAnswer, useReads, useWhileWaiting } from '@/components/settings-shell/section-reads';
import { authenticatedFetch } from '@/lib/api-client';
import type { AppGpuStatus } from '@/lib/market/app-gpu';

export type GpuVendorName = 'amd' | 'intel';

/** The box's GPU apps use: `null` none, `undefined` not known (still loading, or the box could not tell). */
export interface HostGpuView {
  gpu: { vendor: GpuVendorName; product?: string } | null | undefined;
  /** The box's memory (MiB), or null when not known. */
  memoryMiB: number | null;
  loading: boolean;
}

/** What stays on the processor of a box with too little memory: what for, and the memory it needs (MiB). */
export interface GpuLowMemory {
  use: Array<'video' | 'compute'>;
  mib: number;
}

/** The app's uses that stay on the processor of this box (`MarketApp.gpu.memory` against the box's memory), or none. */
export function gpuLowMemory(
  memory: { use: Array<'video' | 'compute'>; mib: number } | undefined, boxMemoryMiB: number | null,
): GpuLowMemory | undefined {
  return memory && boxMemoryMiB !== null && boxMemoryMiB < memory.mib ? memory : undefined;
}

/** The box's GPU and memory (`GET /api/system/gpu?with=memory`), read only when `enabled`. */
export function useHostGpu(enabled: boolean): HostGpuView {
  const [state, setState] = useState<HostGpuView>({ gpu: undefined, memoryMiB: null, loading: enabled });
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setState({ gpu: undefined, memoryMiB: null, loading: true });
    authenticatedFetch('/api/system/gpu?with=memory', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('unavailable');
        const payload = await response.json() as { gpus?: Array<{ vendor: string; product?: string; used?: boolean }>; memoryMiB?: unknown };
        const gpus = Array.isArray(payload?.gpus) ? payload.gpus : [];
        const memoryMiB = typeof payload?.memoryMiB === 'number' ? payload.memoryMiB : null;
        const used = gpus.find((gpu) => gpu.used);
        const vendor = used?.vendor === 'amd' || used?.vendor === 'intel' ? used.vendor : null;
        if (!cancelled) {
          setState({ gpu: vendor ? { vendor, ...(used?.product ? { product: used.product } : {}) } : null, memoryMiB, loading: false });
        }
      })
      .catch(() => { if (!cancelled) setState({ gpu: undefined, memoryMiB: null, loading: false }); });
    return () => { cancelled = true; };
  }, [enabled]);
  return state;
}

/** The brand, never translated. */
export function gpuVendorName(vendor: GpuVendorName): string {
  return vendor === 'amd' ? 'AMD' : 'Intel';
}

/** "Intel UHD Graphics 620", or the brand alone when the box gave no product name. */
export function gpuLabel(gpu: { vendor: GpuVendorName; product?: string }): string {
  const brand = gpuVendorName(gpu.vendor);
  if (!gpu.product) return brand;
  return gpu.product.toLowerCase().includes(brand.toLowerCase()) ? gpu.product : `${brand} ${gpu.product}`;
}

/** The line under "Uses the GPU". */
export function useGpuHint() {
  const t = useTranslations('marketStore');
  return (options: {
    app: string; use: Array<'video' | 'compute'>; required?: boolean; gpu: HostGpuView['gpu']; loading?: boolean; lowMemory?: GpuLowMemory;
  }) => {
    if (options.loading) return t('gpu.checking');
    if (options.gpu === undefined) return t('gpu.unknown');
    if (options.gpu === null) return options.required ? t('gpu.neededNone', { app: options.app }) : t('gpu.none', { app: options.app });
    const vendor = gpuVendorName(options.gpu.vendor);
    const held = options.lowMemory?.use ?? [];
    const gb = Math.ceil((options.lowMemory?.mib ?? 0) / 1024);
    const use = options.use.filter((item) => !held.includes(item));
    if (!use.length) return t('gpu.lowMemoryAll', { app: options.app, gb });
    const video = use.includes('video');
    const compute = use.includes('compute');
    const line = video && compute ? t('gpu.hintBoth', { app: options.app, vendor })
      : compute ? t('gpu.hintCompute', { app: options.app, vendor })
        : t('gpu.hintVideo', { app: options.app, vendor });
    if (held.includes('compute')) return `${line} ${t('gpu.lowMemoryCompute', { gb })}`;
    if (held.includes('video')) return `${line} ${t('gpu.lowMemoryVideo', { gb })}`;
    return line;
  };
}

/**
 * The install choice: `gpu` is sent only when the box's GPU is known, so an unknown box lets the install decide
 * (on when it finds a GPU). `blocked`: the app needs a GPU and the box has none.
 */
export function gpuInstallChoice(options: { asks: boolean; required?: boolean; gpu: HostGpuView['gpu']; on: boolean }): {
  fields: { gpu?: boolean }; locked: boolean; checked: boolean; blocked: boolean;
} {
  if (!options.asks) return { fields: {}, locked: true, checked: false, blocked: false };
  if (options.gpu === undefined) return { fields: {}, locked: true, checked: false, blocked: false };
  if (options.gpu === null) return { fields: {}, locked: true, checked: false, blocked: Boolean(options.required) };
  const on = options.required ? true : options.on;
  return { fields: { gpu: on }, locked: Boolean(options.required), checked: on, blocked: false };
}

/** The app's switch in its settings (Settings → Apps → app), inside the devices group. */
export function useAppGpu(appId: string, again = 0): {
  status: AppGpuStatus | null; pending: boolean; error: string; change: (on: boolean) => Promise<void>;
} {
  const t = useTranslations('marketStore');
  const [status, setStatus] = useState<AppGpuStatus | null>(null);
  const [pending, setPending] = useState(false);
  const [unread, setUnread] = useState(false);
  const reads = useReads();
  const [lost, { error = '', unsure }] = useLostAnswer<AppGpuStatus>();
  const load = useCallback(() => {
    const read = reads.begin();
    authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/gpu`)
      .then(async (response) => {
        if (response.ok) {
          const value = await response.json() as AppGpuStatus;
          if (!read.counts()) return;
          setStatus(value);
          lost.seen(value);
        } else if (!read.failed()) return;
        setUnread(!response.ok && notYet(response));
      })
      .catch(() => { if (read.failed()) setUnread(true); }); // (what is shown stays)
  }, [appId, reads, lost]);
  useEffect(load, [load, again]);
  useWhileWaiting((unread || unsure) && !pending, load, { ...UNREAD, again });
  const change = async (on: boolean) => {
    setPending(true);
    lost.begin();
    let response: Response | null = null;
    try {
      response = await authenticatedFetch(`/api/apps/${encodeURIComponent(appId)}/gpu`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || response.statusText);
      reads.changed();
      setStatus(payload as AppGpuStatus);
    } catch (failure) {
      lost.failed({ error: t('devices.saveFailed', { error: failure instanceof Error ? failure.message : String(failure) }), answer: response,
        made: (now) => now.on === on });
      load();
    } finally {
      setPending(false);
    }
  };
  return { status, pending, error, change };
}

export function AppGpuRow({ status, appName, pending, onChange }: {
  status: AppGpuStatus; appName: string; pending: boolean; onChange: (on: boolean) => void;
}) {
  const t = useTranslations('marketStore');
  const hint = useGpuHint();
  const gpu = status.known ? status.host : undefined;
  const locked = pending || !status.host || (status.required && status.on);
  return (
    <div className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5">
      <div className="min-w-0">
        <p className="text-sm font-medium text-foreground">{t('gpu.title')}</p>
        <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
          {hint({ app: appName, use: status.use, required: status.required, gpu,
            lowMemory: status.lowMemory ? { use: status.lowMemory.use, mib: status.lowMemory.neededMiB } : undefined })}
          {status.host && !status.required ? <>{' '}{t('gpu.restart', { app: appName })}</> : null}
        </p>
        {status.on && !status.host && status.known && (
          <p className="mt-1 text-[13px] text-foreground">{t('gpu.onWithoutGpu', { app: appName })}</p>
        )}
      </div>
      {pending ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden /> : null}
      <Switch className="shrink-0" checked={status.active} disabled={locked}
        onCheckedChange={(on) => onChange(on)} aria-label={t('gpu.title')} />
    </div>
  );
}
