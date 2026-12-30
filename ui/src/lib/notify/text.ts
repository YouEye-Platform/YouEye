/**
 * What an app's message may hold once it is in a person's list: plain text of a bounded length, and a link only to
 * the app itself (an app that is taken over must not send people elsewhere under its name).
 */
import { safeActionUrl } from "@/lib/notifications/action-url";

export const NOTIFY_LIMITS = { title: 200, message: 2000, body: 64 * 1024 } as const;

/** Control characters (line breaks and tabs stay), and the marks that turn text around or hide in it. */
const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g;
const TAG = /<\/?[a-z][a-z0-9]*(?:\s[^<>]*)?\/?>/gi;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };

/** An app that writes HTML (`<b>Film</b><br>`): its words and line breaks. Text without tags stays as it is. */
export function htmlToText(text: string): string {
  if (!TAG.test(text)) return text;
  TAG.lastIndex = 0;
  return text.replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\s*\/?>/gi, "\n").replace(TAG, "")
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, name: string) => ENTITIES[name]);
}

/** Cut at `max` UTF-16 units, never through a character. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, max - 1);
  return `${/[\ud800-\udbff]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}

export function plainTitle(value: unknown): string {
  return typeof value === "string" ? cut(htmlToText(value).replace(HIDDEN, "").replace(/\s+/g, " ").trim(), NOTIFY_LIMITS.title) : "";
}

export function plainMessage(value: unknown): string {
  if (typeof value !== "string") return "";
  return cut(htmlToText(value).replace(/\r\n?/g, "\n").replace(HIDDEN, "").replace(/\n{3,}/g, "\n\n").trim(), NOTIFY_LIMITS.message);
}

/** The link when it leads to the app's own address (a path is taken as one on it), else null. */
export function ownLink(value: unknown, appOrigin: string | null): string | null {
  const link = safeActionUrl(value);
  if (!link || !appOrigin) return null;
  try {
    const url = new URL(link, appOrigin);
    return url.origin === new URL(appOrigin).origin && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
