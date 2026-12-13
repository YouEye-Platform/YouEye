/**
 * The v1 per-app drawer update (`PUT /api/v1/apps/drawer/<id>`, the bridge's `apps/drawer/<id>`), on pins:
 * `visible` / `pinned` true pins the app at the end of the drawer, false takes it out (it stays in All apps);
 * `order` is its place in the drawer when it is pinned, else in All apps; a request that takes the app out ignores
 * `order` (it meant the drawer place). Drawer sections are gone; a section field is ignored.
 * The caller checked that the person may use the app.
 */

import { addDrawerPin, getUserAppsWithConfig, removeDrawerPin, setDrawerPins, updateAppConfig } from "@/lib/db/queries/apps";

export interface LegacyDrawerBody {
  custom_name?: string | null;
  custom_icon_url?: string | null;
  visible?: boolean;
  pinned?: boolean;
  launcher_visible?: boolean;
  order?: number;
  folder_id?: string | null;
}

export async function applyLegacyDrawerUpdate(userId: string, appId: string, body: LegacyDrawerBody) {
  const pin = typeof body.pinned === "boolean" ? body.pinned : typeof body.visible === "boolean" ? body.visible : undefined;
  if (pin === true) await addDrawerPin(userId, { kind: "app", id: appId });
  if (pin === false) await removeDrawerPin(userId, { kind: "app", id: appId });

  let launcherOrder: number | undefined;
  if (pin !== false && Number.isInteger(body.order) && Number(body.order) >= 0 && Number(body.order) <= 10_000) {
    const current = await getUserAppsWithConfig(userId);
    const { pins } = current;
    const at = pins.findIndex((item) => item.kind === "app" && item.id === appId);
    if (at >= 0) {
      const next = pins.filter((_, index) => index !== at);
      next.splice(Math.min(Number(body.order), next.length), 0, pins[at]);
      await setDrawerPins(userId, next, current);
    } else {
      launcherOrder = Number(body.order);
    }
  }

  return updateAppConfig(userId, appId, {
    customName: body.custom_name,
    customIconUrl: body.custom_icon_url,
    launcherVisible: body.launcher_visible,
    displayOrder: launcherOrder,
    folderId: body.folder_id,
  });
}
