/**
 * The message exchange with an app that takes its file by messages (`by: message` in its manifest's `opens:`): the app
 * says it is ready, Drive sends the file, the app sends what it saved, Drive writes it. The manifest says what each
 * message looks like; nothing here knows an app. The editor view gives it the messages of the app's own frame and
 * origin only, and the way to read, write and answer. Kept free of React and the DOM for the specs.
 */
import { DriveError } from './api';

type Pattern = Record<string, unknown>;

export interface MessageContract {
  /** The app's message that it can take the file. */
  ready: Pattern;
  /** What Drive sends then: strings that are exactly ${open.text}, ${open.dataurl}, ${open.name}, ${open.type} or
   * ${open.readonly} become the file's. */
  load: unknown;
  /** The app's messages that carry the file, and the key it is in: its text, or a data: address. */
  save?: Array<{ match: Pattern; field: string }>;
  /** What Drive answers when the file is written. */
  saved?: unknown;
  /** The app's message that it has changes it has not handed over yet, and the one that it has none any more. */
  changed?: Pattern;
  clean?: Pattern;
  /** The app's message that the person closed it. */
  close?: Pattern;
  /** Messages are JSON text (the usual), or plain objects. */
  encoding?: 'json-text' | 'object';
}

export type SaveState = 'clean' | 'saving' | 'saved' | 'retrying' | 'changed' | 'failed';

export interface ExchangeIO {
  post(message: unknown): void;
  read(): Promise<{ content: Uint8Array<ArrayBuffer>; version: string }>;
  /** Writes the file if it still has this version ('': whatever it has now); answers the version it has then. `last`:
   * the page is going, and nobody hears the answer. */
  write(content: Uint8Array<ArrayBuffer>, version: string, last?: boolean): Promise<string>;
  /** Says that the file is still open here (after a sleep Drive may have closed it); false: it can't be any more. */
  revive(): Promise<boolean>;
  close(): void;
  /** The app is there. */
  ready?(): void;
  /** How saving stands, and why it failed. */
  state(state: SaveState, error?: unknown): void;
  /** The file could not be read. */
  failed(error: unknown): void;
  later(run: () => void, ms: number): unknown;
  forget(timer: unknown): void;
  now(): number;
}

/** At most one write in this time; the newest one is what is written. */
export const WRITE_EVERY_MS = 5000;

const same = (a: unknown, b: unknown) => a === b || (typeof a === 'object' && a !== null && JSON.stringify(a) === JSON.stringify(b));

function matches(message: Record<string, unknown>, pattern: Pattern | undefined): boolean {
  const keys = Object.keys(pattern ?? {});
  return keys.length > 0 && keys.every(key => Object.hasOwn(message, key) && same(message[key], pattern![key]));
}

/** A message's JSON with the file's values in it. */
export function fillMessage(value: unknown, values: Record<string, () => string | boolean>): unknown {
  if (typeof value === 'string') return Object.hasOwn(values, value) ? values[value]() : value;
  if (Array.isArray(value)) return value.map(entry => fillMessage(entry, values));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fillMessage(entry, values)]));
  }
  return value;
}

function base64(content: Uint8Array): string {
  let text = '';
  for (let at = 0; at < content.length; at += 0x8000) text += String.fromCharCode(...content.subarray(at, at + 0x8000));
  return btoa(text);
}

