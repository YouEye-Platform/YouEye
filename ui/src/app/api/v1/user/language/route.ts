/**
 * User Language API
 *
 * GET  /api/user/language — Get user's language preference (called by the Control Panel bridge)
 * POST /api/user/language — Set user's language preference (called by UI settings)
 */

import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getSystemLanguage, getUserSettings, removeUserSetting, setUserSetting } from "@/lib/db/queries/settings";

import { locales as SUPPORTED_LOCALES, resolvePreferredLocale } from "@/i18n/config";

/**
 * GET — Returns the authenticated user's language preference.
 * Called by the Control Panel's /api/ui-bridge/language to resolve per-user overrides.
 * Returns { language: "ru" } or { language: null } if no override.
 */
export async function GET() {
  try {
    const session = await getSession();
    if (!session?.userId) {
      return NextResponse.json({ language: null });
    }

    const settings = await getUserSettings(session.userId);
    const lang = settings.language;

    if (typeof lang === "string" && SUPPORTED_LOCALES.includes(lang)) {
      return NextResponse.json({ language: lang, locale: resolvePreferredLocale(lang, await getSystemLanguage()) }, { headers: { "Cache-Control": "private, no-store" } });
    }

    return NextResponse.json({ language: null, locale: resolvePreferredLocale(null, await getSystemLanguage()) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch {
    return NextResponse.json({ language: null });
  }
}

/**
 * POST — Set or clear the user's language preference.
 * Body: { language: "ru" } to set, or { language: null } to reset to system default.
 * Saves into the userSettings JSONB column.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session?.userId) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    const body = await request.json();
    const newLang = body.language;

    // Validate: must be null (reset) or a supported locale
    if (newLang !== null && !SUPPORTED_LOCALES.includes(newLang)) {
      return NextResponse.json({ error: "Unsupported language" }, { status: 400 });
    }

    // The language only (null removes the override); every other preference is kept.
    if (newLang === null) await removeUserSetting(session.userId, ["language"]);
    else await setUserSetting(session.userId, ["language"], newLang);

    return NextResponse.json({ language: newLang, status: "saved" });
  } catch (err) {
    console.error("[User Language] Error:", err);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
