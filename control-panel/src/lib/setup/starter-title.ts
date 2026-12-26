import type { Design } from '@youeye/branding';

/** The name the Control Panel stores before the owner chose one. */
const UNCHOSEN_SITE_NAME = 'YouEye';

/** Whether a site name was chosen earlier on this box. */
const nameChosen = (name?: string) => Boolean(name) && name !== UNCHOSEN_SITE_NAME;

/** Whether the title step opens on a new starter, so a suggested name is wanted. */
export function setupWantsStarter(input: Omit<SetupTitleInput, 'suggestedName'>): boolean {
  return !input.saved && !nameChosen(input.configName) && !input.starterApplied;
}

export interface SetupTitleInput {
  /** A design saved earlier on this box (a finished step, or one restored from a backup), when it parses. */
  saved: Design | null;
  /** The site name in the setup config. */
  configName?: string;
  /** Whether this page already opened on a starter (a retry must keep what the owner typed since). */
  starterApplied: boolean;
  /** The name made from the owner's last name (`household-name.ts`), when there is one. */
  suggestedName?: string | null;
}

/**
 * What setup's title step opens on: a design saved earlier, else a site name saved earlier, else (once per page) a new
 * random starter, under the name suggested from the owner's last name or, without one, a curated name. Returns only what
 * changes; nothing on a later check, so a name typed before a retry stays.
 */
export function setupStartingTitle(input: SetupTitleInput, starter: (name?: string) => Design): { design?: Design; siteName?: string } {
  if (input.saved) return { design: input.saved, siteName: input.saved.name };
  if (nameChosen(input.configName)) return { siteName: input.configName };
  if (input.starterApplied) return {};
  const design = starter(input.suggestedName || undefined);
  return { design, siteName: design.name };
}
