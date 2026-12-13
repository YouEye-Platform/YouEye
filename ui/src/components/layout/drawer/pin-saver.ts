/**
 * Saves the drawer's pins one request at a time: a change made while a save is on its way waits, and only the
 * newest waiting list is sent next (the last state wins). The answer of the last save is handed back; a conflict
 * (the person's apps changed meanwhile) or a failure drops what waits and asks the drawer to read it again.
 */

import type { Pin } from "./model";

export interface PinSaverOptions {
  /** Sends the whole list in order (PUT /api/v1/apps/drawer/pins). */
  put: (pins: Pin[]) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
  /** The server's drawer after the last save (nothing newer waits). */
  onSaved: (json: unknown) => void;
  /** 409: the apps changed; read the drawer again. */
  onConflict: () => void;
  /** Any other failure: read the drawer again and say it was not saved. */
  onError: () => void;
}

export interface PinSaver {
  save(pins: Pin[]): void;
  /** A save is on its way or waits. */
  readonly busy: boolean;
}

export function createPinSaver(options: PinSaverOptions): PinSaver {
  let sending = false;
  let waiting: Pin[] | null = null;

  async function send(pins: Pin[]) {
    sending = true;
    try {
      const response = await options.put(pins);
      if (response.status === 409) {
        waiting = null;
        options.onConflict();
      } else if (!response.ok) {
        waiting = null;
        options.onError();
      } else {
        const json = await response.json();
        if (!waiting) options.onSaved(json);
      }
    } catch {
      waiting = null;
      options.onError();
    } finally {
      sending = false;
      if (waiting) {
        const next = waiting;
        waiting = null;
        void send(next);
      }
    }
  }

  return {
    save(pins) {
      const copy = pins.map((pin) => ({ kind: pin.kind, id: pin.id }));
      if (sending) waiting = copy;
      else void send(copy);
    },
    get busy() {
      return sending || waiting !== null;
    },
  };
}
