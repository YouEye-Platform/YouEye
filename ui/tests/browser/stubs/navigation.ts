// next/navigation for the browser fixtures: the page's own URL, and a router that navigates.
export function useSearchParams() { return new URLSearchParams(window.location.search); }
export function usePathname() { return window.location.pathname; }
export function useRouter() {
  return { push: (url: string) => { window.location.assign(url); }, replace: (url: string) => { window.location.replace(url); }, refresh() {}, back() { history.back(); }, prefetch() {} };
}
