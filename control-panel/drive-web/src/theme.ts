/**
 * The pages' look: the person's light, dark or system, and their theme's colours, as the dashboard has them (the
 * header's `theme`, which Drive's server reads and keeps only plain colours and lengths of). Until the header is
 * there, and on a box whose dashboard does not answer, the device's light or dark with YouEye's own colours.
 *
 * As on the dashboard and in every native app: `dark` or `light` on <html>, the theme's colours as custom
 * properties on <html> (set through the CSSOM, which the pages' CSP allows), System following the device.
 */

import type { ThemeMode } from './shell-links';

export interface ThemeColours {
  mode: ThemeMode;
  light?: Record<string, string> | null;
  dark?: Record<string, string> | null;
}

let mode: ThemeMode = 'system';
let colours: Pick<ThemeColours, 'light' | 'dark'> = {};
let applied: string[] = [];
let device: MediaQueryList | null = null;
const listeners = new Set<() => void>();

function query() {
  if (!device) {
    device = window.matchMedia('(prefers-color-scheme: dark)');
    device.addEventListener('change', () => { if (mode === 'system') put(); });
  }
  return device;
}

/** Light or dark for a mode: System follows the device. */
export function themeClassFor(wanted: ThemeMode, prefersDark: boolean): 'light' | 'dark' {
  return wanted === 'system' ? (prefersDark ? 'dark' : 'light') : wanted;
}

/** The colours a look uses: the theme's dark ones in dark (its light ones when it has none), as Canvas does. */
export function coloursFor(look: 'light' | 'dark', theme: Pick<ThemeColours, 'light' | 'dark'>): Record<string, string> {
  return (look === 'dark' ? theme.dark ?? theme.light : theme.light) ?? {};
}

function put() {
  const html = document.documentElement;
  const look = themeClassFor(mode, query().matches);
  html.classList.remove('dark', 'light');
  html.classList.add(look);
  for (const name of applied) html.style.removeProperty(name);
  const now = coloursFor(look, colours);
  applied = Object.keys(now).filter(name => name.startsWith('--'));
  for (const name of applied) html.style.setProperty(name, now[name]);
  // The person's look decides the status bar: a theme-color with no media, ahead of the page's two by scheme.
  let bar = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])');
  if (!bar) {
    bar = document.createElement('meta');
    bar.name = 'theme-color';
    const first = document.querySelector('meta[name="theme-color"]');
    if (first) first.before(bar); else document.head.append(bar);
  }
  bar.content = getComputedStyle(html).getPropertyValue('--background').trim() || (look === 'dark' ? '#11171b' : '#ffffff');
  for (const listener of listeners) listener();
}

/** The person's look from the header (null: the device's, with YouEye's colours). */
export function applyTheme(theme: ThemeColours | null | undefined) {
  mode = theme?.mode === 'light' || theme?.mode === 'dark' ? theme.mode : 'system';
  colours = { light: theme?.light ?? null, dark: theme?.dark ?? null };
  put();
}

/** A look picked in the account menu (already saved there): on at once, the theme's colours kept. */
export function applyThemeMode(next: ThemeMode) {
  mode = next;
  put();
}

/** The look on the page now, for the frames' first paint. */
export function resolvedMode(): 'light' | 'dark' {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

export function subscribeTheme(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
