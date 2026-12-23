import { DRIVE_APP_ID } from "@/lib/apps/drive-app";
import { lightFor, walkthroughStops, type Rect, type Stop, type Surface, type Thing } from "@/lib/walkthrough";

/** An installed app has the phone's bar at any width. The phone home itself is only on narrow screens. */
export function surface(): Surface {
  return window.matchMedia("(max-width: 640px), (display-mode: standalone)").matches ? "phone" : "desktop";
}

export function layerFor(id: Stop["id"] | null, phone: boolean) {
  const layer = id === "more" || (!phone && (id === "apps" || id === "drive")) ? "apps" : null;
  window.dispatchEvent(new CustomEvent("youeye:walkthrough-layer", { detail: { layer } }));
}

/** Convert a same-origin drawer row into Home coordinates. Ignore hidden pages and clipped tiles. */
function bounds(el: Element | null, offset?: DOMRect): Rect | null {
  if (!el || el.closest('[aria-busy="true"]') || getComputedStyle(el).visibility === "hidden") return null;
  const rect = el.getBoundingClientRect();
  // Aim at the sheet's resting position. Following each frame of its spring would restart the glide.
  const sheet = el.closest("[data-sheet-list]")?.parentElement;
  const travel = sheet ? sheet.getBoundingClientRect().top - sheet.offsetTop : 0;
  const left = rect.left + (offset?.left ?? 0), top = rect.top + (offset?.top ?? 0) - travel;
  const { width, height } = rect;
  if (!width || !height || left < -1 || top < -1 || left + width > innerWidth + 1 || top + height > innerHeight + 1) return null;
  const clip = el.closest(el.hasAttribute("data-flip-key") ? ".overflow-y-auto" : "[data-home-pages]")?.getBoundingClientRect();
  if (clip && (rect.top < clip.top - 1 || rect.bottom > clip.bottom + 1)) return null;
  // Rows in the drawer touch each other. Leave out their own padding so the light stays clear of the next one.
  const inset = el.hasAttribute("data-drawer-row") ? parseFloat(getComputedStyle(el).paddingTop) : 0;
  return { left, top: top + inset, width, height: height - 2 * inset };
}

/**
 * Whether a tile of the phone home is on the page in view, there or a scroll away: on a short screen, or with the
 * install row above them, the pages scroll and their last tiles start below the edge. `show` scrolls it into view.
 */
function reachable(tile: Element, show: boolean): boolean {
  const pages = tile.closest("[data-home-pages]");
  if (!pages) return false;
  const view = pages.getBoundingClientRect(), rect = tile.getBoundingClientRect();
  if (!rect.height || rect.height > view.height || rect.left < view.left - 1 || rect.right > view.right + 1) return false;
  const by = Math.max(rect.bottom - view.bottom, 0) || Math.min(rect.top - view.top, 0);
  if (Math.abs(by) <= 1) return true;
  const room = pages.scrollHeight - pages.clientHeight - pages.scrollTop;
  if (getComputedStyle(pages).overflowY !== "auto" || by > room + 1 || -by > pages.scrollTop + 1) return false;
  if (show) pages.scrollTop += by + 8 * Math.sign(by); // The light reaches 8px past the tile.
  return true;
}

const selector = (name: string) => `[data-walkthrough="${name}"]`;
export const picture = () => document.querySelector<HTMLElement>(selector(surface() === "phone" ? "you" : "picture"));

export function measure(isAdmin: boolean, id: Stop["id"] | null, waiting: boolean, starting: boolean) {
  const layout = surface();
  const phone = layout === "phone";
  const screen = { width: innerWidth, height: innerHeight };
  const areas = new Map<Thing, Rect>();
  const frame = document.querySelector<HTMLIFrameElement>('iframe[src^="/embed/drawer?"]');
  const drawer = phone ? document : frame?.contentDocument;
  const offset = phone ? undefined : frame?.getBoundingClientRect();
  function add(thing: Thing, el: Element | null, frameRect?: DOMRect) {
    const rect = bounds(el, frameRect);
    if (rect) areas.set(thing, rect);
  }
  for (const name of ["search", "all", "you", "bell", "picture"] as const) {
    add(name, document.querySelector(selector(name)));
  }
  const panel = drawer?.querySelector(selector("drawer"));
  if (panel && drawer) {
    if (phone && id === "more") {
      const list = panel.closest("[data-sheet-list]");
      if (list && list.scrollHeight > list.clientHeight) list.scrollTop = list.scrollHeight;
    }
    for (const name of ["drawer", "market", "settings"] as const) {
      add(name, drawer.querySelector(selector(name)), offset);
    }
  }
  const drive = phone ? document.querySelector(`[data-home-key="a:${DRIVE_APP_ID}"]`)
    : panel?.querySelector(`[data-flip-key="app:${DRIVE_APP_ID}"]`);
  // A saved phone layout can already have a slot while the actual app is still unknown.
  const driveKnown = !phone || !!drive?.querySelector("[data-launch-icon]");
  const driveReachable = phone && driveKnown && !!drive && reachable(drive, id === "drive");
  if (driveKnown) add("drive", drive ?? null, offset);
  const present = new Set(areas.keys());
  if (driveReachable) present.add("drive");
  // The sheet is mounted only for its own stop. Count it in advance, then use its real controls.
  if (phone && id !== "more" && present.has("search")) {
    present.add("settings");
    if (isAdmin) present.add("market");
  }
  // The drawer and the phone home can both be on screen before their apps are known (or when they failed to load).
  // A wide installed window has the phone's bar without a phone home: no tiles to wait for.
  const appsKnown = !phone ? !!panel?.hasAttribute("data-apps-known")
    : !matchMedia("(max-width: 640px)").matches || !!document.querySelector("[data-home-apps-known]");
  const pending = phone ? id === "more" && !areas.has("settings") : !areas.has("drawer");
  // Prewarming can finish after the invitation. Start the bounded wait when the layer is requested. The tour itself
  // also waits for the apps, so its dots are right from the first stop.
  if (waiting && id && id !== "you" && (pending || (starting && !appsKnown))) return null;
  if (pending && !phone && id === null) {
    present.add("drawer");
    present.add("settings");
  }
  const stops = walkthroughStops({ surface: layout, isAdmin, present });
  const stop = stops.find(s => s.id === id);
  const things = stop?.things.flatMap(thing => areas.get(thing) ?? []) ?? [];
  const light = things.length ? lightFor(things, screen) : null;
  return { id, stops, light, screen, phone, appsKnown, countKnown: appsKnown && !pending };
}
