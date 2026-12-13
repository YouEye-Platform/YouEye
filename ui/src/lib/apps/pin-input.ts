/**
 * Checks a drawer pin list a client sent against what the person has (apps they may use, their folders with apps).
 * A pin of something they do not have now (an app removed while the drawer was open) is left out, so the rest of
 * the change is saved; the answer is the drawer as saved.
 */

import { pinnableNow, type Pin } from "@/lib/apps/arrangement";
import type { UserApps } from "@/lib/db/queries/apps";

/** As many as All apps can hold (its layout takes up to 500 apps), so pinning never stops before the apps do. */
export const MAX_PINS = 500;

export function checkPins(value: unknown, current: UserApps): { pins: Pin[] } | { error: string; status: number } {
  if (!Array.isArray(value) || value.length > MAX_PINS) return { error: "Invalid pins", status: 400 };
  const now = pinnableNow(current);
  const pins: Pin[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") return { error: "Invalid pins", status: 400 };
    const { kind, id } = item as { kind?: unknown; id?: unknown };
    if ((kind !== "app" && kind !== "folder") || typeof id !== "string" || id.length > 128) {
      return { error: "Invalid pins", status: 400 };
    }
    if (!(kind === "app" ? now.apps : now.folders).has(id)) continue;
    const key = `${kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pins.push({ kind, id });
  }
  return { pins };
}
