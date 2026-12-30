/**
 * What a failed setup step printed: the last lines of an `exec` step's output or of an `http` step's response,
 * bounded and redacted, for the Control Panel log and the install's error. Before, a failing step said only
 * "runuser exited with 1", so a first install that failed once could not be explained afterwards.
 *
 * Redaction follows the diagnostics report's rules (Spine's `supportreport`): every secret value the setup file could
 * hand the step (its `${secret.*}`, `${input.*}`, `${sso.client_secret}`, `${database.password}`, any value under a key that names a
 * secret, values saved from responses under such keys) is replaced wherever it appears, then the shapes a secret takes
 * without the redactor knowing it (PEM blocks, JWTs, bearer and basic credentials, known token prefixes,
 * `password=…` / `"secret": "…"` pairs, `--password …` arguments, credentials in URLs).
 */

export const SETUP_OUTPUT_LIMITS = {
  /** Lines kept from the end of the output. */
  lines: 20,
  /** Characters kept of one line. */
  lineChars: 300,
  /** Characters kept of the whole tail. */
  totalChars: 2000,
  /** Characters of the tail repeated in the error's one-line message. */
  messageChars: 600,
  /** A known secret shorter than this is not searched for (it would match ordinary words). */
  minTerm: 4,
} as const;

const REDACTED = '<redacted>';
const SECRET_KEY = /(password|passwd|passphrase|secret|token|private_?key|api_?key|access_?key|encryption_?key|signing_?key|credential|cookie|authorization|salt|(^|_)(pass|pwd)$)/i;

/** Every secret string in the setup file's scope: values under a secret-naming key, every `secret.*`, database URLs. */
export function secretTerms(scope: unknown): string[] {
  const terms = new Set<string>();
  const walk = (value: unknown, path: string[], depth: number) => {
    if (depth > 8 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      const key = path[path.length - 1] ?? '';
      // The owner's values (`${input.*}`) are API keys and client secrets, and so is everything in a person's vault entry
      // (`${vault.*}`): every one is redacted.
      const secret = path[0] === 'secret' || path[0] === 'input' || path[0] === 'vault' || SECRET_KEY.test(key) || path.some((segment) => SECRET_KEY.test(segment))
        || (key === 'url' && /:\/\/[^/\s:@]+:[^/\s@]+@/.test(value));
      if (secret && value.length >= SETUP_OUTPUT_LIMITS.minTerm) terms.add(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, path, depth + 1));
      return;
    }
    if (typeof value === 'object') {
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) walk(item, [...path, key], depth + 1);
    }
  };
  walk(scope, [], 0);
  // Longest first, so a secret that contains another is replaced whole.
  return [...terms].sort((a, b) => b.length - a.length);
}

