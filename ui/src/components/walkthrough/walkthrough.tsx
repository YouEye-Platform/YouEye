"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "next-intl";
import { lightFor, placeBubble, type Stop } from "@/lib/walkthrough";
import { layerFor, measure, picture, surface } from "./targets";

type Step = Stop["id"] | null;
type View = NonNullable<ReturnType<typeof measure>>;
const reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function Walkthrough({ name, isAdmin, unseen }: { name: string; isAdmin: boolean; unseen: boolean }) {
  const [mode, setMode] = useState<"off" | "tour" | "note">("off");
  const opener = useRef<HTMLElement | null>(null);
  const [pointer, setPointer] = useState(true);

  useEffect(() => {
    const url = new URL(location.href);
    const replay = url.searchParams.get("walkthrough") === "1";
    let cancelled = false;
    let timer: number;
    let mouseInput = true;
    let requested = false;
    let manualStart = false;
    const mark = () => fetch("/api/v1/me/walkthrough-seen", { method: "POST", keepalive: true })
      .then(response => response.ok ? response.json() : null).catch(() => null);
    const open = (manual: boolean) => {
      window.clearTimeout(timer);
      opener.current = manual ? picture() : document.activeElement as HTMLElement | null;
      setPointer(mouseInput);
      setMode("tour");
    };
    const start = () => {
      manualStart = true;
      if (unseen && !requested) void mark();
      requested = true;
      open(true);
    };
    const mouse = () => { mouseInput = true; };
    const keyboard = () => { mouseInput = false; };
    window.addEventListener("youeye:walkthrough-start", start);
    window.addEventListener("pointerdown", mouse, true);
    window.addEventListener("keydown", keyboard, true);
    if (unseen || replay) {
      timer = window.setTimeout(async () => {
        if (replay) {
          url.searchParams.delete("walkthrough");
          history.replaceState(history.state, "", url);
        }
        if (unseen) {
          // Competing tabs can both have rendered an unseen Home. Only the first write wins.
          requested = true;
          const result = await mark();
          if (cancelled || manualStart || (!replay && !result?.first)) return;
        }
        open(false);
      }, replay ? 0 : reduce() ? 300 : 800);
    }
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("youeye:walkthrough-start", start);
      window.removeEventListener("pointerdown", mouse, true);
      window.removeEventListener("keydown", keyboard, true);
    };
  }, [unseen]);

  useEffect(() => {
    if (mode !== "note") return;
    const timer = setTimeout(() => setMode("off"), 8000);
    return () => clearTimeout(timer);
  }, [mode]);

  if (mode === "off") return null;
  return createPortal(mode === "note" ? <Reminder close={() => setMode("off")} /> :
    <Tour name={name} isAdmin={isAdmin} pointer={pointer} finish={skipped => {
      setMode(skipped ? "note" : "off");
      const target = opener.current;
      requestAnimationFrame(() => target?.focus({ preventScroll: true }));
    }} />, document.body);
}

