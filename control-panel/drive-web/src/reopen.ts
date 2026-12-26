/**
 * An app that isn't there yet when a file is opened in it, and an office app whose file Drive could not give for a while.
 *
 * After a restart of the box Drive answers before the apps do. An app that says nothing and has not asked for the file
 * is told to the person as still starting, and tried again by itself (begin). One that asked for the file is there: it
 * is never given another frame, whatever it says.
 *
 * Drive itself starts again with a System update, often together with the app. An app that says it gave up is opened
 * again once Drive answers; when that opened the file and the app gives up another time, and for an app that never says
 * whether it could open a file, the person gets a line with "Open again". An app that still works is left alone: it
 * holds what was typed.
 *
 * Drive answers this page some time before the office app can reach it: the app's doorway to Drive is set up after
 * Drive's start, in a System update up to a minute later. So an app that can't get the file yet, or isn't there itself
 * yet, is tried again for a few minutes. Kept free of React and the DOM for the specs.
 */
import { DriveError } from './api';

/** The line above the app: it is still starting, the file opens again by itself, Drive was away, or the app gave up on
 * the file. */
export type OfficeNote = '' | 'starting' | 'waiting' | 'away' | 'gave_up';

export interface ReopenIO {
  /** Says that the file is still open; answers which run of Drive said so, and whether the app has asked for the file. */
  alive(): Promise<{ run: string; asked: boolean }>;
  /** The file in a fresh frame, under the same token: what a living app still holds is not lost. */
  frame(): void;
  /** The file under a new token. */
  fresh(): void;
  note(note: OfficeNote): void;
  /** Whether the person is in the app's frame. */
  inFrame?(): boolean;
  later(run: () => void, ms: number): unknown;
  forget(timer: unknown): void;
}

/** How often Drive is asked while it doesn't answer. */
const ASK_MS = 2_000;
/** The pauses before the app is tried again when it could not open the file. */
const TRY_MS = [2_000, 4_000, 8_000, 15_000, 20_000, 30_000, 30_000, 30_000];
/** An app that says nothing for so long after it was opened again isn't there yet. */
const SILENT_MS = 15_000;
/** The same for an app that speaks but never says whether it has the file: its first word may come only when its page has
 * loaded, which a slow device needs longer for. */
const SPEAKS_MS = 30_000;
/** One that is there has so long to say whether it has the file, counted from the first thing it says. */
const OPENING_MS = 60_000;

/** A file just opened: how long the app's page may take to come. */
const PAGE_MS = 60_000;
/** How often Drive is asked meanwhile whether the app has the file, so the line goes soon after. */
const LOOK_MS = 5_000;
/** The pause before each further try, after those of TRY_MS. */
const TRY_ON_MS = 30_000;
/** When an app that is no office app gets a fresh frame: a large web app loads slowly, and is not to start over often. */
const APP_FRAMES_MS = [60_000, 120_000, 240_000];
/** How long all that goes on before the person is asked. */
const BEGIN_FOR_MS = 10 * 60_000;
/** How often Drive is asked for a file it can't open yet: it does not know an office app's pages before the app has said
 * them (it asks the app every 15 seconds at most). */
const ASK_APP_MS = 3_000;

/** Opens a file, again and again while its app can't be reached: it is still starting. `starting` is told each time. */
export async function openOnceThere<T>(open: () => Promise<T>, io: { starting(): void; pause(ms: number): Promise<void>; now(): number }): Promise<T> {
  const since = io.now();
  for (;;) {
    try {
      return await open();
    } catch (err) {
      if (!(err instanceof DriveError && err.code === 'app_unreachable') || io.now() - since >= BEGIN_FOR_MS) throw err;
    }
    io.starting();
    await io.pause(ASK_APP_MS);
  }
}

