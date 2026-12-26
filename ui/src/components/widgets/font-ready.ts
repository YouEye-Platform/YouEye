import { pendingTitleFontSheet } from "@/lib/title-font-sheet";

/** The fonts that have come, or never will. */
const settled = new Set<string>();

/**
 * Whether the letters of `el` stand in their own font. A web font still on its way is fetched, and `then` runs once
 * it has come (or failed: the letters then keep the next one). Until that the proportions are another font's, so a
 * widget that sets its own size waits with it: its box on the home is saved.
 */
export function fontReady(el: Element, then: () => void): boolean {
  const { fontStyle, fontWeight, fontFamily } = getComputedStyle(el);
  const font = `${fontStyle} ${fontWeight} 16px ${fontFamily}`;
  if (settled.has(font)) return true;
  // The browser takes a font it hasn't been told of for one of the system's: ready.
  const sheet = pendingTitleFontSheet(fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, ""));
  if (sheet) {
    for (const event of ["load", "error"]) sheet.addEventListener(event, then, { once: true });
    return false;
  }
  const text = el.textContent ?? "";
  try {
    if (document.fonts.check(font, text)) return true;
  } catch {
    return true; // not a font a browser can look up
  }
  const done = () => { settled.add(font); then(); };
  document.fonts.load(font, text).then(done, done);
  return false;
}
