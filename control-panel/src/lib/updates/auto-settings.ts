/**
 * Automatic updates: the box's settings and its update window.
 *
 * youeye.yaml holds a top-level `timezone` (an IANA name, the box's time zone) and an optional block
 * `updates: { system, apps, window: { start, end }, notice_shown }`. Every key is optional: absent `system`/`apps`
 * means on, an absent window 03:00–05:00 box time, an absent zone UTC. Spine's nightly System job reads the same
 * block (spine/internal/autoupdate); the Control Panel writes it through PATCH /api/config.
 */

import { existsSync, readFileSync } from 'fs';
import { parse } from 'yaml';
import { spineClient } from '@/lib/spine/client';

export interface UpdateWindow { start: string; end: string }

export interface AutoUpdateSettings {
  /** The box's time zone ("UTC" when none is set). */
  timezone: string;
  /** Whether a zone was set at all (setup or the first start of this release set it). */
  timezoneSet: boolean;
  system: boolean;
  apps: boolean;
  window: UpdateWindow;
  noticeShown: boolean;
}

export interface AutoUpdateChange {
  system?: boolean;
  apps?: boolean;
  window?: UpdateWindow;
  noticeShown?: boolean;
  timezone?: string;
}

/** The block as stored: only the keys someone set. */
interface StoredBlock { system?: boolean; apps?: boolean; window?: UpdateWindow; notice_shown?: boolean }

export const DEFAULT_WINDOW: UpdateWindow = { start: '03:00', end: '05:00' };

export { APP_AUTO_UPDATES_AVAILABLE } from '@/lib/updates/flags';
const CONFIG_PATH = '/var/lib/youeye/config/youeye.yaml';

/** "HH:MM" (24-hour) as minutes after midnight, or null. */
export function parseClock(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour <= 23 && minute <= 59 ? hour * 60 + minute : null;
}

function clock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** A window of two different "HH:MM" times, normalised to two digits each; null when it can't be used. */
export function normalizeWindow(value: unknown): UpdateWindow | null {
  if (!value || typeof value !== 'object') return null;
  const start = parseClock((value as UpdateWindow).start);
  const end = parseClock((value as UpdateWindow).end);
  if (start === null || end === null || start === end) return null;
  return { start: clock(start), end: clock(end) };
}

/** Whether the runtime knows a zone by this IANA name ("Local" and empty names are refused, as Spine does). */
let knownZones: Set<string> | undefined;

/**
 * A zone name both the Control Panel and Spine read: an IANA name the platform knows. Intl alone also takes offsets
 * ("+05:00") and other spellings Spine's zone database refuses, which would put the window in UTC there.
 */
export function validTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone === 'Local' || zone.length > 64 || !/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(zone)) return false;
  try {
    const resolved = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
    knownZones ??= new Set(typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []);
    return zone === 'UTC' || knownZones.has(zone) || resolved === zone;
  } catch {
    return false;
  }
}

function storedBlock(raw: Record<string, unknown>): StoredBlock {
  const block = raw.updates;
  return block && typeof block === 'object' && !Array.isArray(block) ? block as StoredBlock : {};
}

/** youeye.yaml's `timezone` as written (a Spine without the key keeps it under `extra`), or '' when none is set. */
function configuredTimezone(raw: Record<string, unknown>): string {
  const extra = raw.extra && typeof raw.extra === 'object' ? raw.extra as Record<string, unknown> : {};
  return typeof raw.timezone === 'string' && raw.timezone.trim() ? raw.timezone.trim()
    : typeof extra.timezone === 'string' && extra.timezone.trim() ? extra.timezone.trim() : '';
}

/** The settings with the defaults filled in, from youeye.yaml's content (as GET /api/config returns it). */
export function settingsFromConfig(raw: Record<string, unknown>): AutoUpdateSettings {
  const block = storedBlock(raw);
  const zone = configuredTimezone(raw);
  return {
    timezone: validTimeZone(zone) ? zone : 'UTC',
    timezoneSet: zone !== '',
    system: block.system !== false,
    apps: block.apps !== false,
    window: normalizeWindow(block.window) ?? DEFAULT_WINDOW,
    noticeShown: block.notice_shown === true,
  };
}

