/**
 * What an app's icon is, for every place that draws one: the React component (app-icon.tsx), the pages written as
 * plain HTML and the icons handed to other surfaces as a file. No React and no DOM here, so a server can use it.
 *
 * An app's own picture stands on its own. Everything else (YouEye's apps, a named outline icon, no icon) is a white
 * symbol on a filled, coloured tile.
 */

/** The symbol's share of its tile, and the tile's corner radius as a share of its side. */
export const APP_ICON_SYMBOL = 0.56;
export const APP_ICON_CORNER = 0.24;
/** The light tile under a picture that nobody checked for dark mode. */
export const APP_ICON_LIGHT_TILE = "#f3f5f7";
/** The tile's symbol when an app names none (or one that does not exist). */
export const APP_ICON_DEFAULT_SYMBOL = "package";

/** The one table of tile colours; each has at least 3:1 with the white symbol. */
export const APP_TILE_COLORS = {
  /** YouEye's own apps, by id. */
  apps: {
    notes: "#b45309",
    wiki: "#0f766e",
    search: "#7c3aed",
    translate: "#2563eb",
    weather: "#0284c7",
    cinema: "#db2777",
    "platform-market": "#245f80",
    "platform-settings": "#52606d",
  },
  /** Any other app, by its Market category. */
  categories: {
    productivity: "#2563eb",
    media: "#db2777",
    search: "#7c3aed",
    social: "#0891b2",
    home: "#ea580c",
    utilities: "#0284c7",
    "away-from-home": "#4338ca",
    downloaders: "#ea580c",
    ai: "#4f46e5",
  },
  other: "#52525b",
} as const;

const own = (table: Readonly<Record<string, string>>, key: string | null | undefined): string | undefined =>
  key && Object.hasOwn(table, key) ? table[key] : undefined;

/** The tile's colour: the app's own, else its category's, else grey. */
export function appTileColor(id?: string | null, category?: string | null): string {
  return own(APP_TILE_COLORS.apps, id) ?? own(APP_TILE_COLORS.categories, category) ?? APP_TILE_COLORS.other;
}

/** Whether an icon value is a picture's address (as opposed to a symbol's name). */
export function isIconPicture(value: string | null | undefined): value is string {
  return !!value && /^(https?:\/\/|\/|data:image\/)/i.test(value);
}

/** A symbol's exported name: "cloud-sun" and "CloudSun" are both `CloudSun`. */
export function symbolExportName(name: string): string {
  return name.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
}

export const YOUEYE_ICON_ID = "youeye";
/** Drive in the app lists. A Market app may be called "drive"; it keeps its own icon. */
export const isDriveIcon = (id: string | null | undefined): boolean => id === "platform-drive";

export interface AppIconSource {
  /** The app's icon: a picture's address, a symbol's name, or "emoji:…". */
  icon?: string | null;
  /** Its picture for dark mode, or the word "tile": the light picture on a light tile. Nothing: the same picture. */
  iconDark?: string | null;
  /** The person's own icon for the app; it wins over everything. */
  customIcon?: string | null;
}

export type AppIconFace =
  | { kind: "picture"; light: string; /** null: the light one stays; "tile": it gets a light tile. */ dark: string | null }
  | { kind: "emoji"; emoji: string }
  | { kind: "symbol"; name: string };

/** What is drawn for these values. A person's own picture was checked by nobody, so it gets the light tile in dark. */
export function appIconFace({ icon, iconDark, customIcon }: AppIconSource): AppIconFace {
  const value = customIcon || icon;
  if (value?.startsWith("emoji:")) return { kind: "emoji", emoji: value.slice("emoji:".length) };
  if (isIconPicture(value)) {
    const dark = customIcon ? "tile" : iconDark;
    return { kind: "picture", light: value, dark: dark === "tile" || isIconPicture(dark) ? dark : null };
  }
  return { kind: "symbol", name: value || APP_ICON_DEFAULT_SYMBOL };
}

/** What is drawn once a picture did not load: the tile for the light one, the light one on a light tile for the dark. */
export function appIconFaceAfter(face: AppIconFace, failed: { light?: boolean; dark?: boolean }): AppIconFace {
  if (face.kind !== "picture") return face;
  if (failed.light) return { kind: "symbol", name: APP_ICON_DEFAULT_SYMBOL };
  return failed.dark ? { ...face, dark: "tile" } : face;
}

/** The filled tile as one SVG file; `symbol` is a complete Lucide SVG (from lucide-static), 24 × 24, stroked. */
export function appTileSvg(symbol: string, color: string): string {
  const inner = /<svg[^>]*>([\s\S]*)<\/svg>/.exec(symbol)?.[1]?.trim() ?? "";
  const scale = (100 * APP_ICON_SYMBOL) / 24;
  const at = (100 - 100 * APP_ICON_SYMBOL) / 2;
  const round = (n: number) => Number(n.toFixed(4));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="${100 * APP_ICON_CORNER}" fill="${color}"/>` +
    `<g transform="translate(${round(at)} ${round(at)}) scale(${round(scale)})" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</g></svg>`;
}
