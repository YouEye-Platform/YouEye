"use client";

/**
 * /embed/launcher: All apps, served by the dashboard.
 *
 * Hosts (the dashboard, the Control Panel, native apps) mount it as a full-screen transparent frame; the page draws
 * its own translucent layer over the whole window and asks the host to close it. `?surface=sheet` draws it without
 * that layer, for a host that shows it inside a sheet of its own. `?mode=light|dark` follows the host's theme.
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
