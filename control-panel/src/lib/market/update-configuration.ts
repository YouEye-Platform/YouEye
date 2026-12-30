import type { AppManifest, InstallMetadata, VariableContext } from './types';
import { isAIJobVariable } from './ai-jobs';
import { resolveVariables } from './variables';

const protectedPath = /^(?:database|sso|identity|youeye|ai)\./;
/**
 * Values derived from the app's client, never chosen: its issuer and discovery address follow the client's issuer
 * kind (`sso.public_issuer`, identity/issuer.ts), so an update renders them fresh from the client instead of taking
 * them from the old environment (a release that sets or clears `public_issuer` moves them; tokens carry the new one).
 */
const derivedPath = /^sso\.(?:issuer|discovery_url)$/;

/**
 * An update's context. `aiOn`: AI Settings are on for the app (`aiSettingsOn`, else what its environment holds).
 * `signInOff`: the app has no YouEye ID sign-in and the update gives it none (`withSignInOff`).
 */
type UpdateContext = Partial<VariableContext> & { aiOn?: boolean; signInOff?: true };

/**
 * The app has no YouEye ID sign-in after this update (never turned on, turned off, or its sign-in needs a setup file):
 * every `${sso.*}` value is empty by design, as an install with sign-in off renders it, never a missing credential.
 * A release that adds `sso:` or a variable from it updates the app with it empty; the owner turns sign-in on later.
 */
export function withSignInOff(context: Partial<VariableContext>): Partial<VariableContext> {
  return { ...context, signInOff: true } as UpdateContext;
}

/**
 * Whether AI Settings are on for an installed app, from its install record. A connection counts whatever its state:
 * turned off later, the app keeps its key and its values (managed-ai.ts). undefined: a connection was being made when
 * the Control Panel stopped, so only the app's environment can tell.
 */
export function aiSettingsOn(meta: Pick<InstallMetadata, 'aiConnection' | 'aiConnectionPending'>): boolean | undefined {
  if (meta.aiConnection) return true;
  return meta.aiConnectionPending ? undefined : false;
}

/**
 * Whether an installed value holds something in its template's `${ai.*}` places. A value may hold fixed text beside
 * them (Collabora's `extra_params`), so it is not empty with AI Settings off; and its other variables may have another
 * value by now (an address), so only the `${ai.*}` places count.
 */
function holdsAIValue(template: string, installed: string): boolean {
  if (!/\$\{\s*ai\./.test(template)) return false;
  const off = template.trim().split(/(\$\{[^}]+\})/).map((part, index) => index % 2 === 0
    ? part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : /^\$\{\s*ai\./.test(part) ? '' : '[^]*').join('');
  return !new RegExp(`^\\s*${off}\\s*$`).test(installed);
}

/**
 * Recover chosen credentials/settings from the old declared environment, never
 * minting an integration token or replacing a secret with a canonical default.
 * `aiOn`: whether AI Settings are on (`aiSettingsOn`); undefined: read from the environment.
 */
export function updateConfigurationContext(
  old: AppManifest, environments: Record<string, Record<string, string>>,
  canonical: Partial<VariableContext>, normalize?: (path: string, value: string) => string | null,
  aiOn?: boolean,
): Partial<VariableContext> {
  const context = structuredClone(canonical) as UpdateContext;
  context.aiOn = aiOn ?? false;
  const seen = new Map<string, string>();
  for (const spec of old.containers) {
    const declarations = { ...(spec.primary ? old.env_mapping : {}), ...spec.environment };
    for (const [key, template] of Object.entries(declarations)) {
      const path = /^\$\{([A-Za-z_][A-Za-z0-9_.]*)\}$/.exec(template)?.[1];
      const installed = environments[spec.name]?.[key];
      // Also a value made from `${ai.*}` and more (`Bearer ${ai.api_key}`), which cannot be taken back into the context.
      if (aiOn === undefined && installed && holdsAIValue(template, installed)) context.aiOn = true;
      if (!path || !protectedPath.test(path) || derivedPath.test(path) || installed === undefined) continue;
      // What the app was given is in its install record (`withAIModels`), never read back from a container.
      if (isAIJobVariable(path)) continue;
      const value = normalize ? normalize(path, installed) : installed;
      if (value === null) continue;
      if (seen.has(path) && seen.get(path) !== value) throw new Error('Installed environment has inconsistent credential context');
      seen.set(path, value);
      const parts = path.split('.');
      let parent = context as Record<string, unknown>;
      for (const part of parts.slice(0, -1)) {
        if (['__proto__', 'constructor', 'prototype'].includes(part)) throw new Error('Invalid update variable');
        if (!parent[part] || typeof parent[part] !== 'object') parent[part] = {};
        parent = parent[part] as Record<string, unknown>;
      }
      const field = parts.at(-1)!;
      if (['__proto__', 'constructor', 'prototype'].includes(field)) throw new Error('Invalid update variable');
      parent[field] = value;
    }
  }
  return context;
}

/**
 * AI Settings are off for the app (`aiSettingsOn`), and nothing in its environment came from `${ai.*}`.
 * Then every `${ai.*}` is empty by design, as an install with AI Settings off renders it (docs/app-environment.md),
 * never a missing credential: a release that adds a variable from `${ai.*}` (Open WebUI 0.14.0's
 * SYSTEM_MODEL_EXTERNAL), or adds `ai:` itself, updates with it empty, and the owner can turn AI Settings on later.
 */
function aiSettingsOff(ctx: UpdateContext): boolean {
  return !ctx.aiOn && Object.values(ctx.ai ?? {}).every((value) => !value);
}

export function resolveUpdateTemplate(template: string, ctx: Partial<VariableContext>): string {
  // Empty bootstrap defaults are insufficient evidence for a new credential.
  // Existing empty optional mappings remain valid by retaining them unchanged.
  for (const match of template.matchAll(/\$\{([^}]+)\}/g)) {
    const path = match[1].trim();
    if (path.startsWith('ai.') && aiSettingsOff(ctx)) continue;
    // A job the app was not given (no image model, say): empty by design. Its address, key and chat names are not.
    if (isAIJobVariable(path)) continue;
    if (path.startsWith('sso.') && (ctx as UpdateContext).signInOff) continue;
    if (protectedPath.test(path) && resolveVariables(match[0], ctx) === '') {
      throw new Error('Update requires an unavailable installed credential or setting');
    }
  }
  return resolveVariables(template, ctx);
}

