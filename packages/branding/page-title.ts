import { designSchema } from "./lib/design";
import { supportsText } from "./lib/coverage";

/**
 * The name the household gave its box, or "" while it still carries the product's ("YouEye", in any case): setup
 * stores that when nobody picked a name. A title never presents it as the box's own. Drive's server has the same rule
 * (`boxName` in api/internal/drive/web_header.go).
 */
export function boxName(siteName: string | null | undefined): string {
  const name = (siteName ?? "").trim();
  return name.toLowerCase() === "youeye" ? "" : name;
}

/**
 * What a page's header shows: the box's own name in its style, or, on a box without one, what the page is (`page`,
 * "Home" or "Settings" in the person's language). A studio title whose font can't write that word gives way to plain
 * text.
 */
export function headerTitle<S extends object>(
  siteName: string | null | undefined, style: S | null, page: string,
): { name: string; style: S | null } {
  const name = boxName(siteName);
  if (name) return { name, style };
  if (!style || !("mytitle" in style) || !style.mytitle) return { name: page, style };
  const design = designSchema.safeParse(style.mytitle);
  if (design.success && supportsText(design.data.font, page + page.toUpperCase())) return { name: page, style };
  return { name: page, style: { ...style, mytitle: undefined } };
}
