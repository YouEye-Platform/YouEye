'use client';

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Lower than this (a phone on its side) the page scrolls as a whole. */
const LOWEST_WINDOW = 480;
/** The least room the scrolling area is worth: two cards. */
const LEAST_ROOM = 200;

/** Whether the bars around the scrolling area leave it enough of the window. */
export function windowFits(windowHeight: number, barsHeight: number): boolean {
  return windowHeight >= LOWEST_WINDOW && windowHeight - barsHeight >= LEAST_ROOM;
}

/** What the person is at in the list: the focused control if it is in view, or the topmost one that is. Null at the very start. */
function placeIn(area: HTMLElement): { element: Element; top: number } | null {
  if (area.scrollTop === 0 && window.scrollY === 0) return null;
  const room = area.getBoundingClientRect();
  const top = Math.max(0, room.top);
  const bottom = Math.min(document.documentElement.clientHeight, room.bottom);
  const inView = [...area.querySelectorAll('input')].filter((input) => {
    const box = input.getBoundingClientRect();
    return box.bottom > top && box.top < bottom;
  });
  const element = inView.find((input) => input === document.activeElement) ?? inView[0];
  return element ? { element, top: element.getBoundingClientRect().top } : null;
}

/**
 * Whether a step can be as high as the window with only `area` scrolling (globals.css, `.setup-screen`). Measured, not
 * guessed from the window's size: large text, a long message or an opened panel below the step make the bars higher.
 * What the bars take is the same in both layouts, so the answer never flips back and forth. When it does change (the
 * phone is turned, the bars grow), what the person was at stays where it was on the screen.
 */
export function useWindowFit(area: RefObject<HTMLElement | null>): boolean {
  const [fits, setFits] = useState(true);
  const shown = useRef(true);
  const place = useRef<{ element: Element; top: number } | null>(null);
  useEffect(() => {
    const element = area.current;
    const page = element?.closest('main');
    if (!element || !page || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const style = getComputedStyle(page);
      const parts = [...page.children].filter((part): part is HTMLElement => part instanceof HTMLElement && part.offsetHeight > 0);
      const around = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + (parseFloat(style.rowGap) || 0) * Math.max(0, parts.length - 1);
      const bars = around + parts.reduce((sum, part) => sum + part.offsetHeight, 0) - element.offsetHeight;
      const next = windowFits(document.documentElement.clientHeight, bars);
      if (next === shown.current) return;
      place.current = placeIn(element);
      shown.current = next;
      setFits(next);
    };
    const sizes = new ResizeObserver(measure);
    sizes.observe(element);
    sizes.observe(page);
    window.addEventListener('resize', measure);
    measure();
    return () => { sizes.disconnect(); window.removeEventListener('resize', measure); };
  }, [area]);
  useLayoutEffect(() => {
    const kept = place.current;
    place.current = null;
    if (!kept?.element.isConnected) return;
    const moved = kept.element.getBoundingClientRect().top - kept.top;
    if (fits) area.current?.scrollBy(0, moved); else window.scrollBy(0, moved);
    // The bars take their room again: a focused control is not left under one.
    if (kept.element === document.activeElement) kept.element.scrollIntoView({ block: 'nearest' });
  }, [area, fits]);
  return fits;
}