function Tour({ name, isAdmin, pointer, finish }: {
  name: string; isAdmin: boolean; pointer: boolean; finish: (skipped: boolean) => void;
}) {
  const t = useTranslations("walkthrough");
  const modal = useRef<HTMLDialogElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<Step>(null);
  const [view, setView] = useState<View>(() => measure(isAdmin, null, true, false)!);
  const [quiet, setQuiet] = useState(pointer);
  // The step on screen, which stays while the next one is being measured.
  const shown = useRef<Step>(null);
  // Keep the previous, correctly positioned panel until the requested layer has measurable controls.
  const { stops, light, screen, id } = view;
  const index = stops.findIndex(stop => stop.id === id);
  const stop = stops[index];
  const last = index === stops.length - 1;
  const next = () => last ? finish(false) : setStep(stops[index + 1].id);
  const back = () => { if (index > 0) setStep(stops[index - 1].id); };

  useLayoutEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => {
      dialog.close();
      layerFor(null, false);
    };
  }, []);

  useLayoutEffect(() => {
    // Remeasure through the drawer's opening spring, late data and fonts. A new step cancels the old wait.
    // After that keep looking for as long as the stop is open: an install that ends, fails or starts moves the tiles.
    let frame = 0;
    let until = 0;
    let timer = 0;
    let previous = "";
    let known = true;
    let missing = 0;
    function update() {
      const waiting = performance.now() < until;
      const result = measure(isAdmin, step, waiting, shown.current === null);
      if (result) {
        if (step && !result.light) {
          // On screen a moment ago: a tile on its way to its new place comes back. Give it a second.
          if (shown.current === step) {
            missing ||= performance.now();
            if (performance.now() - missing < 1000) {
              timer = window.setTimeout(update, 80);
              return;
            }
          }
          const order = ["apps", "drive", "more", "you"];
          const following = result.stops.find(s => order.indexOf(s.id) > order.indexOf(step));
          setStep(following?.id ?? result.stops.at(-1)?.id ?? null);
          return;
        }
        missing = 0;
        const key = JSON.stringify(result);
        if (key !== previous) {
          // Something moved late: follow it closely until it rests.
          if (previous && !waiting) until = performance.now() + 1000;
          previous = key;
          shown.current = step;
          setView(result);
        }
        // The apps came after all: follow the drawer while it takes its new size.
        if (!known && result.appsKnown) until = performance.now() + 2000;
        known = result.appsKnown;
      } else known = false; // Still waiting: what comes next can be a drawer that has only begun to grow.
      // Once the opening motion has settled only late data can change the targets: an unhurried look is enough.
      if (waiting || performance.now() < until) {
        if (until - performance.now() > 1500) frame = requestAnimationFrame(update);
        else timer = window.setTimeout(update, 80);
      } else timer = window.setTimeout(update, 250);
    }
    function start() {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      layerFor(step, surface() === "phone");
      until = performance.now() + 2000;
      frame = requestAnimationFrame(update);
    }
    start();
    const ready = (event: Event) => {
      if (!step && event.target instanceof HTMLIFrameElement && event.target.getAttribute("src")?.startsWith("/embed/drawer?")) start();
    };
    document.addEventListener("load", ready, true);
    window.addEventListener("resize", start);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      document.removeEventListener("load", ready, true);
      window.removeEventListener("resize", start);
    };
  }, [step, isAdmin]);

  useLayoutEffect(() => {
    const panel = bubble.current!;
    panel.querySelector<HTMLElement>("[data-primary]")?.focus({ preventScroll: true });
  }, [id]);

  useLayoutEffect(() => {
    const panel = bubble.current!;
    function position() {
      if (!light || !stop) return;
      positionPanel(panel, placeBubble(light, { width: panel.offsetWidth, height: panel.offsetHeight }, screen, stop.preferred));
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [light, screen, stop]);

  return (
    <dialog ref={modal} className="ye-tour" role="dialog" aria-modal="true" aria-labelledby="tour-title"
      aria-describedby="tour-text" onCancel={event => { event.preventDefault(); finish(true); }}
      onPointerDown={event => {
        setQuiet(true);
        if (!bubble.current?.contains(event.target as Node)) event.preventDefault();
      }}
      onKeyDown={event => {
        setQuiet(false);
        event.stopPropagation();
        if (event.key === "Tab") {
          const buttons = Array.from(bubble.current!.querySelectorAll("button"));
          const current = buttons.findIndex(button => button === document.activeElement);
          buttons[(current + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
        } else if (event.key === "Escape") finish(true);
        else if (event.key === "ArrowRight") next();
        else if (event.key === "ArrowLeft") back();
        else return;
        event.preventDefault();
      }}>
      <div className="ye-tour-light" aria-hidden="true" style={light ?? undefined} />
      <div ref={bubble} key={id ?? "welcome"} data-stop={id ?? "welcome"} data-quiet={quiet}
        className="ye-tour-panel" data-phone={view.phone}>
        {stop && <span aria-hidden="true" className="ye-tour-tip" />}
        <div className="ye-tour-content">
          <h2 id="tour-title">{stop ? t(stop.title) : t("welcome", { name })}</h2>
          <p id="tour-text">{stop ? t(stop.text) : view.countKnown ? t("intro", { count: stops.length }) : t("introPending")}</p>
          <div className="mt-3.5 flex flex-wrap items-center justify-end gap-1.5">
            {stop && <div className="mr-auto flex gap-1.5">
              <span id="tour-progress" className="sr-only">{t("progress", { n: index + 1, count: stops.length })}</span>
              {stops.map((s, i) => <span key={s.id} aria-hidden="true" data-dot=""
                className={`size-1.5 rounded-full ${i === index ? "bg-primary" : "bg-border"}`} />)}
            </div>}
            {(!stop || !last) && <button className="text-muted-foreground" onClick={() => finish(true)}>{t(stop ? "skip" : "later")}</button>}
            {index > 0 && <button onClick={back}>{t("back")}</button>}
            <button data-primary="" aria-describedby={stop ? "tour-title tour-text tour-progress" : undefined} onClick={next}>{t(!stop ? "show" : last ? "done" : "next")}</button>
          </div>
        </div>
      </div>
    </dialog>
  );
}

function positionPanel(panel: HTMLElement, place: ReturnType<typeof placeBubble>) {
  panel.dataset.side = place.side;
  panel.style.left = place.left + "px";
  panel.style.top = place.top + "px";
  panel.style.setProperty("--tip", place.pointer + "px");
}

function Reminder({ close }: { close: () => void }) {
  const t = useTranslations("walkthrough");
  const note = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const panel = note.current!;
    const position = () => {
      const target = picture();
      if (!target) return;
      const screen = { width: innerWidth, height: innerHeight };
      positionPanel(panel, placeBubble(lightFor([target.getBoundingClientRect()], screen),
        { width: panel.offsetWidth, height: panel.offsetHeight }, screen));
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, []);
  return <div ref={note} role="status" className="ye-tour-panel ye-tour-note">
    <span aria-hidden="true" className="ye-tour-tip" />
    <p>{t("note")}</p><button onClick={close}>{t("ok")}</button>
  </div>;
}
