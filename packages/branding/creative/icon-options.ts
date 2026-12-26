// What an icon is made of (Picture, Shape, Colours), the first icons made for a name and random others, all built from Title Studio's own data:
// icons.json, emojiChoices, symbolGroups, iconStyles, palettes and the curated server-name groups.
import icons from "../lib/icons.json";
import { palettes, type Design } from "../lib/design";
import { iconPalette, iconStyles, symbolGroups } from "../lib/icon-styles";
import { nameRegistry, pick } from "./server-names";

type Icon = Design["icon"];
const has = (s: string) => Object.hasOwn(icons, s);

/* ── Picture ─────────────────────────────────────────────── */
export type Picture =
  | { kind: "symbol"; symbol: string }
  | { kind: "letters"; letters: string }
  | { kind: "emoji"; emoji: string }
  | { kind: "photo"; image: string };
export function pictureOf(d: Design): Picture {
  const c = d.icon;
  if (c.mode === "symbol") return { kind: "symbol", symbol: c.symbol };
  if (c.mode === "emoji") return { kind: "emoji", emoji: c.emoji };
  if (c.mode === "upload" && c.image) return { kind: "photo", image: c.image };
  return { kind: "letters", letters: c.letters || initials(d.name) };
}
export function pictureId(p: Picture) {
  return p.kind === "symbol" ? `s:${p.symbol}` : p.kind === "letters" ? `l:${p.letters}` : p.kind === "emoji" ? `e:${p.emoji}` : "p:photo";
}
export function withPicture(d: Design, p: Picture): Design {
  const icon: Icon = { ...d.icon, transparent: false, rotation: 0, x: 0, y: 0 };
  if (p.kind === "symbol") Object.assign(icon, { mode: "symbol", symbol: p.symbol, scale: 62 });
  if (p.kind === "letters") Object.assign(icon, { mode: "monogram", letters: p.letters, scale: p.letters.length > 2 ? 72 : 64 });
  if (p.kind === "emoji") Object.assign(icon, { mode: "emoji", emoji: p.emoji, scale: 62 });
  if (p.kind === "photo") Object.assign(icon, { mode: "upload", image: p.image, scale: 92 }); // the largest the design allows
  return { ...d, icon };
}
/** The design under a new name. An icon that still shows the letters made from the old name follows the new name
 * (setup starts from a random name, and the owner types their own); letters the owner chose and any other picture
 * stay as they are. */
