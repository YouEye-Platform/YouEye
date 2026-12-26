/**
 * A text file as Drive's own editor changes it: read and written the way it was, with its letters' encoding, its mark
 * at the start and the ends of its lines. Kept free of React and the DOM for the specs.
 */
import { DriveError } from './api';

/** The largest text Drive shows whole and edits (textMax in Drive's server). */
export const TEXT_MAX = 1 << 20;

export type Encoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1251' | 'windows-1252';

/** Bytes as text; `cut`: they end where the reading stopped, perhaps inside a letter, which is left out. */
export function decoded(bytes: Uint8Array, encoding: Encoding, cut = false): string {
  return new TextDecoder(encoding).decode(bytes, { stream: cut });
}

const MARKS: Partial<Record<Encoding, number[]>> = { 'utf-8': [0xef, 0xbb, 0xbf], 'utf-16le': [0xff, 0xfe], 'utf-16be': [0xfe, 0xff] };

function markOf(bytes: Uint8Array): Encoding | undefined {
  return (Object.keys(MARKS) as Encoding[]).find(encoding => MARKS[encoding]!.every((byte, at) => bytes[at] === byte));
}

/**
 * How a text file is written: what its mark says, else UTF-8 where it is that, else the old Windows letters of the
 * page's language (nothing in the file says which).
 */
export function encodingOf(bytes: Uint8Array, language: string, cut = false): Encoding {
  const marked = markOf(bytes);
  if (marked) return marked;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut });
    return 'utf-8';
  } catch {
    return language === 'ru' ? 'windows-1251' : 'windows-1252';
  }
}

const letters = new Map<Encoding, Map<string, number>>();

/** The old Windows letters and their bytes. */
function lettersOf(encoding: Encoding) {
  let map = letters.get(encoding);
  if (!map) {
    const all = new TextDecoder(encoding).decode(Uint8Array.from({ length: 256 }, (_, byte) => byte));
    map = new Map([...all].map((letter, byte) => [letter, byte]));
    letters.set(encoding, map);
  }
  return map;
}

/** The first letter of a text that an encoding doesn't have ('': it has them all). */
export function missingLetter(text: string, encoding: Encoding): string {
  if (!encoding.startsWith('windows-')) return '';
  const known = lettersOf(encoding);
  for (const letter of text) if (!known.has(letter)) return letter;
  return '';
}

/** Text as bytes. What the encoding doesn't have must have been looked for before (missingLetter). */
export function encoded(text: string, encoding: Encoding, mark: boolean): Uint8Array<ArrayBuffer> {
  const start = mark ? MARKS[encoding] ?? [] : [];
  let body: Uint8Array;
  if (encoding === 'utf-8') body = new TextEncoder().encode(text);
  else if (encoding.startsWith('windows-')) {
    const known = lettersOf(encoding);
    body = Uint8Array.from([...text], letter => known.get(letter) ?? 0x3f);
  } else {
    body = new Uint8Array(text.length * 2);
    const view = new DataView(body.buffer);
    for (let at = 0; at < text.length; at++) view.setUint16(at * 2, text.charCodeAt(at), encoding === 'utf-16le');
  }
  const bytes = new Uint8Array(start.length + body.length);
  bytes.set(start);
  bytes.set(body, start.length);
  return bytes;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, at) => byte === b[at]);
}

/** Whether the file comes back as it was from a text field: one that isn't text in this encoding would not. */
export function editable(bytes: Uint8Array, encoding: Encoding): boolean {
  return sameBytes(encoded(decoded(bytes, encoding), encoding, markOf(bytes) === encoding), bytes);
}

/** A text's lines and the end each has ('' for the last). */
function linesOf(text: string) {
  const parts = text.split(/(\r\n|\n|\r)/);
  const lines: string[] = [];
  const ends: string[] = [];
  for (let at = 0; at < parts.length; at += 2) {
    lines.push(parts[at]);
    ends.push(parts[at + 1] ?? '');
  }
  return { lines, ends };
}

