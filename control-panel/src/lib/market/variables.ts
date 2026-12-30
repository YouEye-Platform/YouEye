/**
 * Variable resolution for app manifests and setup files: replaces `${name}` with values from a
 * `VariableContext`. The names are those of the registry in `app-format/variables.ts`
 * (docs/app-environment.md).
 */

import type { VariableContext } from './types';

const VAR_PATTERN = () => /\$\{([^}]+)\}/g;

/** Why a registry variable that the context left out is unknown at this render. */
const UNAVAILABLE: Record<string, string> = {
  'app.network_cidr': 'the app network lease was not found (or the app has no app network)',
  'app.proxy_address': "the address of YouEye's reverse proxy on the app network is not confirmed (is the proxy running?)",
  'platform.lan_address': "the box's address on the home network is not known",
  'platform.lan_cidr': 'the home network is not known (its size comes from a newer Spine)',
  'remote_access.routes': 'the box\'s address or home network is not known',
};

/**
 * Resolve all ${...} variable references in a string.
 * Throws if a variable cannot be resolved.
 */
export function resolveVariables(template: string, ctx: Partial<VariableContext>): string {
  return template.replace(VAR_PATTERN(), (match, path: string) => {
    const value = resolvePath(path.trim(), ctx);
    if (value === undefined) {
      const reason = UNAVAILABLE[path.trim()];
      throw new Error(reason ? `Unresolved variable: ${match}: ${reason}` : `Unresolved variable: ${match}`);
    }
    return value;
  });
}

/**
 * Resolve variables in all string values of an object (deep).
 * Non-string values are passed through unchanged.
 */
export function resolveVariablesDeep(obj: unknown, ctx: Partial<VariableContext>): unknown {
  if (typeof obj === 'string') {
    return resolveVariables(obj, ctx);
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => resolveVariablesDeep(item, ctx));
  }
  if (obj !== null && typeof obj === 'object') {
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(obj)) {
      result[key] = resolveVariablesDeep(value, ctx);
    }
    return result;
  }
  return obj;
}

/**
 * Resolve variables in a record of string values (environment variables).
 */
export function resolveEnvironment(
  env: Record<string, string>,
  ctx: Partial<VariableContext>
): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    resolved[key] = resolveVariables(value, ctx);
  }
  return resolved;
}

/**
 * Check if a string contains any variable references.
 */
export function hasVariables(str: string): boolean {
  return VAR_PATTERN().test(str);
}

/**
 * Resolve a dotted path against the variable context, walking own properties only.
 * Objects are never stringified.
 */
export function resolvePath(path: string, ctx: unknown): string | undefined {
  const parts = path.split('.');
  if (parts.length < 2) return undefined;

  let current: unknown = ctx;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }

  if (current === undefined || current === null) return undefined;
  if (typeof current === 'object') return undefined;
  return String(current);
}
