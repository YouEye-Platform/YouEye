/**
 * Clearing and turning apps off, with Undo, for the bell's menu, the phone's sheet and the Notifications page.
 *
 * A clear hides its cards at once (they slide away, the rest close up with the reflow spring) and shows "Cleared N
 * notifications · Undo" for six seconds; then the clear is sent. It is sent at once when the list closes (`flush`),
 * on `pagehide`, when the list unmounts or when another change starts (`fetch` with `keepalive`, so it survives
 * the page going away); Undo puts the cards back unsent. Turning an app off is saved at once and Undo turns it on
 * again; an app already off is offered "Turn on" instead.
 */

"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { animate, finished, prefersReducedMotion } from "@youeye/motion";
import { useFlip } from "@youeye/motion/react";
import { MAX_IDS } from "@/lib/notifications/bulk";
import { groupOf } from "@/lib/notifications/groups";
import { createUndoQueue, type UndoableChange } from "@/lib/notifications/undo-queue";
import type { NotificationData } from "./notification-item";

/** A bulk body (`POST /api/v1/notifications/clear` and `/read`). */
export type BulkBody = { ids: string[]; before?: string } | { app: string; before?: string } | { all: true; before?: string };

/** Sends a bulk change; `keepalive` lets it finish when the page is going away. More ids than one request takes go
 * in several. The answer: the last request's response when every one succeeded, else null. */
