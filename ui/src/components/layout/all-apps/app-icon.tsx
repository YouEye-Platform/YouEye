"use client";

/**
 * All apps' icons: the shared app icon, and a folder's plate with up to nine of its apps, small. `data-plate` marks
 * the part that moves and lifts.
 */

import { AppIcon } from "@youeye/branding/app-icon";
import { appIconProps } from "@/lib/apps/app-icon-props";
import type { LauncherApp } from "./model";
import { FILL_2 } from "./styles";

export function AllAppsIcon({ app, size }: { app: LauncherApp; size: number }) {
  return <AppIcon {...appIconProps(app)} data-plate="" size={size} />;
}

/** A folder's icon: a 3 × 3 mosaic of its first nine apps. Each small icon is keyed, so an app can fly into it. */
export function FolderPlate({ apps, size }: { apps: LauncherApp[]; size: number }) {
  return (
    <span data-plate="" className={`relative grid grid-cols-3 content-start gap-[7%] overflow-hidden rounded-[23%] p-[13%] ${FILL_2}`} style={{ width: size, height: size }}>
      {apps.slice(0, 9).map((app) => <AppIcon key={app.id} {...appIconProps(app)} data-mini="" data-flip-key={`m:${app.id}`} />)}
    </span>
  );
}
