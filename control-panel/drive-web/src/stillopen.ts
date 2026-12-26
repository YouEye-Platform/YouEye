/**
 * A file open in this page: Drive hears each minute, and when the page is looked at again, that it is still open; its
 * token ends without that. The sign-in may end meanwhile. While leaving would lose something, the page then stays
 * (stayWhen) and says so, and goes on under the new sign-in once there is one. Kept free of React and the DOM for the
 * specs.
 */
import { api, DriveError, signedOut, stayWhen } from './api';

const ALIVE_MS = 60_000;
/** How often the page asks for Drive while it doesn't answer. */
const AWAY_MS = 5_000;

export interface StillOpenIO {
  /** Whether something here would be lost if the page left for the sign-in. */
  keeps(): boolean;
  /** The page stayed though nobody is signed in, or the person is back. */
  signedOut(out: boolean): void;
  /** Drive said that the file is open: which run of it, and whether the app has asked for the file. */
  open?(run: string, asked: boolean): void;
  /** Drive did not answer. */
  away?(): void;
  /** The file is no longer open here, or not to the person who is signed in now. */
  ended(): void;
  later(run: () => void, ms: number): unknown;
  forget(timer: unknown): void;
}

export class StillOpen {
  private timer: unknown;
  private over = false;
  private readonly letGo: () => void;

  constructor(private readonly id: string, private readonly io: StillOpenIO) {
    this.letGo = stayWhen(() => {
      if (!io.keeps()) return false;
      io.signedOut(true);
      return true;
    });
    this.wait(ALIVE_MS);
  }

  /** Says now that the file is open. Resolves to whether something may be written: not when the file is no longer open
   * here. (Without a sign-in it may: the file's own token works for a few minutes more.) */
  async say(): Promise<boolean> {
    this.wait(ALIVE_MS);
    try {
      const { run, asked } = await api.openAlive(this.id);
      if (this.over) return true;
      this.io.signedOut(false);
      this.io.open?.(run, asked);
      return true;
    } catch (err) {
      if (this.over) return true;
      const status = err instanceof DriveError ? err.status : 0;
      if (status === 404) {
        this.io.signedOut(false);
        this.io.ended();
        return false;
      }
      if (status === 401 || !this.io.away) return true;
      this.io.away();
      this.wait(AWAY_MS);
      return true;
    }
  }

  /** The person is back at the page. `looked`: it was not to be seen before. */
  back(looked: boolean) {
    if (looked || signedOut()) void this.say();
  }

  /** Before the person's own save: whoever is signed in now may be someone else. */
  async mayWrite(): Promise<boolean> {
    return signedOut() ? this.say() : true;
  }

  stop() {
    this.over = true;
    this.io.forget(this.timer);
    this.letGo();
  }

  private wait(ms: number) {
    this.io.forget(this.timer);
    if (!this.over) this.timer = this.io.later(() => { void this.say(); }, ms);
  }
}
