/**
 * An office app whose file Drive could not give for a while (Drive starts again with a System update, often together
 * with the app). An app that says it gave up is opened again once Drive answers; when that opened the file and the app
 * gives up another time, and for an app that never says whether it could open a file, the person gets a line with
 * "Open again". An app that still works is left alone: it holds what was typed.
 *
 * Drive answers this page some time before the office app can reach it: the app's doorway to Drive is set up after
 * Drive's start, in a System update up to a minute later. So an app that can't get the file yet, or isn't there itself
 * yet, is tried again for a few minutes. Kept free of React and the DOM for the specs.
 */
import { DriveError } from './api';

/** The line above the app: the file opens again by itself, Drive was away, or the app gave up on the file. */
export type OfficeNote = '' | 'waiting' | 'away' | 'gave_up';

export interface ReopenIO {
  /** Says that the file is still open; answers which run of Drive said so. */
  alive(): Promise<string>;
  /** The file in a fresh frame, under the same token: what a living app still holds is not lost. */
  frame(): void;
  /** The file under a new token. */
  fresh(): void;
  note(note: OfficeNote): void;
  later(run: () => void, ms: number): unknown;
  forget(timer: unknown): void;
}

/** How often Drive is asked while it doesn't answer. */
const ASK_MS = 2_000;
/** The pauses before the app is tried again when it could not open the file. */
const TRY_MS = [2_000, 4_000, 8_000, 15_000, 20_000, 30_000, 30_000, 30_000];
/** An app that says nothing for so long after it was opened again isn't there yet. */
const SILENT_MS = 15_000;
/** One that is there has so long to say whether it has the file, counted from the first thing it says. */
const OPENING_MS = 60_000;

export class Reopening {
  /** The app says whether it could open the file. */
  private tells = false;
  private loaded = false;
  private gaveUp = false;
  /** The file was opened again by itself, and that worked. */
  private used = false;
  private away = false;
  /** asking: Drive is asked; trying: the app was opened again and has not said yet that it has the file. */
  private state: 'open' | 'asking' | 'trying' = 'open';
  private tries = 0;
  /** The app that was opened again has said something. */
  private there = false;
  private over = false;
  /** Counts the questions to Drive: only the last one's answer opens the file again. */
  private asked = 0;
  /** The line the person sees. */
  private line: OfficeNote = '';
  private timer: unknown;

  constructor(private run: string, private readonly io: ReopenIO) {}

  /** The app said something, whatever it was. */
  heard() {
    if (this.state !== 'trying' || this.there) return;
    this.there = true;
    this.io.forget(this.timer);
    this.timer = this.io.later(() => this.tryLater(), OPENING_MS);
  }

  /** What the app said about the file (openwith.ts readOfficeMessage). */
  take(said: 'loaded' | 'gave_up') {
    this.tells = true;
    if (said === 'loaded') {
      this.loaded = true;
      this.gaveUp = false;
      if (this.state === 'open' && !this.line) return;
      // It has the file, whatever was about to happen here: another frame now would take what the person types.
      this.io.forget(this.timer);
      this.asked++;
      if (this.state !== 'open') this.used = true;
      this.state = 'open';
      this.say('');
    } else if (this.state === 'trying') this.tryLater();
    else if (this.state === 'open') {
      this.gaveUp = true;
      this.afterGivingUp();
    }
  }

  /** Drive answered that the file is open. */
  answered(run: string) {
    const other = !!run && !!this.run && run !== this.run;
    if (run) this.run = run;
    if (!other) return;
    if (!this.tells && this.state === 'open') this.say('away');
    this.wasAway();
  }

  /** Drive did not answer. */
  unanswered() { this.wasAway(); }

  /** Opens the file again when Drive answers. */
  openAgain() {
    if (this.state === 'asking' || this.over) return;
    this.io.forget(this.timer);
    this.tries = 0;
    this.say('');
    this.ask();
  }

  stop() {
    this.over = true;
    this.io.forget(this.timer);
  }

  private say(note: OfficeNote) {
    this.line = note;
    this.io.note(note);
  }

  private wasAway() {
    this.away = true;
    this.afterGivingUp();
  }

  private afterGivingUp() {
    // A file that never opened while Drive was there (a broken file) is for the app to explain.
    if (this.state !== 'open' || !this.gaveUp || (!this.loaded && !this.away)) return;
    this.gaveUp = false;
    if (this.used) this.say('gave_up');
    else this.openAgain();
  }

  private tryLater() {
    this.io.forget(this.timer);
    if (this.tries >= TRY_MS.length) {
      this.state = 'open';
      this.used = true;
      this.say('gave_up');
      return;
    }
    this.state = 'asking';
    this.say('waiting');
    this.timer = this.io.later(() => this.ask(), TRY_MS[this.tries++]);
  }

  private ask() {
    this.state = 'asking';
    const question = ++this.asked;
    this.io.alive().then(run => {
      if (this.over || question !== this.asked) return;
      this.answered(run);
      this.state = this.tells ? 'trying' : 'open';
      this.there = false;
      this.io.frame();
      if (this.tells) this.timer = this.io.later(() => this.tryLater(), SILENT_MS);
    }, err => {
      if (this.over || question !== this.asked) return;
      if (err instanceof DriveError && err.status === 404) { this.state = 'open'; this.io.fresh(); return; }
      this.unanswered();
      this.say('waiting');
      this.timer = this.io.later(() => this.ask(), ASK_MS);
    });
  }
}
