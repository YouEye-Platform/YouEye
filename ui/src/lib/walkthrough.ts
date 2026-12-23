/** The same four places on either Home. Only describe the things the person can see. */
export type Surface = "desktop" | "phone";
export type Thing = "drawer" | "search" | "all" | "drive" | "market" | "settings" | "bell" | "picture" | "you";
type Side = "below" | "above" | "left" | "right";
export interface Stop {
  id: "apps" | "drive" | "more" | "you";
  things: Thing[];
  layer: "apps" | null;
  preferred?: Side;
  title: string;
  text: string;
}

export function walkthroughStops({ surface, isAdmin, present }: {
  surface: Surface; isAdmin: boolean; present: ReadonlySet<Thing>;
}): Stop[] {
  const phone = surface === "phone";
  const stops: Stop[] = [];
  function add(id: Stop["id"], candidates: Thing[], layer: Stop["layer"], pair: string, preferred?: Side) {
    const things = candidates.filter(thing => present.has(thing));
    if (!things.length) return;
    const key = things.length === 1 ? things[0] : pair;
    const suffix = phone && id === "more" && present.has("search") ? "Phone" : "";
    stops.push({ id, things, layer, preferred, title: key + "Title", text: key + suffix + "Text" });
  }
  if (phone) add("apps", ["search", "all"], null, "apps");
  else add("apps", ["drawer"], "apps", "drawer");
  add("drive", ["drive"], phone ? null : "apps", "drive", phone ? undefined : "left");
  add("more", isAdmin ? ["market", "settings"] : ["settings"], "apps", "more");
  if (phone) add("you", ["you"], null, "you");
  else add("you", ["bell", "picture"], null, "account");
  return stops;
}

export interface Size { width: number; height: number }
export interface Rect extends Size { left: number; top: number }
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));

export function lightFor(things: Rect[], screen: Size): Rect {
  const left = Math.max(4, Math.min(...things.map(r => r.left)) - 8);
  const top = Math.max(4, Math.min(...things.map(r => r.top)) - 8);
  const right = Math.min(screen.width - 4, Math.max(...things.map(r => r.left + r.width)) + 8);
  const bottom = Math.min(screen.height - 4, Math.max(...things.map(r => r.top + r.height)) + 8);
  return { left, top, width: right - left, height: bottom - top };
}

export function placeBubble(light: Rect, bubble: Size, screen: Size, preferred?: Side) {
  const { width, height } = bubble;
  const edge = 12, gap = 16;
  const right = light.left + light.width, bottom = light.top + light.height;
  const big = light.width > screen.width / 2 || light.height > screen.height * .35;
  const space = {
    below: screen.height - bottom - gap - edge - height,
    above: light.top - gap - edge - height,
    left: light.left - gap - edge - width,
    right: screen.width - right - gap - edge - width,
  };
  const order: Side[] = big ? ["left", "right", "below", "above"] : ["below", "above", "left", "right"];
  if (preferred) order.unshift(preferred);
  // In a very small window keep the controls reachable even when no side has enough room.
  const side = order.find(s => space[s] >= 0) ?? order.reduce((a, b) => space[a] >= space[b] ? a : b);
  const vertical = side === "below" || side === "above";
  const x = light.left + light.width / 2;
  const y = light.top + (big ? Math.min(light.height / 2, 60) : light.height / 2);
  const left = clamp(vertical ? x - width / 2 : side === "left" ? light.left - gap - width : right + gap,
    edge, screen.width - edge - width);
  const top = clamp(!vertical ? y - height / 2 : side === "above" ? light.top - gap - height : bottom + gap,
    edge, screen.height - edge - height);
  const pointer = vertical ? clamp(x - left, 16, width - 16) : clamp(y - top, 16, height - 16);
  return { side, left, top, pointer };
}
