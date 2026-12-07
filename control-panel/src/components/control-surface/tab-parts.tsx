/**
 * The phone's floating bar (≤ 640 px or the installed app), as on the dashboard: a rounded bar that floats
 * above the page with this app's own places, icons only, and YouEye's one button (your picture) at the
 * end. An app with fewer than two places shows only YouEye's button, small, in the corner.
 */

/** The bar itself. `ye-mobile-shell-only` shows it on a phone only; `ye-shell` gives it YouEye's colours. */
export const FLOATING_BAR_CLASS =
  "ye-mobile-shell-only ye-shell fixed inset-x-3.5 bottom-[calc(14px+env(safe-area-inset-bottom))] z-50 h-[62px] items-center justify-between gap-0.5 rounded-full border border-border/80 bg-background/80 px-[7px] shadow-[0_10px_34px_rgb(20_35_45/0.16),0_1px_2px_rgb(20_35_45/0.06)] backdrop-blur-xl backdrop-saturate-150 dark:shadow-[0_10px_34px_rgb(0_0_0/0.45)]";

/** An app with no places of its own: only YouEye's button, in the corner. */
export const CORNER_BUTTON_CLASS =
  "ye-mobile-shell-only ye-shell fixed right-3.5 bottom-[calc(14px+env(safe-area-inset-bottom))] z-50 size-[54px] items-center justify-center rounded-full border border-border/80 bg-background/80 shadow-[0_10px_34px_rgb(20_35_45/0.16)] backdrop-blur-xl dark:shadow-[0_10px_34px_rgb(0_0_0/0.45)]";

/** Every slot is the same width, so the places and your picture sit evenly spaced. What shows the state is
 *  the pill inside the slot. */
export const SLOT_CLASS =
  "group relative grid h-12 min-w-11 flex-1 place-items-center rounded-full outline-none focus-visible:[&>span]:outline-2 focus-visible:[&>span]:outline-offset-1 focus-visible:[&>span]:outline-ring";

export function pillClassName(active: boolean, primary = false) {
  const look = primary
    ? "w-12 bg-primary text-primary-foreground group-hover:bg-primary/90"
    : active
      ? "w-14 bg-accent text-primary"
      : "w-14 text-muted-foreground group-hover:text-foreground";
  return `relative grid h-12 place-items-center rounded-full transition-colors [&>svg]:size-[22px] ${look}`;
}
