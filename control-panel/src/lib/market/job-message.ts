/**
 * The one line a job may show a person when it fails (`youeye-message: <text>`, docs/app-manifest.md "Jobs"). All
 * other output of a job stays in its result. An older YouEye takes the line for output like any other.
 */
import type { AppManifest, JobSpec, VariableContext } from './types';
import { sanitiseText } from './safe-text';
import { resolvePath } from './variables';
import { variableReferences } from './app-format/variables';

const MARK = 'youeye-message: ';
const MAX_LENGTH = 200;
/** A shorter value is no secret worth the name, and would be found in ordinary words. */
const SHORTEST_SECRET = 8;

/** The variables whose value is a secret or holds one. */
const SECRET_VARIABLE = /^(?:secret\..+|vault\..+|database\.(?:password|url)|sso\.client_secret|smtp\.password|ai\.api_key|youeye\.app_token|(?:peer|self)\.api_key)$/;

/** The values from secrets and credentials that a job gets, in its environment or its command. */
export function jobSecrets(manifest: Pick<AppManifest, 'inputs'>, job: Pick<JobSpec, 'environment' | 'command'>, ctx: Partial<VariableContext>): string[] {
  const secretInputs = new Set((manifest.inputs ?? []).filter((input) => input.secret).map((input) => `input.${input.name}`));
  const found = new Set<string>();
  for (const name of [...Object.values(job.environment), ...(job.command ?? [])].flatMap(variableReferences)) {
    if (!SECRET_VARIABLE.test(name) && !secretInputs.has(name)) continue;
    const value = resolvePath(name, ctx);
    if (!value) continue;
    found.add(value);
    // A database address holds its password, as it is or percent-encoded.
    const password = /^[a-z][a-z0-9+.-]*:\/\/[^/@]*?:([^/@]*)@/i.exec(value)?.[1];
    if (password) {
      found.add(password);
      try { found.add(decodeURIComponent(password)); } catch { /* as it is */ }
    }
  }
  return [...found].filter((value) => value.length >= SHORTEST_SECRET);
}

/** The last `youeye-message: ` line of a job's whole output, as a person may read it; undefined when there is none. */
export function jobMessage(output: { stdout: string; stderr: string }, secrets: readonly string[]): string | undefined {
  const line = [output.stdout, output.stderr].flatMap((text) => text.split(/\r?\n|\r/)).filter((text) => text.startsWith(MARK)).pop();
  if (line === undefined) return undefined;
  const text = line.slice(MARK.length)
    // Terminal colours, control characters and marks that turn the reading direction are no part of a sentence.
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  if (secrets.some((secret) => secret.length >= SHORTEST_SECRET && (line.includes(secret) || text.includes(secret)))) return undefined;
  return Array.from(sanitiseText(text) ?? '').slice(0, MAX_LENGTH).join('').trim() || undefined;
}

/** "The job page failed: <its own line>", or without a line only the job's name. */
export function jobFailedMessage(job: string, message?: string): string {
  return message ? `The job ${job} failed: ${message}` : `The job ${job} failed`;
}
