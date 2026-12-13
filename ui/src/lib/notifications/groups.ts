/**
 * The menu's groups: the notifications of one app sit together, the groups in the order of each one's newest
 * notification. A group shows two cards, then "N more from <app>" (until it is opened) and "Clear N from <app>"
 * (when it has two or more). YouEye's notices about an app sit in that app's group; notices about the box (no app,
 * `system`) under YouEye. Pure, for the bell's menu, the phone's sheet and their tests.
 */

import { notificationGroup } from "./surface";

export interface Groupable {
  id: string;
  appId: string | null;
  /** The server's group, when it sent one. */
  group?: string;
}

export interface MenuGroup<T> {
  group: string;
  /** Every loaded notification of the group, newest first. */
  items: T[];
  /** The cards drawn: two, or all once the group is opened. */
  shown: T[];
  /** Loaded cards not drawn ("N more from <app>"). */
  more: number;
  /** How many the group has on the box (at least the loaded ones), for "Clear N from <app>". */
  total: number;
}

/** Cards a closed group shows. */
export const GROUP_SHOWN = 2;

export function groupOf(notification: Groupable): string {
  return notification.group ?? notificationGroup(notification.appId);
}

/** Groups a newest-first list for the menu. */
export function groupForMenu<T extends Groupable>(
  list: readonly T[],
  {
    expanded = new Set<string>(),
    counts = {},
    shown = GROUP_SHOWN,
  }: { expanded?: ReadonlySet<string>; counts?: Readonly<Record<string, number>>; shown?: number } = {},
): MenuGroup<T>[] {
  const order: string[] = [];
  const byGroup = new Map<string, T[]>();
  for (const item of list) {
    const group = groupOf(item);
    let items = byGroup.get(group);
    if (!items) {
      items = [];
      byGroup.set(group, items);
      order.push(group);
    }
    items.push(item);
  }
  return order.map((group) => {
    const items = byGroup.get(group)!;
    const open = expanded.has(group) || items.length <= shown;
    const drawn = open ? items : items.slice(0, shown);
    return { group, items, shown: drawn, more: items.length - drawn.length, total: Math.max(counts[group] ?? 0, items.length) };
  });
}
