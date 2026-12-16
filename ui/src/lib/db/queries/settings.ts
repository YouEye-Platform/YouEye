import { validateStudioStyle } from "@/lib/studio-style";
/**
 * Settings Database Queries
 *
 * Functions for reading and saving user preferences (theme, background, etc.)
 * and system-wide settings. Stored as JSONB in user_settings / system_settings tables.
 */

import { eq, sql, type SQL } from "drizzle-orm";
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

// ============================================
// Writing one key at a time
// ============================================

// Every writer of a person's settings changes only its own key (`jsonb_set`, `#-`), never the whole object: two saves
// at the same moment (the wallpaper on one device, the language on another) both hold. A change that must read the
// old value first runs in a transaction under the row's lock (`lockUserSettings`) and still writes only its own key.

/** The dashboard's own keys in a person's settings; an app's settings sit beside them under the app's id. */
export const DASHBOARD_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "background", "wordartOverride", "language", "themeMode", "drawerPrefs", "phoneHome", "notifications",
]);

/** A path into a person's settings: one or more keys, each a plain non-empty string. */
export type SettingsPath = readonly [string, ...string[]];

function checkPath(path: readonly string[]): void {
  if (path.length === 0 || path.length > 8 || path.some((key) => typeof key !== "string" || key.length === 0 || key.length > 200)) {
    throw new Error("A settings path is one to eight non-empty keys");
  }
}

/** The path as a Postgres text[], each key its own bound parameter. */
function pathArray(path: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(path.map((key) => sql`${key}`), sql`, `)}]::text[]`;
}

/**
 * The statements that set one key: the row (made empty when the person has none), each parent object that is
 * missing (or not an object), then the key itself. Run in one transaction; the first UPDATE takes the row's lock.
 */
export function setUserSettingStatements(userId: string, path: SettingsPath, value: unknown): SQL[] {
  checkPath(path);
  if (value === undefined) throw new Error("A setting's value may not be undefined (remove it instead)");
  const statements: SQL[] = [
    sql`INSERT INTO user_settings (user_id, settings) VALUES (${userId}, '{}'::jsonb) ON CONFLICT (user_id) DO NOTHING`,
  ];
  for (let depth = 1; depth < path.length; depth++) {
    const parent = pathArray(path.slice(0, depth));
    statements.push(sql`UPDATE user_settings SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), ${parent}, '{}'::jsonb, true)
      WHERE user_id = ${userId} AND jsonb_typeof(COALESCE(settings, '{}'::jsonb) #> ${parent}) IS DISTINCT FROM 'object'`);
  }
  statements.push(sql`UPDATE user_settings
    SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), ${pathArray(path)}, ${JSON.stringify(value)}::jsonb, true), updated_at = NOW()
    WHERE user_id = ${userId}`);
  return statements;
}

/** The statement that removes one key (and what is under it); nothing else changes. */
export function removeUserSettingStatement(userId: string, path: SettingsPath): SQL {
  checkPath(path);
  return sql`UPDATE user_settings SET settings = COALESCE(settings, '{}'::jsonb) #- ${pathArray(path)}, updated_at = NOW()
    WHERE user_id = ${userId}`;
}

type SettingsTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type SettingsExecutor = Pick<typeof db, "execute">;

/** Sets one key of a person's settings to `value` (any JSON), making missing parent objects; the rest is kept. */
export async function setUserSetting(userId: string, path: SettingsPath, value: unknown, tx?: SettingsTransaction): Promise<void> {
  const statements = setUserSettingStatements(userId, path, value);
  if (tx) {
    for (const statement of statements) await tx.execute(statement);
    return;
  }
  await ensureSchema();
  await db.transaction(async (inner) => {
    for (const statement of statements) await inner.execute(statement);
  });
}

/** Removes one key of a person's settings; the rest is kept. */
export async function removeUserSetting(userId: string, path: SettingsPath, executor?: SettingsExecutor): Promise<void> {
  const statement = removeUserSettingStatement(userId, path);
  if (executor) {
    await executor.execute(statement);
    return;
  }
  await ensureSchema();
  await db.execute(statement);
}

/**
 * Reads a person's settings under the row's lock, for a change that builds on the old value: run it inside
 * `db.transaction` and write with `setUserSetting(…, tx)`. Two such changes at once take turns.
 */
export async function lockUserSettings(tx: SettingsTransaction, userId: string): Promise<Record<string, unknown>> {
  await tx.execute(sql`INSERT INTO user_settings (user_id, settings) VALUES (${userId}, '{}'::jsonb) ON CONFLICT (user_id) DO NOTHING`);
  const rows = await tx.execute(sql`SELECT settings FROM user_settings WHERE user_id = ${userId} FOR UPDATE`);
  const settings = (rows[0] as { settings?: unknown } | undefined)?.settings;
  return settings && typeof settings === "object" && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
}

/**
 * Get only the background portion of user settings: the saved wallpaper as this release reads it
 * (an unknown type, live wallpaper or colour preset reads as the default; background-config.ts).
 */
export async function getUserBackground(userId: string): Promise<BackgroundConfig> {
  const settings = await getUserSettings(userId);
  return settings.background === undefined ? normalizeBackground(DEFAULT_BACKGROUND) : normalizeBackground(settings.background);
}

/** Save a person's wallpaper (`background` only; every other preference is kept). */
export async function saveUserBackground(
  userId: string,
  type: string,
  bgSettings: Record<string, unknown>
) {
  await setUserSetting(userId, ["background"], { type, settings: bgSettings });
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
  await setUserSetting(userId, ["wordartOverride"], validateStudioStyle(style));
}

export async function deleteUserWordartOverride(userId: string) {
  await removeUserSetting(userId, ["wordartOverride"]);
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
  // Builds on the saved prefs (a field the change leaves out keeps its value): under the row's lock.
  await db.transaction(async (tx) => {
    const existing = await lockUserSettings(tx, userId);
    const current = (existing.drawerPrefs as Partial<DrawerPrefs>) ?? {};
    await setUserSetting(userId, ["drawerPrefs"], mergeDrawerPrefs(current, prefs), tx);
  });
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
  if (layout) await setUserSetting(userId, ["phoneHome"], layout);
  else await removeUserSetting(userId, ["phoneHome"]);
}

// ============================================
// Notifications
// ============================================

/** The groups (apps) whose own notifications this person turned off. */
export async function getNotificationsOff(userId: string): Promise<string[]> {
  return parseNotificationsOff(await getUserSettings(userId));
}

/** Replace the whole list of turned-off groups (`notifications.off` only; anything else under `notifications` is kept). */
export async function saveNotificationsOff(userId: string, off: string[]): Promise<void> {
  await setUserSetting(userId, ["notifications", "off"], off);
}

/**
 * Turn one app's notifications off or on. The person's settings row is locked while it changes, so two switches
 * flipped at the same moment both count. Returns the new list.
 */
export async function setNotificationGroupOff(userId: string, group: string, turnedOff: boolean): Promise<string[]> {
  await ensureSchema();
  return db.transaction(async (tx) => {
    const current = parseNotificationsOff(await lockUserSettings(tx, userId));
    const next = withGroupOff(current, group, turnedOff);
    await setUserSetting(userId, ["notifications", "off"], next, tx);
    return next;
  });
}
