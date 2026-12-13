/**
 * The box's time zone as the dashboard holds it: youeye.yaml's zone (the one apps get as `YOUEYE_TIMEZONE`), which
 * the Control Panel hands over through the UI bridge (`PUT /api/ui-bridge/timezone`) at setup, at Repair and on every
 * change. The dashboard's container has a zone of its own (none on the OCI image): never the box's.
 */

/** An IANA zone name this runtime knows (`Europe/Berlin`, `UTC`). */
export function validTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone to answer for a stored value: the stored zone, "UTC" when none was ever handed over. */
export function platformTimezone(stored: unknown): string {
  return validTimeZone(stored) ? stored : "UTC";
}

/** What `PUT /api/ui-bridge/timezone` answers, given whether the bridge token checked out and the body. */
export async function timezoneBridgePut(
  authorized: boolean,
  body: unknown,
  save: (zone: string) => Promise<void>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!authorized) return { status: 401, body: { error: "Unauthorized" } };
  const zone = body && typeof body === "object" ? (body as { timezone?: unknown }).timezone : undefined;
  if (!validTimeZone(zone)) {
    return { status: 400, body: { error: "timezone must be a time zone name such as Europe/Berlin" } };
  }
  try {
    await save(zone);
    return { status: 200, body: { timezone: zone } };
  } catch (err) {
    console.error("[ui-bridge/timezone] Error:", err);
    return { status: 500, body: { error: "Failed to save the time zone" } };
  }
}
