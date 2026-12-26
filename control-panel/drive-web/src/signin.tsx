import { t } from './i18n';

/** The way to the sign-in beside a page that must stay: in a new tab. */
export function SignInLink() {
  return <a className="btn" href="/auth/sign-in?next=%2F" target="_blank" rel="noopener">{t('signIn')}</a>;
}
