/**
 * "Pin to drawer" after an install (the Control Panel's install dialogs, through the person's settings bridge):
 * an app, or what a Market bundle installed. A bundle pins its folder in All apps when its apps arrived in one, else
 * each of its apps the person may use. Only the person who asked gets the pins.
 */

import { addDrawerPin, getUserAppsWithConfig } from "@/lib/db/queries/apps";
import type { Pin } from "@/lib/apps/arrangement";

export type PinTarget = { appId: string } | { bundleId: string };

const ID = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;

export function parsePinTarget(body: unknown): PinTarget | null {
  if (!body || typeof body !== "object") return null;
  const { app_id: appId, bundle_id: bundleId } = body as { app_id?: unknown; bundle_id?: unknown };
  if (typeof appId === "string" && ID.test(appId) && bundleId === undefined) return { appId };
  if (typeof bundleId === "string" && ID.test(bundleId) && appId === undefined) return { bundleId };
  return null;
}

/** Pins it at the end of the person's drawer; null when the person has nothing that matches. */
export async function pinTarget(userId: string, target: PinTarget): Promise<Pin[] | null> {
  // Reading places freshly installed apps first, so a bundle's folder exists by now.
  const data = await getUserAppsWithConfig(userId);
  let pins: Pin[];
  if ("appId" in target) {
    if (!data.apps.some((app) => app.id === target.appId)) return null;
    pins = [{ kind: "app", id: target.appId }];
  } else {
    const members = data.apps.filter((app) => app.bundleId === target.bundleId && !app.platform);
    if (members.length === 0) return null;
    const folder = data.folders.find((item) => item.bundleId === target.bundleId
      && members.some((app) => app.folderId === item.folderId));
    pins = folder
      ? [{ kind: "folder", id: folder.folderId }]
      : members.map((app) => ({ kind: "app" as const, id: app.id }));
  }
  for (const pin of pins) await addDrawerPin(userId, pin);
  return pins;
}
