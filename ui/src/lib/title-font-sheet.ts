import { FONT_CSS_MAP } from "@/lib/site-name-utils";

const id = (family: string) => `gf-${family.replace(/\s+/g, "-")}`;
/** The sheets that couldn't be loaded: nothing waits for them. */
const failed = new WeakSet<HTMLLinkElement>();

/** Adds the stylesheet that declares a server title's font to the page, once. */
export function addTitleFontSheet(family: string): void {
  const href = FONT_CSS_MAP[family];
  if (!href || document.getElementById(id(family))) return;
  const link = document.createElement("link");
  link.id = id(family);
  link.rel = "stylesheet";
  link.href = href;
  link.addEventListener("error", () => failed.add(link), { once: true });
  document.head.appendChild(link);
}

/** The added stylesheet of a font while it is still on its way: until it is there the browser doesn't know the font. */
export function pendingTitleFontSheet(family: string): HTMLLinkElement | null {
  const link = document.getElementById(id(family));
  return link instanceof HTMLLinkElement && !link.sheet && !failed.has(link) ? link : null;
}
