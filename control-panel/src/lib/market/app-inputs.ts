/**
 * The values the owner types for an app (manifest `inputs:`, `${input.<name>}`): API keys, client IDs and secrets
 * only the owner has. Kept in the app's private folder beside its generated secrets,
 * `/var/lib/youeye/app-<id>/inputs/<name>` (folder 0700, files 0600), so backups, restores and kept data carry them.
 *
 * - The install refuses until every required input has a value (given now, or kept from a restore or kept data).
 * - Every later render (update, setup re-runs, the address change, AI Settings) reads them back.
 * - An update whose new version adds a required input waits for its value, like changed setup steps.
 * - Settings → Apps → the app changes them (`applyAppInputs` below): written, rendered again, the app restarted.
 *
 * A value never leaves the box's store through an API once saved: Settings and the CLI see only whether a secret
 * input is set. Values are never written to install.json, events or logs.
 */

import { appSecretStoreAt, BASE_DIR } from '@/lib/infrastructure/secrets';
import { checkInputValue, inputPrompt, InputValueError, isInputName, resolveInputHelp, type InputHelpContext, type InputPrompt } from './app-format/inputs';
import type { AppManifest, InputSpec } from './types';

export const APP_INPUTS_DIR = 'inputs';

export type AppInputStore = ReturnType<typeof appSecretStoreAt>;

export function appInputStoreAt(baseDir: string): AppInputStore {
  return appSecretStoreAt(baseDir, APP_INPUTS_DIR);
}

export const appInputStore: AppInputStore = appInputStoreAt(BASE_DIR);

export { inputPrompt, type InputPrompt } from './app-format/inputs';

/** The install or update stops before any change: required inputs have no value. */
export class InputRequiredError extends Error {
  readonly code = 'input-required';
  readonly inputs: InputPrompt[];

  constructor(appId: string, appName: string, missing: InputSpec[], what: 'install' | 'update' | 'restore' = 'install', help?: InputHelpContext) {
    const list = missing.map((input) => `${input.label} (${input.name})`).join(', ');
    const flags = missing.map((input) => `--set ${input.name}=…`).join(' ');
    const verb = what === 'update' ? 'update' : 'install';
    super(what === 'restore'
      ? `${appName} cannot be restored: the backup has no value for ${list}.`
      : `${appName} needs ${missing.length > 1 ? 'these values' : 'a value'} before it can ${what === 'update' ? 'update' : 'be installed'}: `
        + `${list}. Give ${missing.length > 1 ? 'them' : 'it'} in the dialog, or with youeye app ${verb} ${appId} ${flags}.`);
    this.name = 'InputRequiredError';
    // With the app's address known (an update), help is sent with it filled in.
    this.inputs = missing.map((input) => {
      const prompt = inputPrompt(input);
      return help && prompt.help ? { ...prompt, help: resolveInputHelp(prompt.help, help) } : prompt;
    });
  }
}

export function isInputRequiredError(error: unknown): error is InputRequiredError {
  return error instanceof InputRequiredError
    || (error instanceof Error && (error as { code?: unknown }).code === 'input-required' && Array.isArray((error as { inputs?: unknown }).inputs));
}

/** The first InputRequiredError in an error's cause chain (the install wraps its stage errors). */
export function findInputRequiredError(error: unknown): InputRequiredError | null {
  for (let current: unknown = error, depth = 0; current && depth < 8; current = (current as { cause?: unknown }).cause, depth += 1) {
    if (isInputRequiredError(current)) return current;
  }
  return null;
}

/** The value an input renders with when the owner gave none: its default, else ''. */
function fallback(spec: InputSpec): string {
  return spec.default ?? '';
}

/**
 * Check the values a client gave for the manifest's inputs: only declared names, each a valid value. Empty values
 * mean "none given" and are dropped.
 */
export function checkGivenInputs(manifest: Pick<AppManifest, 'inputs'>, given: Record<string, unknown> | undefined): Record<string, string> {
  const declared = new Map((manifest.inputs ?? []).map((input) => [input.name, input]));
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(given ?? {})) {
    if (!isInputName(name) || !declared.has(name)) throw new InputValueError(name, 'this app has no such input');
    const checked = checkInputValue(value, name);
    if (checked) values[name] = checked;
  }
  return values;
}

