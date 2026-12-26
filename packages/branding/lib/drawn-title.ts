/**
 * A studio title the server has drawn already: the light and the dark artwork as outlines, so the browser needs none
 * of the title fonts (up to 3 MB) to show it. `key` says which name and design it was drawn from: a page uses it only
 * for that title, and loads the fonts for any other.
 */
export interface DrawnTitle {
  key: string;
  light: string;
  dark: string;
}

/** Stands for the artwork's ids until a page gives it its own: one page can show the same title twice. */
export const DRAWN_ID = "ye-drawn-title";

/** The same on the server and in the browser. The design's icon is no part of its title. */
export function titleKey(name: string, design: unknown): string {
  const { icon: _icon, ...title } = (design && typeof design === "object" ? design : {}) as Record<string, unknown>;
  const text = JSON.stringify([name, title]);
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${text.length}-${(a >>> 0).toString(16)}${(b >>> 0).toString(16).padStart(8, "0")}`;
}

/** The drawing that is of this very title, if one of these is. */
export function drawnFor(
  name: string, design: unknown, drawings: readonly (DrawnTitle | null | undefined)[] | undefined,
): DrawnTitle | null {
  const ready = drawings?.filter((drawing): drawing is DrawnTitle =>
    !!drawing && typeof drawing.light === "string" && typeof drawing.dark === "string") ?? [];
  if (!ready.length) return null;
  const key = titleKey(name, design);
  return ready.find((drawing) => drawing.key === key) ?? null;
}

/** The artwork with ids of its own. */
export function withOwnIds(markup: string, id: string): string {
  return markup.replaceAll(`id="${DRAWN_ID}-`, `id="${id}-`).replaceAll(`#${DRAWN_ID}-`, `#${id}-`);
}
