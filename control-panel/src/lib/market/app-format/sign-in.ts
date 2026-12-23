/**
 * A sign-in the owner chooses (`credentials[].choose` in youeye-app.yaml, `${credential.<id>.username}`): the user
 * name and password of the account an app's YouEye-made sign-in uses every day. Pure rules shared by the manifest
 * parser, the install and Settings routes, the install dialog, the Change dialog and the CLI's answers: no file
 * system here (the store is `lib/market/app-sign-in.ts`).
 *
 * A chosen password goes into the same secret file a generated one would, so everything that uses `${secret.<name>}`
 * uses it unchanged; a chosen user name renders as `${credential.<id>.username}`.
 */

/** A credentials entry's id: `[a-z][a-z0-9_]{0,39}` (also a file name in the app's private folder). */
export const CREDENTIAL_ID = /^[a-z][a-z0-9_]{0,39}$/;
/** A chosen user name is at most this many characters. */
export const MAX_USERNAME_LENGTH = 64;
/** A chosen password is at most this many characters. */
export const MAX_PASSWORD_LENGTH = 128;
/** The shortest password an entry may allow (YouEye ID's own minimum), and its default. */
export const MIN_PASSWORD_LENGTH = 8;

/** True for a usable id: CREDENTIAL_ID, and not a name every plain object already has (`constructor`). */
export function isCredentialId(id: string): boolean {
  return CREDENTIAL_ID.test(id) && !(id in Object.prototype);
}

/** What an entry lets the owner choose (the compiled `choose:`). */
export interface SignInChoice {
  /** The user name may be chosen: a plain name, or an email address. */
  username?: 'name' | 'email';
  /** The password may be chosen. */
  password?: boolean;
  /** `restart`: changed later in Settings (rendered again, the app restarted); `none`: chosen at install only. */
  change: 'restart' | 'none';
  /** `url-safe`: the password holds only letters, digits and `- _ . ~` (an app that puts it in a URL). */
  passwordChars?: 'url-safe';
  /** The shortest password allowed (8–128). */
  minLength: number;
}

export type SignInField = 'username' | 'password';

/** A value the owner gave that this entry cannot take. The message names the entry and the field, never the value. */
export class SignInValueError extends Error {
  readonly code = 'sign-in-invalid';
  constructor(readonly credential: string, readonly field: SignInField | null, reason: string) {
    super(`${credential}${field ? ` ${field === 'username' ? 'user name' : 'password'}` : ''}: ${reason}`);
    this.name = 'SignInValueError';
  }
}

/** The rules a field's value follows, in words (the dialog, the CLI and the refusals say the same). */
export function signInRules(choose: Pick<SignInChoice, 'username' | 'passwordChars' | 'minLength'>, field: SignInField): string {
  if (field === 'username') {
    return choose.username === 'email'
      ? `an email address of letters, digits and . _ % + - (one @ with a domain after it), at most ${MAX_USERNAME_LENGTH} characters`
      : `1–${MAX_USERNAME_LENGTH} letters, digits, dots, dashes or underscores, starting with a letter or digit`;
  }
  return choose.passwordChars === 'url-safe'
    ? `${choose.minLength}–${MAX_PASSWORD_LENGTH} characters: letters, digits, dashes, underscores, dots or tildes`
    : `${choose.minLength}–${MAX_PASSWORD_LENGTH} characters, no spaces, quotes, $ or backslash`;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/**
 * One `@` with a domain after it, of characters that are safe wherever a manifest puts the user name (shell and YAML
 * quotes, URLs): no quotes, `$`, backticks, backslashes, spaces or colons.
 */
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
/** Printable ASCII without space, quotes (' " `), `$` or `\`: manifests put secrets inside shell and YAML quotes. */
const PASSWORD = /^[!#%&()*+,\-./0-9:;<=>?@A-Z[\]^_a-z{|}~]+$/;
const URL_SAFE = /^[A-Za-z0-9._~-]+$/;

/**
 * Check one value the owner gave for an entry's field; returns it as it is kept (a user name trimmed; a password as
 * typed). `credential` names the entry in the refusal. Throws SignInValueError.
 */
export function checkSignInValue(choose: SignInChoice | undefined, field: SignInField, value: unknown, credential = 'sign-in'): string {
  if (!choose || (field === 'username' ? !choose.username : !choose.password)) {
    throw new SignInValueError(credential, field, `this ${field === 'username' ? 'user name' : 'password'} cannot be chosen`);
  }
  if (typeof value !== 'string') throw new SignInValueError(credential, field, 'must be text');
  const rules = signInRules(choose, field);
  if (field === 'username') {
    const name = value.trim();
    const ok = name.length >= 1 && name.length <= MAX_USERNAME_LENGTH
      && (choose.username === 'email' ? EMAIL.test(name) : NAME.test(name));
    if (!ok) throw new SignInValueError(credential, field, `must be ${rules}`);
    return name;
  }
  const ok = value.length >= choose.minLength && value.length <= MAX_PASSWORD_LENGTH
    && (choose.passwordChars === 'url-safe' ? URL_SAFE : PASSWORD).test(value);
  if (!ok) throw new SignInValueError(credential, field, `must be ${rules}`);
  return value;
}

/** The values a client gave for one entry; empty strings mean "none given" (the generated or default value). */
export interface SignInValues {
  username?: string;
  password?: string;
}

/** The most entries a request may name (an app has few credentials entries). */
export const MAX_SIGN_IN_ENTRIES = 16;

/**
 * What a client (dialog, CLI) may send: an object by entry id of `{username?, password?}` strings. Shape only: the
 * manifest's rules are checked by `checkSignInValue` once the app is known. Empty values are dropped.
 */
export function readSignInRequest(value: unknown): Record<string, SignInValues> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new SignInValueError('signIn', null, 'must be an object of entries by id');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_SIGN_IN_ENTRIES) throw new SignInValueError('signIn', null, `at most ${MAX_SIGN_IN_ENTRIES} entries`);
  const result: Record<string, SignInValues> = {};
  for (const [id, item] of entries) {
    if (!isCredentialId(id)) throw new SignInValueError('signIn', null, 'an entry id is [a-z][a-z0-9_], at most 40 characters');
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new SignInValueError(id, null, 'must be an object with username and password');
    const values: SignInValues = {};
    for (const [field, raw] of Object.entries(item as Record<string, unknown>)) {
      if (field !== 'username' && field !== 'password') throw new SignInValueError(id, null, `unknown field "${field.slice(0, 40)}"`);
      if (raw === undefined || raw === null || raw === '') continue;
      if (typeof raw !== 'string' || raw.length > 1024) throw new SignInValueError(id, field, 'must be text');
      values[field] = raw;
    }
    if (values.username !== undefined || values.password !== undefined) result[id] = values;
  }
  return result;
}