const PEM = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g;
const PATTERNS: Array<[RegExp, string]> = [
  [PEM, '<redacted pem>'],
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g, '<redacted jwt>'],
  [/\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1$2${REDACTED}`],
  [/\b(?:hqk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|sk)[_-][A-Za-z0-9_-]{8,}/g, REDACTED],
  // A notification token is part of an address (…/notify/webhook/yena_…), also after an encoded slash.
  [/yen[ap]_[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, `$1$2:${REDACTED}@`],
  // --password value, --client-secret value
  [/(^|\s)(--?[a-z0-9-]*?(?:password|passwd|passphrase|secret|token|api-?key|access-?key|pass|pwd))(\s+)(?!-)(\S+)/gi, `$1$2$3${REDACTED}`],
  // password=value, "client_secret": "value", secret: 'value', --clientsecret=value
  [/([A-Za-z0-9_.-]*(?:token|password|passwd|passphrase|secret|api[_-]?key|access[_-]?key|encryption[_-]?key|signing[_-]?key|credential|cookie|authorization|private[_-]?key|pass|pwd)s?)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    `$1$2${REDACTED}`],
];

/** One line of output with every known secret and every secret shape replaced. */
export function redactSetupText(text: string, terms: readonly string[]): string {
  let result = text;
  for (const term of terms) if (term && result.includes(term)) result = result.split(term).join(REDACTED);
  for (const [pattern, replacement] of PATTERNS) result = result.replace(pattern, replacement);
  return result;
}

/**
 * The bounded, redacted tail of what a step printed: the last `lines` lines of `stdout` then `stderr` (each labelled
 * when both have some), control characters dropped, each line cut at `lineChars`, the whole at `totalChars` (from the
 * end). Empty when it printed nothing.
 */
export function setupOutputTail(output: { stdout?: string; stderr?: string }, terms: readonly string[]): string {
  // Known secrets and PEM blocks may span lines: they go before the split; the shapes of one line after it.
  const whole = (text: string) => {
    let result = text;
    for (const term of terms) if (term && result.includes(term)) result = result.split(term).join(REDACTED);
    return result.replace(PEM, '<redacted pem>');
  };
  // Very long output: its last 64 KiB from a line start (a line cut in two could show half a secret).
  const recent = (text: string) => (text.length > 64 * 1024 ? text.slice(-64 * 1024).replace(/^[^\n]*\n?/, '') : text);
  const lines = (text: string | undefined) => whole(recent(text ?? ''))
    .split(/\r?\n|\r/)
    .map((line) => line.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trimEnd())
    .filter((line) => line.trim() !== '');
  const out = lines(output.stdout);
  const err = lines(output.stderr);
  const both = out.length > 0 && err.length > 0;
  const tail = [...(both ? ['stdout:'] : []), ...out.slice(-SETUP_OUTPUT_LIMITS.lines), ...(both ? ['stderr:'] : []), ...err.slice(-SETUP_OUTPUT_LIMITS.lines)]
    .slice(-SETUP_OUTPUT_LIMITS.lines)
    .map((line) => redactSetupText(line, terms))
    .map((line) => (line.length > SETUP_OUTPUT_LIMITS.lineChars ? `${line.slice(0, SETUP_OUTPUT_LIMITS.lineChars)}…` : line));
  const text = tail.join('\n');
  return text.length > SETUP_OUTPUT_LIMITS.totalChars ? `…${text.slice(-SETUP_OUTPUT_LIMITS.totalChars)}` : text;
}

/** The tail on one line, for an error message the install and the CLI show. */
export function setupOutputSummary(tail: string): string {
  const line = tail.split('\n').filter((part) => !/^(stdout|stderr):$/.test(part)).join(' | ');
  return line.length > SETUP_OUTPUT_LIMITS.messageChars ? `…${line.slice(-SETUP_OUTPUT_LIMITS.messageChars)}` : line;
}

/** A step that failed with output: `output` is the redacted tail (`setupOutputTail`). */
export class SetupOutputError extends Error {
  /** The message without the output (the journal prints the output line by line instead). */
  readonly reason: string;

  constructor(message: string, readonly output: string) {
    super(output ? `${message}: ${setupOutputSummary(output)}` : message);
    this.reason = message;
    this.name = 'SetupOutputError';
  }
}

/** A request failure whose reason contains only the path template and facts about the request. */
export class SetupHttpFailure extends SetupOutputError {
  constructor(readonly method: string, reason: string, readonly statusCode?: number, output = '') {
    super(reason, output);
  }
}

export class SetupStepError extends Error {
  /** The redacted tail of what the step printed, when it printed something. */
  readonly output?: string;
  /** What went wrong in the step, without the file and step number (a failed connection shows it). */
  readonly detail: string;

  constructor(
    readonly file: string, readonly step: number, readonly kind: string, message: string, output?: string,
    readonly httpFailure?: SetupHttpFailure,
  ) {
    super(`${file} step ${step} (${kind}): ${message}`);
    this.name = 'SetupStepError';
    this.detail = message;
    if (output) this.output = output;
  }

  /** Only the unexpanded path and the reason generated by the runner. */
  get safeHttpMessage(): string | undefined {
    if (this.httpFailure) return `${this.file} step ${this.step} (${this.kind}): ${this.httpFailure.reason}`;
  }
}
