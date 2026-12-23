/**
 * What the market generator (`scripts/market-build.ts`) says about one app's source beyond the box's own parser: the
 * market-strict parse (`market: true`), the fields newer than the oldest reader a market serves (`requiresProblems`),
 * and the home-network sign-in rule (`lanProblems`). An admin's AI agent asks it (`validate_app_manifest`) before an
 * app goes to a market; the generator uses the same rules for every app it builds.
 */
import { compileApp } from './app-format/compile';
import { AppFormatError, parseAppSource, type AppSource } from './app-format/parse';
import { OLDEST_MARKET_READER, requiresProblems } from './app-format/since';
import { gateOnlyReason } from './public-access';
import { householdFolderUse, type HouseholdDictionary } from './household-dictionary';

/** A market app's id (its folder name in a market repository). */
export const MARKET_APP_ID = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * An app on the home network (`lan:`) is reached there by its own address, past the YouEye gate: it must have
 * its own sign-in (`sso:`, `credentials:` or `public_access: true`) and must not take the person from the gate's login
 * header (the box applies the same rule, `gateOnlyReason`, and never gives a gate-only app a LAN NIC).
 */
export function lanProblems(app: ReturnType<typeof compileApp>): string[] {
  if (!app.lan) return [];
  const reason = gateOnlyReason(app, true);
  if (!reason) return [];
  return [reason === 'login-header'
    ? 'lan: an app on the home network cannot take the signed-in person from the gate\'s login header (X-YouEye-…): its own address there skips the gate'
    : 'lan: an app on the home network needs its own sign-in (sso:, credentials: or public_access: true): its own address there skips the YouEye gate'];
}

/**
 * An app's household folders against its market's dictionary (catalog.yaml `spaces:` and `folders:`): every kind it
 * declares is in `folders`, a `shared:` mount of a space of `spaces` is granted by that space's `whole` list, and a
 * folder has a path unless its container mounts its space whole. The box refuses the install with the same sentences.
 */
export function folderProblems(app: ReturnType<typeof compileApp>, dictionary: HouseholdDictionary): string[] {
  return householdFolderUse({ id: app.metadata.id, containers: app.containers }, dictionary).problems.map((line) => `folders: ${line}`);
}

/**
 * The generator's findings for one app's source, as one list of lines (empty: a market would take it). With the
 * market's dictionary, its household folders too (`folderProblems`).
 */
export function marketFindings(source: AppSource, dictionary?: HouseholdDictionary): string[] {
  let parsed: ReturnType<typeof parseAppSource>;
  let compiled: ReturnType<typeof compileApp>;
  try {
    parsed = parseAppSource({ manifest: source.manifest, setups: source.setups ?? {} }, { market: true });
    compiled = compileApp(parsed);
  } catch (error) {
    if (error instanceof AppFormatError) return error.issues.map((issue) => `${error.message.split(':')[0]}: ${issue}`);
    return [error instanceof Error ? error.message : String(error)];
  }
  const problems: string[] = [];
  if (!MARKET_APP_ID.test(parsed.app.id)) problems.push(`id "${parsed.app.id}" is not a market app id ([a-z][a-z0-9-], at most 32)`);
  problems.push(...requiresProblems(parsed, OLDEST_MARKET_READER));
  problems.push(...lanProblems(compiled));
  if (dictionary) problems.push(...folderProblems(compiled, dictionary));
  return problems;
}
