import { sectionLabel, type PointerSection, type PointerSectionIcon } from "@/lib/pointer/ui-manifest";

// Settings → AI's menu comes from Pointer's UI manifest (`sections`, lib/pointer/ui-manifest.ts), so a Pointer release
// can add a screen. This list is the menu for a Pointer whose manifest lists none; labels are the Control Panel's
// `aiNavigation` messages. Access stays server-side (Pointer checks every operation).
export const AI_SECTIONS = [
  { href: "/models", labelKey: "models", icon: "box" },
  { href: "/providers", labelKey: "providers", icon: "plug", also: ["/connections"] },
  { href: "/instances", labelKey: "instances", icon: "key", also: ["/keys"] },
  { href: "/groups", labelKey: "groups", icon: "layers" },
  { href: "/routing", labelKey: "routing", icon: "eye" },
  { href: "/dashboard", labelKey: "dashboard", icon: "chart" },
  { href: "/test-model", labelKey: "testModel", icon: "flask" },
  { href: "/admin", labelKey: "admin", icon: "shield", admin: true },
] as const satisfies ReadonlyArray<{ href: string; labelKey: string; icon: PointerSectionIcon; admin?: boolean; also?: readonly string[] }>;

/** The page Settings → AI opens on. */
export const AI_DEFAULT_PATH = "/models";

export type AIMenuItem = { href: string; label: string; icon: PointerSectionIcon; also: readonly string[] };

/**
 * The menu for this person: the manifest's sections (`null`: the fallback list), administrators' sections only for
 * administrators, labels in `locale`. `fallbackLabel` reads the Control Panel's `aiNavigation` messages.
 */
export function aiMenu(sections: readonly PointerSection[] | null, isAdmin: boolean, locale: string,
  fallbackLabel: (key: (typeof AI_SECTIONS)[number]["labelKey"]) => string): AIMenuItem[] {
  if (sections) {
    return sections.filter(section => isAdmin || !section.admin)
      .map(section => ({ href: section.href, label: sectionLabel(section, locale), icon: section.icon, also: section.also }));
  }
  return AI_SECTIONS.filter(section => isAdmin || !("admin" in section && section.admin))
    .map(section => ({ href: section.href, label: fallbackLabel(section.labelKey), icon: section.icon,
      also: "also" in section ? section.also : [] }));
}

/** Whether `pathname` (a Settings path) shows `item`'s screen or one of the screens that belong to it. */
export function isAISectionActive(pathname: string, item: Pick<AIMenuItem, "href" | "also">) {
  const relative = pathname.replace(/^\/settings\/ai(?=\/|$)/, "") || AI_DEFAULT_PATH;
  return [item.href, ...item.also].some(href => relative === href || relative.startsWith(href + "/"));
}
