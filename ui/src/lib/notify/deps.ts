/** What the notify endpoints use on a box (`receive.ts`). */
import { admissionLeases } from "@/lib/admission/store";
import { findNotifySender, holdNotice, notifyAccounts, notifyApp, notifyDirectory, storeAppNotice } from "@/lib/db/queries/app-notify";
import { cameThroughProxy } from "@/lib/peer";
import { checkRateLimit, RATE_LIMITS } from "@/lib/rate-limit";
import { publicAppOrigin, publicBaseDomain } from "@/lib/surfaces/app-url";
import type { ReceiveDeps } from "./receive";

export async function notifyAppFacts(appId: string): Promise<{ name: string; origin: string | null } | null> {
  const app = await notifyApp(appId);
  return app && { name: app.name, origin: publicAppOrigin(app.subdomain, publicBaseDomain(null, true)) };
}

export const receiveDeps: ReceiveDeps = {
  forwarded: cameThroughProxy,
  sender: findNotifySender,
  admission: (appId) => admissionLeases.snapshot(appId),
  directory: notifyDirectory,
  accounts: notifyAccounts,
  app: notifyAppFacts,
  limit: (appId) => checkRateLimit(appId, "app-notify", RATE_LIMITS.appNotify),
  hold: holdNotice,
  store: storeAppNotice,
  now: () => new Date(),
};
