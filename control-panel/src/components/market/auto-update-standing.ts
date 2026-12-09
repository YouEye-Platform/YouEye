'use client';

/**
 * Where an app stands with the nightly automatic app updates, in words, for its page, Settings → Apps' update list
 * and Settings → Updates. The data comes from GET /api/market/auto-updates (`lib/market/auto-update/server.ts`).
 */

import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { displayRelease } from '@/lib/version';

export type AutoUpdateStanding = 'off' | 'box-off' | 'pending' | 'held' | 'failed' | 'skipped' | 'due' | 'waiting';

export interface AutoUpdateView {
  appId: string;
  name: string;
  from: string;
  version: string | null;
  /** A native app, numbered like YouEye: its versions are shown with displayRelease ("0.7"). */
  releaseNumbering?: true;
  standing: AutoUpdateStanding;
  code?: string;
  message?: string;
  at?: string;
}

export interface AutoUpdateOverview {
  apps: boolean;
  window: { start: string; end: string };
  timezone: string;
  tonight: { start: string; end: string };
  items: AutoUpdateView[];
}

/** The overview, read once on mount and again on `reload`; null until read or when it could not be read. */
export function useAutoUpdateOverview(): { overview: AutoUpdateOverview | null; reload: () => Promise<void> } {
  const [overview, setOverview] = useState<AutoUpdateOverview | null>(null);
  const reload = useCallback(async () => {
    try {
      const res = await fetch('/api/market/auto-updates', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data && Array.isArray(data.items)) setOverview(data as AutoUpdateOverview);
    } catch {
      // Without it the lists show what they have; nothing here is needed to update an app by hand.
    }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  return { overview, reload };
}

/** A version of this app as screens show it: YouEye's 0.Y.Z numbering for a native app ("0.7"), else as it is. */
export function shownAutoUpdateVersion(view: Pick<AutoUpdateView, 'releaseNumbering'>, version: string): string {
  return view.releaseNumbering ? displayRelease(version) : version;
}

/** The apps that wait for the owner: held (needs a person) or failed (not tried again). */
export function needsAttention(view: AutoUpdateView): boolean {
  return view.standing === 'held' || view.standing === 'failed';
}

/** The sentence for an app's standing; null where there is nothing to say (switched off, nothing on offer). */
export function useAutoUpdateStandingText(): (view: AutoUpdateView) => string | null {
  const t = useTranslations('appAutoUpdates');
  return (view) => {
    const version = shownAutoUpdateVersion(view, view.version ?? '');
    switch (view.standing) {
      case 'due': return t('tonight', { version });
      case 'waiting': return t('later', { version });
      case 'skipped':
        if (view.code === 'insufficient-recovery-capacity') return t('skipped', { version });
        return view.code === 'image-download-failed' ? t('skippedDownload', { version }) : t('skippedOther', { version });
      case 'pending': return t('pending');
      case 'held':
        switch (view.code) {
          case 'manual-update': return t('heldManual', { version, reason: view.message ?? '' });
          case 'input-required':
          case 'input-invalid': return t('heldInput', { version });
          case 'setup-changed': return t('heldSetup', { version });
          case 'source-changed': return t('heldSource');
          case 'source-not-accepted': return t('heldSourceNotAccepted');
          case 'source-unavailable': return t('heldNoSource');
          case 'skipped-nights-space': return t('heldSkippedNights', { version });
          case 'skipped-nights': return t('heldSkippedNightsOther', { version });
          case 'web-page-changed': return t('heldWebPage', { version });
          default: return t('heldOther', { version });
        }
      case 'failed':
        switch (view.code) {
          case 'rolled-back': return t('failedRolledBack', { version });
          case 'recovery-required': return t('failedRecovery', { version });
          default: return t('failedOther', { version });
        }
      default: return null;
    }
  };
}
