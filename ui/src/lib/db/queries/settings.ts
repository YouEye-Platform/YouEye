import { validateStudioStyle } from "@/lib/studio-style";
/**
 * Settings Database Queries
 *
 * Functions for reading and saving user preferences (theme, background, etc.)
 * and system-wide settings. Stored as JSONB in user_settings / system_settings tables.
 */

import { eq, sql } from "drizzle-orm";
import { db, ensureSchema } from "@/db";
import { userSettings, systemSettings } from "@/db/schema";
import type { SiteNameStyle } from "@/lib/db/queries/branding";
import { locales, defaultLocale } from "@/i18n/config";
import { validTimeZone } from "@/lib/platform-timezone";
import { parsePhoneHome, type PhoneHomeLayout } from "@/lib/phone-home";
import { DEFAULT_BACKGROUND, normalizeBackground, type BackgroundConfig } from "@/components/backgrounds/background-config";
import { parseNotificationsOff, withGroupOff } from "@/lib/notifications/prefs";

/**
 * Get a user's complete settings object.
 * Returns empty object if no settings exist yet.
 */
export async function getUserSettings(
  userId: string
): Promise<Record<string, unknown>> {
  await ensureSchema();
  const rows = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  return (rows[0]?.settings as Record<string, unknown>) ?? {};
}

/**
 * Get only the background portion of user settings: the saved wallpaper as this release reads it
 * (an unknown type, live wallpaper or colour preset reads as the default; background-config.ts).
 */
export async function getUserBackground(userId: string): Promise<BackgroundConfig> {
  const settings = await getUserSettings(userId);
  return settings.background === undefined ? normalizeBackground(DEFAULT_BACKGROUND) : normalizeBackground(settings.background);
}

/**
 * Save background settings for a user.
 * Merges into the existing settings JSONB — won't overwrite other prefs.
 */
export async function saveUserBackground(
  userId: string,
  type: string,
  bgSettings: Record<string, unknown>
) {
  await ensureSchema();

  const existing = await getUserSettings(userId);
  const merged = { ...existing, background: { type, settings: bgSettings } };

  const rows = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  if (rows.length === 0) {
    await db.insert(userSettings).values({
      userId,
      settings: merged,
    });
  } else {
    await db
      .update(userSettings)
      .set({ settings: merged, updatedAt: new Date() })
      .where(eq(userSettings.userId, userId));
  }

  return { type, settings: bgSettings };
}

export async function getUserWordartOverride(
  userId: string
): Promise<SiteNameStyle | null> {
  const settings = await getUserSettings(userId);
  return (settings.wordartOverride as SiteNameStyle) ?? null;
}

export async function saveUserWordartOverride(
  userId: string,
  style: SiteNameStyle
) {
  await ensureSchema();
  const existing = await getUserSettings(userId);
  const merged = { ...existing, wordartOverride: validateStudioStyle(style) };

  const rows = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  if (rows.length === 0) {
    await db.insert(userSettings).values({ userId, settings: merged });
  } else {
    await db
      .update(userSettings)
      .set({ settings: merged, updatedAt: new Date() })
      .where(eq(userSettings.userId, userId));
  }
}

export async function deleteUserWordartOverride(userId: string) {
  await ensureSchema();
  const existing = await getUserSettings(userId);
  const { wordartOverride: _, ...rest } = existing;

  const rows = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  if (rows.length > 0) {
    await db
      .update(userSettings)
      .set({ settings: rest, updatedAt: new Date() })
      .where(eq(userSettings.userId, userId));
  }
}

// ============================================
// System Language (One-Way Bridge)
// ============================================

/**
 * Get system-wide default language from local DB.
 * Returns the stored locale or "en" if not set.
 */
export async function getSystemLanguage(): Promise<string> {
  await ensureSchema();
  const [row] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, "site_language"));

  const lang = row?.value as string | null;
  if (lang && (locales as readonly string[]).includes(lang)) {
    return lang;
  }
  return defaultLocale;
}

/**
 * Set system-wide default language.
 * Called by the Control Panel via PUT /api/ui-bridge/language when admin changes system language.
 */
export async function setSystemLanguage(language: string): Promise<void> {
  await ensureSchema();

  // Validate locale
  if (!(locales as readonly string[]).includes(language)) {
    throw new Error(`Invalid locale: ${language}`);
  }

  const [existing] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, "site_language"));

  if (existing) {
    await db
      .update(systemSettings)
      .set({ value: language, updatedAt: new Date() })
      .where(eq(systemSettings.key, "site_language"));
  } else {
    await db.insert(systemSettings).values({ key: "site_language", value: language });
  }
}

// ============================================
// System Time Zone (One-Way Bridge)
// ============================================

/** The box's time zone as last handed over by the Control Panel, or null when it never was. */
export async function getSystemTimezone(): Promise<string | null> {
  await ensureSchema();
  const [row] = await db.select().from(systemSettings).where(eq(systemSettings.key, "timezone"));
  const zone = row?.value;
  return validTimeZone(zone) ? zone : null;
}

/**
 * Store the box's time zone. Called by the Control Panel via PUT /api/ui-bridge/timezone; the same zone again
 * writes nothing.
 */
export async function setSystemTimezone(zone: string): Promise<void> {
  if (!validTimeZone(zone)) throw new Error(`Invalid time zone: ${zone}`);
  await ensureSchema();
  const [existing] = await db.select().from(systemSettings).where(eq(systemSettings.key, "timezone"));
  if (existing?.value === zone) return;
  await db.insert(systemSettings).values({ key: "timezone", value: zone })
    .onConflictDoUpdate({ target: systemSettings.key, set: { value: zone, updatedAt: new Date() } });
}

