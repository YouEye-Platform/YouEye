import { Fragment, type ReactNode } from 'react';
import en from '../messages/en.json';
import ru from '../messages/ru.json';
import es from '../messages/es.json';
import de from '../messages/de.json';
import fr from '../messages/fr.json';

/**
 * The pages' words in the languages YouEye speaks. A message is a string with {name} values, or, where a number
 * changes the words, an object of plural forms (Intl.PluralRules: one, few, many, other). <b> and <a> in a message
 * are drawn with `rich`.
 */

type Tree = { [key: string]: string | Tree };
export type Messages = typeof en;

export const catalogs: Record<string, Tree> = { en, ru, es, de, fr };

let language = 'en';
let plural = new Intl.PluralRules('en');

export function setLanguage(code: string) {
  language = code in catalogs ? code : 'en';
  plural = new Intl.PluralRules(language);
  document.documentElement.lang = language;
}

export function currentLanguage() {
  return language;
}

type Values = Record<string, string | number>;

function lookup(key: string, values: Values): string {
  for (const tree of [catalogs[language], catalogs.en]) {
    let node: string | Tree | undefined = tree;
    for (const part of key.split('.')) node = typeof node === 'object' ? node[part] : undefined;
    if (typeof node === 'object' && typeof values.count === 'number' && 'other' in node) {
      const form = plural.select(values.count);
      node = node[form] ?? node.other;
    }
    if (typeof node === 'string') return node;
  }
  return key;
}

function fill(text: string, values: Values): string {
  return text.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const value = values[name];
    if (value === undefined) return whole;
    return typeof value === 'number' ? value.toLocaleString(language) : value;
  });
}

/** A message as plain text. */
export function t(key: string, values: Values = {}): string {
  return fill(lookup(key, values), values);
}

/** A message with <b>…</b> and <a>…</a> parts; `link` draws the <a> part. */
export function rich(key: string, values: Values = {}, link?: (text: string) => ReactNode): ReactNode {
  const text = t(key, values);
  const parts: ReactNode[] = [];
  const pattern = /<(b|a)>(.*?)<\/\1>/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(match[1] === 'b' ? <b key={match.index}>{match[2]}</b>
      : <Fragment key={match.index}>{link ? link(match[2]) : match[2]}</Fragment>);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

/** "Anna", "Anna and Tom", "Anna, Tom and Mia". */
export function names(list: string[]): string {
  if (list.length <= 1) return list[0] ?? '';
  try {
    return new Intl.ListFormat(language, { style: 'long', type: 'conjunction' }).format(list);
  } catch {
    return t('and', { a: list.slice(0, -1).join(', '), b: list[list.length - 1] });
  }
}
