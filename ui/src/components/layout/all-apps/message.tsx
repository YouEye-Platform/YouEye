"use client";

/**
 * The short message at the bottom after a change ("Sorted A to Z", "Linkwarden is in Reading"), with Undo or
 * another action when there is one. It is a status region, so screen readers say it, and it goes by itself.
 */

import { useEffect, useLayoutEffect, useRef } from "react";
import { animate } from "@youeye/motion";
import { FLOAT_SHADOW, FOCUS } from "./styles";

export interface MessageState {
  id: number;
  text: string;
  action?: { label: string; run: () => void };
}

const SHOW_MS = 7000;

/** `contained`: at the bottom of All apps' box (an overlay) rather than the window's. */
export function Message({ message, onDone, contained = false }: { message: MessageState | null; onDone: () => void; contained?: boolean }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const hovered = useRef(false);

  useLayoutEffect(() => {
    if (message) animate(ref.current, [{ opacity: 0, transform: "translateY(20px) scale(.96)" }, { opacity: 1, transform: "none" }], "sheet");
  }, [message]);

  useEffect(() => {
    if (!message) return;
    hovered.current = false; // a bar taken away under the pointer never hears it leave
    let timer = setTimeout(function tick() {
      if (hovered.current || ref.current?.contains(document.activeElement)) { timer = setTimeout(tick, 1000); return; }
      onDone();
    }, SHOW_MS);
    return () => clearTimeout(timer);
  }, [message, onDone]);

  return (
    <div className={`pointer-events-none ${contained ? "absolute" : "fixed"} inset-x-3 bottom-6 z-[55] flex justify-center`} role="status" aria-live="polite">
      {message && (
        <div
          ref={ref}
          key={message.id}
          onPointerEnter={() => { hovered.current = true; }}
          onPointerLeave={() => { hovered.current = false; }}
          className={`pointer-events-auto flex min-h-11 max-w-[min(620px,100%)] items-center gap-3 rounded-[22px] bg-[color-mix(in_srgb,var(--foreground)_90%,transparent)] py-2 pl-[18px] pr-2 text-[13.5px] leading-[1.35] text-background backdrop-blur-[20px] ${FLOAT_SHADOW}`}
        >
          <span className="py-1">{message.text}</span>
          {message.action ? (
            <button
              type="button"
              data-message-action=""
              onClick={() => { message.action?.run(); onDone(); }}
              className={`whitespace-nowrap rounded-full bg-[color-mix(in_srgb,var(--background)_20%,transparent)] px-[13px] py-1.5 font-semibold ${FOCUS}`}
            >
              {message.action.label}
            </button>
          ) : <span className="w-2.5" />}
        </div>
      )}
    </div>
  );
}
