'use client';

/**
 * The apps part of Settings → Updates (rendered by `updates-client.tsx` between YouEye and "Recently updated"): the
 * server's "Install app updates automatically" switch, how many apps update by themselves tonight, and the app updates
 * that wait for the owner (held because they need a person, or failed and not tried again), each with its reason and
 * the way to update it.
 */

import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { needsAttention, shownAutoUpdateVersion, useAutoUpdateOverview, useAutoUpdateStandingText } from '@/components/market/auto-update-standing';

const SETTINGS_API = '/settings/api/settings/updates';

async function csrfToken(): Promise<string> {
  const body = await fetch('/settings/api/auth/csrf', { cache: 'no-store' }).then((response) => response.json());
  return String(body.csrfToken ?? '');
}

export function AppAutoUpdatesSection({ initialApps }: { initialApps: boolean | null }) {
  const t = useTranslations('appAutoUpdates');
  const standingText = useAutoUpdateStandingText();
  const { overview, reload } = useAutoUpdateOverview();
  const [apps, setApps] = useState<boolean | null>(initialApps);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null);
  const on = apps ?? overview?.apps ?? null;

  async function save(next: boolean) {
    setSaving(true);
    setStatus(null);
    try {
      const response = await fetch(SETTINGS_API, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': await csrfToken() },
        body: JSON.stringify({ apps: next }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || typeof body?.settings?.apps !== 'boolean') throw new Error();
      setApps(body.settings.apps);
      setStatus({ text: body.settings.apps ? t('boxTurnedOn') : t('boxTurnedOff'), error: false });
      await reload();
    } catch {
      setStatus({ text: t('saveFailed'), error: true });
    } finally {
      setSaving(false);
    }
  }

  // The apps only: the parts of the System follow the YouEye switch and show on their rows in Settings → Apps.
  const appItems = overview?.items.filter((item) => !item.part) ?? [];
  const tonight = on ? appItems.filter((item) => item.standing === 'due').length : 0;
  const waiting = on ? appItems.filter(needsAttention) : [];
  return (
    <section className="settings-section" aria-labelledby="updates-apps">
      <h2 id="updates-apps" className="settings-section-title">{t('sectionTitle')}</h2>
      <div className="settings-group">
        <label className="settings-item">
          <span className="settings-item-text">
            <span className="settings-item-label">{t('boxSwitchLabel')}</span>
            <span className="settings-item-hint">{t('boxSwitchHint')}</span>
          </span>
          {saving && <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />}
          <Switch checked={on ?? false} disabled={on === null || saving} aria-label={t('boxSwitchLabel')}
            onCheckedChange={(next) => void save(next)} />
        </label>
        {waiting.map((item) => (
          <div key={item.appId} className="settings-item">
            <span className="settings-item-text">
              <span className="settings-item-label [overflow-wrap:anywhere]">
                {item.name}
                {item.version && <span className="font-normal text-muted-foreground tabular-nums"> {shownAutoUpdateVersion(item, item.from)} → {shownAutoUpdateVersion(item, item.version)}</span>}
              </span>
              <span className="settings-item-hint [overflow-wrap:anywhere]">{standingText(item)}</span>
            </span>
            <Button variant="outline" size="sm" className="shrink-0" asChild>
              <Link href="/settings/apps#updates">{t('update')}</Link>
            </Button>
          </div>
        ))}
      </div>
      <p role="status" className={`settings-note empty:hidden ${status?.error ? 'text-destructive' : ''}`}>{status?.text ?? ''}</p>
      {tonight > 0 && <p className="settings-note">{t('tonightCount', { count: tonight })}</p>}
    </section>
  );
}