async function readRawConfig(): Promise<Record<string, unknown>> {
  try {
    return await spineClient.getConfig();
  } catch (error) {
    // Spine restarting: the file itself (read only) is as good for reading.
    if (!existsSync(CONFIG_PATH)) throw error;
    const parsed = parse(readFileSync(CONFIG_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object') throw error;
    return parsed as Record<string, unknown>;
  }
}

export async function readAutoUpdateSettings(): Promise<AutoUpdateSettings> {
  return settingsFromConfig(await readRawConfig());
}

// ─── The zone apps get ─────────────────────────────────────────────────────────────────────────────────────

/**
 * The zone apps get (`${platform.timezone}`, `YOUEYE_TIMEZONE`): youeye.yaml's `timezone` when it is a zone Spine
 * knows, else the host's /etc/timezone as it stands (the Control Panel container's, UTC on every box: what apps got
 * before the box had a zone, so a box without one restarts no app for this), else UTC.
 */
export function platformTimezone(raw: Record<string, unknown>, hostZone: string | null): string {
  const zone = configuredTimezone(raw);
  const host = hostZone?.trim() || 'UTC';
  if (!validTimeZone(zone)) return host;
  // The host's zone spelled another way (`UTC` set, `Etc/UTC` on the host): the host's spelling, which the apps
  // installed before already hold, so none restarts for a zone that is the same.
  return sameZone(zone, host) ? host : zone;
}

function sameZone(a: string, b: string): boolean {
  try {
    const canonical = (zone: string) => new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
    return canonical(a) === canonical(b);
  } catch {
    return false;
  }
}

function readHostTimezone(): string | null {
  try {
    return readFileSync('/etc/timezone', 'utf8');
  } catch {
    return null;
  }
}

/**
 * `platformTimezone` from settings already read (`readAutoUpdateSettings`), without reading youeye.yaml again: the
 * timezone job's minute tick hands it to the dashboard.
 */
export function platformTimezoneOf(settings: Pick<AutoUpdateSettings, 'timezone' | 'timezoneSet'>): string {
  return platformTimezone(settings.timezoneSet ? { timezone: settings.timezone } : {}, readHostTimezone());
}

/** `platformTimezone` of the box as it is now: Spine's config (the file while Spine restarts), else the host's zone. */
export async function readPlatformTimezone(): Promise<string> {
  let raw: Record<string, unknown> = {};
  try {
    raw = await readRawConfig();
  } catch (error) {
    console.warn('[platform-env] youeye.yaml could not be read; apps get the host\'s time zone:', error instanceof Error ? error.message : error);
  }
  return platformTimezone(raw, readHostTimezone());
}

// One count per process, also when Next bundles this module more than once (the settings route and the jobs).
const writesKey = Symbol.for('youeye.timezone-writes');
const writes = globalThis as typeof globalThis & { [writesKey]?: number };

/**
 * Counts the zone writes of this Control Panel (Settings → Updates, setup, the first start's zone): the platform
 * context (`getPlatformContext`) drops its cached zone when the count moves, so an install right after a change
 * renders the new zone.
 */
export function timezoneWriteCount(): number {
  return writes[writesKey] ?? 0;
}

export function noteTimezoneWritten(): void {
  writes[writesKey] = (writes[writesKey] ?? 0) + 1;
}

/**
 * Applies a change. The stored block keeps the keys nobody changed (an absent key keeps following its default);
 * Spine refuses an unknown zone or a window it could not use.
 */
export async function writeAutoUpdateSettings(change: AutoUpdateChange): Promise<AutoUpdateSettings> {
  if (change.timezone !== undefined && !validTimeZone(change.timezone)) throw new Error('Unknown time zone');
  let window: UpdateWindow | undefined;
  if (change.window !== undefined) {
    window = normalizeWindow(change.window) ?? undefined;
    if (!window) throw new Error('The window needs two different times like 03:00');
  }
  const raw = await spineClient.getConfig();
  const block: StoredBlock = { ...storedBlock(raw) };
  if (change.system !== undefined) block.system = change.system;
  if (change.apps !== undefined) block.apps = change.apps;
  if (window) block.window = window;
  if (change.noticeShown !== undefined) block.notice_shown = change.noticeShown;
  const patch: Record<string, unknown> = {};
  if (change.system !== undefined || change.apps !== undefined || window || change.noticeShown !== undefined) patch.updates = block;
  if (change.timezone !== undefined) patch.timezone = change.timezone;
  if (Object.keys(patch).length > 0) {
    try {
      await spineClient.patchConfig(patch);
    } finally {
      // A write that failed late may still have landed: the next read asks Spine again.
      if (change.timezone !== undefined) noteTimezoneWritten();
    }
  }
  return readAutoUpdateSettings();
}

// ─── Box time ──────────────────────────────────────────────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock fields of an instant in a zone. */
export function zonedFields(at: Date, zone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(zone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(at).map(part => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second) };
}

function offsetAt(instant: number, zone: string): number {
  const f = zonedFields(new Date(instant), zone);
  return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second) - Math.floor(instant / 1000) * 1000;
}

/**
 * The instant of a wall-clock time in a zone (day may overflow, as Date.UTC allows). A time a daylight-saving change
 * skips moves later by the skipped amount, as Spine's time.Date does.
 */
export function zonedTime(year: number, month: number, day: number, hour: number, minute: number, zone: string): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  const before = offsetAt(wall, zone);
  const first = wall - before;
  const after = offsetAt(first, zone);
  if (after === before) return new Date(first);
  const second = wall - after;
  if (offsetAt(second, zone) === after) return new Date(second);
  // No instant shows this wall time (the clocks went forward over it): the offset before the change applies.
  return new Date(wall - Math.min(before, after));
}