export async function sendBulk(kind: "clear" | "read", body: BulkBody): Promise<Response | null> {
  const parts: BulkBody[] = "ids" in body && body.ids.length > MAX_IDS
    ? Array.from({ length: Math.ceil(body.ids.length / MAX_IDS) }, (_, i) => ({ ...body, ids: body.ids.slice(i * MAX_IDS, (i + 1) * MAX_IDS) }))
    : [body];
  const answers = await Promise.all(parts.map((part) => fetch(`/api/v1/notifications/${kind}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(part),
    keepalive: true,
  }).catch(() => null)));
  return answers.every((res) => res?.ok) ? answers[answers.length - 1] : null;
}

/** Whether a clear sent with `body` took this notification on the server (a group's or all, up to `before`; not the
 * own notifications of an app that is off, which the server keeps hidden). */
export function clearCovers(body: BulkBody, notif: NotificationData, isOff: (group: string) => boolean = () => false): boolean {
  if ("ids" in body) return body.ids.includes(notif.id);
  if (notif.sender !== "youeye" && isOff(groupOf(notif))) return false;
  if ("app" in body && groupOf(notif) !== body.app) return false;
  return !body.before || Date.parse(notif.createdAt) <= Date.parse(body.before);
}

/** Turns one app's own notifications off or on for this person. */
export function sendAppOff(app: string, off: boolean): Promise<Response | null> {
  return fetch("/api/v1/settings/notifications", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ app, off }),
    keepalive: true,
  }).catch(() => null);
}

const NONE_OFF: readonly string[] = [];

/** The key each card's wrapper carries for FLIP and for its exit. */
export const cardKey = (id: string) => `n${id}`;

export function useNotificationActions({
  rootRef,
  off = NONE_OFF,
  onCommitted,
  onAppsChanged,
}: {
  /** The element the cards are under (for their exit and the reflow). */
  rootRef: RefObject<HTMLElement | null>;
  /** The apps this person turned off, as the server last said (`notifications_off`). */
  off?: readonly string[];
  /** A clear was sent (`ok`: the server took it): the owner refreshes its list and counts. */
  onCommitted?: (body: BulkBody, ok: boolean) => void;
  /** An app was turned off or on again. */
  onAppsChanged?: () => void;
}) {
  const queue = useMemo(() => createUndoQueue(), []);
  const [pending, setPending] = useState<UndoableChange | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  // Apps turned off or on here, while their save is on its way: the next list from the server (the refresh after the
  // save, a poll, another list's change) is the truth again, so a switch flipped elsewhere is never hidden for long.
  const [changed, setChanged] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const savesPending = useRef(new Map<string, number>());
  const flip = useFlip(rootRef, { name: "reflow" });
  const latest = useRef({ onCommitted, onAppsChanged });
  useEffect(() => { latest.current = { onCommitted, onAppsChanged }; });

  useEffect(() => queue.subscribe(() => setPending(queue.pending)), [queue]);

  // The waiting clear is sent when the page goes away or the list unmounts.
  useEffect(() => {
    const onPageHide = () => queue.flush();
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      queue.flush();
    };
  }, [queue]);

  /** Slides the cards out (unless motion is reduced), then calls `then`. */
  const exit = useCallback((ids: string[], skip: ReadonlySet<string>, then: () => void) => {
    const root = rootRef.current;
    const elements = root && !prefersReducedMotion()
      ? ids.filter((id) => !skip.has(id))
        .map((id) => root.querySelector<HTMLElement>(`[data-flip-key="${cardKey(id)}"]`))
        .filter((el): el is HTMLElement => !!el)
      : [];
    if (!elements.length) return then();
    let left = elements.length;
    for (const el of elements) {
      const animation = animate(el, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateX(24px)" }], "lift");
      el.style.opacity = "0";
      if (!animation) { if (--left === 0) then(); continue; }
      finished(animation, () => { if (--left === 0) then(); });
    }
  }, [rootRef]);

  /** Clear these cards (`body` names them for the server), with Undo. `swiped`: cards already slid away. */
  const clear = useCallback((items: NotificationData[], body: BulkBody, message: string, swiped: string[] = []) => {
    if (!items.length) return;
    const ids = items.map((item) => item.id);
    let undone = false;
    const reveal = () => {
      flip.capture();
      setHidden((prev) => { const next = new Set(prev); ids.forEach((id) => next.delete(id)); return next; });
      const root = rootRef.current;
      for (const id of ids) {
        const el = root?.querySelector<HTMLElement>(`[data-flip-key="${cardKey(id)}"]`);
        if (el) el.style.opacity = "";
      }
    };
    queue.flush(); // the change waiting is made final before this one starts
    // Queued at once, so a page that goes away during the cards' exit still sends it.
    queue.push({
      message,
      commit: () => {
        void sendBulk("clear", body).then((res) => {
          if (!res) reveal(); // not cleared: the cards come back
          latest.current.onCommitted?.(body, !!res);
        });
      },
      revert: () => { undone = true; reveal(); },
    });
    exit(ids, new Set(swiped), () => {
      if (undone) return;
      flip.capture();
      setHidden((prev) => new Set([...prev, ...ids]));
    });
  }, [exit, flip, queue, rootRef]);

  /** Whether an app's own notifications are off: as changed here, else as the server said. */
  const isOff = useCallback((app: string) => changed.get(app) ?? off.includes(app), [changed, off]);
  const isOffNow = useRef(isOff);
  useEffect(() => { isOffNow.current = isOff; });
  useEffect(() => {
    setChanged((prev) => {
      const settled = [...prev.keys()].filter((app) => !savesPending.current.get(app));
      if (!settled.length) return prev;
      const next = new Map(prev);
      for (const app of settled) next.delete(app);
      return next;
    });
  }, [off]);

  // Turning apps off and on is saved in order: an Undo right after never lands before the change it undoes. A save
  // that fails drops the change here, so the cards and the menu follow the server again.
  const appSaves = useRef<Promise<unknown>>(Promise.resolve());
  const saveAppOff = useCallback((app: string, value: boolean) => {
    flip.capture();
    setChanged((prev) => new Map(prev).set(app, value));
    const pending = savesPending.current;
    pending.set(app, (pending.get(app) ?? 0) + 1);
    const save = appSaves.current.then(() => sendAppOff(app, value));
    appSaves.current = save;
    return save.then((res) => {
      pending.set(app, (pending.get(app) ?? 1) - 1);
      if (!res?.ok && !pending.get(app)) setChanged((prev) => { const next = new Map(prev); next.delete(app); return next; });
      latest.current.onAppsChanged?.();
    });
  }, [flip]);

  /** Turn an app's own notifications off (saved at once), with Undo back to how it was. Nothing for one already off. */
  const turnOff = useCallback((app: string, message: string) => {
    const wasOff = isOffNow.current(app);
    if (wasOff) return;
    void saveAppOff(app, true);
    queue.push({
      message,
      commit: () => {},
      revert: () => { void saveAppOff(app, wasOff); },
    });
  }, [queue, saveAppOff]);

  /** The page's switch, and a card's "Turn on" for an app that is off. */
  const setAppOff = useCallback((app: string, value: boolean) => saveAppOff(app, value), [saveAppOff]);

  /** Whether a card shows: not cleared (waiting for Undo), and not the app's own from an app that is off (YouEye's
   * notices about it stay). */
  const visible = useCallback((notif: NotificationData) =>
    !hidden.has(notif.id) && !(notif.sender !== "youeye" && notif.group && isOff(notif.group)), [hidden, isOff]);

  return {
    clear,
    turnOff,
    setAppOff,
    isOff,
    visible,
    pending,
    undo: useCallback(() => queue.undo(), [queue]),
    flush: useCallback(() => queue.flush(), [queue]),
    capture: flip.capture,
  };
}
