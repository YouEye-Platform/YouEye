import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { designSchema, type Design } from "./lib/design";
import { fontForText, supportsText } from "./lib/coverage";
import { DRAWN_ID, titleKey, type DrawnTitle } from "./lib/drawn-title";
import { registerFont, getFont } from "./lib/fonts";
import { renderSvg } from "./lib/render";
export type { DrawnTitle } from "./lib/drawn-title";
export { renderSvg } from "./lib/render";

/** Load only pinned local font bytes, for the same renderer used in the browser. */
export async function prepareDesign(input: unknown, fontDirectory: string): Promise<Design> {
  const d = designSchema.parse(input);
  if (!supportsText(d.font, d.uppercase ? d.name.toUpperCase() : d.name)) throw new Error("This font cannot display the full title");
  const monogram = d.icon.mode === "monogram" ? fontForText(d.font, d.icon.letters || Array.from(d.name)[0]) : undefined;
  if (d.icon.mode === "monogram" && !monogram) throw new Error("These initials are not supported by the font catalogue");
  for (const font of new Set([d.font, "spacegrotesk", "oswald", ...(monogram ? [monogram] : [])])) await loadFont(font, fontDirectory);
  return d;
}

async function loadFont(font: string, fontDirectory: string): Promise<void> {
  if (getFont(font)) return;
  const bytes = await readFile(join(fontDirectory, `${font}.ttf`));
  registerFont(font, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
}

/** Effects paint the same letters many times over (a deep one, 25 times): their outline goes into the page once. */
function outlineOnce(svg: string): string {
  const outline = /<path (d="[^"]+")/.exec(svg)?.[1];
  if (!outline || svg.split(`<path ${outline}`).length < 3) return svg;
  return svg.replaceAll(`<path ${outline}`, `<use href="#${DRAWN_ID}-letters"`)
    .replace("<defs>", `<defs><path id="${DRAWN_ID}-letters" ${outline}/>`);
}

/** The titles drawn last, by name and design: a household has a few, and each stays the same until someone edits it. */
const drawings = new Map<string, DrawnTitle>();
const KEPT_DRAWINGS = 50;

/**
 * A studio title in light and dark as outlines, for the page's first paint (`Brand`'s `drawn`). Null when it can't be
 * drawn here (no studio design, a name its font can't write, a font that can't be read): the browser then draws it.
 */
export async function drawnTitle(name: string, input: unknown, fontDirectory: string): Promise<DrawnTitle | null> {
  if (!name || !input) return null;
  const key = titleKey(name, input);
  const kept = drawings.get(key);
  if (kept) {
    drawings.delete(key);
    drawings.set(key, kept);
    return kept;
  }
  try {
    const design = { ...designSchema.parse(input), name };
    if (!supportsText(design.font, design.uppercase ? name.toUpperCase() : name)) return null;
    await loadFont(design.font, fontDirectory);
    const draw = (theme: "light" | "dark") =>
      outlineOnce(renderSvg(design, theme, "title", DRAWN_ID, false, true, { label: name, title: name }));
    const drawn = { key, light: draw("light"), dark: draw("dark") };
    drawings.set(key, drawn);
    if (drawings.size > KEPT_DRAWINGS) drawings.delete(drawings.keys().next().value!);
    return drawn;
  } catch {
    return null;
  }
}