export class Reopening {
  /** The app says whether it could open the file. */
  private tells = false;
  /** The app has said something at least once, so its silence means that it isn't there. */
  private speaks = false;
  private loaded = false;
  private gaveUp = false;
  /** The file was opened again by itself, and that worked. */
  private used = false;
  private away = false;
  /** beginning: the app has not asked for the file yet; asking: Drive is asked; trying: the app was opened again and has
   * not said yet that it has the file. */
  private state: 'beginning' | 'open' | 'asking' | 'trying' = 'open';
  private tries = 0;
  /** The app that was opened again has said something. */
  private there = false;
  /** An app that speaks was opened again, and has said nothing since. */
  private again = false;
  private over = false;
  /** Counts the questions to Drive: only the last one's answer opens the file again. */
  private asked = 0;
  /** The line the person sees. */
  private line: OfficeNote = '';
  private timer: unknown;
  /** While beginning: how the app gets the file, and what ends it. */
  private by: 'office' | 'link' | 'message' = 'office';
  private end: unknown;
  /** An office app's page is there. */
  private shown = false;
  /** How long an office app still has to ask for the file. */
  private left = 0;
  /** An office app gets a fresh frame after this pause. */
  private pausing = false;
  /** For the other apps: how long ago the file was opened. */
  private passed = 0;
  /** The app was never there. */
  private missed = false;
  /** What goes on once someone is signed in again. */
  private held: (() => void) | null = null;

  constructor(private run: string, private readonly io: ReopenIO) {}

  /** The file was opened just now, in a first frame. `by`: how the app gets it; `starting`: it couldn't be reached a
   * moment ago (openOnceThere), so the line stays until it has the file. */
  begin(by: 'office' | 'link' | 'message', starting = false) {
    this.by = by;
    if (starting) this.say('starting');
    this.state = 'beginning';
    this.end = this.io.later(() => {
      this.settle();
      this.missed = true;
      this.say('gave_up');
    }, BEGIN_FOR_MS);
    this.start();
  }

  /** The frame has a page (the app's, or the browser's that the app isn't there). */
  loadedPage() {
    if (this.state !== 'beginning' || this.by !== 'office' || this.pausing || this.shown) return;
    this.shown = true;
    this.give(SILENT_MS);
  }

  /** The app is there and takes the file. */
  has() {
    if (this.state === 'beginning') {
      this.settle();
      if (this.line) this.say('');
    } else if (this.missed) {
      this.missed = false;
      this.say('');
    }
  }

