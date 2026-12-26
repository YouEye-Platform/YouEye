/**
 * An OCI app's own environment values under the values its connections set.
 *
 * While a connection sets `KEY`, the container's `environment.KEY` holds the connection's value and
 * `user.youeye.bridge-env-base.KEY` the app's own, as JSON (`null`: the app has none). Disconnecting puts that value
 * back. Whoever writes or compares an app's own values goes through here, so a change of the box's address, language
 * or settings neither overwrites a connection's value nor is undone by the next disconnect.
 */

export const ENVIRONMENT_PREFIX = 'environment.';
export const ENVIRONMENT_BASE_PREFIX = 'user.youeye.bridge-env-base.';

/** The app's own value from its record; undefined when the app has none. */
export function environmentBaseValue(value: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null) return undefined;
    if (typeof parsed === 'string') return parsed;
  } catch {
    // The stored value can contain a secret. Report the record, never its contents.
  }
  throw new Error('Invalid saved connection environment value');
}

/** The app's own environment, by variable name: what the container holds, less what its connections set over it. */
export function ownEnvironment(config: Record<string, string>): Record<string, string> {
  const env = new Map(Object.entries(config)
    .filter(([key]) => key.startsWith(ENVIRONMENT_PREFIX)).map(([key, value]) => [key.slice(ENVIRONMENT_PREFIX.length), value]));
  for (const [key, value] of Object.entries(config)) {
    if (!key.startsWith(ENVIRONMENT_BASE_PREFIX) || !value) continue;
    const name = key.slice(ENVIRONMENT_BASE_PREFIX.length);
    const base = environmentBaseValue(value);
    if (base === undefined) env.delete(name);
    else env.set(name, base);
  }
  return Object.fromEntries(env);
}

/**
 * The write that gives the app `changes` (`environment.*` keys) as its own values, over the container's `config` as it
 * is now: a key a connection sets keeps the connection's value, and the app's own goes under it. Any other key of
 * `changes` stays as it is.
 */
export function ownEnvironmentPatch(config: Record<string, string>, changes: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(changes).map(([key, value]) => {
    const base = key.startsWith(ENVIRONMENT_PREFIX) ? ENVIRONMENT_BASE_PREFIX + key.slice(ENVIRONMENT_PREFIX.length) : '';
    return base && config[base] ? [base, JSON.stringify(value)] : [key, value];
  }));
}
