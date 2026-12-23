/**
 * UI Bridge: User Language Change
 *
 * PATCH /api/ui-bridge/user/language
 *
 * Called by YE-UI when a user changes their language in settings.
 * Triggers the full language propagation pipeline:
 *   1. Update youeye.yaml system language
 *   2. Update language env vars on all app containers
 *
 * The response comes within about five seconds, with the count of apps still being updated. Their restarts go on
 * behind it, one app at a time under each app's lock; apps that could not be changed are logged.
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireEmbedAdmin } from '@/lib/ui-bridge/auth';
import { propagateLanguageToAll, getLanguageSupportedAppCount } from '@/lib/language/service';

import { locales as SUPPORTED_LOCALES } from "@/i18n/config";

export async function PATCH(request: NextRequest) {
  const authError = await requireEmbedAdmin(request);
  if (authError) return authError;

  try {
    const body = await request.json();
    const { locale } = body;

    if (!locale || !SUPPORTED_LOCALES.includes(locale)) {
      return NextResponse.json(
        { error: 'Invalid locale. Supported: ' + SUPPORTED_LOCALES.join(', ') },
        { status: 400 }
      );
    }

    // Get app count for immediate response
    const appCount = await getLanguageSupportedAppCount();

    // Start propagation (runs sequentially but we respond immediately
    // for the system identity parts, then apps continue in background)
    let systemUpdated: boolean | undefined;
    const resultPromise = propagateLanguageToAll(locale, { onSystemUpdate: (saved) => { systemUpdated = saved; } });
    // Whether the answer below waits for it or not, what failed is logged once it is done.
    void resultPromise.then((done) => {
      if (done.appsFailed.length > 0 || done.errors.length > 0) {
        console.warn(`[UI Bridge] Language ${locale}: not applied to ${done.appsFailed.join(', ') || 'no app'}: ${done.errors.join('; ')}`);
      }
    }, (error) => console.error('[UI Bridge] Language change failed:', error));

    // Wait briefly for the system update before app propagation continues.
    // Then respond while apps continue updating
    const result = await Promise.race([
      resultPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);

    if (result) {
      // All done within 5s
      return NextResponse.json({
        ok: true,
        locale,
        systemUpdated: result.systemUpdated,
        identityUpdated: result.identityUpdated,
        appsUpdated: result.appsUpdated,
        appsFailed: result.appsFailed,
        propagatingToApps: 0,
      });
    }

    // Still propagating to apps — respond with count
    return NextResponse.json({
      ok: true,
      locale,
      systemUpdated: systemUpdated === true,
      propagatingToApps: appCount,
      message: systemUpdated === true ? `Language updated. Propagating to ${appCount} apps in the background.`
        : systemUpdated === false ? `The language could not be saved. The apps keep the language the box's settings hold.`
          : `The language is still being saved. The apps follow once it is.`,
    });
  } catch (err) {
    console.error('[UI Bridge] Language change error:', err);
    return NextResponse.json(
      { error: 'Failed to propagate language change' },
      { status: 500 }
    );
  }
}
