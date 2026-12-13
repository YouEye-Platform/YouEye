/**
 * /embed/notifications.
 *
 * The UI-served notification panel (UI origin). Platform hosts mount this as a
 * fullscreen transparent iframe instead of fetching notifications themselves.
 * This route owns the panel chrome, sizing, scroll, animation, and outside-click
 * close behavior.
 */

"use client";

import { Suspense, useEffect, useRef, useSyncExternalStore } from "react";
import { useSearchParams } from "next/navigation";
import { NotificationBell } from "@/components/layout/notification-bell";
import { EmbedOverlayShell, postUnreadCount } from "@/components/layout/embed-overlay-shell";

/**
 * Whether this panel sits in a frame that is itself framed: an app's notification or widget embed in the dashboard
 * renders the app's header too, which loads this panel. It is never shown there, so it loads nothing: otherwise each
 * app embed would load the list (and the app embeds in it) again. Unknown (null) while rendered on the server.
 */
function useNestedInEmbed(): boolean | null {
  return useSyncExternalStore(
    () => () => {},
    () => window.parent !== window.top,
    () => null,
  );
}

function NotificationsEmbedInner() {
  const nested = useNestedInEmbed();
  const params = useSearchParams();
  const mode = params?.get("mode");
  const surface = params?.get("surface");
  const sheetBody = useRef<HTMLDivElement | null>(null);

  // In a sheet the host sizes the frame to the list (Settings' and the Market's, on this same origin).
  useEffect(() => {
    if (surface !== "sheet" || !sheetBody.current || window.parent === window) return;
    const node = sheetBody.current;
    const send = () => window.parent.postMessage({ type: "youeye:resize", height: Math.ceil(node.getBoundingClientRect().height) }, window.location.origin);
    send();
    const observer = new ResizeObserver(send);
    observer.observe(node);
    return () => observer.disconnect();
  }, [surface]);

  useEffect(() => {
    if (mode === "dark") document.documentElement.classList.add("dark");
    else if (mode === "light") document.documentElement.classList.remove("dark");
  }, [mode]);

  if (nested !== false) return null;

  if (surface === "sheet") {
    return (
      <div ref={sheetBody} className="w-full bg-transparent text-foreground">
        <NotificationBell
          embedded
          inSheet
          mode={mode === "dark" ? "dark" : mode === "light" ? "light" : undefined}
          onUnreadCountChange={postUnreadCount}
        />
      </div>
    );
  }

  return (
    <EmbedOverlayShell panelClassName="absolute right-3 top-[60px] max-h-[calc(100vh-72px)] w-[min(420px,calc(100vw-24px))] overflow-hidden rounded-2xl border border-border/60 bg-popover/95 p-0 shadow-xl backdrop-blur-xl animate-in fade-in-0 zoom-in-95 slide-in-from-top-1 duration-150 sm:right-4">
      <NotificationBell
        embedded
        mode={mode === "dark" ? "dark" : mode === "light" ? "light" : undefined}
        onUnreadCountChange={postUnreadCount}
      />
    </EmbedOverlayShell>
  );
}

export default function NotificationsEmbedPage() {
  return (
    <Suspense fallback={null}>
      <NotificationsEmbedInner />
    </Suspense>
  );
}
