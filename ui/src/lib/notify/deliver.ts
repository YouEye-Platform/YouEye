/**
 * Messages the Control Panel sorted or fetched for an app (docs/app-notifications.md): each goes only to those of the
 * named people who may open the app now, as the app's own message, once per key.
 */
import type { AdmissionProjection } from "../../../../shared/admission";
import type { NoticeDeliveries } from "../../../../shared/app-notify";
import type { AppNotice } from "@/lib/db/queries/app-notify";
import { admittedPeople } from "./recipients";
import { ownLink, plainMessage, plainTitle } from "./text";

export interface DeliverDeps {
  /** On, off, or unknown to the dashboard. */
  enabled(appId: string): Promise<boolean>;
  admission(appId: string): Pick<AdmissionProjection, "policy" | "principals"> | null;
  app(appId: string): Promise<{ name: string; origin: string | null } | null>;
  store(appId: string, people: string[], notice: AppNotice): Promise<number>;
  drop(appId: string, ids: string[]): Promise<void>;
}

export type Delivered = { stored: number } | { refused: "off" | "lease" };

export async function deliverNotices(appId: string, batch: NoticeDeliveries, deps: DeliverDeps): Promise<Delivered> {
  if (!await deps.enabled(appId)) return { refused: "off" };
  const admission = deps.admission(appId);
  if (!admission || admission.policy.state !== "ready") return { refused: "lease" };
  const admitted = new Set(admittedPeople(admission));
  const app = await deps.app(appId);
  let stored = 0;
  for (const one of batch.deliver) {
    const title = plainTitle(one.title);
    stored += await deps.store(appId, one.people.filter((person) => admitted.has(person)), {
      key: one.key, level: "info", title: title || app?.name || appId, message: plainMessage(one.message) || null,
      link: ownLink(one.link, app?.origin ?? null),
    });
  }
  // Only now: a write that failed leaves the waiting messages for the next try, and the keys keep it from doubling.
  await deps.drop(appId, batch.done);
  return { stored };
}