/**
 * Refuses an update that needs an AI value the box cannot give (AI Settings on, the app's key unreadable), before it
 * changes anything: `updateEnvironment` and the config files would find it only once the app is stopped.
 */
export function assertAIValues(old: AppManifest, target: AppManifest, ctx: Partial<VariableContext>): void {
  const templates = (target.configFiles ?? []).map((file) => file.template);
  for (const spec of target.containers) {
    const before = old.containers.find((container) => container.name === spec.name);
    const installed = { ...(before?.primary ? old.env_mapping : {}), ...before?.environment };
    for (const [key, template] of Object.entries({ ...(spec.primary ? target.env_mapping : {}), ...spec.environment })) {
      if (template !== installed[key]) templates.push(template);
    }
    templates.push(...[spec.command ?? []].flat());
  }
  for (const template of templates) {
    for (const [reference] of template.matchAll(/\$\{\s*ai\.[^}]+\}/g)) resolveUpdateTemplate(reference, ctx);
  }
}

/**
 * An installed value from `${sso.issuer}` or `${sso.discovery_url}` is rendered again when the update knows the app's
 * client (every protected value of the template is there); otherwise it is kept as installed (sign-in off: empty).
 */
function rendersFresh(template: string, context: Partial<VariableContext>): boolean {
  const paths = [...template.matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1].trim());
  return paths.some((path) => derivedPath.test(path))
    && paths.filter((path) => protectedPath.test(path)).every((path) => resolveVariables(`\${${path}}`, context) !== '');
}

export function updateEnvironment(
  oldDeclarations: Record<string, string>, targetDeclarations: Record<string, string>,
  current: Record<string, string>, context: Partial<VariableContext>,
): Record<string, string> {
  const next = { ...current };
  for (const key of Object.keys(oldDeclarations)) {
    if (!Object.hasOwn(targetDeclarations, key)) delete next[key];
  }
  for (const [key, template] of Object.entries(targetDeclarations)) {
    if (template === oldDeclarations[key] && /\$\{(?:database|sso|identity|youeye|ai)\./.test(template)) {
      // Unchanged and not installed: the feature is off (AI Settings off at install, say). Keep it off; an update
      // never mints a credential.
      if (!Object.hasOwn(current, key)) { delete next[key]; continue; }
      next[key] = rendersFresh(template, context) ? resolveVariables(template, context) : current[key];
    } else {
      next[key] = resolveUpdateTemplate(template, context);
    }
  }
  return next;
}
