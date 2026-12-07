/**
 * What an app's status means to the person looking at the drawer or launcher.
 *
 * Only what the platform reports to the UI is shown: the Control Panel pushes
 * stopped, healthy or unhealthy after a stop, start or restart
 * (lib/apps/lifecycle.ts → lib/ui/app-status.ts), and healthy or unhealthy
 * whenever its health check sees a change (lib/market/health-checker.ts), so a
 * crash-looping app shows as not responding. An app reaches the drawer only
 * once it is installed. Anything else counts as ready, as the drawer
 * always did; never a made-up state.
 */
export type AppStateKind = "ready" | "stopped" | "notResponding";

export interface AppState {
  kind: AppStateKind;
  /** Open is offered: a stopped app has nothing to open; an unhealthy one may still answer. */
  openable: boolean;
}

export function appState(status: string | null | undefined): AppState {
  switch ((status ?? "").toLowerCase()) {
    case "stopped":
      return { kind: "stopped", openable: false };
    case "unhealthy":
      return { kind: "notResponding", openable: true };
    default:
      return { kind: "ready", openable: true };
  }
}
