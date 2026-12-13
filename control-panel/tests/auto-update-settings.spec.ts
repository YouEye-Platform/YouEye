import test from 'node:test';
import assert from 'node:assert/strict';
import { spineClient } from '../src/lib/spine/client';
import {
  DEFAULT_WINDOW, isInsideWindow, normalizeWindow, platformTimezone, readAutoUpdateSettings, settingsFromConfig, timezoneWriteCount,
  validTimeZone, windowAt, writeAutoUpdateSettings, zonedTime,
} from '../src/lib/updates/auto-settings';

test('an absent block means on, 03:00–05:00, UTC', () => {
  assert.deepEqual(settingsFromConfig({ site_name: 'Home' }), {
    timezone: 'UTC', timezoneSet: false, system: true, apps: true, window: DEFAULT_WINDOW, noticeShown: false,
  });
});

test('the stored block and zone are read, bad values fall back to their defaults', () => {
  assert.deepEqual(settingsFromConfig({ timezone: 'Europe/Berlin', updates: { system: false, window: { start: '1:30', end: '02:45' }, notice_shown: true } }), {
    timezone: 'Europe/Berlin', timezoneSet: true, system: false, apps: true, window: { start: '01:30', end: '02:45' }, noticeShown: true,
  });
  const bad = settingsFromConfig({ timezone: 'Mars/Olympus', updates: { window: { start: '03:00', end: '03:00' }, apps: 'no' } });
  assert.equal(bad.timezone, 'UTC');
  assert.equal(bad.timezoneSet, true);
  assert.deepEqual(bad.window, DEFAULT_WINDOW);
  assert.equal(bad.apps, true);
  // A Spine without the key keeps a string under extra.
  assert.equal(settingsFromConfig({ extra: { timezone: 'Asia/Tokyo' } }).timezone, 'Asia/Tokyo');
});

test('zones and windows are validated', () => {
  assert.equal(validTimeZone('Australia/Melbourne'), true);
  for (const zone of ['UTC', 'America/New_York', 'Asia/Calcutta']) assert.equal(validTimeZone(zone), true, zone);
  // Offsets and other spellings Intl takes but Spine's zone database does not.
  for (const zone of ['', 'Local', 'Mars/Olympus', '+05:00', '-0800', 'australia/melbourne', '../etc/passwd', 5, null]) assert.equal(validTimeZone(zone), false, String(zone));
  assert.deepEqual(normalizeWindow({ start: '23:00', end: '1:00' }), { start: '23:00', end: '01:00' });
  for (const window of [{ start: '24:00', end: '01:00' }, { start: '03:00', end: '03:00' }, { start: '3am', end: '05:00' }, null]) {
    assert.equal(normalizeWindow(window), null);
  }
});

const at = (zone: string, y: number, mo: number, d: number, h: number, mi: number) => zonedTime(y, mo, d, h, mi, zone);

test('the window is box time, across midnight', () => {
  const zone = 'Australia/Melbourne';
  // 03:30 in Melbourne in December is 16:30 UTC the day before.
  const inside = windowAt(new Date('2026-12-10T16:30:00Z'), DEFAULT_WINDOW, zone);
  assert.equal(inside.inside, true);
  assert.equal(inside.start.toISOString(), '2026-12-10T16:00:00.000Z');
  assert.equal(inside.remainingMs, 90 * 60_000);
  assert.equal(inside.night, '2026-12-11');
  assert.equal(isInsideWindow(new Date('2026-12-10T16:30:00Z'), { window: DEFAULT_WINDOW, timezone: 'UTC' }), false);
  const after = windowAt(at(zone, 2026, 12, 11, 5, 0), DEFAULT_WINDOW, zone);
  assert.equal(after.inside, false);
  assert.equal(after.start.getTime(), at(zone, 2026, 12, 12, 3, 0).getTime());
  const late = { start: '23:00', end: '01:00' };
  const past = windowAt(at('Asia/Tokyo', 2026, 3, 2, 0, 30), late, 'Asia/Tokyo');
  assert.equal(past.inside, true);
  assert.equal(past.night, '2026-03-01');
  assert.equal(past.remainingMs, 30 * 60_000);
  assert.equal(windowAt(at('Asia/Tokyo', 2026, 3, 2, 1, 0), late, 'Asia/Tokyo').inside, false);
});