/**
 * Get a user's language preference (for i18n resolution).
 * Returns the user's override or null if not set.
 */
export async function getUserLanguage(userId: string): Promise<string | null> {
  const settings = await getUserSettings(userId);
  const lang = settings.language;
  if (typeof lang === "string" && (locales as readonly string[]).includes(lang)) {
    return lang;
  }
  return null;
}

// ============================================
// Drawer Preferences
// ============================================

export interface DrawerPrefs {
  columns: number;
  iconScale: number;
  maxHeight: number;
}

const DEFAULT_DRAWER_PREFS: DrawerPrefs = {
  columns: 3,
  iconScale: 1,
  maxHeight: 400,
};

export async function getDrawerPrefs(userId: string): Promise<DrawerPrefs> {
  const settings = await getUserSettings(userId);
  const prefs = settings.drawerPrefs as Partial<DrawerPrefs> | undefined;
  return {
    columns: prefs?.columns ?? DEFAULT_DRAWER_PREFS.columns,
    iconScale: prefs?.iconScale ?? DEFAULT_DRAWER_PREFS.iconScale,
    maxHeight: prefs?.maxHeight ?? DEFAULT_DRAWER_PREFS.maxHeight,
  };
}

/** The saved drawer preferences after a change: a field the change leaves out (or sends as undefined) keeps its value. */
export function mergeDrawerPrefs(current: Partial<DrawerPrefs> | undefined, change: Partial<DrawerPrefs>): DrawerPrefs {
  const given = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)) as Partial<DrawerPrefs>;
  return { ...DEFAULT_DRAWER_PREFS, ...(current ?? {}), ...given };
}

export async function saveDrawerPrefs(
  userId: string,
  prefs: Partial<DrawerPrefs>
) {
  await ensureSchema();
  const existing = await getUserSettings(userId);
  const current = (existing.drawerPrefs as Partial<DrawerPrefs>) ?? {};
  const merged = { ...existing, drawerPrefs: mergeDrawerPrefs(current, prefs) };

  const rows = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  if (rows.length === 0) {
    await db.insert(userSettings).values({ userId, settings: merged });
  } else {
    await db
      .update(userSettings)
      .set({ settings: merged, updatedAt: new Date() })
      .where(eq(userSettings.userId, userId));
  }
}

// ============================================
// The phone's home
// ============================================

/** The phone's own home layout, or null when the phone has not been arranged yet. */
export async function getPhoneHome(userId: string): Promise<PhoneHomeLayout | null> {
  const settings = await getUserSettings(userId);
  return parsePhoneHome(settings.phoneHome);
}

/** Save (or, with null, forget) the phone's home layout; other preferences are kept. */
export async function savePhoneHome(userId: string, layout: PhoneHomeLayout | null) {
  await ensureSchema();
  const existing = await getUserSettings(userId);
  const { phoneHome: _old, ...rest } = existing;
  const merged = layout ? { ...rest, phoneHome: layout } : rest;

  const rows = await db
    .select()
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  if (rows.length === 0) {
    await db.insert(userSettings).values({ userId, settings: merged });
  } else {
    await db
      .update(userSettings)
      .set({ settings: merged, updatedAt: new Date() })
      .where(eq(userSettings.userId, userId));
  }
}

// ============================================
// Notifications
// ============================================

/** The groups (apps) whose own notifications this person turned off. */
export async function getNotificationsOff(userId: string): Promise<string[]> {
  return parseNotificationsOff(await getUserSettings(userId));
}

type SettingsExecutor = Pick<typeof db, "execute">;

/** Writes `notifications.off` only: every other preference, and any other field under `notifications`, is kept. */
async function writeNotificationsOff(executor: SettingsExecutor, userId: string, off: string[]): Promise<void> {
  const value = JSON.stringify(off);
  await executor.execute(sql`
    INSERT INTO user_settings (user_id, settings, updated_at)
    VALUES (${userId}, jsonb_build_object('notifications', jsonb_build_object('off', ${value}::jsonb)), NOW())
    ON CONFLICT (user_id) DO UPDATE SET
      settings = jsonb_set(
        COALESCE(user_settings.settings, '{}'::jsonb),
        '{notifications}',
        CASE WHEN jsonb_typeof(user_settings.settings -> 'notifications') = 'object'
          THEN user_settings.settings -> 'notifications' ELSE '{}'::jsonb END
          || jsonb_build_object('off', ${value}::jsonb)
      ),
      updated_at = NOW()`);
}

/** Replace the whole list of turned-off groups. */
export async function saveNotificationsOff(userId: string, off: string[]): Promise<void> {
  await ensureSchema();
  await writeNotificationsOff(db, userId, off);
}

/**
 * Turn one app's notifications off or on. The person's settings row is locked while it changes, so two switches
 * flipped at the same moment both count. Returns the new list.
 */
export async function setNotificationGroupOff(userId: string, group: string, turnedOff: boolean): Promise<string[]> {
  await ensureSchema();
  return db.transaction(async (tx) => {
    await tx.execute(sql`INSERT INTO user_settings (user_id, settings) VALUES (${userId}, '{}'::jsonb) ON CONFLICT (user_id) DO NOTHING`);
    const rows = await tx.execute(sql`SELECT settings FROM user_settings WHERE user_id = ${userId} FOR UPDATE`);
    const current = parseNotificationsOff((rows[0] as { settings?: Record<string, unknown> } | undefined)?.settings);
    const next = withGroupOff(current, group, turnedOff);
    await writeNotificationsOff(tx, userId, next);
    return next;
  });
}