/** A text as a text field has it: every line ends alike there. */
export function fieldText(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * What was typed (`field`, with \n) with the file's own line ends. In a file that mixes them, the lines before and after
 * the change keep the ends they have; new ones get the end most lines have.
 */
export function withLineEnds(field: string, original: string): string {
  const { lines: before, ends } = linesOf(original);
  const count = (end: string) => ends.filter(own => own === end).length;
  const usual = ['\r\n', '\r'].reduce((best, end) => count(end) > count(best) ? end : best, '\n');
  if (count(usual) === ends.length - 1) return usual === '\n' ? field : field.replaceAll('\n', usual);
  const lines = field.split('\n');
  const most = Math.min(before.length, lines.length);
  let head = 0;
  while (head < most && before[head] === lines[head]) head++;
  let tail = 0;
  while (tail < most - head && before[before.length - 1 - tail] === lines[lines.length - 1 - tail]) tail++;
  const endOf = (at: number) => (at < head ? ends[at] : at >= lines.length - tail ? ends[before.length - lines.length + at] : '') || usual;
  return lines.map((line, at) => {
    if (at === lines.length - 1) return line;
    // A lone \r with an empty line's \n right after it would be one line end, not two.
    const joins = endOf(at) === '\r' && at + 1 < lines.length - 1 && !lines[at + 1] && endOf(at + 1) === '\n';
    return line + (joins ? '\r\n' : endOf(at));
  }).join('');
}

/** A file open in the editor: its text and how it is written. */
export interface TextFile { text: string; encoding: Encoding; mark: boolean }

export function readText(bytes: Uint8Array, language: string, chosen?: Encoding): TextFile {
  const encoding = chosen ?? encodingOf(bytes, language);
  return { text: decoded(bytes, encoding), encoding, mark: markOf(bytes) === encoding };
}

/** How the file can be read, for a file that says it nowhere: the ways that would write it back as it is. */
export function encodingChoices(bytes: Uint8Array): Encoding[] {
  const marked = markOf(bytes);
  // (Plain English letters are the same in all of them.)
  if (marked || bytes.every(byte => byte < 0x80)) return [marked ?? 'utf-8'];
  return (['utf-8', 'windows-1252', 'windows-1251'] as const).filter(encoding => editable(bytes, encoding));
}

export interface SaverIO {
  read(): Promise<{ content: Uint8Array<ArrayBuffer>; version: string }>;
  /** Writes the file if it still has this version; answers the version it has then. */
  write(content: Uint8Array<ArrayBuffer>, version: string): Promise<string>;
  /** Drive had closed the file (a computer that slept): opens it again; false when it can't be. */
  revive(): Promise<boolean>;
}

/**
 * Saves the file each time the person asks, over the version they opened or saved last and no other: `changed` when
 * someone else's is there. A save whose answer was lost may have landed; the next one then goes on from it.
 */
export class TextSaver {
  private unanswered: Uint8Array<ArrayBuffer>[] = [];

  constructor(private version: string, private readonly io: SaverIO) {}

  /** A save that failed may have landed: what the file holds isn't known. */
  get inDoubt() { return this.unanswered.length > 0; }

  async save(content: Uint8Array<ArrayBuffer>): Promise<void> {
    let revived = false;
    for (;;) {
      try {
        this.version = await this.io.write(content, this.version);
        this.unanswered = [];
        return;
      } catch (error) {
        const known = error instanceof DriveError ? error : new DriveError('other', 0);
        if (known.status === 0 || known.status >= 500 && known.status !== 507) this.unanswered = [...this.unanswered.slice(-3), content];
        else if (known.status === 404 && !revived) {
          revived = true;
          if (await this.io.revive()) continue;
        } else if (known.code === 'changed') {
          const now = await this.io.read();
          // It holds just this: a browser sends a save again by itself when the connection breaks.
          if (sameBytes(content, now.content)) {
            this.version = now.version;
            this.unanswered = [];
            return;
          }
          const ours = this.unanswered.some(sent => sameBytes(sent, now.content));
          this.unanswered = [];
          if (ours) { this.version = now.version; continue; }
        }
        throw known;
      }
    }
  }
}