/**
 * True when a template uses an entry's user name (`${credential.<id>.username}`, spaces inside the braces allowed as
 * the resolver allows them); with `ids`, one of those entries.
 */
export function usesCredential(text: string | undefined, ids?: readonly string[]): boolean {
  for (const match of (text ?? '').matchAll(/\$\{([^}]*)\}/g)) {
    const found = /^credential\.([a-z][a-z0-9_]{0,39})\.username$/.exec(match[1].trim());
    if (found && (!ids || ids.includes(found[1]))) return true;
  }
  return false;
}

/** True when a template uses one of these secrets (`${secret.<name>}`). */
export function usesSecret(text: string | undefined, names: readonly string[]): boolean {
  for (const match of (text ?? '').matchAll(/\$\{([^}]*)\}/g)) {
    const found = /^secret\.([a-z0-9_]{1,40})$/.exec(match[1].trim());
    if (found && names.includes(found[1])) return true;
  }
  return false;
}

/** What the install dialog shows for an entry: never a value, only the label, the default user name and the rules. */
export interface SignInPrompt {
  id: string;
  label: string;
  /** The user name used when none is chosen. */
  username: string;
  choose: {
    username?: 'name' | 'email';
    password?: boolean;
    change: 'restart' | 'none';
    passwordChars?: 'url-safe';
    minLength: number;
  };
}

/** The prompt for one entry that lets something be chosen; null for an entry without `choose`. */
export function signInPrompt(entry: { id?: string; label: string; username: string; choose?: SignInChoice }): SignInPrompt | null {
  if (!entry.id || !entry.choose) return null;
  const { choose } = entry;
  return {
    id: entry.id,
    label: entry.label,
    username: entry.username,
    choose: {
      ...(choose.username ? { username: choose.username } : {}),
      ...(choose.password ? { password: true } : {}),
      change: choose.change,
      ...(choose.passwordChars ? { passwordChars: choose.passwordChars } : {}),
      minLength: choose.minLength,
    },
  };
}

/**
 * A kept or restored configuration file (`files[].template`) is written again at every install over kept data when it
 * uses a sign-in YouEye keeps (an entry with `choose.change: restart`: its password's secret, its user name). Its
 * values are the secret file and the sign-in store, so the file agrees with them and the environment whether the
 * owner chose new ones for this install or an earlier install that failed put the old ones back.
 */
export function usesRestartSignIn(template: string | undefined, credentials: readonly {
  id?: string; passwordSecret: string; choose?: Pick<SignInChoice, 'username' | 'password' | 'change'>;
}[] | undefined): boolean {
  const kept = (credentials ?? []).filter((entry) => entry.id && entry.choose?.change === 'restart');
  return usesSecret(template, kept.filter((entry) => entry.choose!.password).map((entry) => entry.passwordSecret))
    || usesCredential(template, kept.filter((entry) => entry.choose!.username).map((entry) => entry.id!));
}

/**
 * A new password reaches connected apps through their connect files: it is the app's API key (`${peer.api_key}`,
 * `${self.api_key}`), or one of the app's own connect files (`for: connect:…` / `connect-type:…`) of a network
 * connection uses the secret. Then a change sets the app's connections up again. A file only links use (`wants[].link`)
 * is left out: a re-wire runs network connections, not links.
 */
export function passwordReachesConnections(
  manifest: {
    apiKey?: { secret: string };
    setups?: readonly { name: string; for: string; steps: unknown; remove?: unknown }[];
    wants?: readonly { setup?: string; link?: true }[];
  },
  secret: string,
): boolean {
  if (manifest.apiKey?.secret === secret) return true;
  const wants = manifest.wants ?? [];
  const linkOnly = (name: string) => wants.some((want) => want.setup === name && want.link)
    && !wants.some((want) => want.setup === name && !want.link);
  return (manifest.setups ?? []).some((setup) => /^connect(?:-type)?:/.test(setup.for) && !linkOnly(setup.name)
    && usesSecret(JSON.stringify([setup.steps, setup.remove ?? []]), [secret]));
}
