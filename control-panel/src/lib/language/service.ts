/**
 * Language Propagation Service
 *
 * Handles cascading language changes across the platform:
 *   1. Update youeye.yaml (system language via SettingsService)
 *   2. Update app container env vars for language-supporting apps
 *
 * The route answers after a few seconds whatever the apps do; their restarts go on behind it, and the apps that
 * failed are logged.
 */

import { settingsService } from '../settings';
import type { InstallMetadata } from '../market/types';

// ─── Types ────────────────────────────────────────────────────

export interface LanguagePropagationResult {
  systemUpdated: boolean;
  identityUpdated: boolean;
  appsUpdated: string[];
  appsFailed: string[];
  errors: string[];
}

// ─── Full-word language names ─────────────────────────────────

const FULL_LANG_NAMES: Record<string, string> = {
  en: 'english',
  ru: 'russian',
  es: 'spanish',
  de: 'german',
  fr: 'french',
};

// ─── App Container Language Update ────────────────────────────

/** An installed app whose manifest maps the box's locale into its main container's environment. */
export interface LanguageApp {
  app: InstallMetadata;
  /** The main container (the primary one, else the first), which gets the app's env mapping. */
  container: string;
  envVar: string;
  format: 'iso639' | 'full';
}

/**
 * Get all installed apps that support language configuration: those whose installed (frozen) manifest maps
 * `${platform.locale}` in its env_mapping.
 */
async function getAppsWithLanguageSupport(): Promise<LanguageApp[]> {
  try {
    const { listReadableInstalledApps } = await import('../market/metadata');
    const { readInstalledAppManifest } = await import('../market/frozen-manifest');
    const installed = await listReadableInstalledApps();
    const result: LanguageApp[] = [];
    for (const app of installed) {
      try {
        const manifest = await readInstalledAppManifest(app.appId);
        const envMapping = manifest?.env_mapping ?? {};
        const localeVar = Object.entries(envMapping).find(([, v]) => v.includes('${platform.locale'));
        const main = app.containers.find((c) => c.primary) ?? app.containers[0];
        if (localeVar && main) {
          result.push({ app, container: main.containerName, envVar: localeVar[0], format: 'iso639' });
        }
      } catch {
        // No readable installed manifest (an app installed from a URL before manifests were kept): skipped.
      }
    }
    return result;
  } catch (err) {
    console.error('[LanguageService] Failed to get apps with language support:', err);
    return [];
  }
}

export interface LanguageAppDeps {
  /** Writes the values and restarts what runs, under the app's lock (market/propagation.ts writeAppEnvironment). */
  write: (app: InstallMetadata, config: (containerName: string) => Record<string, string>) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
}

/** How long a busy app is given before its one retry. */
export const LANGUAGE_RETRY_DELAY_MS = 15_000;

const isBusy = (error: unknown): boolean => error instanceof Error
  && (error.name === 'AppUpdateExecutorLockBusyError' || error.message === 'App update executor lock is busy'
    || error.name === 'AppLifecycleBusyError');