  /** The app said something, whatever it was. */
  heard() {
    this.speaks = true;
    if (this.state === 'beginning' && this.by === 'office' && !this.there) {
      this.pausing = false;
      this.there = this.shown = true;
      this.give(OPENING_MS);
    }
    if (this.again && !this.tells) {
      // It will not say more about the file: it is there, and another frame would take what the person types. Also when
      // its first word comes late, while the next try is waited for or after the last one.
      this.again = false;
      this.io.forget(this.timer);
      this.asked++;
      this.state = 'open';
      this.say('');
      return;
    }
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
      this.has();
      if (this.state === 'open' && !this.line) return;
      // It has the file, whatever was about to happen here: another frame now would take what the person types.
      this.io.forget(this.timer);
      this.asked++;
      if (this.state !== 'open') this.used = true;
      this.state = 'open';
      this.say('');
    } else if (this.state === 'beginning') {
      // It could not even ask (its doorway to Drive isn't there yet), or it did and explains itself what is wrong.
      if (this.pausing) return;
      this.left = 0;
      this.look(() => {
        this.gaveUp = true;
        this.afterGivingUp();
      });
    } else if (this.state === 'trying') this.tryLater();
    else if (this.state === 'open') {
      this.gaveUp = true;
      this.afterGivingUp();
    }
  }

  /** Drive answered that the file is open, and whether the app has asked for it. */
  answered(run: string, asked = false) {
    const other = !!run && !!this.run && run !== this.run;
    if (run) this.run = run;
    const beginning = this.state === 'beginning';
    if (asked) this.has();
    const held = this.held;
    this.held = null;
    if (held && this.state !== 'open') held();
    if (!other) return;
    if (beginning) { this.away = true; return; }
    if (this.by !== 'office') return;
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
    this.again = false;
    this.say('');
    if (!this.missed) { this.ask(); return; }
    this.missed = false;
    this.begin(this.by);
    this.next();
  }

  stop() {
    this.over = true;
    this.settle();
  }

  /** Nothing goes on by itself any more. */
  private settle() {
    this.io.forget(this.timer);
    this.io.forget(this.end);
    this.held = null;
    this.asked++;
    this.state = 'open';
  }

  /** The app has a frame that begins now. */
  private start() {
    if (this.by !== 'office') {
      this.passed = 0;
      this.turn();
      return;
    }
    this.pausing = this.shown = this.there = false;
    this.give(PAGE_MS);
  }

  private give(ms: number) {
    this.left = ms;
    this.asked++;
    this.io.forget(this.timer);
    this.wait();
  }

  private wait() {
    const ms = this.shown ? Math.min(LOOK_MS, this.left) : this.left;
    this.left -= ms;
    this.timer = this.io.later(() => this.look(), ms);
  }

  /** Whether an office app has asked for the file. `asked` runs when it has. */
  private look(asked?: () => void) {
    this.question(() => {
      if (this.left > 0) { this.wait(); return; }
      if (!this.line) this.say('starting');
      this.pausing = true;
      this.timer = this.io.later(() => this.next(), TRY_MS[this.tries++] ?? TRY_ON_MS);
    }, asked);
  }

  /** A fresh frame, unless the app has asked for the file. */
  private next() {
    this.pausing = true;
    this.question(() => {
      this.start();
      this.io.frame();
    });
  }

  /** Another app's time goes on. */
  private turn() {
    this.timer = this.io.later(() => {
      this.passed += LOOK_MS;
      // (A person who is in its page may be signing in to it.)
      const fresh = APP_FRAMES_MS.includes(this.passed) && !this.io.inFrame?.();
      const go = () => {
        if (this.late() && !this.line) this.say('starting');
        if (fresh) this.io.frame();
        this.turn();
      };
      if (fresh || this.by === 'link') this.question(go);
      else go();
    }, LOOK_MS);
  }

  /** Whether the app has had its time. */
  private late(): boolean {
    return this.by === 'office' ? this.left <= 0 : this.passed >= SILENT_MS;
  }

  /** Asks Drive whether the app has asked for the file, until it answers. */
  private question(not: () => void, asked?: () => void) {
    this.io.forget(this.timer);
    const question = ++this.asked;
    this.io.alive().then(answer => {
      if (this.over || question !== this.asked) return;
      this.answered(answer.run, answer.asked);
      if (answer.asked) asked?.();
      else not();
    }, err => {
      if (this.over || question !== this.asked) return;
      if (err instanceof DriveError && err.status === 404) { this.settle(); this.io.fresh(); return; }
      this.away = true;
      if (this.late() && !this.line) this.say('starting');
      this.askLater(err, () => this.question(not, asked));
    });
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
    if (this.state !== 'open' || this.missed || !this.gaveUp || (!this.loaded && !this.away)) return;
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
    this.io.alive().then(answer => {
      if (this.over || question !== this.asked) return;
      this.answered(answer.run, answer.asked);
      const known = this.tells || this.speaks;
      this.state = known ? 'trying' : 'open';
      this.again = known;
      this.there = false;
      this.io.frame();
      if (known) this.timer = this.io.later(() => this.tryLater(), this.tells ? SILENT_MS : SPEAKS_MS);
    }, err => {
      if (this.over || question !== this.asked) return;
      if (err instanceof DriveError && err.status === 404) { this.state = 'open'; this.io.fresh(); return; }
      this.unanswered();
      this.say('waiting');
      this.askLater(err, () => this.ask());
    });
  }

  /** Drive didn't answer the question: again soon, or, with nobody signed in, once the page says that someone is
   * (answered). */
  private askLater(err: unknown, again: () => void) {
    if (err instanceof DriveError && err.status === 401) this.held = again;
    else this.timer = this.io.later(again, ASK_MS);
  }
}
