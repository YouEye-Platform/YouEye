'use client';

/**
 * Where an app, or a part of the System (Caddy, Pi-hole, PostgreSQL, YouEye AI), stands with the automatic updates at
 * night, in words, for its page, Settings → Apps' update list and Settings → Updates. The data comes from GET /api/market/auto-updates (`lib/market/auto-update/server.ts`).
 */

import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { displayRelease } from '@/lib/version';

export type AutoUpdateStanding = 'off' | 'box-off' | 'pending' | 'held' | 'failed' | 'skipped' | 'due';

export interface AutoUpdateView {
  appId: string;
  /** A part of the System: it follows "Install YouEye updates automatically" (`box-off` when that is off). */
  part?: true;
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
  system: boolean;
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
    if (view.part) {
      switch (view.standing) {
        case 'due': return t('tonight', { version });
        case 'box-off': return t('partManual', { version });
        case 'failed': return t('partFailed', { version });
        case 'held': return view.code === 'recovery-required' ? t('partRecovery', { version }) : t('partHeld', { version });
        case 'skipped': return t('partSkipped', { version });
        default: return null;
      }
    }
    switch (view.standing) {
      case 'due': return t('tonight', { version });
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
          case 'folders-widened': return t('heldFolders', { version });
          case 'folders-refused': return t('heldFoldersRefused', { version });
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
          case 'runtime-busy': return t('failedRuntimeBusy', { version });
          case 'recovery-required': return t('failedRecovery', { version });
          default: return t('failedOther', { version });
        }
      default: return null;
    }
  };
}
