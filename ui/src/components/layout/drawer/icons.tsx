"use client";

/**
 * App icons. `AppIcon` draws an app's own icon (an image, a named outline icon, an emoji or its first letter) at a
 * size; `DrawerIcon` puts it on the light rounded square the drawer and its search show; `FolderIcon` shows up to
 * nine of a folder's apps.
 */

import { createElement, useState, type ComponentType, type CSSProperties } from "react";
import * as LucideIcons from "lucide-react";
import type { DrawerApp } from "./model";

export function DotsIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      {[4, 12, 20].map((cy) => [4, 12, 20].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2" />))}
    </svg>
  );
}

function kebabToPascal(s: string): string {
  return s.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("");
}

type IconComponent = ComponentType<{ className?: string; style?: CSSProperties; strokeWidth?: number; "aria-hidden"?: boolean }>;

function getLucideIcon(name: string): IconComponent | undefined {
  const icon = (LucideIcons as Record<string, unknown>)[kebabToPascal(name)];
  if (typeof icon === "function" || (typeof icon === "object" && icon !== null && "$$typeof" in (icon as Record<string, unknown>))) {
    return icon as IconComponent;
  }
  return undefined;
}

const isImage = (value: string) => value.startsWith("http") || value.startsWith("/") || value.startsWith("data:");

export function AppIcon({ icon, customIconUrl, name, size = 40 }: { icon: string | null; customIconUrl: string | null; name: string; size?: number }) {
  const [imgError, setImgError] = useState(false);
  const displayIcon = customIconUrl ?? icon;
  if (displayIcon && displayIcon.startsWith("emoji:")) {
    return <span className="leading-none" style={{ fontSize: size * 0.5 }}>{displayIcon.slice(6)}</span>;
  }
  if (displayIcon && !imgError && isImage(displayIcon)) {
    return <img src={displayIcon} alt={name} draggable={false} className="rounded-xl object-cover" style={{ width: size, height: size }} onError={() => setImgError(true)} />;
  }
  if (displayIcon && !imgError) {
    const IconComponent = getLucideIcon(displayIcon);
    if (IconComponent) return createElement(IconComponent, { className: "text-foreground/80", style: { width: size * 0.5, height: size * 0.5 } });
  }
  return <span className="text-foreground/80">{name.charAt(0).toUpperCase()}</span>;
}

/** What sits inside the drawer's rounded square: the app's mark, not stretched to the edges. */
function Mark({ app, size }: { app: Pick<DrawerApp, "icon" | "custom_icon_url" | "name">; size: number }) {
  const [imgError, setImgError] = useState(false);
  const value = app.custom_icon_url ?? app.icon;
  if (value?.startsWith("emoji:")) return <span aria-hidden="true" className="leading-none" style={{ fontSize: size * 0.5 }}>{value.slice(6)}</span>;
  if (value && !imgError && isImage(value)) {
    return <img src={value} alt="" draggable={false} className="pointer-events-none size-[66%] object-contain" onError={() => setImgError(true)} />;
  }
  const IconComponent = value && !imgError ? getLucideIcon(value) : undefined;
  if (IconComponent) return createElement(IconComponent, { "aria-hidden": true, className: "text-[#245f80]", strokeWidth: 1.6, style: { width: size * 0.5, height: size * 0.5 } });
  return <span aria-hidden="true" className="font-semibold text-[#245f80]" style={{ fontSize: size * 0.42 }}>{app.name.charAt(0).toUpperCase()}</span>;
}

const SQUARE = "grid shrink-0 place-items-center overflow-hidden rounded-[23%] bg-white shadow-[inset_0_0_0_0.5px_rgba(0,0,0,0.14)] dark:bg-[#f3f5f7]";

/** An app's icon on the drawer's light rounded square. */
export function DrawerIcon({ app, size, dimmed = false }: { app: Pick<DrawerApp, "icon" | "custom_icon_url" | "name">; size: number; dimmed?: boolean }) {
  return (
    <span data-drawer-icon="" className={`${SQUARE}${dimmed ? " opacity-45 grayscale" : ""}`} style={{ width: size, height: size }}>
      <Mark app={app} size={size} />
    </span>
  );
}

/** A folder: up to nine of its apps, small, on a soft square. */
export function FolderIcon({ members, size }: { members: DrawerApp[]; size: number }) {
  const mini = Math.max(8, (size * 0.74 - size * 0.07 * 2) / 3);
  return (
    <span
      data-drawer-icon=""
      className="grid shrink-0 grid-cols-3 content-start gap-[7%] overflow-hidden rounded-[23%] bg-foreground/[0.11] p-[13%]"
      style={{ width: size, height: size }}
    >
      {members.slice(0, 9).map((app) => (
        <span key={app.id} className={`${SQUARE} aspect-square w-full rounded-[26%]`}>
          <Mark app={app} size={mini} />
        </span>
      ))}
    </span>
  );
}
