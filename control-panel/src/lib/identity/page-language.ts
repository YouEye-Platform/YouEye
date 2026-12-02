import { createTranslator } from 'next-intl';
import english from '../../../messages/en.json';
import { mergeMessages } from '../../../../shared/message-catalog';
import { localeDirection, resolvePreferredLocale } from '@/i18n/config';
import { getUserLanguage } from '@/i18n/user-language';
import { settingsService } from '@/lib/settings';

export type IdentityPageTranslator = (key: string, values?: Record<string, string | number>) => string;

export interface IdentityPageLanguage {
  locale: string;
  direction: 'ltr' | 'rtl';
  t: IdentityPageTranslator;
}

/**
 * The language of a page YouEye ID renders itself (the sign-out confirmation, the error page): the signed-in
 * person's own language, then the box's, then English, as the consent page and the Control Panel resolve it.
 * `userId` is the verified YouEye ID user, never a value the browser sent.
 */
export async function identityPageLanguage(userId: string | null): Promise<IdentityPageLanguage> {
  const [raw, userLanguage] = await Promise.all([
    settingsService.getRaw().catch(() => null),
    userId ? getUserLanguage(userId) : Promise.resolve(null),
  ]);
  const locale = resolvePreferredLocale(userLanguage, raw?.language);
  const selected = locale === 'en' ? english : (await import(`../../../messages/${locale}.json`)).default;
  const t = createTranslator({ locale, messages: { interface: mergeMessages(english, selected).interface as Record<string, string> }, namespace: 'interface' });
  return { locale, direction: localeDirection(locale), t: (key, values) => t(key, values) };
}
