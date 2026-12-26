import type { WiFiNetwork, WiFiScan } from "@/lib/spine/client";

/**
 * The list of Wi-Fi networks a person chooses from, refreshed while they look at it. A row they are about to press must
 * not move, so a new scan is merged by one rule, the same as in the installers (appliance/ordering/wifi/list.go; its
 * testdata/merge.json holds the cases of both).
 */
const GONE_AFTER = 3;
const MAX_SHOWN = 64;

/** `missed`: how many scans in a row it was missing from. */
export type WiFiRow = WiFiNetwork & { missed: number };

/** A network is known by its name and security. */
export const networkKey = ({ ssid, security }: Pick<WiFiNetwork, "ssid" | "security">) => `${security} ${ssid}`;

/**
 * A known network keeps its row, a new one comes below, and one that is gone leaves after three scans without it; the
 * chosen one never leaves. A scan that failed or found nothing changes nothing.
 */
export function mergeNetworks(shown: WiFiRow[], scan: WiFiScan, chosen?: WiFiNetwork | null): WiFiRow[] {
  if (scan.state !== "ready" || !scan.networks?.length) return shown;
  const found = new Map(scan.networks.map((network) => [networkKey(network), network]));
  const kept = chosen ? networkKey(chosen) : "";
  const rows: WiFiRow[] = [];
  for (const row of shown) {
    const key = networkKey(row);
    const now = found.get(key);
    found.delete(key);
    if (now) rows.push({ ...now, missed: 0 });
    else if (row.missed + 1 < GONE_AFTER || key === kept) rows.push({ ...row, missed: row.missed + 1 });
  }
  for (const network of found.values()) if (rows.length < MAX_SHOWN) rows.push({ ...network, missed: 0 });
  if (chosen && !rows.some((row) => networkKey(row) === kept)) rows.push({ ...chosen, missed: 0 });
  return rows;
}

/** What the Join Wi-Fi sheet shows. */
export interface WiFiPicker {
  rows: WiFiRow[];
  /** The last scan's answer; `looking` before the first. */
  state: WiFiScan["state"] | "looking";
  /** False once it stopped refreshing by itself. */
  looking: boolean;
  chosen: WiFiNetwork | "hidden" | null;
}

export const EMPTY_PICKER: WiFiPicker = { rows: [], state: "looking", looking: true, chosen: null };

export type WiFiPickerEvent = { scan: WiFiScan } | { choose: WiFiNetwork | "hidden" } | { looking: boolean };

export function wifiPicker(picker: WiFiPicker, event: WiFiPickerEvent): WiFiPicker {
  if ("choose" in event) return { ...picker, chosen: event.choose };
  if ("looking" in event) return { ...picker, looking: event.looking };
  // Nothing was looked for: the list stays as it is.
  if (event.scan.state === "busy") return picker;
  const chosen = picker.chosen === "hidden" ? null : picker.chosen;
  return { ...picker, state: event.scan.state, rows: mergeNetworks(picker.rows, event.scan, chosen) };
}

/**
 * The sentence about the list (a key under `hostNetwork.look`). Shown networks need none, unless the box lost its Wi-Fi.
 * `stopped`: it gave up without a single answer, or the last one was a failure.
 */
export function pickerText({ rows, state, looking }: WiFiPicker): "looking" | "noneYet" | "none" | "failed" | "stopped" | "blocked" | "noRadio" | null {
  if (state === "blocked") return "blocked";
  if (state === "no-radio") return "noRadio";
  if (rows.length) return null;
  if (!looking) return state === "looking" || state === "scan-failed" ? "stopped" : "none";
  if (state === "looking") return "looking";
  return state === "scan-failed" ? "failed" : "noneYet";
}

/** A signal (dBm) in words, as in the installers. */
export function signalStrength(signal: number): "strong" | "good" | "weak" {
  if (signal >= -60) return "strong";
  return signal >= -72 ? "good" : "weak";
}
