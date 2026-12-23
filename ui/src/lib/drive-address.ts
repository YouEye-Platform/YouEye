/** What the dashboard's Drive widget reads back from Drive (`GET /api/usage`) and how it writes the space. */

/** Drive's answer to `GET /api/usage`: the person's Home, in bytes (nulls while it isn't there yet). */
export interface DriveUsage {
  used_bytes: number | null;
  limit_bytes: number | null;
}

export function isDriveUsage(value: unknown): value is DriveUsage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const ok = (n: unknown) => n === null || (typeof n === "number" && Number.isFinite(n) && n >= 0);
  return ok(v.used_bytes) && ok(v.limit_bytes);
}

/** Bytes in the units people read on a disk (1000-based, as Drive's own pages show them). */
export function formatDriveBytes(bytes: number, locale: string): string {
  // From kB up: "0 kB" reads better than "0 byte".
  const units = ["kilobyte", "megabyte", "gigabyte", "terabyte", "petabyte"] as const;
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return new Intl.NumberFormat(locale, {
    style: "unit", unit: units[unit], unitDisplay: "short", maximumFractionDigits: value < 10 && value > 0 ? 1 : 0,
  }).format(value);
}
