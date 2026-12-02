/**
 * Values the owner types for an app (`inputs:` in youeye-app.yaml, `${input.<name>}`): API keys, client IDs and
 * secrets only the owner has. Pure rules shared by the manifest parser, the install and Settings routes, the install
 * dialog and the CLI's answers: no file system here (the store is `lib/market/app-inputs.ts`).
 */

/** An input's name: `[a-z][a-z0-9_]{0,39}` (also a file name in the app's private folder). */
export const INPUT_NAME = /^[a-z][a-z0-9_]{0,39}$/;
/** At most this many inputs per app. */
export const MAX_INPUTS = 16;
/** A value is at most this many bytes (UTF-8). */
export const MAX_INPUT_BYTES = 4096;
/** The variables an input's `help` may use: the app's address and the box's name, known before the install. */
export const INPUT_HELP_VARIABLES = ['app.url', 'app.fqdn', 'app.subdomain', 'app.name', 'platform.domain', 'platform.site_name'] as const;

/**
 * True for a usable input name: INPUT_NAME, and not a name every plain object already has (`constructor`), so a
 * lookup by name never finds Object's own property instead of the owner's value.
 */
export function isInputName(name: string): boolean {
  return INPUT_NAME.test(name) && !(name in Object.prototype);
}

/** A value the owner gave that this box cannot use. The message names the input, never the value. */
export class InputValueError extends Error {
  readonly code = 'input-invalid';
  constructor(readonly input: string, reason: string) {
    super(`${input}: ${reason}`);
    this.name = 'InputValueError';
  }
}

/**
 * True when a template uses an input (`${input.<name>}`, spaces inside the braces allowed as the resolver allows
 * them); with `names`, one of those inputs.
 */
export function usesInput(text: string | undefined, names?: readonly string[]): boolean {
  for (const match of (text ?? '').matchAll(/\$\{([^}]*)\}/g)) {
    const variable = match[1].trim();
    if (variable.startsWith('input.') && (!names || names.includes(variable.slice('input.'.length)))) return true;
  }
  return false;
}

/**
 * The value as the box keeps it: trimmed, one line, no control characters, no backslash, not starting with a quote,
 * at most 4096 bytes. A native app reads its environment from a `KEY=VALUE` file (systemd `EnvironmentFile=`): a line
 * break would add variables of its own, a backslash is read as an escape and a leading quote as the start of a quoted
 * value, so such a value would not reach the app as typed. An empty result means "no value".
 */
export function checkInputValue(value: unknown, name = 'value'): string {
  if (typeof value !== 'string') throw new InputValueError(name, 'must be text');
  const trimmed = value.trim();
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(trimmed)) throw new InputValueError(name, 'must be one line without control characters');
  if (trimmed.includes('\\') || /^["']/.test(trimmed)) throw new InputValueError(name, 'cannot hold a backslash or start with a quote');
  if (new TextEncoder().encode(trimmed).length > MAX_INPUT_BYTES) throw new InputValueError(name, `must be at most ${MAX_INPUT_BYTES} bytes`);
  return trimmed;
}

/** What a client (dialog, CLI, Settings) may send: an object of at most 16 strings by input name (or null to clear). */
export function readInputValues(value: unknown, options: { allowNull?: boolean } = {}): Record<string, string | null> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new InputValueError('inputs', 'must be an object of values by name');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_INPUTS) throw new InputValueError('inputs', `at most ${MAX_INPUTS} values`);
  const result: Record<string, string | null> = {};
  for (const [name, item] of entries) {
    if (!isInputName(name)) throw new InputValueError('inputs', 'an input name is [a-z][a-z0-9_], at most 40 characters, and not "constructor"');
    if (item === null && options.allowNull) result[name] = null;
    else result[name] = checkInputValue(item, name);
  }
  return result;
}

/** What the owner is asked for: an input's declaration (its default only as the field's placeholder). */
export interface InputPrompt {
  name: string;
  label: string;
  help?: string;
  link?: string;
  secret: boolean;
  required: boolean;
  /** Plain optional inputs: the value used while none is given. */
  default?: string;
}

/** The prompt for one declared input (`InputSpec`, kept structural so this module stays free of server types). */
export function inputPrompt(spec: { name: string; label: string; help?: string; link?: string; secret: boolean; required: boolean; default?: string }): InputPrompt {
  return {
    name: spec.name,
    label: spec.label,
    ...(spec.help ? { help: spec.help } : {}),
    ...(spec.link ? { link: spec.link } : {}),
    secret: spec.secret,
    required: spec.required,
    ...(spec.default !== undefined && !spec.secret ? { default: spec.default } : {}),
  };
}

export interface InputHelpContext {
  url: string;
  fqdn: string;
  subdomain: string;
  name: string;
  domain: string;
  siteName: string;
}

/** An input's help with its address variables filled in (the dialog fills the subdomain being chosen). */
export function resolveInputHelp(help: string, context: InputHelpContext): string {
  const values: Record<string, string> = {
    'app.url': context.url,
    'app.fqdn': context.fqdn,
    'app.subdomain': context.subdomain,
    'app.name': context.name,
    'platform.domain': context.domain,
    'platform.site_name': context.siteName,
  };
  return help.replace(/\$\{([^}]*)\}/g, (match, name: string) => values[name.trim()] ?? match);
}
