/**
 * The checks UnifiedEmbed applies to a message from an app's frame, kept apart from the component so they can be
 * tested without a DOM.
 */

/** Only this embed's own frame, on the app's registered origin, is heard. */
export function isFromEmbed(
  event: { source: unknown; origin: string },
  frame: { contentWindow: unknown } | null,
  expectedOrigin: string | null,
): boolean {
  if (frame && event.source !== frame.contentWindow) return false;
  if (expectedOrigin && event.origin !== expectedOrigin) return false;
  return true;
}

/**
 * Where a `youeye:open` message asks the dashboard to go: the app's own origin only (an absolute http(s) URL whose
 * origin is the frame's), else null. The frame may not navigate the top window itself (no allow-top-navigation),
 * so a link in a widget or card would otherwise do nothing.
 */
export function openTarget(data: unknown, expectedOrigin: string | null): string | null {
  if (!expectedOrigin || !data || typeof data !== "object") return null;
  const url = (data as { url?: unknown }).url;
  if (typeof url !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return parsed.origin === expectedOrigin ? parsed.toString() : null;
}
