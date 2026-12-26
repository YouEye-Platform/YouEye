/**
 * What the shared app icon (`@youeye/branding/app-icon`) needs from an app as the dashboard's API sends it. Every
 * place that draws a person's app goes through here, so its own icon, its dark one and its tile colour never differ.
 */
export interface IconedApp {
  id: string;
  icon: string | null;
  /** Its picture for dark mode, or "tile" (docs/home.md, "App icons"). */
  icon_dark?: string | null;
  /** The person's own icon for it. */
  custom_icon_url?: string | null;
  category?: string | null;
}

export function appIconProps(app: IconedApp) {
  return { id: app.id, icon: app.icon, iconDark: app.icon_dark, customIcon: app.custom_icon_url, category: app.category };
}
