"use client";

/**
 * /embed/launcher: All apps, served by the dashboard.
 *
 * Hosts (the dashboard, the Control Panel, native apps) mount it as a full-window transparent frame; the page draws
 * All apps as a floating box with a light dim around it, and asks the host to close it (a click on the dim, Escape,
 * the close button). `?surface=sheet` draws it without the box, for a host that shows it inside a sheet of its own.
 * `?mode=light|dark` follows the host's theme.
 */

import { Suspense, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { Launcher } from "@/components/layout/launcher";
import { EmbedOverlayShell, postOverlayClose } from "@/components/layout/embed-overlay-shell";

function LauncherEmbedInner() {
  const params = useSearchParams();
  const mode = params?.get("mode");
  const surface = params?.get("surface");

  useEffect(() => {
    if (mode === "dark") document.documentElement.classList.add("dark");
    else if (mode === "light") document.documentElement.classList.remove("dark");
  }, [mode]);

  if (surface === "sheet") {
    return (
      <div className="h-full w-full bg-transparent text-foreground">
        <Launcher embedded />
      </div>
    );
  }

  return (
    <EmbedOverlayShell panelClassName="absolute inset-0">
      <Launcher embedded onClose={postOverlayClose} />
    </EmbedOverlayShell>
  );
}

export default function LauncherEmbedPage() {
  return (
    <Suspense fallback={null}>
      <LauncherEmbedInner />
    </Suspense>
  );
}
