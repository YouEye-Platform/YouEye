import { groupHasChatModel, type AIJob } from '../pointer/model-jobs';
import type { InstallConfig } from './types';

/** The YouEye ID account behind an install request, if it has one. */
export interface InstallAIUser {
  id: string;
  username: string;
  name?: string | null;
}

/**
 * Decide AI Settings for an AI-capable install. Only `enabled` and
 * `modelGroupId` come from the caller; the owner is always the signed-in
 * YouEye ID user.
 *
 * AI Settings use the installing person's own Pointer model groups, so they
 * need a YouEye ID user. A request with no user (the `youeye app install` CLI)
 * that does not ask for AI Settings installs with them off, exactly like the
 * Install screen's "Use AI Settings" switch turned off: `${ai.*}` stay empty
 * and providers are configured inside the app. AI Settings can be turned on
 * later in Settings → Apps. Explicitly asking for them without a user is
 * still refused.
 */
export function resolveInstallAISettings(
  requested: InstallConfig['aiSettings'] | undefined,
  user: InstallAIUser | null,
): { aiSettings: NonNullable<InstallConfig['aiSettings']> } | { error: string } {
  const enabled = requested?.enabled ?? user !== null;
  if (!enabled) return { aiSettings: { enabled: false } };
  if (!user) {
    return { error: 'Using AI Settings requires a YouEye user account; turn it off to configure providers inside the app' };
  }
  return {
    aiSettings: {
      enabled: true,
      modelGroupId: requested?.modelGroupId,
      ownerUserId: user.id,
      ownerDisplayName: user.name || user.username,
    },
  };
}

/** A YouEye AI model group as the install dialog lists it (`GET /api/market/ai/groups`). */
export interface InstallAIGroup {
  id: string;
  isDefault: boolean;
  enabledModelCount: number;
  /** Models of it that can't answer now, because their provider is stopped, say. */
  unavailableRouteCount?: number;
  status: 'empty' | 'degraded' | 'available';
  /** Its models by job; null from an older YouEye AI, which does not say. */
  jobs?: AIJob[] | null;
}

/** Whether a group can serve an app, so has a chat model: the check the install makes (`preflightManagedAISelection`). */
export function installAIGroupUsable(group: InstallAIGroup | undefined): boolean {
  return groupHasChatModel(group);
}

/**
 * The install dialog's AI choice: the group it starts on (the default one when it has a model, else the first that
 * has one, else the default) and whether YouEye AI has no model yet, so the dialog says so before Install and offers
 * "Install with AI off" or Settings → AI instead of an install that would be refused.
 */
export function installAIChoice(groups: InstallAIGroup[], defaultGroupId: string | null):
  { groupId: string; noModel: boolean } {
  const usable = groups.filter(installAIGroupUsable);
  const preferred = groups.find((group) => group.id === defaultGroupId);
  const groupId = installAIGroupUsable(preferred) ? preferred!.id : usable[0]?.id ?? defaultGroupId ?? groups[0]?.id ?? '';
  return { groupId, noModel: usable.length === 0 };
}
