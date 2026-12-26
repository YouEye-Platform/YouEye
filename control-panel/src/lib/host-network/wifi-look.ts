import type { WiFiScan } from "@/lib/spine/client";

/** The pause between the end of one scan and the next; the installers use the same (ScanAgain in list.go). */
export const SCAN_AGAIN_MS = 10_000;
/** Then it stops by itself: scanning keeps the box's radio busy. */
export const LOOK_FOR_MS = 5 * 60_000;
/** The next look while it waits: something is typed, or the tab is hidden. */
export const HELD_MS = 1_000;
/** After an answer without a scan: another one, or a network change, has the radio. */
export const BUSY_MS = 3_000;

export interface WiFiLookWorld {
  /** Never rejects: a failure is a `scan-failed` answer. */
  scan: () => Promise<WiFiScan>;
  /** No scan starts now: a password is being typed, or the tab is hidden. */
  held: () => boolean;
  onScan: (scan: WiFiScan) => void;
  /** It stopped by itself (false), or began again (true). */
  onLooking: (looking: boolean) => void;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/** Scans at once, then again and again. `wake` begins anew once it stopped by itself; `stop` ends it for good. */
export function lookForWiFi(world: WiFiLookWorld): { wake: () => void; stop: () => void } {
  const now = world.now ?? Date.now;
  const setTimer = world.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = world.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let timer: unknown;
  let until = now() + LOOK_FOR_MS;
  let resting = false;
  let ended = false;

  const again = (ms: number) => { timer = setTimer(() => void round(), ms); };
  async function round() {
    if (now() >= until) {
      resting = true;
      world.onLooking(false);
      return;
    }
    if (world.held()) return again(HELD_MS);
    const found = await world.scan();
    if (ended) return;
    world.onScan(found);
    again(found.state === "busy" ? BUSY_MS : SCAN_AGAIN_MS);
  }
  void round();

  return {
    wake: () => {
      if (!resting || ended) return;
      resting = false;
      until = now() + LOOK_FOR_MS;
      world.onLooking(true);
      void round();
    },
    stop: () => {
      ended = true;
      clearTimer(timer);
    },
  };
}