export function renameDesign(d: Design, name: string): Design {
  if (name === d.name) return d;
  const letters = d.icon.mode === "monogram" ? d.icon.letters : "";
  if (!letters || letters !== initials(d.name)) return { ...d, name };
  return { ...d, name, icon: { ...d.icon, letters: initials(name) } };
}
// Also the words setup puts before a last name ("Los Rivera", "Familie Rivera").
const skip = new Set(["the", "a", "an", "of", "and", "los", "les", "familie", "семья"]);
/** The name's first letter, or the first letters of its first two words ("Blue Moon" → "BM"). */
export function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const main = words.filter((w) => !skip.has(w.toLowerCase()));
  const use = (main.length ? main : words).slice(0, 2);
  return use.map((w) => Array.from(w)[0]?.toUpperCase() ?? "").join("") || "Y";
}
export function letterIdeas(name: string): string[] {
  const words = name.trim().split(/\s+/).filter((w) => w && !skip.has(w.toLowerCase()));
  const first = Array.from(words[0] ?? name)[0]?.toUpperCase() ?? "Y";
  const two = Array.from(words[0] ?? name).slice(0, 2).join("");
  const ideas = [initials(name), first, two.charAt(0).toUpperCase() + two.slice(1).toLowerCase(), initials(name).toLowerCase()];
  return ideas.filter((s, i) => s && ideas.indexOf(s) === i);
}
/** Symbols that go with the name: words in it (moon, house, fire…), then its group in the curated names. */
const groupSymbols: Record<string, string[]> = {
  Space: ["planet", "moon-stars", "rocket", "shooting-star", "star-four", "sun-horizon", "moon"],
  Nature: ["leaf", "tree", "flower-tulip", "butterfly", "bird", "acorn", "plant", "feather"],
  Places: ["house", "house-line", "tent", "door", "key", "armchair", "lamp", "coffee"],
  Playful: ["smiley", "ice-cream", "cookie", "popcorn", "balloon", "confetti", "heart", "game-controller"],
  Elements: ["drop", "fire", "snowflake", "waves", "lightning", "wind", "diamond", "cloud"],
  Adventures: ["compass", "mountains", "map-trifold", "paper-plane-tilt", "binoculars", "tent", "flag-pennant", "signpost"],
};
const roots = (() => {
  const set = new Set<string>();
  for (const id of Object.keys(icons)) {
    if (id.endsWith("-logo")) continue;
    for (const part of id.split("-")) if (part.length >= 4) set.add(part);
  }
  return [...set];
})();
export function nameSymbols(name: string): string[] {
  const out: string[] = [];
  for (const w of name.toLowerCase().split(/\s+/)) {
    if (w.length < 3) continue;
    if (has(w)) out.push(w);
    for (const r of roots) {
      if (r !== w && (w.startsWith(r) || w.endsWith(r))) {
        if (has(r)) out.push(r);
        out.push(...Object.keys(icons).filter((id) => id.startsWith(r + "-") && !id.endsWith("-logo")).slice(0, 2));
      }
    }
  }
  const group = Object.entries(nameRegistry).find(([, names]) => (names as readonly string[]).includes(name.trim()))?.[0];
  // The sparkle is everywhere by now: only for a name that has the word, or for whoever picks it.
  out.push(...(groupSymbols[group ?? ""] ?? []), ...symbolGroups.Favourites.filter((s) => s !== "sparkle"));
  return out.filter((s, i) => has(s) && out.indexOf(s) === i);
}
/* ── Shape (tile shape, finish, pattern) ─────────────────── */
export type ShapeOption = { id: string; shape: Icon["shape"]; finish: Icon["finish"]; pattern: Icon["pattern"]; gradient: boolean };
const shapeList: Omit<ShapeOption, "id">[] = [
  ...(["squircle", "rounded", "circle", "square", "hexagon", "diamond"] as const).map((shape) => ({ shape, finish: "plain" as const, pattern: "none" as const, gradient: false })),
  { shape: "squircle", finish: "raised", pattern: "none", gradient: false },
  { shape: "circle", finish: "raised", pattern: "none", gradient: true },
  { shape: "squircle", finish: "glass", pattern: "none", gradient: true },
  { shape: "circle", finish: "neon", pattern: "none", gradient: false },
  { shape: "rounded", finish: "sticker", pattern: "none", gradient: false },
  { shape: "circle", finish: "stamp", pattern: "none", gradient: false },
  ...iconStyles.map((s) => ({ shape: s.icon.shape!, finish: s.icon.finish!, pattern: s.icon.pattern!, gradient: !!s.icon.gradient })),
  ...(["dots", "rays", "grid", "waves", "orbit"] as const).map((pattern) => ({ shape: "squircle" as const, finish: "plain" as const, pattern, gradient: false })),
];
export const shapeOptions: ShapeOption[] = shapeList
  .map((s) => ({ ...s, id: `${s.shape}-${s.finish}-${s.pattern}-${s.gradient ? "fade" : "solid"}` }))
  .filter((s, i, all) => all.findIndex((o) => o.id === s.id) === i);
export function shapeIndex(d: Design) {
  const c = d.icon;
  return shapeOptions.findIndex((s) => s.shape === c.shape && s.finish === c.finish && s.pattern === c.pattern && s.gradient === c.gradient);
}
export function withShape(d: Design, s: ShapeOption): Design {
  return { ...d, icon: { ...d.icon, shape: s.shape, finish: s.finish, pattern: s.pattern, gradient: s.gradient, radius: 30, border: 0, transparent: false } };
}

/* ── Colours ─────────────────────────────────────────────── */
export type ColourOption = { id: string; name?: string; icon: Partial<Icon> };
function mix(a: string, b: string, t: number) {
  const n = (h: string, i: number) => parseInt(h.slice(i, i + 2), 16);
  return "#" + [1, 3, 5].map((i) => Math.round(n(a, i) * (1 - t) + n(b, i) * t).toString(16).padStart(2, "0")).join("");
}
/** The title's own colours: its ink on its second colour (light), its pale ink on its ink (dark). */
export function titleColours(d: Design): Partial<Icon> {
  return iconPalette(["", d.light.ink, d.light.secondary, d.dark.ink]);
}
export function titleColoursDark(d: Design): Partial<Icon> {
  return {
    background: d.light.ink,
    backgroundDark: mix(d.light.ink, "#000000", 0.35),
    accent: d.light.secondary,
    accentDark: d.light.ink,
    foreground: d.dark.ink,
    foregroundDark: d.dark.ink,
    match: false,
  };
}
export function colourOptions(d: Design): ColourOption[] {
  return [
    { id: "title", icon: titleColours(d) },
    { id: "title-dark", icon: titleColoursDark(d) },
    ...palettes.map((p) => ({ id: p[0], name: p[0], icon: iconPalette(p) })),
  ];
}
const sameColours = (c: Icon, o: Partial<Icon>) =>
  c.background === o.background && c.foreground === o.foreground && c.backgroundDark === o.backgroundDark && c.foregroundDark === o.foregroundDark;
