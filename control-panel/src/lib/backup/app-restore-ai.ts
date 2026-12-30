/**
 * The AI of an app that is restored from its backup. Decided before the restore removes anything.
 *
 * Today's choices win over the backup's: whether AI is on, the model group, and whose connection it is. A restore never
 * turns AI on again that a person turned off. What the app was given besides chat (`aiModels`) comes from the backup with
 * its data. The way back after a failed restore puts back what the app had before it.
 *
 * - YouEye AI still has the backup's connection and key: it stays through the removal, and the app goes on with it.
 * - It is gone, revoked (the app was removed since) or has another key: the app comes back without AI and is connected
 *   again once it is installed (`connectRestoredManagedAI`). When that can't be done, the app stays with AI off and the
 *   restore says so.
 */
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { aiTurnedOff } from '@/lib/market/ai-switch';
import type { InstallMetadata } from '@/lib/market/types';
import { keptManagedAI, readRestoredManagedAI, restoredManagedAILives, type RestoredManagedAI } from '@/lib/market/restored-managed-ai';
import { PointerLifecycleError, readPointerManagedApp } from '@/lib/pointer/managed-apps';
import { parseCopyName, RESTORE_COPIES_ROOT } from './leftovers';

export interface AIChoice { on: boolean; ownerUserId: string; modelGroupId: string }

export interface RestoredAI {
  /** Connections the restore's removals leave alone (external ids). */
  keep: string[];
  /** The backup's connection, which the reinstall takes over. */
  restored?: RestoredManagedAI;
  /** Connect the app again after the reinstall, with this choice. */
  connect?: AIChoice;
  /** Connections nothing holds the key of once the app is connected again. */
  archive: string[];
  /** The app's AI as a person has it today, noted beside the copy the restore makes; null: it has none. */
  today: AIChoice | null;
}

type AIRecord = Pick<InstallMetadata, 'aiConnection' | 'enabled' | 'desiredState' | 'lifecycleOperation'>;

/** What the app's record says of its AI; null when it has none. */
export function aiChoiceOf(record: AIRecord | null | undefined): AIChoice | null {
  const connection = record?.aiConnection;
  return connection ? { on: !aiTurnedOff(record), ownerUserId: connection.ownerUserId, modelGroupId: connection.modelGroupId } : null;
}

export async function planRestoredAI(input: {
  appId: string;
  /** The backup's install record. */
  backup: AIRecord | null;
  current: InstallMetadata | null;
  /** `current` is what an earlier try of a restore left when it was cut. */
  unfinished?: boolean;
  /** What such a try noted before it removed the app (`readNotedAIChoice`). */
  noted?: AIChoice | null;
  /** The way back after a failed restore: the backup is the app as it was. */
  wayBack?: boolean;
}): Promise<RestoredAI> {
  const { appId, current, noted } = input;
  const saved = readRestoredManagedAI(appId, input.backup?.aiConnection);
  const today = input.wayBack ? null
    : noted && (input.unfinished || !current?.aiConnection) ? noted : aiChoiceOf(current);
  if (!saved) return { keep: [], archive: [], today };
  const then = aiChoiceOf({ ...input.backup, aiConnection: saved })!;
  const id = saved.externalInstallationId;
  const currentId = current?.aiConnection?.externalInstallationId ?? current?.aiConnectionPending?.externalInstallationId;
  let live: Awaited<ReturnType<typeof readPointerManagedApp>> | null;
  try {
    live = await readPointerManagedApp(id);
  } catch (error) {
    if (!(error instanceof PointerLifecycleError && error.code === 'installation_not_found')) {
      // The way back must bring the app back: its AI is tried once more after the reinstall.
      if (input.wayBack) {
        const keep = [...new Set([id, ...(currentId ? [currentId] : [])])];
        return { keep, connect: then, archive: keep, today };
      }
      throw new Error(`${appId} uses YouEye AI, which does not answer now. Restore it again once YouEye AI runs. The app was left as it was`,
        { cause: error });
    }
    live = null;
  }
  if (live && restoredManagedAILives(appId, saved, live)) {
    // An app that isn't installed: YouEye AI has its switch. One the backup has as off with a stop of an older YouEye
    // (the app's next start turned AI on) is no person's choice.
    const on = input.wayBack ? then.on : today ? today.on : live.state === 'active' || (saved.state === 'disabled' && then.on);
    return { keep: [id], restored: keptManagedAI(saved, live, on), archive: [], today };
  }
  return { keep: [], connect: today ?? then, archive: live && live.state !== 'archived' && currentId !== id ? [id] : [], today };
}

const NOTE = 'ai.json';

/** Beside the copy a restore makes of the app first: its AI choices (`null`: it has no AI), for a restore that is cut and repeated. */
export async function noteAIChoice(copy: string, today: AIChoice | null): Promise<void> {
  await writeFile(path.join(copy, NOTE), JSON.stringify(today), { mode: 0o600 });
}

/** What the newest copy a restore of the app made notes; null when it had no AI, or without a note. The notes go with the copies (leftovers.ts). */
export async function readNotedAIChoice(appId: string, root = RESTORE_COPIES_ROOT): Promise<AIChoice | null> {
  const newest = (await readdir(root).catch(() => [] as string[]))
    .map((name) => ({ name, copy: parseCopyName(name) })).filter(({ copy }) => copy?.appId === appId)
    .sort((a, b) => b.copy!.madeAt.localeCompare(a.copy!.madeAt))[0];
  if (!newest) return null;
  const note = await readFile(path.join(root, newest.name, NOTE), 'utf8').then((text) => JSON.parse(text) as Partial<AIChoice> | null).catch(() => null);
  return typeof note?.on === 'boolean' && typeof note.ownerUserId === 'string' && typeof note.modelGroupId === 'string'
    ? { on: note.on, ownerUserId: note.ownerUserId, modelGroupId: note.modelGroupId } : null;
}
