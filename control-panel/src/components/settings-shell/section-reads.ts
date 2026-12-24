"use client";

/**
 * How the sections of an app's page read what they show. They stay mounted while another tab is open, so each is given
 * `again`: a number that changes when the app was started, stopped or restarted and when its tab is opened, and reads
 * again then. What is shown stays until a newer answer is there; a read that fails takes nothing away.
 */

import { useEffect, useRef, useState } from "react";

export interface Read {
  /** The answer is newer than what is shown: show it. */
  counts(): boolean;
  /** It failed, and nothing newer was asked for or changed: say so where nothing is shown. */
  failed(): boolean;
}

export interface Reads {
  begin(): Read;
  /** What is shown was just changed (a switch, a save): no read begun before it counts any more. */
  changed(): void;
}

/** Answers come back in any order: one asked for earlier never replaces a later one, or a change made since. */
export function createReads(): Reads {
  let asked = 0;
  let shown = 0;
  return {
    begin() {
      const mine = ++asked;
      return {
        counts() {
          if (mine <= shown) return false;
          shown = mine;
          return true;
        },
        failed: () => mine === asked,
      };
    },
    changed() {
      shown = ++asked;
    },
  };
}

export function useReads(): Reads {
  const [reads] = useState(createReads);
  return reads;
}

/** Nothing came, or an answer that is another one a little later. */
export function notYet(answer: { status: number } | null) {
  return !answer || answer.status >= 500 || answer.status === 409;
}

/** The answer to a change says nothing about the change: none came, or its end was lost on the way. */
export function answerLost(answer: { ok: boolean; status: number } | null) {
  return !answer || answer.ok || answer.status === 502 || answer.status === 504;
}

/** A change found made is looked at this many times more: the box takes one back whose restart fails. */
const FOUND_LOOKS = 12;

/** A change that failed. */
export interface FailedChange<T, E> {
  /** Which of the section's changes (a port, a row, a switch); one section can have several on their way. */
  key?: string;
  error: E;
  /** What came (null: nothing). */
  answer: { ok: boolean; status: number } | null;
  /** The box has what was asked for (undefined: this answer doesn't tell). Left out: it can't be seen in any. */
  made?: (now: T) => boolean | undefined;
  /** Whether there was anything to change is not known either: refused or not, the first answer that tells says it. */
  unread?: boolean;
  /** It was found made (true), or taken back after that (false). */
  turned?: (made: boolean) => void;
}

let askedFor = 0;

/** A change is asked for on an app's page, in any section or in its header. */
export function changeAskedFor() {
  askedFor += 1;
}

/**
 * The section's changes that failed, each with its error. A change whose answer was lost (the phone changed network, the
 * app that carries the connection restarted) may still be made: the section is `unsure` then and asks again
 * (`useWhileWaiting`, `UNREAD`) until the box has what was asked for, which takes the error away. A refusal keeps its
 * error until the next change, and one answer is enough to show what the box has; unless an earlier try of the same
 * change is still unknown (pressed again, "busy"). A change found made is looked at some times more. No longer so, it
 * was taken back by the box, and its error is said again; unless something else was asked for on the page since, which
 * may well have undone it: then the section only shows what the box has. One that can't be made any more (`tooLate`) is
 * no longer looked for.
 */