export function colourIndex(d: Design) {
  return colourOptions(d).findIndex((o) => sameColours(d.icon, o.icon));
}
export function withColours(d: Design, o: ColourOption): Design {
  return { ...d, icon: { ...d.icon, ...o.icon, match: false } };
}

/* ── The first icon, ideas "made for" the name, shuffling ─── */
export function firstIcon(d: Design): Design {
  return withColours(withShape(withPicture(d, { kind: "letters", letters: initials(d.name) }), shapeOptions[0]), colourOptions(d)[0]);
}
function seeded(text: string) {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  return () => ((h = Math.imul(h ^ (h >>> 15), 2246822507) ^ Math.imul(h ^ (h >>> 13), 3266489909)) >>> 0) / 4294967296;
}
/** About eight finished icons for this name and title, the same every time for the same name. */
export function madeFor(d: Design): Design[] {
  const random = seeded(d.name + d.light.ink);
  const symbols = nameSymbols(d.name);
  const L = initials(d.name);
  const shape = (id: string) => shapeOptions.find((s) => s.id.startsWith(id))!;
  const opts = colourOptions(d);
  const style = (i: number) => {
    const s = iconStyles[i];
    return { id: `style-${i}`, icon: { background: s.icon.background, backgroundDark: s.icon.backgroundDark, foreground: s.icon.foreground, foregroundDark: s.icon.foregroundDark, accent: s.icon.accent, accentDark: s.icon.accentDark } };
  };
  const make = (p: Picture, s: ShapeOption, c: ColourOption) => withColours(withShape(withPicture(d, p), s), c);
  const sym = (i: number) => ({ kind: "symbol" as const, symbol: symbols[i % symbols.length] });
  const two = pick([1, 2, 3, 4, 5, 6], random);
  return [
    make({ kind: "letters", letters: L }, shape("squircle-plain"), opts[0]),
    make({ kind: "letters", letters: L }, shape("circle-plain"), opts[1]),
    make(sym(0), shape("squircle-plain"), opts[0]),
    make(sym(0), shape("rounded-plain"), opts[1]),
    make(sym(1), shape("squircle-raised"), opts[0]),
    make(sym(2), shape("circle-raised"), style(two)),
    make({ kind: "letters", letters: L }, shape("squircle-glass"), style((two + 3) % iconStyles.length)),
    make(sym(3), shape("squircle-plain-dots"), opts[1]),
  ];
}
/** Another icon for the same name: another picture (now and then its letters), shape and colours. */
export function shuffleIcon(d: Design, random = Math.random): Design {
  const current = pictureId(pictureOf(d));
  const pool = nameSymbols(d.name).slice(0, 16).filter((s) => `s:${s}` !== current);
  const letters = { kind: "letters" as const, letters: initials(d.name) };
  const pictured = withPicture(d, random() < 0.2 && current !== pictureId(letters) ? letters : { kind: "symbol", symbol: pick(pool, random) });
  const shape = shapeIndex(d);
  const shaped = withShape(pictured, pick(shapeOptions.filter((_, n) => n !== shape), random));
  const colour = colourIndex(d);
  return withColours(shaped, pick(colourOptions(shaped).filter((_, n) => n !== colour), random));
}
export const sameIcon = (a: Design, b: Design) => JSON.stringify(a.icon) === JSON.stringify(b.icon);

/** How many icons the icon page shows side by side. */
export const ICON_CHOICES = 8;
/** The icons the page opens with: the one the design has, then the ones made for its name. */
export function firstChoices(d: Design): Design[] {
  return [d, ...madeFor(d).filter((idea) => !sameIcon(idea, d))].slice(0, ICON_CHOICES);
}
/** The picked icon, then seven that were not among `shown`, each with a picture of its own as long as there are enough. */
export function otherChoices(picked: Design, shown: readonly Design[], random = Math.random): Design[] {
  const list = [picked];
  const pictures = new Set<string>();
  for (let tries = 0; list.length < ICON_CHOICES; tries++) {
    const next = shuffleIcon(picked, random);
    const picture = pictureId(pictureOf(next));
    if (tries < 300 && (pictures.has(picture) || [...shown, ...list].some((d) => sameIcon(d, next)))) continue;
    pictures.add(picture);
    list.push(next);
  }
  return list;
}
