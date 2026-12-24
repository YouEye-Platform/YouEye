/**
 * Which apps Settings → Apps lists under Updates. An app leaves the list of available updates the moment its new
 * version is recorded, before its update has ended (it still waits until the app answers), so an update that runs
 * keeps its row until it ends, and one that ended "still starting" keeps it so its message can be read.
 */
export interface UpdateRowFacts {
  updateAvailable?: boolean;
  /** Its update's operation is not finished (`operation.pending`). */
  pending?: boolean;
  /** What this page's own request last said of it. */
  status?: { status: string; stillStarting?: string };
  /** An update of the app runs in the queue, whoever asked for it. */
  running?: boolean;
}

const ENDED = ["idle", "completed", "failed"];

/** Something of the app's update is under way or just ended, whether or not a newer version is still to be had. */
function updateGoesOn(facts: UpdateRowFacts): boolean {
  return !!facts.running || (!!facts.status && !ENDED.includes(facts.status.status));
}

export function hasUpdateRow(facts: UpdateRowFacts): boolean {
  return !!facts.updateAvailable || !!facts.pending || updateGoesOn(facts) || !!facts.status?.stillStarting;
}

/** A row without a newer version to install has nothing to click once its update ended. */
export function hasUpdateButton(facts: UpdateRowFacts): boolean {
  return !!facts.updateAvailable || !!facts.pending || updateGoesOn(facts);
}
