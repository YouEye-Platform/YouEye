import type { AppManifest, VariableContext } from './types';
import { resolveVariables } from './variables';

const protectedPath = /^(?:database|sso|identity|youeye|ai)\./;

/** An update's context: set when the installed environment holds a value from `${ai.*}` (AI Settings were on). */
type UpdateContext = Partial<VariableContext> & { aiInstalled?: true };

/** Recover chosen credentials/settings from the old declared environment, never
 * minting an integration token or replacing a secret with a canonical default. */
export function updateConfigurationContext(
  old: AppManifest, environments: Record<string, Record<string, string>>,
  canonical: Partial<VariableContext>,
): Partial<VariableContext> {
  const context = structuredClone(canonical);
  const seen = new Map<string, string>();
  for (const spec of old.containers) {
    const declarations = { ...(spec.primary ? old.env_mapping : {}), ...spec.environment };
    for (const [key, template] of Object.entries(declarations)) {
      const path = /^\$\{([A-Za-z_][A-Za-z0-9_.]*)\}$/.exec(template)?.[1];
      const value = environments[spec.name]?.[key];
      // Also a value made from `${ai.*}` and more (`Bearer ${ai.api_key}`), which cannot be taken back into the context.
      if (value && /\$\{\s*ai\./.test(template)) (context as UpdateContext).aiInstalled = true;
      if (!path || !protectedPath.test(path) || value === undefined) continue;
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
 * AI Settings are off for the app: the installed environment holds no value from `${ai.*}`. An update's canonical
 * context has AI off, so every `${ai.*}` value it holds was installed; with AI Settings on the app's environment holds
 * them (turning them on refuses an app without an environment mapping from `${ai.*}`, and no value it writes is
 * empty).
 * Then every `${ai.*}` is empty by design, as an install with AI Settings off renders it (docs/app-environment.md),
 * never a missing credential: a release that adds a variable from `${ai.*}` (Open WebUI 0.14.0's
 * SYSTEM_MODEL_EXTERNAL), or adds `ai:` itself, updates with it empty, and the owner can turn AI Settings on later.
 */
function aiSettingsOff(ctx: UpdateContext): boolean {
  return !ctx.aiInstalled && Object.values(ctx.ai ?? {}).every((value) => !value);
}

export function resolveUpdateTemplate(template: string, ctx: Partial<VariableContext>): string {
  // Empty bootstrap defaults are insufficient evidence for a new credential.
  // Existing empty optional mappings remain valid by retaining them unchanged.
  for (const match of template.matchAll(/\$\{([^}]+)\}/g)) {
    const path = match[1].trim();
    if (path.startsWith('ai.') && aiSettingsOff(ctx)) continue;
    if (protectedPath.test(path) && resolveVariables(match[0], ctx) === '') {
      throw new Error('Update requires an unavailable installed credential or setting');
    }
  }
  return resolveVariables(template, ctx);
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
      next[key] = current[key];
    } else {
      next[key] = resolveUpdateTemplate(template, context);
    }
  }
  return next;
}