export function createLostAnswers<T, E = string>(show: (errors: Record<string, E>, unsure: boolean) => void) {
  type Entry = { error?: E; made?: (now: T) => boolean | undefined; turned?: (made: boolean) => void; sought: boolean; found: boolean; takenBack: boolean; looks: number; at: number; passing?: boolean; once?: boolean };
  const entries = new Map<string, Entry>();
  // Changes on their way whose earlier try is still unknown.
  const unknown = new Set<string>();
  // How many changes the page had asked for when each of these was.
  const begun = new Map<string, number>();
  const tell = () => show(
    Object.fromEntries([...entries].flatMap(([key, entry]) => entry.error !== undefined && !entry.found ? [[key, entry.error]] : [])),
    [...entries.values()].some((entry) => entry.looks > 0),
  );
  const dropRefusals = () => entries.forEach((entry, key) => { if (!entry.sought || entry.takenBack) entries.delete(key); });
  return {
    /** A change is asked for: what was refused before is said no more. */
    begin(key = "") {
      changeAskedFor();
      begun.set(key, askedFor);
      const before = entries.get(key);
      if (before?.sought && !before.once && !before.found && !before.takenBack) unknown.add(key);
      else unknown.delete(key);
      entries.delete(key);
      dropRefusals();
      tell();
    },
    failed({ key = "", error, answer, made, turned, unread }: FailedChange<T, E>) {
      const lost = answerLost(answer) || unknown.has(key);
      const sought = !!made && (lost || !!unread);
      entries.delete(key); // (the last one that failed is the last in line)
      entries.set(key, { error, made, turned, sought, found: false, takenBack: false, looks: sought ? Infinity : 1, at: begun.get(key) ?? askedFor, once: !lost });
      tell();
    },
    /** A later answer, just shown. */
    seen(now: T) {
      const turned: Array<() => void> = [];
      entries.forEach((entry, key) => {
        if (entry.looks <= 0) return;
        if (!entry.sought || !entry.made) {
          entry.looks -= 1;
          if (entry.passing) entries.delete(key);
          return;
        }
        const made = entry.made(now);
        if (made === undefined) return;
        if (entry.once) {
          if (made) entries.delete(key);
          else Object.assign(entry, { sought: false, looks: 0 });
          return;
        }
        if (made !== entry.found) {
          entry.found = made;
          entry.takenBack = !made;
          entry.looks = made ? FOUND_LOOKS : Infinity;
          turned.push(() => entry.turned?.(made));
          if (!made && entry.at !== askedFor) entries.delete(key);
        } else if (made) {
          entry.looks -= 1;
          if (entry.looks <= 0) entries.delete(key);
        }
      });
      tell();
      turned.forEach((call) => call());
    },
    /**
     * Not made, as the answer just shown says, and it can't be any more (somebody else's change came before it): as one
     * refused, looked at once more. `passing`: what is shown now is somebody else's, not what this person chose, so its
     * error goes with that look.
     */
    tooLate(key: string, passing: boolean) {
      const entry = entries.get(key);
      if (!entry?.sought || entry.found || entry.takenBack) return;
      Object.assign(entry, { sought: false, looks: 1, passing });
      tell();
    },
    /** What was refused is said no more (another change of the page was asked for). */
    dropRefusals() {
      dropRefusals();
      tell();
    },
    /** Given up, or something else is typed: nothing is said of it any more. */
    quiet() {
      dropRefusals();
      entries.forEach((entry) => { entry.error = undefined; });
      tell();
    },
  };
}

/** `[changes, { error (the last one), errors (by key), unsure }]` */
export function useLostAnswer<T, E = string>() {
  const [state, setState] = useState<{ errors: Record<string, E>; unsure: boolean }>({ errors: {}, unsure: false });
  const [changes] = useState(() => createLostAnswers<T, E>((errors, unsure) => setState((before) =>
    before.unsure === unsure && !Object.keys(before.errors).length && !Object.keys(errors).length ? before : { errors, unsure })));
  return [changes, { ...state, error: Object.values(state.errors).at(-1) }] as const;
}

/** What could not be read is asked for again as often as this (`useWhileWaiting`). */
export const UNREAD = { every: 5000, times: 12 };

/** How often a page still asks after its first, quicker tries. */
export const SLOW_MS = 30_000;

/**
 * While something is on its way that the box does by itself (an address, a connection's setup, an app that starts), asks
 * for it again every `every` ms, `times` times, then every half minute while the page is in view: what takes long still
 * ends. Anew at each change of `again`.
 */
export function useWhileWaiting(waiting: boolean, ask: () => void, { every, times, again = 0 }: { every: number; times: number; again?: number }) {
  const latest = useRef(ask);
  useEffect(() => { latest.current = ask; }, [ask]);
  useEffect(() => {
    if (!waiting) return;
    let asked = 0;
    let timer = setInterval(() => {
      asked += 1;
      if (asked >= times) {
        clearInterval(timer);
        timer = setInterval(() => { if (!document.hidden) latest.current(); }, SLOW_MS);
      }
      latest.current();
    }, every);
    return () => clearInterval(timer);
  }, [waiting, every, times, again]);
}
