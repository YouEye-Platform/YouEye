/**
 * The phone's floating bar (≤ 640 px or the installed app): a rounded bar that floats above the page with
 * the surface's own places, icons only, and YouEye's one button (your picture) at the end. The current
 * place sits on a soft pill; every tab has its name for screen readers and as a tooltip. Going to another place
 * cross-fades (TransitionLink).
 */

import { TransitionLink } from "./transition-link";
import type { ComponentType } from "react";

/** The bar itself. `ye-mobile-shell-only` shows it on a phone only; `ye-shell` gives it YouEye's colours. */
export const FLOATING_BAR_CLASS =
  "ye-mobile-shell-only ye-shell fixed inset-x-3.5 bottom-[calc(14px+env(safe-area-inset-bottom))] z-50 h-[62px] items-center justify-between gap-0.5 rounded-full border border-border/80 bg-background/80 px-[7px] shadow-[0_10px_34px_rgb(20_35_45/0.16),0_1px_2px_rgb(20_35_45/0.06)] backdrop-blur-xl backdrop-saturate-150 dark:shadow-[0_10px_34px_rgb(0_0_0/0.45)]";

/** A surface with no places of its own: only YouEye's button, small, in the corner. */
export const CORNER_BUTTON_CLASS =
  "ye-mobile-shell-only ye-shell fixed right-3.5 bottom-[calc(14px+env(safe-area-inset-bottom))] z-50 size-[54px] items-center justify-center rounded-full border border-border/80 bg-background/80 shadow-[0_10px_34px_rgb(20_35_45/0.16)] backdrop-blur-xl dark:shadow-[0_10px_34px_rgb(0_0_0/0.45)]";

/** Every slot is the same width, so the places, the main action and your picture sit evenly spaced. What shows the state is the pill inside the slot. */
export const SLOT_CLASS =
  "group relative grid h-12 min-w-11 flex-1 place-items-center rounded-full outline-none focus-visible:[&>span]:outline-2 focus-visible:[&>span]:outline-offset-1 focus-visible:[&>span]:outline-ring";

export function pillClassName(active: boolean, primary = false) {
  const look = primary
    ? "w-12 bg-primary text-primary-foreground group-hover:bg-primary/90"
    : active
      ? "w-14 bg-accent text-primary"
      : "w-14 text-muted-foreground group-hover:text-foreground";
  return `relative grid h-12 place-items-center rounded-full transition-colors ${look}`;
}

/** One place in the bar: a link, or a button for something that opens here (a sheet). */
export function BarTab({
  href,
  onClick,
  label,
  Icon,
  active = false,
  primary = false,
  walkthrough,
  expanded,
}: {
  href?: string;
  onClick?: () => void;
  label: string;
  Icon: ComponentType<{ className?: string }>;
  active?: boolean;
  /** The surface's main action (e.g. a new note): a filled circle. */
  primary?: boolean;
  /** For a tab that opens a sheet. */
  expanded?: boolean;
  walkthrough?: "search" | "all";
}) {
  const pill = (
    <span className={pillClassName(active, primary)}>
      <Icon className="size-[22px]" />
    </span>
  );
  if (href) {
    return (
      <TransitionLink href={href} aria-label={label} title={label} aria-current={active ? "page" : undefined} className={SLOT_CLASS}>
        {pill}
      </TransitionLink>
    );
  }
  return (
    <button type="button" data-walkthrough={walkthrough} onClick={onClick} aria-label={label} title={label} aria-haspopup={expanded === undefined ? undefined : "dialog"} aria-expanded={expanded} className={SLOT_CLASS}>
      {pill}
    </button>
  );
}
