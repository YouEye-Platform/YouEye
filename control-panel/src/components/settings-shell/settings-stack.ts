/**
 * Settings on a phone is a stack of screens, like a phone's own settings: the list of sections, a section, a page
 * inside it. These are its rules as pure functions (the shell's motion in settings-slide.ts uses them): where Back
 * goes from a screen, and whether a move between two screens goes deeper (the new screen slides in from the right),
 * back (it slides away to the right) or sideways (no slide).
 */

import { USAGE_PAGE, usageAddress, usageHref } from "@/lib/usage/address";

/** A screen: its path, and its query (only `from` matters: an app's page opened from System leads back there). */
export interface Screen {
  pathname: string;
  search?: string;
}

/** The sections a screen can lead back to: their hrefs (`/settings/system`), as the shell shows them. */
export type SectionHrefs = ReadonlySet<string> | readonly string[];

function has(sections: SectionHrefs, href: string): boolean {
  return Array.isArray(sections) ? sections.includes(href) : (sections as ReadonlySet<string>).has(href);
}

function clean(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

function decoded(segment: string): string {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

/**
 * Where Back goes from a screen, as the shell's Back link does: an app's own sub-page back to that app's page; in Usage
 * a container's page to its app's and an app's to Usage; a page inside a section back to its section (an app's page
 * opened from System back to System); anything else under Settings (a section, AI's pages) back to the list of
 * sections; the list itself nowhere (null).
 */
export function backTarget({ pathname, search = "" }: Screen, sections: SectionHrefs): string | null {
  const path = clean(pathname);
  if (path === "/settings" || !path.startsWith("/settings/")) return null;
  const segments = path.split("/").filter(Boolean);
  if (segments[1] === "apps" && segments.length > 3) return `/settings/apps/${segments[2]}`;
  if (`/${segments.slice(0, 3).join("/")}` === USAGE_PAGE && segments.length > 3) {
    const at = usageAddress(segments.slice(3).map(decoded));
    return at?.container === undefined ? USAGE_PAGE : usageHref(at.group);
  }
  if (segments.length > 2 && segments[1] !== "ai") {
    const from = new URLSearchParams(search).get("from");
    const parentId = segments[1] === "apps" && from === "system" ? "system" : segments[1];
    const href = `/settings/${parentId}`;
    if (has(sections, href)) return href;
  }
  return "/settings";
}

/** The screens Back leads through from a screen, nearest first (each step one Back). */
export function backChain(screen: Screen, sections: SectionHrefs): string[] {
  const chain: string[] = [];
  let next = backTarget(screen, sections);
  while (next && !chain.includes(next) && chain.length < 8) {
    chain.push(next);
    next = backTarget({ pathname: next }, sections);
  }
  return chain;
}

export type StackMove = "deeper" | "back" | "none";

/**
 * How a move from one screen to another goes: "deeper" when Back from the new screen leads (in one or more steps) to
 * the old one, "back" when Back from the old one leads to the new one, and "none" otherwise (sideways: between
 * sections, AI's pages, the same screen).
 */
export function stackMove(from: Screen, to: Screen, sections: SectionHrefs): StackMove {
  const a = clean(from.pathname);
  const b = clean(to.pathname);
  if (a === b) return "none";
  if (backChain(to, sections).includes(a)) return "deeper";
  if (backChain(from, sections).includes(b)) return "back";
  return "none";
}

/**
 * Whether a swipe from the screen's left edge goes back: only in the installed app (`display-mode: standalone`),
 * because Safari's and Chrome's tabs have their own back swipe there, at a phone's width, and only on a screen that
 * has somewhere to go back to.
 */
export function edgeSwipeAllowed({ standalone, phone, hasBack }: { standalone: boolean; phone: boolean; hasBack: boolean }): boolean {
  return standalone && phone && hasBack;
}

/**
 * Back by history when the screen before this one (in this tab) was where Back goes, so the browser's own Back and
 * Forward stay right; otherwise a new entry to the Back target.
 */
export function backByHistory(previous: string | null, target: string | null): boolean {
  return !!previous && !!target && clean(previous) === clean(target);
}
