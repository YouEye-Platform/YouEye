'use client';

/**
 * The sign-in the owner chooses for an app (`credentials[].choose`): the user name and password fields of the install
 * dialog and of Settings → Apps → the app → Change.
 *
 * - The user name starts as the entry's default (at install) or the current one (Change); the password starts empty:
 *   empty means a strong generated password at install, the current one in Settings.
 * - The rules are shown under each field before anything is typed, and turn into the refusal when a value doesn't fit,
 *   with the same check the box makes (`checkSignInValue`).
 * - A password can be shown while typing; nothing typed leaves this page except in the install or change request.
 */

import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  checkSignInValue, MAX_PASSWORD_LENGTH, MAX_USERNAME_LENGTH, SignInValueError,
  type SignInField, type SignInPrompt, type SignInValues,
} from '@/lib/market/app-format/sign-in';

/** What the owner typed for one entry; a field never touched is undefined. */
export type SignInDraft = { username?: string; password?: string };

/** The fields of an entry that don't fit the box's rules (empty fields are left out: they keep what is there). */
export function signInDraftProblems(prompt: Pick<SignInPrompt, 'id' | 'choose'>, draft: SignInDraft | undefined): SignInField[] {
  const problems: SignInField[] = [];
  for (const field of ['username', 'password'] as const) {
    const value = draft?.[field];
    // An empty user name keeps what is there; a password is sent as typed, so one of spaces only is a problem.
    if (value === undefined || (field === 'username' ? value.trim() === '' : value === '')) continue;
    try {
      checkSignInValue({ ...prompt.choose }, field, value, prompt.id);
    } catch (error) {
      if (error instanceof SignInValueError) problems.push(field);
      else throw error;
    }
  }
  return problems;
}

/**
 * The values an install sends: a typed password, and a user name only when it differs from `baseline` (the entry's
 * default; over kept data nothing, so any typed name replaces the kept one). Entries with nothing to send are left out.
 */
export function signInRequest(prompts: readonly SignInPrompt[], drafts: Record<string, SignInDraft>,
  baseline: (prompt: SignInPrompt) => string | null): Record<string, SignInValues> {
  const request: Record<string, SignInValues> = {};
  for (const prompt of prompts) {
    const draft = drafts[prompt.id] ?? {};
    const username = draft.username?.trim();
    const values: SignInValues = {
      ...(prompt.choose.username && username && username !== baseline(prompt) ? { username } : {}),
      ...(prompt.choose.password && draft.password ? { password: draft.password } : {}),
    };
    if (Object.keys(values).length > 0) request[prompt.id] = values;
  }
  return request;
}

/** The rules of a field in the owner's language. */
export function useSignInRules() {
  const t = useTranslations('marketStore');
  return (choose: SignInPrompt['choose'], field: SignInField) => {
    if (field === 'username') {
      return choose.username === 'email'
        ? t('signIn.emailRule', { max: MAX_USERNAME_LENGTH })
        : t('signIn.usernameRule', { max: MAX_USERNAME_LENGTH });
    }
    return t(choose.passwordChars === 'url-safe' ? 'signIn.passwordRuleUrlSafe' : 'signIn.passwordRule',
      { min: choose.minLength, max: MAX_PASSWORD_LENGTH });
  };
}

export function SignInFields({ prompt, draft, onChange, idPrefix, usernameShown, passwordHint, disabled }: {
  prompt: SignInPrompt;
  draft: SignInDraft | undefined;
  onChange: (draft: SignInDraft) => void;
  idPrefix: string;
  /** The user name the field shows while untouched: the default at install, the current one in Settings. */
  usernameShown: string;
  /** What an empty password does here. */
  passwordHint: string;
  disabled?: boolean;
}) {
  const t = useTranslations('marketStore');
  const rules = useSignInRules();
  const [visible, setVisible] = useState(false);
  const problems = signInDraftProblems(prompt, draft);
  const { choose } = prompt;
  const usernameId = `${idPrefix}-${prompt.id}-username`;
  const passwordId = `${idPrefix}-${prompt.id}-password`;
  const ruleClass = (bad: boolean) => `text-[13px] leading-relaxed ${bad ? 'text-destructive' : 'text-muted-foreground'}`;

  return (
    <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
      {choose.username && (
        <div className="min-w-0 space-y-1.5">
          <Label htmlFor={usernameId}>{t(choose.username === 'email' ? 'signIn.email' : 'signIn.username')}</Label>
          <Input id={usernameId} value={draft?.username ?? usernameShown} disabled={disabled}
            type={choose.username === 'email' ? 'email' : 'text'} maxLength={MAX_USERNAME_LENGTH}
            autoComplete="off" spellCheck={false} autoCapitalize="off" autoCorrect="off"
            aria-invalid={problems.includes('username') || undefined} aria-describedby={`${usernameId}-rules`}
            onChange={(event) => onChange({ ...draft, username: event.target.value })} />
          <p id={`${usernameId}-rules`} className={ruleClass(problems.includes('username'))}>
            {problems.includes('username') && <>{t('signIn.notAccepted')} </>}{rules(choose, 'username')}
          </p>
        </div>
      )}
      {choose.password && (
        <div className="min-w-0 space-y-1.5">
          <Label htmlFor={passwordId}>{t('signIn.password')}</Label>
          <div className="relative">
            <Input id={passwordId} value={draft?.password ?? ''} disabled={disabled} className="pr-11"
              type={visible ? 'text' : 'password'} maxLength={MAX_PASSWORD_LENGTH}
              autoComplete="new-password" spellCheck={false} autoCapitalize="off" autoCorrect="off"
              aria-invalid={problems.includes('password') || undefined} aria-describedby={`${passwordId}-rules`}
              onChange={(event) => onChange({ ...draft, password: event.target.value })} />
            <button type="button" onClick={() => setVisible((shown) => !shown)} disabled={disabled}
              className="absolute inset-y-0 right-0 grid w-10 place-items-center rounded-r-[inherit] text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:w-11"
              aria-label={visible ? t('signIn.hide') : t('signIn.show')} aria-pressed={visible} aria-controls={passwordId}>
              {visible ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
            </button>
          </div>
          <p id={`${passwordId}-rules`} className={ruleClass(problems.includes('password'))}>
            {problems.includes('password') ? <>{t('signIn.notAccepted')} </> : <>{passwordHint} </>}{rules(choose, 'password')}
          </p>
        </div>
      )}
    </div>
  );
}
