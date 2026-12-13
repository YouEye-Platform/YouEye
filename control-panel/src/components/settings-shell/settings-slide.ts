"use client";

/**
 * Settings on a phone moves like a phone's own settings (the rules are in settings-stack.ts). Going deeper (the list,
 * a section, a page in it) slides the new screen in from the right with the push spring over the screen you came
 * from, which moves a third to the left and dims; Back reverses it. The screen you came from is a copy (`inert`,
 * `aria-hidden`) taken just before the route changes (a click on a link, the browser's Back) and dropped when the
 * slide ends; a screen opened some other way has no copy and slides over the plain background. In the installed app
 * only (Safari's and Chrome's tabs have their own), a swipe from the left 20 px drags the screen 1:1 and goes back
 * past half the width or on a flick, otherwise it slides back. Back goes where the Back link goes, by history when
 * the screen before was that one. With Reduce Motion the new screen only fades in.
 */

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import {
  edgeSwipeGoesBack,
  fade,
  prefersReducedMotion,
  releaseVelocity,
  spring,
  startsEdgeSwipe,
  type PointerSample,
  type SpringHandle,
} from "@youeye/motion";
import { backByHistory, backTarget, edgeSwipeAllowed, stackMove, type Screen, type SectionHrefs } from "./settings-stack";

/** Below this width Settings is a stack of screens (the sidebar shows from `md` up). */
const PHONE_QUERY = "(max-width: 767px)";
const STANDALONE_QUERY = "(display-mode: standalone)";
/** The screen underneath moves this share of the width to the left, and dims this much. */
const UNDER_SHIFT = 1 / 3;
const UNDER_DIM = 0.12;
/** A finger moves this far before a swipe from the edge is told apart from a scroll. */
const SWIPE_SLOP = 6;
/** A copy taken this long before the route changes is not that change's (the click didn't navigate). */
const SHOT_FRESH_MS = 4000;
/** A swipe back whose route never changed gives the screen back after this long. */
const SWIPE_ROUTE_MS = 3000;
/** Copies of screens kept for a swipe back to show underneath. */
const SHOTS_KEPT = 4;

interface Shot {
  path: string;
  el: HTMLElement;
  left: number;
  top: number;
  width: number;
  time: number;
}

interface Run {
  p: number;
  anim: SpringHandle | null;
  setP(p: number): void;
  end(): void;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function phoneWidth(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(PHONE_QUERY).matches;
}

function standalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true || (typeof window.matchMedia === "function" && window.matchMedia(STANDALONE_QUERY).matches);
}

/** A copy of the screen as it is drawn now: nothing in it can be reached, focused or read out. */
function shoot(workspace: HTMLElement, path: string): Shot {
  const rect = workspace.getBoundingClientRect();
  const el = workspace.cloneNode(true) as HTMLElement;
  el.setAttribute("inert", "");
  el.setAttribute("aria-hidden", "true");
  el.removeAttribute("id");
  for (const node of el.querySelectorAll("[id]")) node.removeAttribute("id");
  for (const prop of ["transform", "position", "z-index", "box-shadow", "min-height", "opacity"]) el.style.removeProperty(prop);
  // Nothing in the copy loads or plays again (an app's settings frame would run a second time): frames and media
  // become empty boxes of their size, a canvas a still copy of its picture.
  const LIVE = "iframe, video, audio, object, embed, canvas";
  const originals = [...workspace.querySelectorAll(LIVE)];
  [...el.querySelectorAll(LIVE)].forEach((node, index) => {
    const original = originals[index];
    const box = original?.getBoundingClientRect();
    let still: HTMLElement;
    if (node instanceof HTMLCanvasElement && original instanceof HTMLCanvasElement) {
      const copy = document.createElement("canvas");
      copy.width = original.width;
      copy.height = original.height;
      try { copy.getContext("2d")?.drawImage(original, 0, 0); } catch { /* a tainted or lost canvas: left blank */ }
      still = copy;
    } else {
      still = document.createElement("div");
    }
    still.className = (node as HTMLElement).className ?? "";
    still.setAttribute("style", (node as HTMLElement).getAttribute("style") ?? "");
    if (box) Object.assign(still.style, { width: `${box.width}px`, height: `${box.height}px` });
    node.replaceWith(still);
  });
  return { path, el, left: rect.left, top: rect.top, width: rect.width, time: performance.now() };
}

