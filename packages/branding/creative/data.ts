import type { Design } from "../lib/design";
import { iconPalette } from "../lib/icon-styles";
import type { BrandingMessageKey } from "../messages";
export type Kind = "title" | "icon";
export const effects: [Design["effect"], BrandingMessageKey][] = [
  ["flat", "effect.flat"],
  ["shadow", "effect.shadow"],
  ["extrude", "effect.extrude"],
  ["outline", "effect.outline"],
  ["neon", "effect.neon"],
  ["chrome", "effect.chrome"],
  ["sticker", "effect.sticker"],
  ["echo", "effect.echo"],
  ["glitch", "effect.glitch"],
  ["halftone", "effect.halftone"],
];
export function paint(d: Design, kind: Kind, p: string[]): Design {
  if (kind === "icon") return { ...d, icon: { ...d.icon, ...iconPalette(p) } };
  const [, ink, secondary, darkInk] = p;
  return {
    ...d,
    light: { ...d.light, ink, secondary },
    dark: { ...d.dark, ink: darkInk, secondary },
  };
}
export function finish(d: Design, effect: Design["effect"]): Design {
  return {
    ...d,
    effect,
    outline:
      effect === "sticker"
        ? 4
        : effect === "outline"
          ? Math.max(2, d.outline)
          : d.outline,
    depth: Math.max(6, d.depth),
  };
}
export type Locks = { identity: boolean; finish: boolean; colour: boolean };
