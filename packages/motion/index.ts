// @youeye/motion: the one motion system of YouEye's home (All apps, the app drawer and what follows).
// Named springs on the Web Animations API, a frame-driven spring for things let go, FLIP, a pointer drag with slot
// maths and dwell timers, and Reduce Motion. Only transform and opacity animate. Safe to import on the server.
// React code also uses `@youeye/motion/react` (useFlip, usePrefersReducedMotion, useSheetMotion).

export {
  SPRINGS, FADE_MS, REDUCED_MS, FALLBACK_EASING,
  springSpec, springCoefficients, springStepper, sampleSpring, supportsLinearEasing, timing, springEasing,
  type SpringName, type SpringSpec, type SpringStepper, type SpringTiming,
} from "./springs";
export { prefersReducedMotion, setReducedMotion, subscribeReducedMotion } from "./reduced";
export { spring, type SpringOptions, type SpringHandle, type FrameClock } from "./spring";
export { animate, fade, finished } from "./animate";
export {
  measure, play, flip, keyFromAttribute, flipOffset, drawnBox, offsetAt, offsetTransform, NO_OFFSET,
  type FlipRects, type FlipOptions, type Box, type FlipOffset,
} from "./flip";
export {
  releaseVelocity, settle, VELOCITY_WINDOW_MS, VELOCITY_REST_MS, type PointerSample, type SettleInput,
  EDGE_SWIPE_ZONE, EDGE_SWIPE_PAST, EDGE_SWIPE_FLICK, startsEdgeSwipe, edgeSwipeGoesBack, markerOffset,
} from "./gesture";
export {
  SHEET_SLOP, SHEET_CLOSE_PAST, SHEET_FLICK, sheetOffset, sheetDim, listDragStarts, caughtDragStarts, sheetCloses, type ListDragInput,
} from "./sheet";
export {
  reorderIndex, moveItem, centreZone, nearestRect, Dwell, DWELL,
  type Point, type RectLike, type ReorderOptions, type DwellOptions,
} from "./slots";
export {
  createPointerDrag, suppressNextClick, liftLayer,
  type PointerDrag, type PointerDragOptions, type DragPoint, type DragEnd, type LiftLayer, type LiftLayerOptions,
} from "./drag";
