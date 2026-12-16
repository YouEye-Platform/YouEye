import { safeActionUrl } from "@/lib/notifications/action-url";

/**
 * A bookmark's link. Bookmarks are the person's, but they are stored and come back from the database (and from
 * earlier builds that never checked them), so only a web address (`http:` or `https:`) or a path on the dashboard is
 * a link; anything else (`javascript:`, `data:`, `//host`, `\\host`) shows as text. The same rule as a
 * notification's link (`safeActionUrl`).
 */
export function bookmarkHref(url: unknown): string | null {
  return safeActionUrl(url);
}

/**
 * The address a person typed for a new bookmark, as it is saved: `https://` is added when no scheme is given
 * (`github.com`). Null when it is not a web address, so the editor refuses it.
 */
export function bookmarkAddress(input: string): string | null {
  const typed = input.trim();
  if (!typed) return null;
  const url = /^https?:\/\//i.test(typed) ? typed : `https://${typed}`;
  if (!bookmarkHref(url)) return null;
  try {
    // A host is needed: "https://" alone, or one made of a scheme typed without its slashes, is not an address.
    return new URL(url).hostname ? url : null;
  } catch {
    return null;
  }
}
