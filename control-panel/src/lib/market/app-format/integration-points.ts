/**
 * The YouEye features an app can adopt: what a manifest says to use each, and the first YouEye that reads it. The
 * Market's tooling reads this list (`scripts/integration-points.ts` prints it as JSON) to tell which apps could adopt
 * a feature they do not use yet. Add an item when a plan adds a feature apps opt into; `since` follows the field's
 * FIELDS_SINCE row (since.ts) when it has one, else the first format.
 */
import { FIRST_FORMAT_VERSION } from './since';

export interface IntegrationPoint {
  /** Stable id (lower case, dashes). */
  id: string;
  /** What the feature gives the app's users, in a few words. */
  title: string;
  /**
   * What an app declares to use it: dotted manifest paths as in FIELDS_SINCE (`provides[].page`), or a value row
   * (`provides[].type=page`).
   */
  fields: string[];
  /** The first YouEye version that reads every field (X.Y.Z). */
  since: string;
}

export const INTEGRATION_POINTS: readonly IntegrationPoint[] = [
  { id: 'sso', title: 'Sign in with YouEye ID', fields: ['sso'], since: FIRST_FORMAT_VERSION },
  { id: 'smtp', title: "Send mail through the box's mail settings", fields: ['smtp'], since: FIRST_FORMAT_VERSION },
  { id: 'ai', title: "Use the box's AI providers", fields: ['ai'], since: FIRST_FORMAT_VERSION },
  { id: 'forward-auth', title: 'Behind the YouEye sign-in gate', fields: ['forward_auth'], since: FIRST_FORMAT_VERSION },
  {
    id: 'pages',
    title: "An app's page shown inside another app",
    fields: ['provides[].type=page', 'provides[].page', 'connects[].link'],
    since: '0.6.24',
  },
  {
    id: 'ai-models',
    title: 'Its AI models in YouEye AI, for everyone the app lets in',
    fields: ['provides[].type=ai-models'],
    since: '0.10.0',
  },
  {
    id: 'chosen-sign-in',
    title: 'The owner chooses its everyday sign-in at install, and changes it in Settings',
    fields: ['credentials[].id', 'credentials[].choose'],
    since: '0.11.0',
  },
  {
    // `provision: setup` with setup/api-user.yaml (YouEye makes each key), or `manual` with a hint (the person pastes it).
    id: 'app-keys',
    title: "Each person's own key for the app's API, made by YouEye or pasted, for other apps and AI agents",
    fields: ['api.auth[].provision', 'api.auth[].hint', 'api.auth[].check'],
    since: '0.11.0',
  },
];
