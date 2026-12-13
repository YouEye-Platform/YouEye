/**
 * The bell's menu and the phone's sheet: notifications grouped by app (each group in the order of its newest), two
 * cards a group, then "N more from <app>" and "Clear N from <app>". YouEye's notices about an app sit in its group,
 * notices about the box under YouEye. Also the Undo bar both use.
 */

"use client";

import { useTranslations } from "next-intl";
import { groupForMenu } from "@/lib/notifications/groups";
import { YOUEYE_GROUP } from "@/lib/notifications/surface";
import type { UndoableChange } from "@/lib/notifications/undo-queue";
import {
  NotificationItem,
  type NotificationAppMeta,
  type NotificationData,
  type NotificationMenuItem,
} from "./notification-item";
import { cardKey } from "./use-notification-actions";

export interface FeedHandlers {
  onOpen: (notif: NotificationData) => void;
  /** Clear one card. */
  onClear: (notif: NotificationData, how: "swipe" | "button") => void;
  /** Clear a whole group (`count`: what the label said). */
  onClearGroup: (group: string, count: number) => void;
  /** Turn an app's own notifications off. */
  onTurnOff: (group: string) => void;
  /** Turn them on again (an app that is off still has YouEye's notices about it in the list). */
  onTurnOn: (group: string) => void;
  /** Open the Notifications page (its settings part). */
  onSettings: () => void;
  onExpand: (group: string) => void;
}

/** A card's More menu: clear its app's, turn its app off or, when it is off, on (never YouEye), the settings. */
export function useMoreItems() {
  const t = useTranslations("notifications");
  return (
    group: string,
    appName: string,
    count: number,
    handlers: Pick<FeedHandlers, "onClearGroup" | "onTurnOff" | "onTurnOn" | "onSettings">,
    off: boolean,
  ): NotificationMenuItem[] => [
    ...(count >= 2 ? [{ key: "clear-group", label: t("clearAllFrom", { count, app: appName }), onSelect: () => handlers.onClearGroup(group, count) }] : []),
    ...(group === YOUEYE_GROUP ? []
      : off ? [{ key: "on", label: t("turnOn", { app: appName }), onSelect: () => handlers.onTurnOn(group) }]
        : [{ key: "off", label: t("turnOff", { app: appName }), onSelect: () => handlers.onTurnOff(group) }]),
    { key: "settings", label: t("settings"), onSelect: handlers.onSettings },
  ];
}

export function appNameOf(group: string, appMeta: Record<string, NotificationAppMeta>): string {
  return appMeta[group]?.name ?? (group === YOUEYE_GROUP ? "YouEye" : group.charAt(0).toUpperCase() + group.slice(1));
}

export function NotificationFeed({
  notifications,
  appMeta,
  counts,
  expanded,
  isUnread,
  isOff,
  handlers,
  mode,
}: {
  /** The visible notifications, newest first. */
  notifications: NotificationData[];
  appMeta: Record<string, NotificationAppMeta>;
  /** Each group's count on the box (`group_counts`). */
  counts: Record<string, number>;
  expanded: ReadonlySet<string>;
  isUnread: (notif: NotificationData) => boolean;
  /** Whether an app's own notifications are off (its group then holds only YouEye's notices about it). */
  isOff: (group: string) => boolean;
  handlers: FeedHandlers;
  mode?: "light" | "dark";
}) {
  const t = useTranslations("notifications");
  const moreItems = useMoreItems();
  const groups = groupForMenu(notifications, { expanded, counts });

  return (
    <>
      {groups.map((g) => {
        const name = appNameOf(g.group, appMeta);
        const items = moreItems(g.group, name, g.total, handlers, isOff(g.group));
        return (
          <section key={g.group} aria-label={name} className="grid gap-1.5">
            {g.shown.map((notif) => (
              <div key={notif.id} data-flip-key={cardKey(notif.id)}>
                <NotificationItem
                  notif={notif}
                  meta={appMeta[g.group]}
                  unread={isUnread(notif)}
                  onOpen={handlers.onOpen}
                  onClear={handlers.onClear}
                  moreItems={items}
                  mode={mode}
                />
              </div>
            ))}
            {g.total >= 2 && (
              <div data-flip-key={`foot-${g.group}`} className="flex items-center justify-between px-0.5">
                {g.more > 0 ? (
                  <button type="button" onClick={() => handlers.onExpand(g.group)} className="min-h-8 rounded-md px-2 text-[12.5px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-10">
                    {t("moreFrom", { count: g.more, app: name })}
                  </button>
                ) : <span />}
                <button type="button" onClick={() => handlers.onClearGroup(g.group, g.total)} className="min-h-8 rounded-md px-2 text-[12.5px] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:min-h-10">
                  {t("clearFrom", { count: g.total, app: name })}
                </button>
              </div>
            )}
          </section>
        );
      })}
    </>
  );
}

/** "Cleared 3 notifications · Undo" (for six seconds). */
export function UndoBar({ pending, onUndo, className = "" }: { pending: UndoableChange | null; onUndo: () => void; className?: string }) {
  const t = useTranslations("notifications");
  return (
    <div role="status" aria-live="polite" className={className}>
      {pending && (
        <div className="flex items-center gap-2 rounded-lg bg-foreground py-1.5 pl-3.5 pr-1.5 text-[13px] text-background shadow-lg animate-in fade-in-0 slide-in-from-bottom-1 duration-150 motion-reduce:animate-none">
          <span className="flex-1">{pending.message}</span>
          <button type="button" onClick={onUndo} className="min-h-8 rounded-md px-3 font-semibold underline focus-visible:outline-2 focus-visible:outline-background pointer-coarse:min-h-10">
            {t("undo")}
          </button>
        </div>
      )}
    </div>
  );
}
