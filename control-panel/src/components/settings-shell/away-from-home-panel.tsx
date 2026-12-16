'use client';

/**
 * Settings → Network → Away from home: the apps that let phones and laptops reach the box from outside home
 * (Tailscale, NetBird, Pangolin), each with its state and a link to its settings; with none, where to get one.
 */

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { groupClass } from '@/components/settings-shell/app-section';
import type { RemoteAccessAppLine } from '@/lib/market/remote-access';

export const AWAY_FROM_HOME_MARKET = '/market?category=away-from-home';

export function AwayFromHomePanel() {
  const t = useTranslations('awayFromHome');
  const [apps, setApps] = useState<RemoteAccessAppLine[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  // State is set only once the answer is in (the first read runs from an effect); a click marks itself first.
  const read = useCallback(() => {
    fetch('/api/market/remote-access', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('unavailable');
        setApps(((await response.json()) as { apps: RemoteAccessAppLine[] }).apps);
        setFailed(false);
      })
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  }, []);
  useEffect(read, [read]);
  const load = () => { setLoading(true); read(); };

  const stateText = (state: RemoteAccessAppLine['state']) => t(`network.state.${state}`);

  return (
    <div className="space-y-4">
      <p className="max-w-[65ch] text-sm text-muted-foreground">{t('network.intro')}</p>
      {apps === null ? (
        failed ? (
          <div className="space-y-2">
            <p className="text-[13px] text-muted-foreground">{t('network.loadFailed')}</p>
            <Button type="button" variant="outline" size="sm" onClick={load}>{t('checkAgain')}</Button>
          </div>
        ) : (
          <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />{t('network.loading')}</p>
        )
      ) : apps.length === 0 ? (
        <div className="space-y-3">
          <p className="text-sm text-foreground">{t('network.none')}</p>
          <Button asChild size="sm"><Link href={AWAY_FROM_HOME_MARKET}>{t('network.getApp')}</Link></Button>
        </div>
      ) : (
        <>
          <ul className={groupClass}>
            {apps.map((app) => (
              <li key={app.appId}>
                <Link href={`/settings/apps/${encodeURIComponent(app.appId)}#away-from-home`}
                  className="flex min-w-0 items-center justify-between gap-4 px-4 py-3.5 hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-foreground">{app.name}</span>
                    <span className={`mt-0.5 block text-[13px] ${app.state === 'connected' ? 'text-muted-foreground' : 'text-foreground'}`}>{stateText(app.state)}</span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={loading} onClick={load}>
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}{t('checkAgain')}
            </Button>
            <Button asChild variant="ghost" size="sm"><Link href={AWAY_FROM_HOME_MARKET}>{t('network.another')}</Link></Button>
          </div>
        </>
      )}
    </div>
  );
}
