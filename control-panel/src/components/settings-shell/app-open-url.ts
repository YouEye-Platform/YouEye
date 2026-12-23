interface AppLink {
  url?: string | null;
  connect?: { noWebPage: boolean } | null;
}

/** The drawer points apps without a web page to its connection instructions. Settings offers Open for web apps. */
export function appOpenUrl(app?: AppLink, off = false, noWebAddress = false): string | null {
  return off || noWebAddress || app?.connect?.noWebPage ? null : app?.url || null;
}