/** A map's own value for an input name (never a property every object has), else null. */
function own(values: Record<string, string | null>, name: string): string | null {
  return Object.hasOwn(values, name) ? values[name] : null;
}

/** The stored values of the manifest's inputs (null: none stored). */
export async function readStoredInputs(
  appId: string, manifest: Pick<AppManifest, 'inputs'>, store: AppInputStore = appInputStore,
): Promise<Record<string, string | null>> {
  const stored: Record<string, string | null> = {};
  for (const input of manifest.inputs ?? []) stored[input.name] = await store.read(appId, input.name);
  return stored;
}

export interface InstallInputPlan {
  /** Every declared input's value for the render context (`ctx.input`). */
  values: Record<string, string>;
  /** The values to write before anything else is created (given now). */
  write: Record<string, string>;
}

/**
 * The install's inputs, decided before anything is created: unknown names and bad values are refused, and every
 * required input needs a value (given now, or from the store on a restore or a reinstall from kept data), else
 * InputRequiredError. A given value wins over a stored one.
 */
export function planInstallInputs(
  manifest: Pick<AppManifest, 'inputs' | 'metadata'>,
  given: Record<string, unknown> | undefined,
  stored: Record<string, string | null>,
  what: 'install' | 'restore' = 'install',
  /** The address the app is being installed at, so the refusal's help names it. */
  help?: InputHelpContext,
): InstallInputPlan {
  const write = checkGivenInputs(manifest, given);
  const values: Record<string, string> = {};
  const missing: InputSpec[] = [];
  for (const input of manifest.inputs ?? []) {
    const value = own(write, input.name) ?? own(stored, input.name);
    if (value) values[input.name] = value;
    else if (input.required) missing.push(input);
    else values[input.name] = fallback(input);
  }
  if (missing.length) throw new InputRequiredError(manifest.metadata.id, manifest.metadata.name, missing, what, help);
  return { values, write };
}

/** The render context's `input` for an installed app: stored values, else each optional input's default or ''. */
export async function readAppInputs(
  appId: string, manifest: Pick<AppManifest, 'inputs'>, store: AppInputStore = appInputStore,
): Promise<Record<string, string>> {
  const stored = await readStoredInputs(appId, manifest, store);
  const values: Record<string, string> = {};
  for (const input of manifest.inputs ?? []) values[input.name] = stored[input.name] ?? fallback(input);
  return values;
}

/** The required inputs of `target` the store has no value for (an update that adds one waits for it). */
export function missingRequiredInputs(target: Pick<AppManifest, 'inputs'>, stored: Record<string, string | null>): InputSpec[] {
  return (target.inputs ?? []).filter((input) => input.required && !own(stored, input.name));
}

// ─── Update: values given with the update ─────────────────

/** The journal step that wrote one input during an update; a rollback deletes exactly these. */
export const SET_INPUT_STEP = 'set-input-';

export function setInputStep(name: string): string {
  if (!isInputName(name)) throw new Error('Invalid input name');
  return `${SET_INPUT_STEP}${name}`;
}

/** The inputs an update operation wrote, from its journal steps (intended or completed). */
export function setInputNames(record: { steps: ReadonlyArray<{ id?: string }> }): string[] {
  return record.steps
    .map((step) => step.id)
    .filter((id): id is string => typeof id === 'string' && id.startsWith(SET_INPUT_STEP))
    .map((id) => id.slice(SET_INPUT_STEP.length))
    .filter(isInputName);
}

/** Rollback: delete the inputs this update wrote (idempotent). */
export async function removeSetInputs(
  record: { appId: string; steps: ReadonlyArray<{ id?: string }> },
  remove: (appId: string, name: string) => Promise<void> = appInputStore.remove,
): Promise<string[]> {
  const names = setInputNames(record);
  for (const name of names) await remove(record.appId, name);
  return names;
}

/**
 * The values an update may write: only inputs the target declares and the store lacks. A value for anything else
 * (an input that has a value, an undeclared name) is refused, so the journal never names an input that existed.
 */
