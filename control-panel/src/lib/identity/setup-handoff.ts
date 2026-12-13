/**
 * The "Go to <name>" button on /setup-complete (POST /api/appliance/handoff). With the setup session that finished
 * onboarding (and its CSRF token) it answers a one-time code the page posts to YouEye ID's /identity/handoff, which
 * signs the owner straight in. Without one (another browser, an expired session, the setup address opened again
 * later) there is nothing to hand over: it answers the dashboard address, where YouEye ID's sign-in page asks as usual.
 */

export type SetupHandoffAnswer =
  | { status: 200; body: { action: string; code: string } }
  | { status: 200; body: { url: string } }
  | { status: 409 | 503; body: { error: string } };

export interface SetupHandoffDeps {
  /** The appliance owner's id when the request carries a setup session, else null. */
  setupOwnerId(): Promise<string | null>;
  /** Whether the request's CSRF token belongs to its session. Asked only with a setup session. */
  csrfValid(): Promise<boolean>;
  setupCompleted(): Promise<boolean>;
  identityConfig(): Promise<{ externalUrl: string; dashboardUrl: string }>;
  /** Marks setup complete in YouEye ID's claim and creates a code for the owner, valid on `externalUrl`. */
  createCode(ownerId: string, externalUrl: string): Promise<string>;
}

export const SETUP_NOT_FINISHED = 'Server setup has not finished yet.';
export const ADDRESS_NOT_READY = 'The server address is not ready yet. Check DNS and try again.';

/** Any failure (settings, the address, the code's database) answers 503 and is passed to `onError`. */
export async function answerSetupHandoff(deps: SetupHandoffDeps,
  onError: (error: unknown) => void = () => {}): Promise<SetupHandoffAnswer> {
  try {
    if (!(await deps.setupCompleted())) return { status: 409, body: { error: SETUP_NOT_FINISHED } };
    const ownerId = await deps.setupOwnerId();
    const signInAs = ownerId !== null && await deps.csrfValid() ? ownerId : null;
    const config = await deps.identityConfig();
    if (signInAs === null) return { status: 200, body: { url: config.dashboardUrl } };
    const code = await deps.createCode(signInAs, config.externalUrl);
    return { status: 200, body: { action: `${config.externalUrl}/identity/handoff`, code } };
  } catch (error) {
    onError(error);
    return { status: 503, body: { error: ADDRESS_NOT_READY } };
  }
}
