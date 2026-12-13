export const WHEEL_TURN_PX: number;
export const WHEEL_LOCK_MS: number;
export const WHEEL_TAIL_MS: number;
export const WHEEL_IDLE_MS: number;

export interface PagedBox {
  page?: number;
  positionX: number;
  positionY: number;
  width: number;
  height: number;
}

export function pageOf(widget: { page?: number } | null | undefined): number;
export function pageCount(widgets: readonly { page?: number }[]): number;
export function closeUpPages<T extends { page?: number }>(widgets: readonly T[], page?: number): { widgets: T[]; page: number; changed: boolean };
export function sideButtons(page: number, count: number, pageEmpty: boolean): { prev: boolean; next: "next" | "add" | null };
export function pageKeyAction(
  event: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean },
  context?: { typing?: boolean; widgetFocused?: boolean },
): "prev" | "next" | "first" | "last" | null;

export interface WheelState {
  travel: number;
  last: number;
  lockUntil: number;
}
export function wheelStart(): WheelState;
export function wheelStep(
  state: WheelState,
  event: { deltaX: number; deltaY: number; deltaMode?: number },
  now: number,
): { state: WheelState; turn: -1 | 0 | 1; handled: boolean };
export function rubberBand(x: number, min: number, max: number, give?: number): number;
export function carryPlacement(box: PagedBox, side: -1 | 1, leftReach?: number): { positionX: number; positionY: number; width: number; height: number };
export function rememberedPage(stored: string | null | undefined, count: number): number;
