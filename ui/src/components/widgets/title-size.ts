/**
 * The size of the server's name on the home, as plain logic.
 *
 * The title keeps about the same footprint whatever the name's length: a short name grows to the height limit, a long
 * one gets wider and lower so its area stays alike. On a computer a person can make it 0.5 to 4 times that size
 * (`settings.titleScale`); on a phone a Medium tile gives it more room.
 */

/** About the footprint of a big search-page logo (≈ 272 × 92 px): sqrt(area) and the height limit, in px. */
const TITLE_SIDE = 158;
const TITLE_MAX_HEIGHT = 92;

export const MIN_TITLE_SCALE = 0.5;
export const MAX_TITLE_SCALE = 4;
/** The room a title's box keeps around it, both sides together (px). */
export const TITLE_ROOM = 8;
/** The window keeps this much free beside the title (px). */
export const TITLE_WINDOW_MARGIN = 32;
/** A bigger title takes at most this share of the home's height. */
const TITLE_MAX_SHARE = 0.6;
/** A phone tile higher than this is more than one row: the title fills it. */
const TALL_TILE = 120;

/** The size a person gave the title, as a factor of its usual size; missing or anything else is 1. */
export function titleScale(settings?: Record<string, unknown>): number {
  const scale = settings?.titleScale;
  return typeof scale === "number" && scale >= MIN_TITLE_SCALE && scale <= MAX_TITLE_SCALE ? scale : 1;
}

/** The settings with another title size; the usual size is not kept at all, as before titles had one. */
export function withTitleScale(settings: Record<string, unknown>, scale: number): Record<string, unknown> {
  const next = { ...settings };
  delete next.titleScale;
  return scale === 1 ? next : { ...next, titleScale: scale };
}

export interface TitleSize {
  width: number;
  height: number;
}

/**
 * The usual size of a name drawn `ratio` times wider than high, at most `available` px wide. Smaller windows get the
 * same shape a little smaller.
 */
export function usualTitleSize(ratio: number, available: number, windowWidth: number): TitleSize {
  const scale = Math.min(1, Math.max(0.6, windowWidth / 900));
  let height = Math.min(TITLE_MAX_HEIGHT * scale, (TITLE_SIDE * scale) / Math.sqrt(ratio));
  if (height * ratio > available) height = available / ratio;
  return { width: height * ratio, height };
}

/** The largest factor a title takes on this home: within `available` px across and 60% of the home's height. */
export function largestTitleScale(usual: TitleSize, available: number, homeHeight: number): number {
  return Math.max(1, Math.min(MAX_TITLE_SCALE, available / usual.width, (TITLE_MAX_SHARE * homeHeight) / usual.height));
}

/** The title on a computer's home, at the factor `scale` as far as there is room for it. */
export function titleSize(usual: TitleSize, scale: number, available: number, homeHeight: number): TitleSize {
  const s = Math.min(scale, largestTitleScale(usual, available, homeHeight));
  return { width: usual.width * s, height: usual.height * s };
}

/** The title in a phone's tile: the usual size in a strip, as large as fits in a taller one (at most 3/4 of its height). */
export function phoneTitleSize(ratio: number, tile: TitleSize, windowWidth: number): TitleSize {
  if (tile.height <= TALL_TILE) return usualTitleSize(ratio, tile.width, windowWidth);
  const height = Math.min(tile.height * 0.75, tile.width / ratio);
  return { width: height * ratio, height };
}
