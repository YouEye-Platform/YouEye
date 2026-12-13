"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import {
  createAccountTranslator,
  normalizeAccountLocale,
  type AccountLocale,
  type AccountTranslator,
} from "./messages";

export {
  accountLocales,
  createAccountTranslator,
  normalizeAccountLocale,
  type AccountLocale,
  type AccountMessageKey,
  type AccountTranslator,
} from "./messages";

const AccountLocaleContext = createContext<{ locale: AccountLocale; t: AccountTranslator }>({
  locale: "en",
  t: createAccountTranslator("en"),
});

/**
 * Pass the host's resolved interface language for the signed-in person (en, ru, es, de, fr; a regional
 * variant picks its base language, anything else English). No next-intl, cookie or browser preference.
 */
export function AccountLocaleProvider({ locale, children }: { locale: string; children: ReactNode }) {
  const language = normalizeAccountLocale(locale);
  const value = useMemo(() => ({ locale: language, t: createAccountTranslator(language) }), [language]);
  return <AccountLocaleContext.Provider value={value}>{children}</AccountLocaleContext.Provider>;
}

export function useAccountLocale(): AccountLocale {
  return useContext(AccountLocaleContext).locale;
}

export function useAccountTranslations(): AccountTranslator {
  return useContext(AccountLocaleContext).t;
}
