/**
 * YouEye ID's name: the title of its sign-in pages. Setup stores `identity.name` in youeye.yaml (`<server name> ID`
 * unless the owner typed another); Title Studio changes it through the reconfigure path. Safe for the browser.
 */

/** The longest server name (64 characters) with " ID": the name setup and a rename give YouEye ID always fits. */
export const IDENTITY_NAME_MAX_LENGTH = 64 + ' ID'.length;

/** The name YouEye ID shows: `identity.name` when it has one, else `<server name> ID`. */
export function effectiveIdentityName(identityName: unknown, siteName: unknown): string {
  if (typeof identityName === 'string' && identityName.trim()) return identityName.trim();
  return `${typeof siteName === 'string' && siteName ? siteName : 'YouEye'} ID`;
}

/** Why `name` cannot be YouEye ID's name, or null when it can. Counted in code points, after trimming. */
export function identityNameProblem(name: string): string | null {
  const length = [...name.trim()].length;
  if (length < 1 || length > IDENTITY_NAME_MAX_LENGTH) {
    return `YouEye ID's name must be 1 to ${IDENTITY_NAME_MAX_LENGTH} characters`;
  }
  return null;
}

/**
 * youeye.yaml's `identity` block with YouEye ID's new name: Spine keeps `identity` as one block, so the whole of it
 * goes back, its other keys kept.
 */
export function identityWithName(current: unknown, name: string): Record<string, unknown> {
  const block = current && typeof current === 'object' && !Array.isArray(current) ? current as Record<string, unknown> : {};
  return { ...block, provider: 'youeye-id', name: name.trim() };
}
