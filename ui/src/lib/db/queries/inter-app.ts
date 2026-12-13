/**
 * Inter-App Communication Queries
 *
 * Manages webhook subscriptions and inter-app request logging.
 * All communication between apps goes through YE-UI as the gateway.
 */

import { db, ensureSchema } from "@/db";
import { webhookSubscriptions, interAppLog, apps } from "@/db/schema";
import { eq, and, desc } from "drizzle-orm";
import { checkPermission } from "./permissions";
import { appServerUrl } from "./app-management";
import { evaluateUiUserAdmission } from "@/lib/admission/store";
import { TICKET_HEADER, dropInterAppTicket, issueInterAppTicket } from "@/lib/inter-app-ticket";

/** Register a webhook subscription */
export async function registerWebhook(
  subscriberAppId: string,
  event: string,
  endpoint: string
): Promise<string> {
  await ensureSchema();

  const [row] = await db
    .insert(webhookSubscriptions)
    .values({ subscriberAppId, event, endpoint })
    .returning({ id: webhookSubscriptions.id });

  return row.id;
}

/** Remove a webhook subscription by ID */
export async function removeWebhook(webhookId: string): Promise<void> {
  await ensureSchema();

  await db
    .delete(webhookSubscriptions)
    .where(eq(webhookSubscriptions.id, webhookId));
}

/** Get all subscribers for an event */
export async function getEventSubscribers(
  event: string
): Promise<Array<{ subscriberAppId: string; endpoint: string }>> {
  await ensureSchema();

  const rows = await db
    .select()
    .from(webhookSubscriptions)
    .where(eq(webhookSubscriptions.event, event));

  return rows.map((r) => ({
    subscriberAppId: r.subscriberAppId,
    endpoint: r.endpoint,
  }));
}

/** Log an inter-app request */
export async function logInterAppRequest(
  userId: string,
  fromAppId: string,
  toAppId: string,
  requestType: string,
  success: boolean,
  errorMessage?: string
): Promise<void> {
  await ensureSchema();

  await db.insert(interAppLog).values({
    userId,
    fromAppId,
    toAppId,
    requestType,
    success,
    errorMessage: errorMessage ?? null,
  });
}

/** Get inter-app request log */
export async function getInterAppLog(
  options: {
    userId?: string;
    appId?: string;
    limit?: number;
  } = {}
) {
  await ensureSchema();
  const { userId, appId, limit = 100 } = options;

  const conditions = [];
  if (userId) conditions.push(eq(interAppLog.userId, userId));
  if (appId) {
    // Match either direction
    conditions.push(eq(interAppLog.fromAppId, appId));
  }

  const query = db
    .select()
    .from(interAppLog)
    .orderBy(desc(interAppLog.createdAt))
    .limit(limit);

  if (conditions.length > 0) {
    return query.where(and(...conditions));
  }

  return query;
}

/** Route an inter-app data request through the gateway */
export async function routeInterAppRequest(
  userId: string,
  fromAppId: string,
  toAppId: string,
  requestType: string,
  data: Record<string, unknown>
): Promise<{
  success: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}> {
  // Check permission
  const hasPermission = await checkPermission(
    userId,
    fromAppId,
    "apps:request"
  );

  if (!hasPermission) {
    await logInterAppRequest(userId, fromAppId, toAppId, requestType, false, "PERMISSION_DENIED");

    return {
      success: false,
      error: {
        code: "PERMISSION_DENIED",
        message: "User has not granted inter-app permission",
      },
    };
  }

  // Get target app info
  const [targetApp] = await db
    .select()
    .from(apps)
    .where(eq(apps.id, toAppId))
    .limit(1);

  if (!targetApp) {
    await logInterAppRequest(userId, fromAppId, toAppId, requestType, false, "APP_NOT_FOUND");

    return {
      success: false,
      error: { code: "APP_NOT_FOUND", message: "Target app not installed" },
    };
  }

  if (!targetApp.containerUrl) {
    await logInterAppRequest(userId, fromAppId, toAppId, requestType, false, "APP_UNAVAILABLE");

    return {
      success: false,
      error: { code: "APP_UNAVAILABLE", message: "Target app not configured" },
    };
  }

  // Forward request to target app
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    const response = await fetch(
      `${targetApp.containerUrl}/api/inter-app/provide`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requesting_app: fromAppId,
          request_type: requestType,
          data,
          user_id: userId,
        }),
        signal: controller.signal,
      }
    );

    clearTimeout(timeout);

    if (!response.ok) {
      const errorText = await response.text().catch(() => "Unknown error");
      await logInterAppRequest(userId, fromAppId, toAppId, requestType, false, errorText);

      return {
        success: false,
        error: {
          code: "APP_UNAVAILABLE",
          message: `Target app returned ${response.status}`,
        },
      };
    }

    const responseData = await response.json();

    await logInterAppRequest(userId, fromAppId, toAppId, requestType, true);

    return { success: true, data: responseData };
  } catch (e) {
    const message =
      e instanceof Error ? e.message : "Request failed";

    await logInterAppRequest(userId, fromAppId, toAppId, requestType, false, message);

    return {
      success: false,
      error: { code: "APP_UNAVAILABLE", message },
    };
  }
}