/**
 * Places now against the window in the zone: inside, and that window (or else the next one). The window keeps its
 * clock times across a daylight-saving change, so it is an hour shorter or longer that night. The night is the
 * box-time date the window starts on (Spine names its holds by it).
 */
export function windowAt(now: Date, window: UpdateWindow, zone: string): { inside: boolean; start: Date; end: Date; remainingMs: number; night: string } {
  const normalized = normalizeWindow(window) ?? DEFAULT_WINDOW;
  const startMinutes = parseClock(normalized.start)!;
  const endMinutes = parseClock(normalized.end)!;
  const today = zonedFields(now, zone);
  const span = (offset: number) => {
    const start = zonedTime(today.year, today.month, today.day + offset, Math.floor(startMinutes / 60), startMinutes % 60, zone);
    const endDay = today.day + offset + (endMinutes <= startMinutes ? 1 : 0);
    const end = zonedTime(today.year, today.month, endDay, Math.floor(endMinutes / 60), endMinutes % 60, zone);
    return { start, end };
  };
  const night = (start: Date) => {
    const f = zonedFields(start, zone);
    return `${f.year}-${String(f.month).padStart(2, '0')}-${String(f.day).padStart(2, '0')}`;
  };
  for (const offset of [-1, 0]) {
    const { start, end } = span(offset);
    if (now >= start && now < end) return { inside: true, start, end, remainingMs: end.getTime() - now.getTime(), night: night(start) };
  }
  let next = span(0);
  if (now >= next.start) next = span(1);
  return { inside: false, start: next.start, end: next.end, remainingMs: 0, night: night(next.start) };
}

export function isInsideWindow(now: Date, settings: Pick<AutoUpdateSettings, 'window' | 'timezone'>): boolean {
  return windowAt(now, settings.window, settings.timezone).inside;
}
