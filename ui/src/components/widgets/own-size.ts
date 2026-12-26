/**
 * The size an element has in its widget, before anything done to the widget as a whole: the scale of a preview in the
 * widget gallery or of a widget lifted off the home, the tilt of a phone's tile while the home is edited.
 * `getBoundingClientRect()` gives the size after those, font sizes and `clientWidth` are before them. The element's own
 * transform (a slanted or stretched title) counts, as it is part of how the widget looks.
 */
export function ownSize(el: Element): { width: number; height: number } {
  const style = getComputedStyle(el);
  const width = parseFloat(style.width);
  const height = parseFloat(style.height);
  if (!(width > 0) || !(height > 0)) return { width: 0, height: 0 };
  if (style.transform === "none") return { width, height };
  const matrix = new DOMMatrixReadOnly(style.transform);
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => {
    const point = matrix.transformPoint({ x: (x * width) / 2, y: (y * height) / 2 });
    return { x: point.x / point.w, y: point.y / point.w };
  });
  const span = (values: number[]) => Math.max(...values) - Math.min(...values);
  return { width: span(corners.map((c) => c.x)), height: span(corners.map((c) => c.y)) };
}