export function checkUpdateInputs(
  target: Pick<AppManifest, 'inputs'>, stored: Record<string, string | null>, given: Record<string, unknown> | undefined,
): Record<string, string> {
  const values = checkGivenInputs(target, given);
  for (const name of Object.keys(values)) {
    if (stored[name]) throw new InputValueError(name, 'already has a value; change it in Settings → Apps (youeye app inputs)');
  }
  return values;
}

// ─── Settings: what the owner sees ────────────────────────

export interface InputView extends InputPrompt {
  /** Plain inputs only: the stored value (or its default when none is stored). */
  value?: string;
  /** Whether a value is stored. */
  set: boolean;
}

/** The app's inputs for Settings and the CLI: help for the app's address; a secret input's value never. */
export function inputViews(
  manifest: Pick<AppManifest, 'inputs' | 'metadata'>,
  stored: Record<string, string | null>,
  address: { subdomain: string; domain: string; siteName: string },
): InputView[] {
  const fqdn = `${address.subdomain}.${address.domain}`;
  const help = { url: `https://${fqdn}`, fqdn, subdomain: address.subdomain, name: manifest.metadata.name, domain: address.domain, siteName: address.siteName };
  return (manifest.inputs ?? []).map((input) => {
    const prompt = inputPrompt(input);
    const value = stored[input.name];
    return {
      ...prompt,
      ...(prompt.help ? { help: resolveInputHelp(prompt.help, help) } : {}),
      set: Boolean(value),
      ...(input.secret ? {} : { value: value ?? fallback(input) }),
    };
  });
}

/**
 * A Settings change: `values` name → new value (null or '' clears an optional input; a name not sent is kept). Only
 * declared inputs; a required one cannot be cleared. Returns the complete stored state after the change.
 */
export function planInputChange(
  manifest: Pick<AppManifest, 'inputs'>, stored: Record<string, string | null>, values: Record<string, string | null>,
): { next: Record<string, string | null>; changed: string[] } {
  const declared = new Map((manifest.inputs ?? []).map((input) => [input.name, input]));
  const next = { ...stored };
  const changed: string[] = [];
  for (const [name, raw] of Object.entries(values)) {
    const input = declared.get(name);
    if (!input) throw new InputValueError(name, 'this app has no such input');
    const value = raw === null ? '' : checkInputValue(raw, name);
    if (!value && input.required) throw new InputValueError(name, 'is required and cannot be cleared');
    const stored = next[name] ?? null;
    const updated = value || null;
    if (updated !== stored) {
      next[name] = updated;
      changed.push(name);
    }
  }
  return { next, changed };
}

// ─── Install routes ───────────────────────────────────────

/**
 * The install routes' answer before an install starts: 400 `input-invalid` for a value this app cannot take, 400
 * `input-required` with the inputs to ask for when a required one has no value (a reinstall from kept data counts the
 * kept values). Null when the install may start; the engine checks again before it creates anything.
 */
export async function installInputsRefusal(
  manifest: Pick<AppManifest, 'inputs' | 'metadata'>,
  config: { appId: string; inputs?: Record<string, string>; adoptRetainedData?: boolean; subdomain?: string; domain?: string },
): Promise<Response | null> {
  try {
    const stored = config.adoptRetainedData ? await readStoredInputs(config.appId, manifest).catch(() => ({})) : {};
    // The help names the address the app is being installed at, as the dialog shows it.
    const fqdn = `${config.subdomain}.${config.domain}`;
    const help = config.subdomain && config.domain && (manifest.inputs ?? []).some((input) => input.required && input.help)
      ? { url: `https://${fqdn}`, fqdn, subdomain: config.subdomain, name: manifest.metadata.name, domain: config.domain,
        siteName: await import('./platform-env').then((m) => m.getPlatformContext()).then((c) => c.siteName, () => 'YouEye') }
      : undefined;
    planInstallInputs(manifest, config.inputs, stored, 'install', help);
    return null;
  } catch (error) {
    if (error instanceof InputRequiredError) {
      return Response.json({ error: error.message, code: error.code, inputs: error.inputs }, { status: 400 });
    }
    if (error instanceof InputValueError) return Response.json({ error: error.message, code: error.code }, { status: 400 });
    throw error;
  }
}
