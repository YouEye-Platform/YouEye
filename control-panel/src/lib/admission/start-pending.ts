/**
 * The Control Panel's start-up admission pass, app by app (`reconcileInstalledAdmission`).
 *
 * At its first pass a Control Panel process sets every app's acknowledgement back to 0: each app answers "pending"
 * until this process has bound it again and the UI holds its policy (the projection acknowledges it). Apps are
 * bound one by one, so an app that fails or is busy stays pending alone while the others go through; it stays here
 * and the projection leaves it out until it is bound, by a later pass or by the operation that held it
 * (`bindInstalledAdmission` at the end of an update).
 *
 * This module has no dependencies so the projection can import it.
 */
interface StartAdmissionState {
  /** The acknowledgements were set back once in this process. */
  reset: boolean;
  /** Installed apps not bound since this process started. */
  pending: Set<string>;
  /** The failure last logged for each app (step and error), so each one is logged once. */
  reported: Map<string, string>;
  /** The last summary logged for a pass that left apps pending. */
  summary: string;
}

// Next may bundle this module more than once in a process; share one state.
const key = Symbol.for('youeye.admission-start');
const holder = globalThis as typeof globalThis & { [key]?: StartAdmissionState };

export function startAdmissionState(): StartAdmissionState {
  return holder[key] ??= { reset: false, pending: new Set(), reported: new Map(), summary: '' };
}

/** The app was installed when this process started and is not bound again yet: it stays pending. */
export function awaitsStartAdmission(appId: string): boolean {
  return startAdmissionState().pending.has(appId);
}

/** The app is bound in this process: the projection may acknowledge it. */
export function startAdmissionBound(appId: string): void {
  startAdmissionState().pending.delete(appId);
}
