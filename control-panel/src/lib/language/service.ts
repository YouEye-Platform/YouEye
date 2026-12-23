/**
 * Language Propagation Service
 *
 * Handles cascading language changes across the platform:
 *   1. Update youeye.yaml (system language via SettingsService)
 *   2. Render again, in every app that uses the language, what uses it (env values, commands, config files)
 *
 * The route answers after a few seconds whatever the apps do; their restarts go on behind it, and the apps that
 * failed are logged. An app another operation still held is tried again every minute, then at the next start.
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

// ─── App Container Language Update ────────────────────────────

/** An installed app whose installed manifest gives it something from the box's locale (`${platform.locale}`). */
export interface LanguageApp {
  app: InstallMetadata;
}

/**
 * Get all installed apps that support language configuration: those whose installed (frozen) manifest uses
 * `${platform.locale}` anywhere (reconfigure `manifestUsesLocale`: an env value of any container, a command, a config
 * file such as SearXNG's settings.yml), also among the app's own values (`${app.url}/?lang=…`). An app whose
 * manifest read failed is listed too (its own step reads it again); one with no installed manifest kept (no `manifestDigest`: installed
 * from a URL before manifests were kept) is skipped. Throws when the apps cannot be listed.
 */
async function listLanguageApps(): Promise<LanguageApp[]> {
  const { listReadableInstalledApps } = await import('../market/metadata');
  const { readInstalledAppManifest } = await import('../market/frozen-manifest');
  const { manifestUsesLocale } = await import('../reconfigure');
  const installed = await listReadableInstalledApps();
  const result: LanguageApp[] = [];
  for (const app of installed) {
    if (!app.manifestDigest) continue;
    try {
      const manifest = await readInstalledAppManifest(app.appId);
      if (manifest && manifestUsesLocale(manifest)) result.push({ app });
    } catch (error) {
      // The app's own step reads it again (and says why when it still can't): tried and retried like any app,
      // never skipped as if it had no language.
      console.warn(`[LanguageService] ${app.appId}: its installed manifest could not be read now:`, error);
      result.push({ app });
    }
  }
  return result;
}

/** The count the route answers with: 0 when the apps cannot be listed. */
async function getAppsWithLanguageSupport(): Promise<LanguageApp[]> {
  try {
    return await listLanguageApps();
  } catch (err) {
    console.error('[LanguageService] Failed to get apps with language support:', err);
    return [];
  }
}

export interface LanguageAppsResult {
  updated: string[];
  failed: string[];
  /** Failed because another operation held them (`isOwed`): the run is kept for them. */
  owed: string[];
  errors: string[];
  superseded: boolean;
}

export interface LanguageAppDeps {
  /**
   * Renders what the app gets from the language whole, writes what differs and restarts the containers written,
   * under the app's lock (reconfigure `applyLanguageToApp`); throws what went wrong.
   */
  write: (app: InstallMetadata, locale: string) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
}

/** How long an app that failed (busy, or a write or restart that failed) is given before its one retry. */
export const LANGUAGE_RETRY_DELAY_MS = 15_000;

const isBusy = (error: unknown): boolean => error instanceof Error
  && (error.name === 'AppUpdateExecutorLockBusyError' || error.message === 'App update executor lock is busy'
    || error.name === 'AppLifecycleBusyError');

/**
 * Another operation held the app (its lock, an install still running) or a System update owns the platform: the app
 * takes the language once that ends, as an install or an update renders the language it read at its own start.
 */
const isOwed = (error: unknown): boolean => isBusy(error) || (error instanceof Error
  && ['AppLifecycleAdmissionError', 'PlatformUpdateRefusalError', 'AppInstallRunningError'].includes(error.name));

/** How often the apps a run still owes are tried again, and how many tries in all; then at the next start. */
export const LANGUAGE_OWED_RETRY_MS = 60_000;
export const LANGUAGE_OWED_TRIES = 10;

