"use client";
import { useTranslations as useInterfaceTranslations } from "next-intl";


import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { coverHome } from "@/lib/home-cover";

export type PlatformOverlayKind = "drawer" | "launcher" | "notifications";

const OVERLAY_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation-by-user-activation";

export function getCurrentThemeMode(): "light" | "dark" {
  if (typeof document !== "undefined" && document.documentElement.classList.contains("dark")) {
    return "dark";
  }
  return "light";
}

export function PlatformOverlayFrame({
  kind,
  active = true,
  preload = false,
  mode,
  isAdmin,
  focus,
  onClose,
  onOpenLauncher,
  onOpenDrawerSearch,
  onUnreadCountChange,
}: {
  kind: PlatformOverlayKind;
  active?: boolean;
  preload?: boolean;
  mode?: "light" | "dark";
  isAdmin?: boolean;
  /** Opened with Ctrl+K / Cmd+K: the drawer puts the cursor in its search. */
  focus?: "search";
  onClose: () => void;
  onOpenLauncher?: () => void;
  /** Ctrl+K / Cmd+K pressed inside an overlay: open the drawer with the cursor in its search. */
  onOpenDrawerSearch?: () => void;
  onUnreadCountChange?: (count: number) => void;
}) {
  const translateInterface = useInterfaceTranslations("interface");

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [mounted, setMounted] = useState(active || preload);
  const [loaded, setLoaded] = useState(false);
  const src = useMemo(() => {
    const params = new URLSearchParams();
    if (mode) params.set("mode", mode);
    if (isAdmin) params.set("admin", "true");
    // The dashboard's own frames: an app opened there grows from its icon (lib/app-launch).
    params.set("host", "home");
    const query = params.toString();
    return `/embed/${kind}${query ? `?${query}` : ""}`;
  }, [isAdmin, kind, mode]);

  const postVisibility = useCallback(() => {
    iframeRef.current?.contentWindow?.postMessage(
      { type: "youeye:overlay-visibility", kind, open: active, ...(active && focus ? { focus } : {}) },
      window.location.origin
    );
  }, [active, focus, kind]);

  useEffect(() => {
    if (active || preload) setMounted(true);
  }, [active, preload]);

  useEffect(() => {
    setLoaded(false);
  }, [src]);

  // All apps covers the whole page: the live wallpaper underneath stops drawing until it closes.
  useEffect(() => {
    if (kind !== "launcher" || !active || !loaded) return;
    return coverHome();
  }, [active, kind, loaded]);

  useEffect(() => {
    if (mounted && loaded) postVisibility();
  }, [loaded, mounted, postVisibility]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      // Only this frame's own messages: the page holds several overlays (the header's, the phone bar's).
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      if (event.data?.type === "youeye:close") {
        onClose();
      }
      if (event.data?.type === "youeye:overlay-command" && event.data?.command === "open-launcher") {
        onOpenLauncher?.();
      }
      if (event.data?.type === "youeye:overlay-command" && event.data?.command === "open-drawer") {
        onOpenDrawerSearch?.();
      }
      if (event.data?.type === "youeye:notifications" && typeof event.data.unread_count === "number") {
        onUnreadCountChange?.(event.data.unread_count);
      }
    };
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [onClose, onOpenDrawerSearch, onOpenLauncher, onUnreadCountChange]);

  if (typeof document === "undefined" || !mounted) return null;

  return createPortal(
    <iframe
      ref={iframeRef}
      key={src}
      title={translateInterface("m17755da34536", { value0: kind === "drawer" ? translateInterface("m6880ed028305") : kind === "launcher" ? translateInterface("mf290ead4af85") : translateInterface("m788011833a5a") })}
      src={src}
      sandbox={OVERLAY_SANDBOX}
      className={`fixed inset-0 z-[90] h-screen w-screen border-0 bg-transparent transition-opacity duration-100 ${active && loaded ? "pointer-events-auto" : "pointer-events-none"}`}
      style={{
        colorScheme: mode ?? "normal",
        opacity: active && loaded ? 1 : 0,
        // All apps covers the page with a translucent layer; its own blur cannot reach the page behind the frame.
        ...(kind === "launcher" && active ? { backdropFilter: "blur(36px) saturate(1.6)" } : {}),
      }}
      onLoad={() => requestAnimationFrame(() => {
        setLoaded(true);
        postVisibility();
      })}
      allow="clipboard-read; clipboard-write"
    />,
    document.body
  );
}
