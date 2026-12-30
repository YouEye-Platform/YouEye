/**
 * Why an install with AI Settings on cannot use YouEye AI now, in the owner's words. The install route asks before it
 * queues the job (`prepareInstall`), the job asks again at its turn, and the engine once more before it creates
 * anything (`preflightManagedAISelection`); each answers with these words and code, never a generic failure.
 */
export const MANAGED_AI_REFUSALS = {
  /** No provider yet, or none of the group's chat models is turned on: every app needs one, whatever else it uses. */
  'ai-no-model': 'YouEye AI has no chat model yet: add a provider in Settings → AI, or install with AI off',
  /** The model group picked in the install dialog is gone. */
  'ai-group-unavailable': 'The AI model group picked for this app is gone: pick another, or install with AI off',
} as const;

export type ManagedAIRefusalCode = keyof typeof MANAGED_AI_REFUSALS;

/** The same for an installed app whose AI is turned on, or which is given another group (its AI settings). */
export const MANAGED_AI_CONNECT_REFUSALS: Record<ManagedAIRefusalCode, string> = {
  'ai-no-model': 'This model group has no chat model yet: add one in Settings → AI, or pick another group',
  'ai-group-unavailable': 'This model group is gone: pick another',
};

export class ManagedAIRefusalError extends Error {
  constructor(readonly code: ManagedAIRefusalCode, during: 'install' | 'connect' = 'install') {
    super({ install: MANAGED_AI_REFUSALS, connect: MANAGED_AI_CONNECT_REFUSALS }[during][code]);
    this.name = 'ManagedAIRefusalError';
  }
}

export function isManagedAIRefusal(error: unknown): error is ManagedAIRefusalError {
  return error instanceof ManagedAIRefusalError
    || (error instanceof Error && error.name === 'ManagedAIRefusalError'
      && typeof (error as { code?: unknown }).code === 'string'
      && Object.prototype.hasOwnProperty.call(MANAGED_AI_REFUSALS, (error as unknown as { code: string }).code));
}
