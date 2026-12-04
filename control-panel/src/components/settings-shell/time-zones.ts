/** Time zones for a picker: grouped by region, each with its city and current offset. Browser only. */

const FALLBACK_ZONES = ["UTC", "America/New_York", "Europe/London", "Europe/Berlin", "Asia/Tokyo", "Australia/Sydney"];

export function deviceZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

/** "America/Argentina/Buenos_Aires" reads as "Argentina / Buenos Aires" under the "America" group. */
export function zoneCity(zone: string): string {
  const slash = zone.indexOf("/");
  return (slash < 0 ? zone : zone.slice(slash + 1)).replace(/_/g, " ").replace(/\//g, " / ");
}

/** The current offset of a zone, like "GMT+2"; empty when the browser cannot say. */
export function zoneOffset(zone: string, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "shortOffset" })
      .formatToParts(new Date()).find((part) => part.type === "timeZoneName")?.value ?? "";
  } catch { return ""; }
}

/**
 * Zones grouped by region (about 400, so they can be scanned and typed into with the browser's own type-ahead),
 * the zones without a region last. `current` is kept even when this browser does not know it.
 */
export function timeZoneGroups(current: string | null): Array<[string, Array<{ zone: string; label: string }>]> {
  let zones: string[];
  try { zones = Intl.supportedValuesOf("timeZone"); } catch { zones = FALLBACK_ZONES; }
  if (current && !zones.includes(current)) zones = [current, ...zones];
  const groups = new Map<string, Array<{ zone: string; label: string }>>();
  for (const zone of zones) {
    const region = zone.includes("/") ? zone.slice(0, zone.indexOf("/")) : "";
    const offset = zoneOffset(zone, "en");
    groups.set(region, [...(groups.get(region) ?? []), { zone, label: `${zoneCity(zone)}${offset ? ` (${offset})` : ""}` }]);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
}
