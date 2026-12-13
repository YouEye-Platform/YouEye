"use client";

/**
 * A link between the dashboard's own places (Home, Timeline) that cross-fades: the route change runs inside
 * `document.startViewTransition`, which waits until the new place is drawn (a second at most). The fade itself
 * is the root's view transition in globals.css (the feel's tab fade). Browsers without view transitions, and a
 * click meant for a new tab or window, go as a plain link.
 */

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, type ComponentProps, type MouseEvent } from "react";

/** A route change that hasn't drawn after this long ends the transition anyway (the browser's own limit is longer). */
const DRAWN_WITHIN_MS = 1000;

type ViewTransitionDocument = Document & { startViewTransition?: (update: () => Promise<void>) => unknown };

/** Whether a click on a link should be left to the browser (a new tab or window, a download, another button). */
export function plainClick(event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "defaultPrevented">): boolean {
  return event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
}

/** The route change in flight: where it left from, and how to tell its transition the new place is drawn. Module-wide,
 *  because each page draws its own bar (the link that started it may be gone once the new page shows). */
let pending: { from: string; drawn: () => void } | null = null;

export function TransitionLink({ href, onClick, ...props }: ComponentProps<typeof Link> & { href: string }) {
  const router = useRouter();
  const pathname = usePathname();
  // A place other than the one the change left from has rendered: let the transition take its picture.
  useEffect(() => {
    if (pending && pathname !== pending.from) pending.drawn();
  }, [pathname]);

  const go = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    const doc = document as ViewTransitionDocument;
    if (plainClick(event) || typeof doc.startViewTransition !== "function") return;
    const target = new URL(href, window.location.href);
    const from = window.location.pathname;
    if (target.origin !== window.location.origin || target.pathname === from) return;
    event.preventDefault();
    doc.startViewTransition(() => new Promise<void>((resolve) => {
      const drawn = () => {
        window.clearTimeout(timer);
        if (pending?.drawn === drawn) pending = null;
        resolve();
      };
      const timer = window.setTimeout(drawn, DRAWN_WITHIN_MS);
      pending?.drawn();
      pending = { from, drawn };
      router.push(href);
    }));
  };

  return <Link href={href} onClick={go} {...props} />;
}
