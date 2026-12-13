/**
 * The look of All apps in one place, on the dashboard's tokens (Plex, the neutral canvas, the primary colour).
 * Floating layers (menus, an open folder, the message, a lifted icon) get the translucent material and a shadow;
 * the grid itself has neither. Controls are pills and round buttons on a quiet fill.
 */

/** A quiet fill on the canvas, and a stronger one (folder plates, hover). */
export const FILL = "bg-[color-mix(in_srgb,var(--foreground)_6%,transparent)]";
export const FILL_2 = "bg-[color-mix(in_srgb,var(--foreground)_11%,transparent)]";
export const HOVER_FILL = "hover:bg-[color-mix(in_srgb,var(--foreground)_11%,transparent)]";

/** The visible focus ring of the dashboard. */
export const FOCUS = "outline-none focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-ring";

/** The material of floating layers: the page shows through, blurred, behind a hairline. */
export const MATERIAL =
  "bg-[color-mix(in_srgb,var(--popover)_84%,transparent)] backdrop-blur-[30px] backdrop-saturate-[1.8] " +
  "border-[0.5px] border-[color-mix(in_srgb,var(--foreground)_12%,transparent)]";
export const FLOAT_SHADOW = "shadow-[0_24px_60px_-14px_#10202c47,0_2px_8px_#10202c14] dark:shadow-[0_24px_60px_-14px_#000b,0_2px_8px_#0006]";

/** The whole-window layer All apps sits on: the page behind shows through, blurred where the browser can. */
export const LAYER =
  "bg-[color-mix(in_srgb,#eef1f4_88%,transparent)] dark:bg-[color-mix(in_srgb,#0d1012_86%,transparent)] " +
  "backdrop-blur-[36px] backdrop-saturate-[1.6]";

export const PILL =
  `inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full px-[13px] text-[13.5px] font-medium text-foreground transition-colors ${FILL} ${HOVER_FILL} ${FOCUS}`;
export const PILL_PRIMARY =
  `inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full bg-primary px-[14px] text-[13.5px] font-semibold text-primary-foreground ${FOCUS}`;
export const PILL_ON =
  `inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full bg-[color-mix(in_srgb,var(--primary)_14%,transparent)] px-[13px] text-[13.5px] font-medium text-primary ${FOCUS}`;
export const ROUND =
  `grid h-8 w-8 flex-none place-items-center rounded-full text-foreground transition-colors ${FILL} ${HOVER_FILL} ${FOCUS}`;

/** The lifted copy of an icon while it is dragged. */
export const LIFT =
  "[&>*]:shadow-[0_22px_44px_-10px_#10202c66,0_6px_14px_#10202c2e,inset_0_0_0_0.5px_#00000024] dark:[&>*]:shadow-[0_22px_44px_-10px_#000c,0_6px_14px_#0008]";