async function defaultLanguageAppDeps(): Promise<LanguageAppDeps> {
  const { applyLanguageToApp } = await import('../reconfigure');
  return {
    write: (app, locale) => applyLanguageToApp(app.appId, locale),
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
 * Render what each app gets from the locale and restart what was written, one app at a time, each under its own app
 * lock (`LanguageAppDeps.write`: a stopped app reads them at its next start; an app that holds them already is left
 * alone). An app that fails (another operation holds it, a file's mode refused, a restart failed) does not stop the
 * others: it is tried once more after them, and one that fails again is reported with why (`owed`: the ones another
 * operation still held, `isOwed`). Runs go one after another;
 * a run that a newer one follows stops before its next app (and before its retries): the newer run writes every app
 * with its language.
 */
export async function updateAppsLanguage(
  apps: LanguageApp[],
  locale: string,
  deps?: LanguageAppDeps,
): Promise<LanguageAppsResult> {
  return queueLanguageRun(takeLanguageRun(), (superseded) => updateAppsLanguageNow(apps, locale, deps, superseded));
}

async function updateAppsLanguageNow(
  apps: LanguageApp[],
  locale: string,
  deps: LanguageAppDeps | undefined,
  superseded: () => boolean,
): Promise<LanguageAppsResult> {
  const updated: string[] = [];
  const failed: string[] = [];
  const owed: string[] = [];
  const errors: string[] = [];
  const stopped = () => ({ updated, failed, owed, errors, superseded: true });
  if (superseded()) return stopped();
  const use = deps ?? await defaultLanguageAppDeps();
  const attempt = async (entry: LanguageApp, last: boolean): Promise<boolean> => {
    try {
      if (await use.write(entry.app, locale)) updated.push(entry.app.appId);
      return true;
    } catch (error) {
      const appId = entry.app.appId;
      const said = error instanceof Error ? error.message : String(error);
      // The engine's messages may name the app already.
      const reason = isBusy(error) ? 'another operation on this app was still running'
        : said.startsWith(`${appId}: `) ? said.slice(appId.length + 2) : said;
      if (!last) {
        console.warn(`[LanguageService] ${appId}: ${reason}; tried again in ${LANGUAGE_RETRY_DELAY_MS / 1000} s`);
        return false;
      }
      failed.push(appId);
      if (isOwed(error)) owed.push(appId);
      errors.push(isOwed(error)
        ? `${appId}: ${reason}; tried again every minute once it is free, else at the next Control Panel start`
        : `${appId}: ${reason}`);
      return true;
    }
  };
  const retry: LanguageApp[] = [];
  for (const entry of apps) {
    if (superseded()) return stopped();
    if (!await attempt(entry, false)) retry.push(entry);
  }
  if (retry.length > 0) {
    await use.sleep(LANGUAGE_RETRY_DELAY_MS);
    for (const entry of retry) {
      if (superseded()) return stopped();
      await attempt(entry, true);
    }
  }
  return { updated, failed, owed, errors, superseded: false };
}

// ─── A run cut off by a restart ───────────────────────────────

/**
 * Kept while a language run reaches the apps: a Control Panel restart (an update, a crash) cuts a run off between
 * apps, and the next start finishes it (`startLanguageResume`). Kept after the run with the apps it still owes
 * (`apps`: another operation held them), tried again every minute; removed once the last change asked for is done.
 */
const LANGUAGE_RUN_FILE = process.env.YOUEYE_LANGUAGE_RUN_FILE || '/var/lib/youeye/config/language-change.json';

async function markLanguageRun(locale: string, apps?: string[]): Promise<void> {
  const { mkdir, rename, writeFile } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  await mkdir(dirname(LANGUAGE_RUN_FILE), { recursive: true });
  const temporary = `${LANGUAGE_RUN_FILE}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(temporary, JSON.stringify({ locale, ...(apps ? { apps } : {}), startedAt: new Date().toISOString() }), { mode: 0o600 });
  await rename(temporary, LANGUAGE_RUN_FILE);
}

async function languageRunDone(): Promise<void> {
  const { rm } = await import('node:fs/promises');
  await rm(LANGUAGE_RUN_FILE, { force: true });
}

async function languageRunCutOff(): Promise<boolean> {
  const { access } = await import('node:fs/promises');
  return access(LANGUAGE_RUN_FILE).then(() => true, () => false);
}

interface LanguageAppsRunDeps {
  listApps?: () => Promise<LanguageApp[]>;
  apps?: LanguageAppDeps;
  /** `LANGUAGE_OWED_RETRY_MS` and `LANGUAGE_OWED_TRIES`. */
  retryEvery?: number;
  tries?: number;
}

/**
 * The apps step of a change (`propagateLanguageToAll`, `startLanguageResume`), its place taken as `id`; `only`: these
 * apps alone (the ones a run still owes). Apps another operation held through both tries are kept in the run file and
 * tried again every minute, `tries` in all with this one, then at the next start; a newer change takes them over.
 */
async function languageAppsRun(id: number, locale: string, deps: LanguageAppsRunDeps, only?: string[],
  tries = deps.tries ?? LANGUAGE_OWED_TRIES): Promise<LanguageAppsResult> {
  const keep = (apps?: string[]) => markLanguageRun(locale, apps)
    .catch((error) => console.warn('[LanguageService] the language run could not be kept for a restart:', error));
  // Best effort: a run that can't be kept is still run, it is only not finished after a restart. A run a newer change
  // follows already leaves the apps to that one, and never keeps itself after it.
  if (languageRuns().latest === id) await keep(only);
  let languageApps: LanguageApp[];
  try {
    languageApps = await (deps.listApps ?? listLanguageApps)();
  } catch (error) {
    // Kept: the next language change, or the next start, runs it again.
    return { updated: [], failed: [], owed: [], superseded: false,
      errors: [`The apps could not be listed: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (only) languageApps = languageApps.filter(entry => only.includes(entry.app.appId));
  const apps = await queueLanguageRun(id, (superseded) => updateAppsLanguageNow(languageApps, locale, deps.apps, superseded));
  // Only the last change asked for clears it: a newer one keeps it for its own run.
  if (languageRuns().latest !== id) return apps;
  if (apps.owed.length === 0) {
    await languageRunDone().catch((error) => console.warn('[LanguageService] the finished language run could not be cleared:', error));
    return apps;
  }
  await keep(apps.owed);
  if (tries > 1) {
    setTimeout(() => {
      if (languageRuns().latest !== id) return;
      languageAppsRun(id, locale, deps, apps.owed, tries - 1)
        .then((done) => logLanguageRun(locale, done))
        .catch((error) => console.warn('[LanguageService] the apps a language change owes could not be tried again:', error));
    }, deps.retryEvery ?? LANGUAGE_OWED_RETRY_MS).unref?.();
  }
  return apps;
}

function logLanguageRun(locale: string, done: LanguageAppsResult): void {
  if (done.updated.length) console.log(`[LanguageService] Language ${locale}: applied to ${done.updated.join(', ')}`);
  if (done.errors.length) console.warn(`[LanguageService] Language ${locale}: not applied to ${done.failed.join(', ') || 'the apps'}: ${done.errors.join('; ')}`);
}

/** The language a kept run was given (its file), or undefined. */
async function keptLanguageRun(): Promise<string | undefined> {
  return (await keptRun())?.locale;
}

/** The kept run: its language and the apps it still owes (none named: every app). */
async function keptRun(): Promise<{ locale?: string; apps?: string[] } | undefined> {
  const { readFile } = await import('node:fs/promises');
  try {
    const { locale, apps } = JSON.parse(await readFile(LANGUAGE_RUN_FILE, 'utf8')) as { locale?: unknown; apps?: unknown };
    return {
      locale: typeof locale === 'string' && locale ? locale : undefined,
      apps: Array.isArray(apps) && apps.every(app => typeof app === 'string') ? apps : undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * At Control Panel start, in the background: a language run an earlier process did not finish (it was restarted
 * between apps, or another operation still held some of its apps) is run again, once Incus answers, with the language
 * the box's settings hold: the apps it still owes when it names them, else every app. Each app that holds it already
 * is left alone, so only the apps the run had not reached yet are restarted.
 */
export function startLanguageResume(deps: Pick<LanguageAppsRunDeps, 'retryEvery' | 'tries'> = {}): void {
  void (async () => {
    if (!await languageRunCutOff()) return;
    const id = takeLanguageRun();
    const owed = (await keptRun())?.apps;
    const { waitForIncusReady } = await import('../incus/readiness');
    await waitForIncusReady();
    const locale = await settingsService.get('language');
    if (!locale) return;
    console.log(owed ? `[LanguageService] a language change to ${locale} still owes ${owed.join(', ')}; finishing it`
      : `[LanguageService] a language change to ${locale} was cut off by a restart; finishing it`);
    logLanguageRun(locale, await languageAppsRun(id, locale, deps, owed));
  })().catch((error) => console.warn('[LanguageService] a cut-off language change could not be finished:', error));
}

// ─── Main Propagation ─────────────────────────────────────────

/**
 * Propagate a language change to all connected systems.
 *
 * Steps:
 *   1. Update youeye.yaml via SettingsService
 *   2. Update all language-supporting app containers (updateAppsLanguage) with the language the settings hold:
 *      the new one, or, when its save failed, the one they kept
 *
 * Resolves when every app is done; the language route answers after a few seconds and lets the rest go on.
 */
export async function propagateLanguageToAll(
  locale: string,
  deps: {
    saveLanguage?: (locale: string) => Promise<unknown>;
    /** The language the box's settings hold (read when the save failed). */
    savedLanguage?: () => Promise<string | undefined>;
    /** The language of the run kept for a restart (`keptLanguageRun`). */
    keptLanguage?: () => Promise<string | undefined>;
    /** Told once the box's settings saved the language, or could not. */
    onSystemUpdate?: (saved: boolean) => void;
  } & LanguageAppsRunDeps = {},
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
  let appLocale: string | undefined = locale;
  try {
    await saved;
    result.systemUpdated = true;
    deps.onSystemUpdate?.(true);
  } catch (err) {
    result.errors.push(`System language update failed: ${err}`);
    // The apps follow the box's settings, never a language they do not hold: an address change or an app update
    // would render them back. This run still takes its place, so the apps get what the settings hold now (an older
    // change it stops would otherwise be left half done): when those can't be read either, the language of the run
    // kept for a restart (an older one in flight; none kept: none to finish). A save that reached the settings but
    // whose read back failed is taken for failed here too: the next language change or start puts it right.
    appLocale = await (deps.savedLanguage ?? (() => settingsService.get('language')))().catch(() => undefined)
      ?? await (deps.keptLanguage ?? keptLanguageRun)();
    deps.onSystemUpdate?.(false);
    if (!appLocale) return result;
  }

  // Step 2: Propagate to apps, one at a time
  const apps = await languageAppsRun(id, appLocale, deps);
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
