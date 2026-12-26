/**
 * New files: the kinds Drive has an empty one of (api/internal/blank), which of them someone can make here, and what a
 * new one is called. A kind is offered where an app of the box saves it; plain text is Drive's own. Kept free of React
 * for the specs.
 */
import type { Me, Opener, Openers } from './api';
import { extension } from './format';
import { openersOf } from './openwith';

export const KINDS = ['txt', 'docx', 'xlsx', 'pptx', 'svg', 'drawio', 'dxf'] as const;
export type Kind = typeof KINDS[number];
const OFFICE: readonly Kind[] = ['docx', 'xlsx', 'pptx'];

/** The apps that save this kind of file, by its name. */
export function writersOf(openers: Openers | null, name: string): Opener[] {
  return openersOf(openers, name).filter(app => app.types[extension(name)].write);
}

export interface NewChoices {
  kinds: Kind[];
  /** An app that has not said yet what it opens: more may come. */
  starting?: Opener;
  /** An admin is told where office apps are, when the box has none. */
  market: boolean;
}

export function newChoices(openers: Openers | null, me: Pick<Me, 'person'>): NewChoices {
  const kinds = KINDS.filter(kind => kind === 'txt' || writersOf(openers, `x.${kind}`).length > 0);
  const starting = openers?.apps.find(app => !app.ready);
  return { kinds, starting, market: !!openers && me.person.admin && !starting && !OFFICE.some(kind => kinds.includes(kind)) };
}

/** What opens a new file: the person's app for its kind when that saves it, the only one that does, or a question. */
export function newChoice(openers: Openers | null, name: string): { app: string } | { ask: Opener[] } | null {
  const writers = writersOf(openers, name);
  if (!writers.length) return null;
  const wanted = openers!.defaults[extension(name)];
  if (writers.length === 1) return { app: writers[0].app };
  return writers.some(app => app.app === wanted) ? { app: wanted } : { ask: writers };
}

/** `name` with its ending, or the next free one ("Document 2.docx"), as a computer compares names. */
export function freeName(name: string, ending: string, taken: string[]): string {
  const there = new Set(taken.map(entry => entry.normalize('NFC').toLowerCase()));
  for (let at = 1; ; at++) {
    const next = `${at === 1 ? name : `${name} ${at}`}${ending && `.${ending}`}`;
    if (!there.has(next.normalize('NFC').toLowerCase())) return next;
  }
}