/** The file in a saved value: a data: address is decoded, anything else is the file's text. Null: neither. */
export function savedContent(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof value !== 'string') return null;
  const data = /^data:[\w.+-]+\/[\w.+-]+(?:;[\w-]+=[^;,]*)*(;base64)?,/.exec(value);
  if (!data) return new TextEncoder().encode(value);
  const body = value.slice(data[0].length);
  try {
    if (!data[1]) return new TextEncoder().encode(decodeURIComponent(body));
    return Uint8Array.from(atob(body.replace(/\s+/g, '')), char => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** A file whose bytes are not text: an app that takes it as text would save something else. */
export class NotTextError extends DriveError {
  constructor() { super('not_text', 0); }
}

/** Whether a message's JSON holds this value somewhere. */
function holds(value: unknown, wanted: string): boolean {
  if (value && typeof value === 'object') return Object.values(value).some(entry => holds(entry, wanted));
  return value === wanted;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

export class Exchange {
  private file: Promise<void> | null = null;
  /** The file as the app has it. */
  private content: Uint8Array<ArrayBuffer> = new Uint8Array();
  /** The file as it is written, and its version. */
  private written: Uint8Array<ArrayBuffer> = new Uint8Array();
  private version = '';
  private waiting: Uint8Array<ArrayBuffer> | null = null;
  /** The app said that it has changes, and has not handed them over since. */
  private withApp = false;
  private handed: Array<() => void> = [];
  private writing: Promise<void> | null = null;
  private wroteAt = -Infinity;
  /** Writes without an answer: one of them may have landed. */
  private unanswered: Uint8Array<ArrayBuffer>[] = [];
  /** Drive had closed the file and opened it again for the write under way. */
  private revived = false;
  private timer: unknown = null;
  private stopped = false;
  /** Why nothing is written any more, when the page said so (halt). */
  private halted: unknown = null;
  private flushing = false;
  private over = false;

  constructor(private contract: MessageContract, private open: { name: string; type: string; write: boolean; mime: string }, private io: ExchangeIO) {}

  /** Whether something is not written yet: what the app saved, or changes it says it still has. */
  get unsaved(): boolean {
    return this.withApp || this.unwritten;
  }

  /** Whether something the app saved is not written yet. */
  get unwritten(): boolean {
    return this.waiting !== null || this.writing !== null;
  }

  /** The newest content the app saved, for a person whose changes can't be written. */
  get latest(): Uint8Array<ArrayBuffer> {
    return this.content;
  }

  /** Reads the file (once), so it is there when the app is ready. */
  start(): Promise<void> {
    this.file ??= this.io.read().then(({ content, version }) => {
      if (holds(this.contract.load, '${open.text}')) {
        try { new TextDecoder('utf-8', { fatal: true }).decode(content); } catch { throw new NotTextError(); }
      }
      this.content = this.written = content;
      this.version = version;
    });
    return this.file;
  }

  /** A message of the app's. */
  async take(data: unknown): Promise<void> {
    if (this.over) return;
    let message = data;
    if (this.contract.encoding !== 'object') {
      if (typeof data !== 'string') return;
      try { message = JSON.parse(data); } catch { return; }
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    const said = message as Record<string, unknown>;
    if (matches(said, this.contract.ready)) {
      this.io.ready?.();
      try {
        await this.start();
      } catch (error) {
        if (!this.over) this.io.failed(error);
        return;
      }
      if (this.over) return;
      // (What it had and did not hand over is gone from it now.)
      this.inHand();
      this.send(this.filled());
      return;
    }
    if (this.open.write && this.version) {
      if (matches(said, this.contract.changed)) {
        this.withApp = true;
        if (!this.unwritten) this.io.state('clean'); // ("Saved" is no longer so)
      }
      if (matches(said, this.contract.clean)) this.inHand();
      const save = this.contract.save?.find(entry => matches(said, entry.match));
      const content = save && Object.hasOwn(said, save.field) ? savedContent(said[save.field]) : null;
      if (content) {
        this.save(content);
        this.inHand();
      }
    }
    // (One message may save and close.)
    if (matches(said, this.contract.close)) this.io.close();
  }

  /** The app has nothing any more that it did not hand over. */
  private inHand() {
    this.withApp = false;
    for (const done of this.handed.splice(0)) done();
  }

  private filled(): unknown {
    return fillMessage(this.contract.load, {
      '${open.text}': () => new TextDecoder().decode(this.content),
      '${open.dataurl}': () => `data:${this.open.mime};base64,${base64(this.content)}`,
      '${open.name}': () => this.open.name,
      '${open.type}': () => this.open.type,
      '${open.readonly}': () => !this.open.write,
    });
  }

  private send(message: unknown) {
    this.io.post(this.contract.encoding === 'object' ? message : JSON.stringify(message));
  }

  private save(content: Uint8Array<ArrayBuffer>) {
    this.content = content;
    this.waiting = content;
    // (Stopped: kept for the person's own copy.)
    if (this.halted) this.io.state('failed', this.halted);
    if (this.stopped || this.flushing || this.writing || this.timer !== null) return;
    const wait = this.wroteAt + WRITE_EVERY_MS - this.io.now();
    if (wait <= 0) void this.write();
    else this.timer = this.io.later(() => { this.timer = null; void this.write(); }, wait);
  }

  /** Like flush, and first waits for the changes the app says it has, for as long as it takes. */
  async finish(): Promise<void> {
    await this.flush();
    while (this.withApp && !this.stopped && !this.over) {
      await new Promise<void>(done => { this.handed.push(done); });
      await this.flush();
    }
  }

  /** Writes what waits now. Resolves when it is written, or can't be. */
  async flush(): Promise<void> {
    this.flushing = true;
    try {
      await this.writing;
      this.unwait();
      for (let sent = null; this.waiting && !this.stopped && this.waiting !== sent;) {
        sent = this.waiting;
        await this.write();
      }
    } finally {
      this.flushing = false;
      if (this.waiting && !this.over) this.save(this.waiting);
    }
  }

  /**
   * The page is going now: the newest content the app handed over is sent without waiting for anything. With a write
   * whose end is not known the file's version isn't either, so none is asked for: Drive keeps what it replaces in the
   * trash unless this page saved it.
   */
  lastBreath(): void {
    if (!this.unwritten || this.stopped || !this.version) return;
    this.unwait();
    void this.io.write(this.content, this.writing || this.unanswered.length ? '' : this.version, true).catch(() => {});
  }

  /** The file is no longer open here: nothing more is written, and what the app saves is kept for the person's own copy. */
  halt(error: unknown) {
    if (this.stopped) return;
    this.stopped = true;
    this.halted = error;
    this.unwait();
    if (this.unwritten) this.io.state('failed', error);
  }

  /** The view is gone: nothing more is taken or sent. */
  stop() {
    this.over = true;
    this.unwait();
  }

  private unwait() {
    if (this.timer !== null) this.io.forget(this.timer);
    this.timer = null;
  }

  private write(): Promise<void> {
    this.writing ??= this.writeOnce().finally(() => {
      this.writing = null;
      // What came while this was being written.
      if (this.waiting && !this.over) this.save(this.waiting);
    });
    return this.writing;
  }

  /** Whether the version that is there now is a write whose answer was lost: then saving goes on from it. */
  private async wasOurs(): Promise<boolean> {
    if (!this.unanswered.length) return false;
    const now = await this.io.read();
    const lost = this.unanswered.find(content => equal(content, now.content));
    this.unanswered = [];
    if (!lost) return false;
    this.written = lost;
    this.version = now.version;
    return true;
  }

  /** What was in the way of a write and is not any more: it is then written again at once. */
  private async clearedUp(error: unknown): Promise<boolean> {
    if (!(error instanceof DriveError)) return false;
    if (error.code === 'changed') return this.wasOurs();
    if (error.status !== 404 || this.revived) return false;
    this.revived = true;
    return this.io.revive();
  }

  private async writeOnce(): Promise<void> {
    const content = this.waiting;
    if (!content || this.stopped) return;
    this.waiting = null;
    this.wroteAt = this.io.now();
    if (!equal(content, this.written) || this.unanswered.length) {
      this.io.state('saving');
      try {
        this.version = await this.io.write(content, this.version);
        this.written = content;
        this.unanswered = [];
        this.revived = false;
      } catch (first) {
        this.waiting ??= content;
        let error = first;
        try {
          if (await this.clearedUp(first)) return await this.writeOnce();
        } catch (second) {
          error = second; // (could not be found out now)
        }
        const code = error instanceof DriveError ? error.code : 'other';
        const status = error instanceof DriveError ? error.status : 0;
        // No answer, or one that isn't Drive's own refusal (a proxy's, a restart's): it may have been written.
        if (error === first && (status === 0 || status >= 500 && status !== 507)) this.unanswered = [...this.unanswered.slice(-3), content];
        else if (error !== first && first instanceof DriveError && first.status === 404) this.revived = false;
        if (code === 'changed') {
          // Someone else's version is there now: it is not written over.
          this.stopped = true;
          this.io.state('changed', error);
        } else if (status === 0 || status === 401 || status === 429 || status >= 500 && status !== 507) {
          this.io.state('retrying', error);
        } else {
          this.stopped = true;
          this.io.state('failed', error);
        }
        return;
      }
    }
    this.io.state(this.withApp ? 'clean' : 'saved');
    if (!this.waiting && !this.over && this.contract.saved !== undefined) this.send(this.contract.saved);
  }
}