async function defaultLanguageAppDeps(): Promise<LanguageAppDeps> {
  const { writeAppEnvironment } = await import('../market/propagation');
  return {
    write: writeAppEnvironment,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * The language runs of this process, one after another, so that an older language never lands after a newer one: a
 * run that skips a busy app retries it later, and a newer run started meanwhile would otherwise be overwritten by
 * that retry (or write an app the older run reaches afterwards). Kept on a global, as the route's bundle may not be
 * the only one that loads this module.
 */
interface LanguageRuns { tail: Promise<unknown>; latest: number; settings: Promise<unknown> }
const LANGUAGE_RUNS = Symbol.for('youeye.language.runs');
function languageRuns(): LanguageRuns {
  const holder = globalThis as unknown as Record<symbol, LanguageRuns | undefined>;
  const runs = holder[LANGUAGE_RUNS] ??= { tail: Promise.resolve(), latest: 0, settings: Promise.resolve() };
  runs.settings ??= Promise.resolve();
  return runs;
}

/** A language run's place: taken when the change is asked for, so a later change always wins. */
function takeLanguageRun(): number {
  return ++languageRuns().latest;
}

/** Run `work` after the runs before it; `superseded` tells it a newer change was asked for since `id`. */
function queueLanguageRun<T>(id: number, work: (superseded: () => boolean) => Promise<T>): Promise<T> {
  const runs = languageRuns();
  const run = runs.tail.then(() => work(() => runs.latest !== id));
  runs.tail = run.catch(() => undefined);
  return run;
}

/**
 * Write the locale to each app's main container and restart the app, one app at a time, each under its own app lock
 * (writeAppEnvironment: a stopped app reads it at its next start; an app that holds it already is left alone). An
 * app another operation holds (an update, an install step, the reconciler) is skipped and tried once more after the
 * others; one that fails, or is still busy then, is reported with why. Runs go one after another; a run that a newer
 * one follows stops before its next app (and before its retries): the newer run writes every app with its language.
 */
export async function updateAppsLanguage(
  apps: LanguageApp[],
  locale: string,
  deps?: LanguageAppDeps,
): Promise<{ updated: string[]; failed: string[]; errors: string[]; superseded: boolean }> {
  return queueLanguageRun(takeLanguageRun(), (superseded) => updateAppsLanguageNow(apps, locale, deps, superseded));
}

async function updateAppsLanguageNow(
  apps: LanguageApp[],
  locale: string,
  deps: LanguageAppDeps | undefined,
  superseded: () => boolean,
): Promise<{ updated: string[]; failed: string[]; errors: string[]; superseded: boolean }> {
  const updated: string[] = [];
  const failed: string[] = [];
  const errors: string[] = [];
  if (superseded()) return { updated, failed, errors, superseded: true };
  const use = deps ?? await defaultLanguageAppDeps();
  const attempt = async (entry: LanguageApp, last: boolean): Promise<boolean> => {
    const value = formatLangValue(locale, entry.format);
    try {
      await use.write(entry.app, (name) => name === entry.container ? { [`environment.${entry.envVar}`]: value } : {});
      updated.push(entry.app.appId);
      return true;
    } catch (error) {
      if (isBusy(error) && !last) return false;
      failed.push(entry.app.appId);
      errors.push(`${entry.app.appId}: ${isBusy(error)
        ? 'another operation on this app was still running; its language changes at its next restart or the next settings change'
        : error instanceof Error ? error.message : String(error)}`);
      return true;
    }
  };
  const busy: LanguageApp[] = [];
  for (const entry of apps) {
    if (superseded()) return { updated, failed, errors, superseded: true };
    if (!await attempt(entry, false)) busy.push(entry);
  }
  if (busy.length > 0) {
    await use.sleep(LANGUAGE_RETRY_DELAY_MS);
    for (const entry of busy) {
      if (superseded()) return { updated, failed, errors, superseded: true };
      await attempt(entry, true);
    }
  }
  return { updated, failed, errors, superseded: false };
}

/**
 * Format a language code according to the app's expected format.
 */
function formatLangValue(lang: string, format: 'iso639' | 'full'): string {
  if (format === 'full') {
    return FULL_LANG_NAMES[lang] || 'english';
  }
  return lang;
}

// ─── Main Propagation ─────────────────────────────────────────

/**
 * Propagate a language change to all connected systems.
 *
 * Steps:
 *   1. Update youeye.yaml via SettingsService
 *   2. Update all language-supporting app containers (updateAppsLanguage)
 *
 * Resolves when every app is done; the language route answers after a few seconds and lets the rest go on.
 */
export async function propagateLanguageToAll(
  locale: string,
  deps: {
    saveLanguage?: (locale: string) => Promise<unknown>;
    listApps?: () => Promise<LanguageApp[]>;
    apps?: LanguageAppDeps;
  } = {},
): Promise<LanguagePropagationResult> {
  const result: LanguagePropagationResult = {
    systemUpdated: false,
    identityUpdated: false,
    appsUpdated: [],
    appsFailed: [],
    errors: [],
  };

  // Its place among the language changes is the moment it was asked for, before anything is awaited.
  const id = takeLanguageRun();
  const runs = languageRuns();

  // Step 1: Update system language; the saves go in the order they were asked for.
  const save = deps.saveLanguage ?? ((value: string) => settingsService.set({ language: value }));
  const saved = runs.settings.then(() => save(locale));
  runs.settings = saved.catch(() => undefined);
  try {
    await saved;
    result.systemUpdated = true;
  } catch (err) {
    result.errors.push(`System language update failed: ${err}`);
  }

  // Step 2: Propagate to apps, one at a time
  const languageApps = await (deps.listApps ?? getAppsWithLanguageSupport)();
  const apps = await queueLanguageRun(id, (superseded) => updateAppsLanguageNow(languageApps, locale, deps.apps, superseded));
  result.appsUpdated = apps.updated;
  result.appsFailed = apps.failed;
  result.errors.push(...apps.errors);

  return result;
}

/**
 * Get the count of apps that support language changes.
 * Used by the UI to show "Updating N apps in the background..."
 */
export async function getLanguageSupportedAppCount(): Promise<number> {
  const apps = await getAppsWithLanguageSupport();
  return apps.length;
}