function fixedLayer(z: number): HTMLDivElement {
  const layer = document.createElement("div");
  layer.setAttribute("data-settings-stack", "");
  layer.setAttribute("aria-hidden", "true");
  layer.setAttribute("inert", "");
  Object.assign(layer.style, {
    position: "fixed", left: "0", top: "0", width: "100vw", height: "100dvh", overflow: "hidden",
    pointerEvents: "none", zIndex: String(z),
  } satisfies Partial<CSSStyleDeclaration>);
  return layer;
}

/** A copy shown at the place it was taken, in a layer of its own. */
function shotLayer(shot: Shot, z: number): HTMLDivElement {
  const layer = fixedLayer(z);
  layer.style.background = "var(--background)";
  Object.assign(shot.el.style, {
    position: "absolute", left: `${shot.left}px`, top: `${shot.top}px`, width: `${shot.width}px`, margin: "0",
    background: "var(--background)", minHeight: `calc(100dvh - ${Math.max(0, shot.top)}px)`,
  } satisfies Partial<CSSStyleDeclaration>);
  layer.append(shot.el);
  return layer;
}

/**
 * Sets the stage for a slide: `deeper` and `edge` move the live screen on top (with the copy of the screen before it
 * underneath, when there is one), `back` moves the copy of the screen you left on top of the live one. `setP(1)`:
 * the top screen fully in; `setP(0)`: fully out to the right.
 */
function stage(kind: "deeper" | "back" | "edge", live: HTMLElement, shot: Shot | null): Run {
  const width = window.innerWidth;
  const dim = fixedLayer(kind === "back" ? 2 : 1);
  dim.style.background = "#000";
  dim.style.opacity = "0";
  let top: HTMLElement;
  let under: HTMLElement | null;
  const added: HTMLElement[] = [dim];
  if (kind === "back") {
    if (!shot) throw new Error("a slide back needs the screen it leaves");
    top = shotLayer(shot, 3);
    under = live;
    Object.assign(live.style, { position: "relative", zIndex: "1" });
    added.push(top);
  } else {
    under = shot ? shotLayer(shot, 0) : null;
    if (under) added.push(under);
    top = live;
    Object.assign(live.style, {
      position: "relative", zIndex: "2", background: "var(--background)", minHeight: "100dvh",
      boxShadow: "-10px 0 28px rgb(0 0 0 / 0.12)",
    });
  }
  document.body.append(...added);
  const run: Run = {
    p: 1,
    anim: null,
    setP(p) {
      run.p = p;
      top.style.transform = `translate3d(${Math.max(0, 1 - p) * width}px, 0, 0)`;
      if (under) under.style.transform = `translate3d(${-UNDER_SHIFT * width * clamp01(p)}px, 0, 0)`;
      dim.style.opacity = String(UNDER_DIM * clamp01(p));
    },
    end() {
      run.anim?.stop();
      run.anim = null;
      for (const el of added) el.remove();
      if (shot) {
        shot.el.remove();
        for (const prop of ["position", "left", "top", "width", "margin", "background", "min-height", "transform"]) shot.el.style.removeProperty(prop);
      }
      for (const prop of ["transform", "position", "z-index", "background", "min-height", "box-shadow"]) live.style.removeProperty(prop);
    },
  };
  return run;
}

const DIALOG = '[role="dialog"], [role="alertdialog"], [aria-modal="true"]';
const OPEN_DIALOG = '[aria-modal="true"], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], '
  + '[role="menu"][data-state="open"], [role="listbox"][data-state="open"]';
/** Whether a dialog, sheet, menu or list of choices is open over Settings (Radix's, our bottom sheets), or the touch
 *  is inside a dialog or sheet. */
