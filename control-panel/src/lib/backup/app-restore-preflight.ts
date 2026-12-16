/**
 * The refusals of an app restore that need nothing removed. They run before the restore touches the installed app
 * (its rollback point and its removal), so a restore they refuse leaves the app exactly as it was.
 */

import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import { CriticalIssueBlockedError, hasOpenCriticalIssue, INSTALL_GATE_IGNORED_ISSUES } from '@/lib/health/issues';
import { assertManagedAISelectable, preflightManifestStorage } from '@/lib/market/engine';
import { isManagedAIRefusal, ManagedAIRefusalError } from '@/lib/market/managed-ai-refusal';
import { assertYouEyeRequirement } from '@/lib/market/platform-env';
import type { AppManifest, InstallConfig } from '@/lib/market/types';

/**
 * The install's gate, asked before anything changes: an open critical Health issue of the box (a full system disk, a
 * degraded pool, a failing disk) or of this app refuses the reinstall, so it refuses the restore first. Checked after
 * the app was removed (as before), it ended a restore and its rollback with the app gone. The issues an install does
 * not wait for (`INSTALL_GATE_IGNORED_ISSUES`) do not refuse a restore either.
 */
export async function assertRestoreGate(appId: string | undefined, what = `Restore of ${appId}`): Promise<void> {
  const issue = await hasOpenCriticalIssue(appId, INSTALL_GATE_IGNORED_ISSUES);
  if (!issue) return;
  throw new CriticalIssueBlockedError(what, issue, `${what} refused, nothing was changed: ${issue.title} is open in `
    + 'Health. Fix it, or ignore it in Health, then restore again.');
}

/**
 * The same gate for a server restore, for each app it reinstalls (none for a core-only restore). The route says
 * "Restore refused, nothing on the server was changed: " before this message.
 */
export async function assertServerRestoreGate(appIds: string[]): Promise<void> {
  for (const appId of appIds) {
    const issue = await hasOpenCriticalIssue(appId, INSTALL_GATE_IGNORED_ISSUES);
    if (!issue) continue;
    throw new CriticalIssueBlockedError(`The server restore (${appId})`, issue, `${issue.title} is open in Health, and `
      + `this restore reinstalls ${appId}. Fix it, or ignore it in Health, then restore again.`);
  }
}

/**
 * The native (`lxd`) runtimes the archive carries, by container name, read from its Incus recovery document (the one
 * Spine imports later). Read only: a runtime is what the archive says it holds; Spine still checks the files.
 */
export async function archivedNativeRuntimes(stagingDir: string): Promise<Record<string, true>> {
  const documentPath = path.join(stagingDir, 'incus', 'recovery.json');
  if (!existsSync(documentPath)) return {};
  let document: unknown;
  try {
    document = JSON.parse(await readFile(documentPath, 'utf8'));
  } catch {
    throw new Error('Backup has an unreadable app runtime record (incus/recovery.json)');
  }
  const runtimes = document && typeof document === 'object' ? (document as { runtimes?: unknown }).runtimes : undefined;
  const found: Record<string, true> = {};
  for (const runtime of Array.isArray(runtimes) ? runtimes : []) {
    if (!runtime || typeof runtime !== 'object') continue;
    const { name, type, files } = runtime as { name?: unknown; type?: unknown; files?: unknown };
    if (type === 'lxd' && typeof name === 'string' && Array.isArray(files) && files.length === 1) found[name] = true;
  }
  return found;
}

/**
 * What the reinstall would refuse from the backup's manifest alone: a YouEye newer than this box's, a storage
 * declaration it cannot mount, and for an app with managed AI, a Pointer that does not answer or a model group that
 * is gone (Pointer down does not refuse the gate, since an install asks Pointer before it creates anything; a restore
 * must ask before it removes the app). (The native runtime check is `assertNativeRestorable`, with
 * `archivedNativeRuntimes`.)
 */
export async function assertManifestRestorable(manifest: AppManifest, aiSettings?: InstallConfig['aiSettings']): Promise<void> {
  await assertYouEyeRequirement(manifest);
  preflightManifestStorage(manifest);
  try {
    await assertManagedAISelectable(manifest, aiSettings);
  } catch (error) {
    // The install's words ask to pick another group or install with AI off; a restore can do neither.
    if (isManagedAIRefusal(error)) throw new ManagedAIRefusalError(error.code, 'restore');
    throw error;
  }
}
