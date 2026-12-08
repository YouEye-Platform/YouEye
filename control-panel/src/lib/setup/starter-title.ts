import type { Design } from '@youeye/branding';

/** The name the Control Panel stores before the owner chose one. */
const UNCHOSEN_SITE_NAME = 'YouEye';

export interface SetupTitleInput {
  /** A design saved earlier on this box (a finished step, or one restored from a backup), when it parses. */
  saved: Design | null;
  /** The site name in the setup config. */
  configName?: string;
  /** Whether this page already opened on a starter (a retry must keep what the owner typed since). */
  starterApplied: boolean;
}

/**
 * What setup's title step opens on: a design saved earlier, else a site name saved earlier, else (once per page) a new
 * random starter: a curated name with a look made for it. Returns only what changes; nothing on a later check, so a
 * name typed before a retry stays.
 */
export function setupStartingTitle(input: SetupTitleInput, starter: () => Design): { design?: Design; siteName?: string } {
  if (input.saved) return { design: input.saved, siteName: input.saved.name };
  if (input.configName && input.configName !== UNCHOSEN_SITE_NAME) return { siteName: input.configName };
  if (input.starterApplied) return {};
  const design = starter();
  return { design, siteName: design.name };
}
