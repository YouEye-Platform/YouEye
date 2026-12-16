/**
 * Why an install with AI Settings on cannot use YouEye AI now, in the owner's words. The install route asks before it
 * queues the job (`prepareInstall`), the job asks again at its turn, and the engine once more before it creates
 * anything (`preflightManagedAISelection`); each answers with these words and code, never a generic failure.
 */
export const MANAGED_AI_REFUSALS = {
  /** No provider yet, or none of the group's models is turned on. */
  'ai-no-model': 'YouEye AI has no model yet: add a provider in Settings → AI, or install with AI off',
  /** The model group picked in the install dialog is gone. */
  'ai-group-unavailable': 'The AI model group picked for this app is gone: pick another, or install with AI off',
} as const;

export type ManagedAIRefusalCode = keyof typeof MANAGED_AI_REFUSALS;

/**
 * The same refusals when an app backup is restored (`assertManifestRestorable`): the reinstall keeps the backup's
 * model group, so there is nothing to pick or to install with AI off; the restore stops before it changes anything.
 */
export const MANAGED_AI_RESTORE_REFUSALS: Record<ManagedAIRefusalCode, string> = {
  'ai-no-model': 'The YouEye AI model group this backup uses has no model turned on: turn one on in Settings → AI, then restore again. The app was left as it was',
  'ai-group-unavailable': 'The YouEye AI model group this backup uses is gone, so the app cannot be restored with it. The app was left as it was',
};

export class ManagedAIRefusalError extends Error {
  constructor(readonly code: ManagedAIRefusalCode, during: 'install' | 'restore' = 'install') {
    super(during === 'restore' ? MANAGED_AI_RESTORE_REFUSALS[code] : MANAGED_AI_REFUSALS[code]);
    this.name = 'ManagedAIRefusalError';
  }
}

export function isManagedAIRefusal(error: unknown): error is ManagedAIRefusalError {
  return error instanceof ManagedAIRefusalError
    || (error instanceof Error && error.name === 'ManagedAIRefusalError'
      && typeof (error as { code?: unknown }).code === 'string'
      && Object.prototype.hasOwnProperty.call(MANAGED_AI_REFUSALS, (error as unknown as { code: string }).code));
}
