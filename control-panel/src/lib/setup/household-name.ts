import { compatibleFonts } from '@youeye/branding/design';

/** The longest name a server's title takes (`designSchema`). */
const NAME_MAX_LENGTH = 64;

/** An ending in the name's own case: LYNCH → LYNCHES. */
const inCaseOf = (name: string, letters: string) =>
  /\p{L}.*\p{L}/u.test(name) && name === name.toUpperCase() ? letters.toUpperCase() : letters;

const english = (name: string) => `The ${name}${inCaseOf(name, /(?:[sxzß]|ch|sh)$/i.test(name) ? 'es' : 's')}`;

/** A Russian surname as the whole family's: Иванов and Иванова → Ивановых, Достоевский → Достоевских; others stay. */
function russianFamily(name: string): string {
  return name.split('-').map((part) => {
    const adjective = part.match(/^(.+[сц])к(?:ий|ая)$/iu);
    if (adjective) return `${adjective[1]}${inCaseOf(part, 'ких')}`;
    // Two letters before the ending: Лин and Дин are names of their own.
    const possessive = part.match(/^(.{2,}(?:ов|ев|ёв|ин|ын))а?$/iu);
    return possessive ? `${possessive[1]}${inCaseOf(part, 'ых')}` : part;
  }).join('-');
}

const households: Record<string, (name: string) => string> = {
  en: english,
  es: (name) => `Los ${name}`,
  fr: (name) => `Les ${name}`,
  de: (name) => `Familie ${name}`,
  ru: (name) => `Семья ${russianFamily(name)}`,
};

/**
 * The name setup suggests for the server from the owner's last name: "The Riveras", "Familie Rivera". Null when there
 * is none to make: no last name (or only a dash for one), one in another script than the words around it, a name too long for a title, or one no
 * title font can draw.
 */
export function householdName(lastName: string | null | undefined, locale: string): string | null {
  const name = (lastName ?? '').trim().replace(/\s+/gu, ' ');
  if (!/\p{L}/u.test(name)) return null;
  const language = locale.toLowerCase().split('-')[0];
  // "The 山田s" or "Los Иванов" reads as a mistake; "Семья Rivera" does not.
  const letters = language === 'ru' ? /^[\p{Script=Cyrillic}\p{Script=Latin}\P{L}]+$/u : /^[\p{Script=Latin}\P{L}]+$/u;
  if (!letters.test(name)) return null;
  const household = (households[language] ?? english)(name);
  if (household.length > NAME_MAX_LENGTH || compatibleFonts(household).length === 0) return null;
  return household;
}
