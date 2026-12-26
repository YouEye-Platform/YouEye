export const SNAP_PX: number;
export const GAP_PX: number;

export interface GuideBox {
  x: number;
  y: number;
  w: number;
  h: number;
}
export type GuideKind = "page" | "page-centre" | "edge" | "centre" | "gap";
export interface Guide {
  at: number;
  kind: GuideKind;
}
export interface Guides {
  x: Guide | null;
  y: Guide | null;
}
export interface SizeLimit {
  w?: number;
  h?: number;
}
export type ResizeSide = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

export function snapMove(input: {
  box: GuideBox;
  area: { width: number; height: number };
  others?: readonly GuideBox[];
  free?: boolean;
  snap?: number;
  gap?: number;
}): { box: GuideBox; guides: Guides };

export function snapResize(input: {
  start: GuideBox;
  side: ResizeSide;
  dx: number;
  dy: number;
  area: { width: number; height: number };
  others?: readonly GuideBox[];
  free?: boolean;
  min?: SizeLimit;
  max?: SizeLimit;
  widthOnly?: boolean;
  snap?: number;
  gap?: number;
}): { box: GuideBox; guides: Guides };

export type ResizeCorner = "ne" | "nw" | "se" | "sw";

export function resizeInProportion(input: {
  start: GuideBox;
  side: ResizeCorner;
  dx: number;
  dy: number;
  scale: number;
  size: { w: number; h: number };
  room?: number;
  area: { width: number; height: number };
  others?: readonly GuideBox[];
  free?: boolean;
  min?: number;
  max?: number;
  snap?: number;
  gap?: number;
}): { box: GuideBox; scale: number; usual: boolean; guides: Guides };

export function nudge(input: {
  box: GuideBox;
  key: string;
  resize?: boolean;
  area: { width: number; height: number };
  step?: number;
  min?: SizeLimit;
  max?: SizeLimit;
  widthOnly?: boolean;
}): GuideBox;