function overlayOpen(target: EventTarget | null): boolean {
  if (target instanceof Element && target.closest(DIALOG)) return true;
  return !!document.querySelector(OPEN_DIALOG);
}

/**
 * The phone's settings stack on the shell's workspace element. `navigate` opens a path as a link would (the router's
 * push); `sections` are the section hrefs a screen can lead back to.
 */
export function useSettingsStack({
  workspaceRef,
  pathname,
  search,
  sections,
  navigate,
}: {
  workspaceRef: RefObject<HTMLElement | null>;
  pathname: string;
  search: string;
  sections: SectionHrefs;
  navigate: (href: string) => void;
}) {
  const screen = useRef<Screen>({ pathname, search });
  /** The path of the screen before this one in this tab. */
  const previous = useRef<string | null>(null);
  const pending = useRef<Shot | null>(null);
  const shots = useRef(new Map<string, Shot>());
  const run = useRef<Run | null>(null);
  /** Where a swipe back went: that route change plays nothing more. */
  const swiped = useRef<{ to: string; timer: number } | null>(null);
  const latest = useRef({ sections, navigate });
  useLayoutEffect(() => {
    latest.current = { sections, navigate };
  });

  const stopRun = () => {
    const current = run.current;
    run.current = null;
    current?.end();
  };
  const finishWith = (current: Run) => () => {
    if (run.current === current) run.current = null;
    current.end();
  };
  const keep = (shot: Shot) => {
    shots.current.delete(shot.path);
    shots.current.set(shot.path, shot);
    while (shots.current.size > SHOTS_KEPT) shots.current.delete(shots.current.keys().next().value as string);
  };

  // Just before the route changes (a link, Back, the browser's Back): a copy of the screen as it is.
  useEffect(() => {
    const capture = () => {
      const workspace = workspaceRef.current;
      if (!workspace || swiped.current || !phoneWidth() || prefersReducedMotion()) return;
      stopRun();
      pending.current = shoot(workspace, screen.current.pathname);
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!link || (link.target && link.target !== "_self") || link.hasAttribute("download")) return;
      const url = new URL(link.href, window.location.href);
      if (url.origin !== window.location.origin) return;
      const { sections } = latest.current;
      const move = stackMove(screen.current, { pathname: url.pathname, search: url.search }, sections);
      if (move === "none") return;
      capture();
      // Back to the screen before: by history, so the browser's own Back and Forward stay right.
      const target = backTarget(screen.current, sections);
      if (move === "back" && url.pathname === target && backByHistory(previous.current, target)) {
        event.preventDefault();
        window.history.back();
      }
    };
    // The browser's Back: only while the screen on show is still the one left (a router that draws the new one
    // at once has nothing left to copy).
    const onPopState = () => {
      if (window.location.pathname !== screen.current.pathname) capture();
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
    };
  }, [workspaceRef]);

  // The route changed: slide.
  useLayoutEffect(() => {
    const from = screen.current;
    if (from.pathname === pathname && (from.search ?? "") === search) return;
    const to: Screen = { pathname, search };
    screen.current = to;
    previous.current = from.pathname;
    const shot = pending.current && pending.current.path === from.pathname && performance.now() - pending.current.time < SHOT_FRESH_MS
      ? pending.current
      : null;
    pending.current = null;
    if (swiped.current) {
      // The swipe already moved the screens: the new one is drawn, take the stage down.
      window.clearTimeout(swiped.current.timer);
      swiped.current = null;
      stopRun();
      return;
    }
    stopRun();
    const workspace = workspaceRef.current;
    if (!workspace || !phoneWidth()) return;
    const move = stackMove(from, to, latest.current.sections);
    if (move === "none") return;
    if (prefersReducedMotion()) {
      fade(workspace, 0, 1);
      return;
    }
    if (move === "deeper") {
      if (shot) keep(shot);
      const current = stage("deeper", workspace, shot);
      current.setP(0);
      run.current = current;
      current.anim = spring({ from: 0, to: 1, name: "push", onUpdate: current.setP, onDone: finishWith(current) });
      return;
    }
    if (!shot) return;
    const current = stage("back", workspace, shot);
    current.setP(1);
    run.current = current;
    current.anim = spring({ from: 1, to: 0, name: "push", onUpdate: current.setP, onDone: finishWith(current) });
  }, [pathname, search, workspaceRef]);

  // The swipe from the left edge, in the installed app only.
  useEffect(() => {
    let gesture: {
      x0: number;
      y0: number;
      x: number;
      samples: PointerSample[];
      target: string;
      width: number;
      current: Run | null;
    } | null = null;

    /** A swipe that another finger (or leaving Settings) interrupts slides its screen back in. */
    const abandon = () => {
      const current = gesture?.current;
      gesture = null;
      if (!current) return;
      run.current = current;
      current.anim = spring({ from: current.p, to: 1, name: "push", onUpdate: current.setP, onDone: finishWith(current) });
    };
    const onStart = (event: TouchEvent) => {
      abandon();
      if (event.touches.length !== 1 || run.current || swiped.current) return;
      const touch = event.touches[0];
      const target = backTarget(screen.current, latest.current.sections);
      if (!edgeSwipeAllowed({ standalone: standalone(), phone: phoneWidth(), hasBack: !!target }) || !target) return;
      if (!startsEdgeSwipe(touch.clientX)) return;
      // A sheet, dialog or open menu over Settings keeps its own touches (a sheet is drawn inset from the edge).
      if (overlayOpen(event.target)) return;
      gesture = {
        x0: touch.clientX, y0: touch.clientY, x: touch.clientX,
        samples: [[performance.now(), touch.clientX, touch.clientY]], target, width: window.innerWidth, current: null,
      };
    };
    const onMove = (event: TouchEvent) => {
      if (!gesture) return;
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - gesture.x0;
      const dy = touch.clientY - gesture.y0;
      if (!gesture.current) {
        if (Math.abs(dx) <= SWIPE_SLOP && Math.abs(dy) <= SWIPE_SLOP) return;
        const workspace = workspaceRef.current;
        if (dx <= 0 || Math.abs(dy) >= Math.abs(dx) || !workspace) { gesture = null; return; }
        gesture.current = stage("edge", workspace, shots.current.get(gesture.target) ?? null);
      }
      event.preventDefault();
      gesture.x = touch.clientX;
      gesture.samples.push([performance.now(), touch.clientX, touch.clientY]);
      if (gesture.samples.length > 12) gesture.samples.shift();
      gesture.current.setP(1 - clamp01(dx / gesture.width));
    };
    const onEnd = (event: TouchEvent) => {
      const done = gesture;
      gesture = null;
      if (!done?.current) return;
      const current = done.current;
      run.current = current;
      const { vx } = event.type === "touchcancel" ? { vx: 0 } : releaseVelocity(done.samples);
      const back = event.type !== "touchcancel" && edgeSwipeGoesBack({ offset: done.x - done.x0, width: done.width, velocity: vx });
      const velocity = -vx / done.width;
      if (!back) {
        current.anim = spring({ from: current.p, to: 1, velocity, name: "push", onUpdate: current.setP, onDone: finishWith(current) });
        return;
      }
      // Off to the right; the screen underneath stays until the one Back goes to is drawn.
      current.anim = spring({
        from: current.p, to: 0, velocity, name: "push", onUpdate: current.setP,
        onDone: () => {
          current.anim = null;
          const timer = window.setTimeout(() => { swiped.current = null; if (run.current === current) stopRun(); }, SWIPE_ROUTE_MS);
          swiped.current = { to: done.target, timer };
          if (backByHistory(previous.current, done.target)) window.history.back();
          else latest.current.navigate(done.target);
        },
      });
    };
    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd);
    document.addEventListener("touchcancel", onEnd);
    return () => {
      gesture?.current?.end();
      gesture = null;
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, [workspaceRef]);

  // Leaving Settings takes the stage down.
  useEffect(() => () => {
    if (swiped.current) window.clearTimeout(swiped.current.timer);
    run.current?.end();
  }, []);
}
