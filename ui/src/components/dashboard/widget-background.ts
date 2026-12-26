/**
 * What a widget stands on, from its saved settings. The one place that reads them: the home, the phone's tiles, the
 * gallery's previews and the settings dialog all go through here, so what is drawn and what is said never differ.
 *
 * - none: straight on the wallpaper (nothing saved, or `transparent`);
 * - card: the frosted card (`default`, and `glass`, saved by older versions);
 * - color: the person's own colour (`custom`); older versions could save it without a colour.
 */
export type WidgetBackground = { kind: "none" } | { kind: "card" } | { kind: "color"; color?: string };

export function widgetBackground(settings?: Record<string, unknown>): WidgetBackground {
  switch (settings?.backgroundStyle) {
    case "default":
    case "glass":
      return { kind: "card" };
    case "custom": {
      const color = settings.customBackgroundColor;
      return typeof color === "string" && color ? { kind: "color", color } : { kind: "color" };
    }
    default:
      return { kind: "none" };
  }
}
