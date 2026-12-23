/** Replace domain and public identity together, so identity-label changes compose: for an app whose installed manifest
 * is gone (every other app is rendered again, reconfigure/index.ts `renameRender`).
 * Domain-independent issuer values and unrelated secrets stay unchanged.
 */
export function replacePlatformUrls(value: string, oldDomain: string, newDomain: string, identityOrigins?: [string, string]): string {
  const next = replaceUrlText(value, oldDomain, newDomain);
  if (!identityOrigins) return next;
  const migratedOldOrigin = replaceUrlText(identityOrigins[0], oldDomain, newDomain);
  return replaceUrlText(next, migratedOldOrigin, identityOrigins[1]);
}

function replaceUrlText(value: string, previous: string, next: string): string {
  if (previous === next) return value;
  const replace = (text: string) => text.split(previous).join(next);
  // A resumed change can already contain the target, e.g. when moving to a subdomain of the old name.
  return next.includes(previous) ? value.split(next).map(replace).join(next) : replace(value);
}
