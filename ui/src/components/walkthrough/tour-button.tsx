"use client";

/**
 * "Show me around" as a small round button on a new person's home, for as long as they have neither finished the tour
 * nor put the button away (docs/home.md). A computer has it at the bottom left; a phone at the right end of the page
 * dots' row, where no tile ever is. Its × shows on hover and for the keyboard; on a touch screen a long press offers
 * "Hide this". Where it sits and when it steps aside is in globals.css (.ye-tour-button).
 */
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Compass, X } from "lucide-react";

const HOLD_MS = 450;
const SLOP = 10;

export function TourButton({ onOpen, onHide }: { onOpen: () => void; onHide: () => void }) {
  const t = useTranslations("walkthrough");
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const hold = useRef<{ x: number; y: number; timer: number } | null>(null);
  // The press that opened "Hide this" ends in a click on the button: that one doesn't start the tour.
  const held = useRef(false);

  function release() {
    if (hold.current) clearTimeout(hold.current.timer);
    hold.current = null;
  }
  useEffect(() => release, []);
  useEffect(() => {
    if (!asking) return;
    // The next click, from a keyboard too, is a new one.
    const done = () => { held.current = false; setAsking(false); };
    const outside = (event: Event) => { if (!root.current?.contains(event.target as Node)) done(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      done();
      button.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [asking]);

  return (
    <div ref={root} className="ye-tour-button" data-tour-button="">
      <button
        ref={button}
        type="button"
        aria-label={t("open")}
        title={t("open")}
        data-tour-open=""
        onPointerDown={(event) => {
          held.current = false;
          release();
          if (event.pointerType === "mouse") return;
          hold.current = {
            x: event.clientX, y: event.clientY,
            timer: window.setTimeout(() => { hold.current = null; held.current = true; setAsking(true); }, HOLD_MS),
          };
        }}
        onPointerMove={(event) => {
          const at = hold.current;
          if (at && Math.hypot(event.clientX - at.x, event.clientY - at.y) > SLOP) release();
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onContextMenu={(event) => { if (hold.current || held.current) event.preventDefault(); }}
        onClick={() => {
          if (held.current) { held.current = false; return; }
          onOpen();
        }}
      >
        <span><Compass aria-hidden="true" /></span>
      </button>
      {asking
        ? <button type="button" data-tour-ask="" onClick={onHide}>{t("hide")}</button>
        : <button type="button" data-tour-hide="" aria-label={t("hide")} title={t("hide")} onClick={onHide}><X aria-hidden="true" /></button>}
    </div>
  );
}
