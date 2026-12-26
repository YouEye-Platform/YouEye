/**
 * The box of a widget that fits itself to its content (`autoFit`), as plain logic: the home and the gallery's previews
 * both use it, so a preview has the size the widget gets once it is added. Boxes are in percent of the home.
 */

export interface PercentBox {
  positionX: number;
  positionY: number;
  width: number;
  height: number;
}

/** What a widget reports of its content (px). `usual`: the title at its usual size, without the room around it. */
export interface ReportedSize {
  height: number;
  width?: number;
  usual?: { width: number; height: number };
}

/** A smaller difference than this (percent of the home) leaves the home's box as it is, so nothing is saved over and
 *  over. A preview, which saves nothing, follows more closely. */
const SLACK = 0.5;

/**
 * The box after a report, or null when it stays as it is. Without `hugs` only the height follows the content; with it
 * (the home's title) the box hugs the content both ways round the centre it was saved at. A title made bigger or
 * smaller by the person (`scaled`) keeps its place even where that reaches past a small window: it is shown on the page
 * (`shownBox`) and is back in its place in a larger one.
 */
export function fitReported(
  box: PercentBox,
  reported: ReportedSize,
  home: { width: number; height: number },
  { hugs = false, scaled = false, slack = SLACK }: { hugs?: boolean; scaled?: boolean; slack?: number } = {},
): PercentBox | null {
  if (home.width <= 0 || home.height <= 0) return null;
  const percent = (px: number, total: number) => Math.max(0, Math.min(100, (px / total) * 100));
  const height = percent(reported.height, home.height);
  if (!hugs || reported.width === undefined) {
    return Math.abs(height - box.height) > slack ? { ...box, height } : null;
  }
  const width = percent(reported.width, home.width);
  if (Math.abs(width - box.width) <= slack && Math.abs(height - box.height) <= slack) return null;
  const centre = box.positionX + box.width / 2;
  return {
    positionX: scaled ? centre - width / 2 : Math.max(0, Math.min(100 - width, centre - width / 2)),
    positionY: box.positionY,
    width,
    height,
  };
}

/** Where a widget shows: its box, and for a title made bigger or smaller moved as far as the page needs to hold it. */
export function shownBox<T extends PercentBox>(box: T, scaled: boolean): T {
  if (!scaled) return box;
  const held = (at: number, length: number) => Math.max(0, Math.min(100 - length, at));
  return { ...box, positionX: held(box.positionX, box.width), positionY: held(box.positionY, box.height) };
}
