/**
 * The widget gallery's arithmetic, as plain logic (tested without a browser).
 *
 * - How large each widget is drawn in the panel: its size on the home, made smaller only where it must be, on half a
 *   row when it stays readable there, else on a whole one.
 * - The first free place on the home for a widget added by a click.
 * - The phone's sizes for a widget (small 2×2, medium 4×2, large 4×4, strip 4×1).
 */

import { phoneWidgetSizes, type PhoneTileSize } from "@/lib/phone-home";

/** Sizes are in percent of the home, as saved (`width`, `height`). */
export interface PercentSize {
  width: number;
  height: number;
}

/** A preview is drawn at most this high (px). */
export const MAX_PREVIEW_HEIGHT = 200;
/** The wallpaper kept free around a preview in its tile (px, each side). */
export const PREVIEW_MARGIN = 12;
/** Between two tiles in a row (px). */
export const PREVIEW_GAP = 12;
/** A widget goes on half a row when it is drawn there at this scale or more. */
const HALF_ROW_SCALE = 0.7;

/** The scale of a widget of `size` px in a tile `tile` px wide: never above its real size. */
export function previewScale(size: { width: number; height: number }, tile: number): number {
  if (!(size.width > 0) || !(size.height > 0)) return 1;
  return Math.max(0, Math.min(1, (tile - 2 * PREVIEW_MARGIN) / size.width, MAX_PREVIEW_HEIGHT / size.height));
}

/** Half a row or a whole one for a widget of `size` px in a panel `panel` px wide, and its scale there. */
export function previewPlace(size: { width: number; height: number }, panel: number): { half: boolean; scale: number } {
  const half = previewScale(size, (panel - PREVIEW_GAP) / 2);
  return half >= HALF_ROW_SCALE ? { half: true, scale: half } : { half: false, scale: previewScale(size, panel) };
}

/** A widget on the home: its top-left corner and size, in percent. */
export interface PlacedBox {
  positionX: number;
  positionY: number;
  width: number;
  height: number;
}

const GAP = 1; // percent kept free around each widget
const STEP = 2;

function overlaps(a: PlacedBox, b: PlacedBox): boolean {
  return (
    a.positionX < b.positionX + b.width + GAP &&
    b.positionX < a.positionX + a.width + GAP &&
    a.positionY < b.positionY + b.height + GAP &&
    b.positionY < a.positionY + a.height + GAP
  );
}

/**
 * The first free place for a widget of `size`, reading the home row by row from the top left (a small
 * margin kept at the edges); the middle of the home when nothing is free. `covered` is what lies over the
 * home while the person adds (the open gallery and the toolbar), so a new widget lands where it is seen.
 */
export function firstFreePlace(
  placed: readonly PlacedBox[],
  size: PercentSize,
  covered: readonly PlacedBox[] = [],
): { positionX: number; positionY: number } {
  const w = Math.min(size.width, 100 - 2 * GAP);
  const h = Math.min(size.height, 100 - 2 * GAP);
  const taken = [...placed, ...covered];
  for (let y = GAP + 1; y + h <= 100 - GAP; y += STEP) {
    for (let x = GAP + 1; x + w <= 100 - GAP; x += STEP) {
      const box = { positionX: x, positionY: y, width: w, height: h };
      if (!taken.some((p) => overlaps(box, p))) return { positionX: x, positionY: y };
    }
  }
  // Nothing free beside what covers the home: the first place among the widgets alone.
  if (covered.length) return firstFreePlace(placed, size);
  return { positionX: Math.max(0, 50 - w / 2), positionY: Math.max(0, 50 - h / 2) };
}

/**
 * Where a widget dragged out of the gallery lands: centred where it was let go, kept inside the home.
 * `x` and `y` are the pointer's place in percent of the home.
 */
export function dropPlace(x: number, y: number, size: PercentSize): { positionX: number; positionY: number } {
  const clamp = (v: number, span: number) => Math.min(Math.max(0, v - span / 2), Math.max(0, 100 - span));
  return { positionX: clamp(x, size.width), positionY: clamp(y, size.height) };
}

export const PHONE_SIZE_NAMES: Record<Exclude<PhoneTileSize, "1x1">, "small" | "medium" | "large" | "strip"> = {
  "2x2": "small",
  "4x2": "medium",
  "4x4": "large",
  "4x1": "strip",
};

/** The phone sizes a widget comes in, the one it starts at first. */
export function phoneGallerySizes(widgetType: string): Exclude<PhoneTileSize, "1x1">[] {
  return phoneWidgetSizes(widgetType).filter((s): s is Exclude<PhoneTileSize, "1x1"> => s !== "1x1");
}

/** The phone home's grid: columns share the width, rows are a fixed height. */
export interface PhoneGrid {
  columnWidth: number;
  rowHeight: number;
  columnGap: number;
  rowGap: number;
}

/** The phone home's grid measures (`PHONE_GRID` in phone-home.tsx). */
export interface PhoneGridMeasures {
  rowHeight: number;
  rowGap: number;
  columnGap: number;
  /** The pages' padding on each side. */
  side: number;
  columns: number;
}

/**
 * The phone home's grid on a screen `screenWidth` wide, as the home measures it: the pages span the screen,
 * less their side padding; the columns share that width. The phone's widget gallery draws its tiles with it,
 * so a tile there is as wide as on the home, not as wide as the sheet it sits in.
 */
export function phoneHomeGrid(screenWidth: number, measures: PhoneGridMeasures): PhoneGrid & { width: number } {
  const width = Math.max(0, screenWidth - 2 * measures.side);
  const columnWidth = Math.max(0, (width - (measures.columns - 1) * measures.columnGap) / measures.columns);
  return { width, columnWidth, rowHeight: measures.rowHeight, columnGap: measures.columnGap, rowGap: measures.rowGap };
}

/** The pixel size of a phone tile of `size`, as the phone's home draws it. */
export function phoneTilePixels(size: PhoneTileSize, grid: PhoneGrid): { width: number; height: number } {
  const [cw, ch] = size.split("x").map(Number);
  return {
    width: cw * grid.columnWidth + (cw - 1) * grid.columnGap,
    height: ch * grid.rowHeight + (ch - 1) * grid.rowGap,
  };
}

/** The narrowest phone screen the phone gallery assumes before it has measured one. */
export const MIN_PHONE_SCREEN = 320;

/**
 * The screen width the phone gallery sizes its tiles for: the measured screen; before the first
 * measurement, the gallery's own width plus the pages' padding, and never less than a narrow phone, so
 * nothing is drawn at no size.
 */
export function phoneGalleryScreen(screenWidth: number, galleryWidth: number, side: number): number {
  if (screenWidth > 0) return screenWidth;
  return Math.max(MIN_PHONE_SCREEN, galleryWidth + 2 * side);
}
