/**
 * All apps talks to the dashboard's own API only: the person's apps from the drawer endpoint, the arrangement saved
 * whole, the drawer's pins saved whole. Saves run one after another, so a quick second change never overtakes the
 * first; a refusal because the apps changed meanwhile (409) asks for a fresh list.
 */

import type { Arrangement, DrawerData, Pin } from "./model";
import { layoutBody } from "./model";

export async function fetchDrawer(): Promise<DrawerData> {
  const response = await fetch("/api/v1/apps/drawer", { cache: "no-store" });
  if (!response.ok) throw new Error(`apps ${response.status}`);
  const data = await response.json();
  return { apps: data.apps ?? [], folders: data.folders ?? [], pins: data.pins ?? [] };
}

export type SaveFailure = "changed" | "failed";

export interface SaveQueue {
  layout(arr: Arrangement): Promise<boolean>;
  pins(pins: Pin[]): Promise<Pin[] | null>;
  /** Resolves once every save asked for so far has finished. */
  idle(): Promise<void>;
  /** Told when a save fails: "changed" when the apps changed meanwhile (409), else "failed". */
  onFailure(handler: (why: SaveFailure) => void): void;
}

export function createSaveQueue(): SaveQueue {
  let tail: Promise<unknown> = Promise.resolve();
  let onFailure: (why: SaveFailure) => void = () => {};
  function enqueue<T>(run: () => Promise<T>, fallback: T): Promise<T> {
    const next = tail.catch(() => undefined).then(run).catch((error: unknown) => {
      onFailure(error instanceof Response && error.status === 409 ? "changed" : "failed");
      return fallback;
    });
    tail = next;
    return next;
  }
  async function put(path: string, body: unknown) {
    const response = await fetch(path, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw response;
    return response;
  }
  return {
    layout: (arr) => enqueue(async () => { await put("/api/v1/apps/launcher/layout", layoutBody(arr)); return true; }, false),
    pins: (pins) => enqueue(async () => {
      const response = await put("/api/v1/apps/drawer/pins", { pins });
      const data = await response.json().catch(() => null);
      return Array.isArray(data?.pins) ? (data.pins as Pin[]) : pins;
    }, null),
    idle: () => tail.then(() => undefined, () => undefined),
    onFailure: (handler) => { onFailure = handler; },
  };
}
