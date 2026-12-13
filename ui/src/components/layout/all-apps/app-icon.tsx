"use client";

/**
 * App icons on a light rounded plate (light in dark mode too, so every app's own mark reads the same), and a
 * folder's plate: up to nine of its apps, small.
 */

import { createElement, useState, type ComponentType } from "react";
import * as LucideIcons from "lucide-react";
import { Package } from "lucide-react";
import type { LauncherApp } from "./model";
import { FILL_2 } from "./styles";

function kebabToPascal(name: string): string {
  return name.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
}

function lucideIcon(name: string): ComponentType<{ className?: string; strokeWidth?: number }> | undefined {
  const icon = (LucideIcons as Record<string, unknown>)[kebabToPascal(name)];
  if (typeof icon === "function" || (typeof icon === "object" && icon !== null && "$$typeof" in (icon as Record<string, unknown>))) {
    return icon as ComponentType<{ className?: string; strokeWidth?: number }>;
  }
  return undefined;
}

export function iconSource(app: Pick<LauncherApp, "icon" | "custom_icon_url">): string | null {
  if (app.custom_icon_url) return app.custom_icon_url;
  const icon = app.icon ?? "";
  return icon.startsWith("http") || icon.startsWith("/") || icon.startsWith("data:") ? icon : null;
}

const PLATE = "relative grid place-items-center overflow-hidden rounded-[23%] bg-white shadow-[inset_0_0_0_0.5px_#00000024] dark:bg-[#f3f5f7]";

/** What sits on the plate: the app's picture, its emoji, or its outline glyph. */
function Face({ app, small }: { app: LauncherApp; small?: boolean }) {
  const [failed, setFailed] = useState(false);
  const src = iconSource(app);
  if (src && !failed) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt="" draggable={false} onError={() => setFailed(true)} className={`${small ? "h-[72%] w-[72%]" : "h-[66%] w-[66%]"} pointer-events-none object-contain`} />;
  }
  if (app.icon?.startsWith("emoji:")) {
    return <span aria-hidden="true" className={small ? "text-[0.6em] leading-none" : "text-[2em] leading-none"}>{app.icon.slice(6)}</span>;
  }
  const Glyph = (app.icon && lucideIcon(app.icon)) || Package;
  return createElement(Glyph, { className: "h-1/2 w-1/2 text-[#2c617f]", strokeWidth: 1.6 });
}

/** An app's icon at `size` px. `data-plate` marks the part that moves and lifts. */
export function AppPlate({ app, size }: { app: LauncherApp; size: number }) {
  return (
    <span data-plate="" className={PLATE} style={{ width: size, height: size, fontSize: size / 2.4 }}>
      <Face app={app} />
    </span>
  );
}

/** A folder's icon: a 3 × 3 mosaic of its first nine apps. Each small icon is keyed, so an app can fly into it. */
export function FolderPlate({ apps, size }: { apps: LauncherApp[]; size: number }) {
  return (
    <span data-plate="" className={`relative grid grid-cols-3 content-start gap-[7%] overflow-hidden rounded-[23%] p-[13%] ${FILL_2}`} style={{ width: size, height: size }}>
      {apps.slice(0, 9).map((app) => (
        <span key={app.id} data-mini="" data-flip-key={`m:${app.id}`} className="block min-w-0">
          <span className={`${PLATE} aspect-square w-full rounded-[26%]`} style={{ fontSize: size / 9 }}>
            <Face app={app} small />
          </span>
        </span>
      ))}
    </span>
  );
}
