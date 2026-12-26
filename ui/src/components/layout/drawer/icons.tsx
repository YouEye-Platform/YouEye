"use client";

/** The drawer's icons: its dots button, an app (the shared app icon), and a folder with up to nine of its apps. */

import { AppIcon } from "@youeye/branding/app-icon";
import { appIconProps, type IconedApp } from "@/lib/apps/app-icon-props";

export function DotsIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className}>
      {[4, 12, 20].map((cy) => [4, 12, 20].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2" />))}
    </svg>
  );
}

/** An app in the drawer and its search. Apps open from this element (`lib/app-launch.ts`). */
export function DrawerIcon({ app, size, dimmed = false }: { app: IconedApp; size: number; dimmed?: boolean }) {
  return <AppIcon {...appIconProps(app)} data-drawer-icon="" size={size} className={dimmed ? "opacity-45 grayscale" : ""} />;
}

/** A folder: up to nine of its apps, small, on a soft square. */
export function FolderIcon({ members, size }: { members: IconedApp[]; size: number }) {
  return (
    <span
      data-drawer-icon=""
      className="grid shrink-0 grid-cols-3 content-start gap-[7%] overflow-hidden rounded-[23%] bg-foreground/[0.11] p-[13%]"
      style={{ width: size, height: size }}
    >
      {members.slice(0, 9).map((app) => <AppIcon key={app.id} {...appIconProps(app)} />)}
    </span>
  );
}