export type HomeRequestResult =
  | { success: true; data: unknown }
  | { success: false; error: { code: "APP_NOT_FOUND" | "UNKNOWN_REQUEST_TYPE" | "APP_UNAVAILABLE"; message: string } };

/**
 * A request the person's own home sends to one of their apps (the Weather wallpaper asks Weather for the
 * current conditions). No app asks here, so there is no inter-app permission to check; the person must
 * have access to the app. The app learns whose request it is by redeeming the one-use ticket sent with it
 * (lib/inter-app-ticket.ts). Answers older apps cannot give come back as UNKNOWN_REQUEST_TYPE.
 */
export async function requestFromAppForHome(
  user: { id: string; identityId: string },
  toAppId: string,
  requestType: string,
  data: Record<string, unknown>,
  options: { timeoutMs?: number } = {},
): Promise<HomeRequestResult> {
  await ensureSchema();
  const fail = async (code: "APP_NOT_FOUND" | "UNKNOWN_REQUEST_TYPE" | "APP_UNAVAILABLE", message: string) => {
    await logInterAppRequest(user.id, "youeye", toAppId, requestType, false, code === "APP_UNAVAILABLE" ? message : code)
      .catch(() => undefined);
    return { success: false as const, error: { code, message } };
  };

  const [targetApp] = await db
    .select({ id: apps.id, enabled: apps.enabled, subdomain: apps.subdomain, containerUrl: apps.containerUrl })
    .from(apps)
    .where(eq(apps.id, toAppId))
    .limit(1);
  if (!targetApp || !(await evaluateUiUserAdmission(toAppId, user.id)).allowed) {
    return fail("APP_NOT_FOUND", "Target app not installed");
  }
  if (targetApp.enabled === false) return fail("APP_UNAVAILABLE", "Target app is turned off");
  const base = await appServerUrl(targetApp);
  if (!base) return fail("APP_UNAVAILABLE", "Target app not configured");

  const ticket = issueInterAppTicket({ toAppId, identityId: user.identityId, requestType });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    const response = await fetch(`${base.replace(/\/$/, "")}/api/inter-app/provide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", [TICKET_HEADER]: ticket },
      body: JSON.stringify({ requesting_app: "youeye", request_type: requestType, data }),
      signal: controller.signal,
      redirect: "manual",
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      // An app from before this request answers 400 "Unknown request_type", or 401 when it cannot take a ticket.
      if (response.status === 401 || (response.status === 400 && /unknown request_type/i.test(text))) {
        return fail("UNKNOWN_REQUEST_TYPE", `The app does not answer ${requestType}`);
      }
      return fail("APP_UNAVAILABLE", `Target app returned ${response.status}`);
    }
    return { success: true, data: await response.json() };
  } catch (e) {
    return fail("APP_UNAVAILABLE", e instanceof Error ? e.message : "Request failed");
  } finally {
    clearTimeout(timeout);
    dropInterAppTicket(ticket);
  }
}
