/**
 * Where the Names steps in the browser get their CSRF token. In setup the Control Panel answers `/api/auth/csrf`
 * itself; in Settings (the main address, where the dashboard answers `/api/auth/*`) the Control Panel's own is
 * `/settings/api/auth/csrf`, as for every other Settings screen.
 */
export function namesCsrfPath(pathname: string = typeof window === 'undefined' ? '' : window.location.pathname): string {
  return /^\/settings(?:\/|$)/.test(pathname) ? '/settings/api/auth/csrf' : '/api/auth/csrf';
}
