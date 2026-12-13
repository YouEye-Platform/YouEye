import en from "./en.json";
import ru from "./ru.json";
import es from "./es.json";
import de from "./de.json";
import fr from "./fr.json";

export const accountLocales = ["en", "ru", "es", "de", "fr"] as const;
export type AccountLocale = (typeof accountLocales)[number];
export type AccountMessageKey = keyof typeof en;
export type AccountMessages = Record<AccountMessageKey, string>;
export type AccountArguments = Record<string, string | number>;
export type AccountTranslator = (key: AccountMessageKey, values?: AccountArguments) => string;

export const accountCatalogs: Record<AccountLocale, AccountMessages> = { en, ru, es, de, fr };

/** The host resolves the person's language; this only picks a shipped catalog (English otherwise). */
export function normalizeAccountLocale(locale: string | null | undefined): AccountLocale {
  const base = String(locale ?? "").trim().toLowerCase().replaceAll("_", "-").split("-")[0];
  return accountLocales.find((supported) => supported === base) ?? "en";
}

/** Pure per-call factory, for the provider and for tests. */
export function createAccountTranslator(locale: string | null | undefined): AccountTranslator {
  const language = normalizeAccountLocale(locale);
  const messages = accountCatalogs[language];
  const numbers = new Intl.NumberFormat(language);
  return (key, values = {}) => {
    const message = messages[key] ?? en[key];
    return message.replace(/\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (_, name: string) => {
      const value = values[name];
      if (value === undefined) throw new Error(`Missing account message argument: ${key}.${name}`);
      return typeof value === "number" ? numbers.format(value) : value;
    });
  };
}
