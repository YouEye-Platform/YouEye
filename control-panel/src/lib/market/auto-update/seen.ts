/**
 * When the box first saw an app's update, and when that update is due for an automatic update.
 *
 * The update check records, per installed app, the version it offers (`candidateSeenVersion`), the `sequence` of the
 * market state in which the box first saw it (the market's commit time in seconds; for an app added by URL, which has
 * no market, the time of the check) and the box's own time of that check. They are kept while the same version stays
 * on offer, set again for a newer one, and cleared when nothing is offered (the app is up to date, its source can't
 * be used, or the market no longer lists it). An update is due the first night it is on offer: nothing here holds it
 * back (until 0.8 it waited a day after its market state). The record is kept for what reads it: when the box first
 * saw the version.
 */

export interface CandidateSeen {
  /** The version on offer when these were recorded. */
  candidateSeenVersion?: string | null;
  /** The market `sequence` (seconds) of the state in which the box first saw that version. */
  candidateSeenSequence?: number | null;
  /** The box's time (ISO) of the check that first saw it. */
  candidateSeenAt?: string | null;
}

const CLEARED: Required<CandidateSeen> = { candidateSeenVersion: null, candidateSeenSequence: null, candidateSeenAt: null };

/**
 * The seen fields after a check. `offered` is the version the check offers as an update (null when none); `sequence`
 * the market state's (absent for an app added by URL: the check's own time is used).
 */
export function candidateSeenAfterCheck(previous: CandidateSeen, offered: string | null, sequence: number | undefined, now: Date): Required<CandidateSeen> {
  if (!offered) return { ...CLEARED };
  if (previous.candidateSeenVersion === offered && Number.isFinite(previous.candidateSeenSequence) && previous.candidateSeenAt) {
    return {
      candidateSeenVersion: offered,
      candidateSeenSequence: previous.candidateSeenSequence!,
      candidateSeenAt: previous.candidateSeenAt,
    };
  }
  const seconds = Number.isInteger(sequence) && sequence! > 0 ? sequence! : Math.floor(now.getTime() / 1000);
  return { candidateSeenVersion: offered, candidateSeenSequence: seconds, candidateSeenAt: now.toISOString() };
}