test('the window keeps its clock times across a daylight-saving change', () => {
  // Berlin, 2026-03-29: 02:00 becomes 03:00. A 02:00–04:00 window is an hour long and starts at 03:00 CEST.
  const spring = windowAt(new Date('2026-03-29T01:10:00Z'), { start: '02:00', end: '04:00' }, 'Europe/Berlin');
  assert.equal(spring.inside, true);
  assert.equal(spring.start.toISOString(), '2026-03-29T01:00:00.000Z');
  assert.equal(spring.end.getTime() - spring.start.getTime(), 60 * 60_000);
  // 2026-10-25: 03:00 becomes 02:00. 01:00–04:00 spans four hours.
  const autumn = windowAt(new Date('2026-10-25T00:30:00Z'), { start: '01:00', end: '04:00' }, 'Europe/Berlin');
  assert.equal(autumn.inside, true);
  assert.equal(autumn.end.getTime() - autumn.start.getTime(), 4 * 60 * 60_000);
  // New York, 2026-03-08: 02:30 does not exist and moves to 03:30 EDT.
  assert.equal(zonedTime(2026, 3, 8, 2, 30, 'America/New_York').toISOString(), '2026-03-08T07:30:00.000Z');
});

test('a change keeps the keys nobody changed and goes through PATCH /api/config', async (t) => {
  let config: Record<string, unknown> = { site_name: 'Home', updates: { apps: false, notice_shown: true } };
  const patches: Record<string, unknown>[] = [];
  t.mock.method(spineClient, 'getConfig', async () => config);
  t.mock.method(spineClient, 'patchConfig', async (patch: Record<string, unknown>) => {
    patches.push(patch);
    config = { ...config, ...patch };
    return { status: 'updated', config: config as never };
  });
  const after = await writeAutoUpdateSettings({ system: false, window: { start: '1:00', end: '2:00' }, timezone: 'Europe/Paris' });
  assert.deepEqual(patches, [{ updates: { apps: false, notice_shown: true, system: false, window: { start: '01:00', end: '02:00' } }, timezone: 'Europe/Paris' }]);
  assert.equal(after.system, false);
  assert.equal(after.apps, false);
  assert.equal(after.timezone, 'Europe/Paris');
  assert.deepEqual(await readAutoUpdateSettings(), after);
  await assert.rejects(writeAutoUpdateSettings({ timezone: 'Mars/Olympus' }), /Unknown time zone/);
  await assert.rejects(writeAutoUpdateSettings({ window: { start: '03:00', end: '03:00' } }), /two different times/);
  assert.equal(patches.length, 1);
  // Only the zone: the block is not written.
  const writes = timezoneWriteCount();
  await writeAutoUpdateSettings({ timezone: 'UTC' });
  assert.deepEqual(patches[1], { timezone: 'UTC' });
  // A zone write is counted (the platform context reads the zone again); a write without one is not.
  assert.equal(timezoneWriteCount(), writes + 1);
  await writeAutoUpdateSettings({ system: true });
  assert.equal(timezoneWriteCount(), writes + 1);
});

test('the zone apps get: youeye.yaml\'s when Spine knows it, else the host\'s, else UTC', () => {
  assert.equal(platformTimezone({ timezone: 'Europe/Prague' }, 'UTC\n'), 'Europe/Prague');
  assert.equal(platformTimezone({ extra: { timezone: 'Asia/Tokyo' } }, null), 'Asia/Tokyo');
  // No zone, or one Spine would refuse: the host's /etc/timezone as it stands, as before this release (apps hold
  // it from their install, so it must not change spelling).
  assert.equal(platformTimezone({}, 'America/Chicago\n'), 'America/Chicago');
  assert.equal(platformTimezone({ timezone: 'Mars/Olympus' }, 'Etc/UTC\n'), 'Etc/UTC');
  assert.equal(platformTimezone({ timezone: '+05:00' }, null), 'UTC');
  assert.equal(platformTimezone({ timezone: '' }, ' \n'), 'UTC');
  // UTC set (the first start's zone for an admin without one) is the host's Etc/UTC: its spelling, so the apps that
  // hold it are not restarted for the same zone.
  assert.equal(platformTimezone({ timezone: 'UTC' }, 'Etc/UTC\n'), 'Etc/UTC');
  assert.equal(platformTimezone({ timezone: 'Etc/UTC' }, 'Etc/UTC\n'), 'Etc/UTC');
  assert.equal(platformTimezone({ timezone: 'UTC' }, null), 'UTC');
  assert.equal(platformTimezone({ timezone: 'Europe/London' }, 'Etc/UTC\n'), 'Europe/London');
});

test('platformTimezoneOf: the zone apps get, from settings already read (the dashboard gets it every minute)', async () => {
  const { platformTimezoneOf } = await import('../src/lib/updates/auto-settings');
  const { readFileSync } = await import('node:fs');
  let host: string | null = null;
  try { host = readFileSync('/etc/timezone', 'utf8'); } catch { /* none here */ }
  assert.equal(platformTimezoneOf({ timezone: 'Europe/Berlin', timezoneSet: true }), platformTimezone({ timezone: 'Europe/Berlin' }, host));
  assert.equal(platformTimezoneOf({ timezone: 'UTC', timezoneSet: false }), platformTimezone({}, host));
  assert.equal(platformTimezoneOf({ timezone: 'Australia/Melbourne', timezoneSet: true }), 'Australia/Melbourne');
});
