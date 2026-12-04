/**
 * Asks for the unused app image pruning (image-prune.ts) after an operation that may have left an image without a
 * user: an app update's cleanup and an app removal. It imports nothing, so the update journal and the uninstaller
 * can call it without loading Incus code; the Control Panel's startup registers the runner. Without a runner (specs,
 * scripts) a request does nothing. It never throws.
 */

const runnerKey = Symbol.for('youeye.image-prune-runner');
const runnerGlobal = globalThis as typeof globalThis & { [runnerKey]?: (reason: string) => void };

export function setImagePruneRunner(runner: ((reason: string) => void) | undefined): void {
  runnerGlobal[runnerKey] = runner;
}

export function requestImagePrune(reason: string): void {
  try { runnerGlobal[runnerKey]?.(reason); } catch (error) {
    console.warn(`[image-prune] could not be asked for after ${reason}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
