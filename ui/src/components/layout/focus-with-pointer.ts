/**
 * Focus a search field on open only with a mouse or trackpad: on a touch screen
 * focusing opens the keyboard over what the person came to see, and a field in
 * a preloaded frame must not take focus before anyone asked for it.
 */
export function focusWithPointer(el: HTMLInputElement | null) {
  if (!el || typeof window === "undefined") return;
  if (!window.matchMedia("(pointer: fine)").matches) return;
  if (document.visibilityState !== "visible" || !document.hasFocus()) return;
  el.focus({ preventScroll: true });
}
