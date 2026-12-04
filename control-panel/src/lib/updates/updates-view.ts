/** What Settings → Updates shows (GET and PATCH /api/settings/updates, and the page's first render). */

import { installedRelease } from '@/lib/releases/installed-release';
import { readAutoUpdateSettings, windowAt, type AutoUpdateSettings } from '@/lib/updates/auto-settings';
import { readUpdateHistory } from '@/lib/updates/history';
import { readSystemAutoRecord } from '@/lib/updates/system-auto';

/** How many entries "Recently updated" shows. */
const RECENT = 20;

export interface UpdatesSettingsResponse {
  settings: AutoUpdateSettings;
  /** The window that is open now, or else the next one. */
  nextWindow: { start: string; end: string; inside: boolean };
  history: Awaited<ReturnType<typeof readUpdateHistory>>;
  /** What Spine's nightly System job last did; null before its first night (or on an older Spine). */
  system: {
    lastCheck?: { at: string; result: string; version?: string; message?: string };
    held?: { night: string; code: string; detail?: string; at: string };
    failed: { version: string; result: string; at: string }[];
    current?: { target_version: string; phase: string; started_at: string };
  } | null;
  installedVersion: string | null;
}

export async function describeUpdates(settings?: AutoUpdateSettings): Promise<UpdatesSettingsResponse> {
  const [current, history, record, release] = await Promise.all([
    settings ? Promise.resolve(settings) : readAutoUpdateSettings(),
    readUpdateHistory(),
    readSystemAutoRecord(),
    installedRelease().catch(() => null),
  ]);
  const next = windowAt(new Date(), current.window, current.timezone);
  return {
    settings: current,
    nextWindow: { start: next.start.toISOString(), end: next.end.toISOString(), inside: next.inside },
    history: history.slice(0, RECENT),
    system: record ? {
      ...(record.last_check ? { lastCheck: record.last_check } : {}),
      ...(record.held ? { held: record.held } : {}),
      failed: (record.failed ?? []).map(({ version, result, at }) => ({ version, result, at })),
      ...(record.current ? { current: { target_version: record.current.target_version, phase: record.current.phase, started_at: record.current.started_at } } : {}),
    } : null,
    installedVersion: release?.version ?? null,
  };
}

