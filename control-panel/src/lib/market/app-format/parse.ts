/**
 * The one parser for app formats. YAML is read with aliases refused, duplicate keys refused,
 * a 1 MiB cap and `__proto__`/`constructor`/`prototype` keys refused anywhere.
 *
 * - Strict (default): schema, image pinning and every `${…}` checked against the variable
 *   registry for the place it is used in.
 * - Lenient (frozen installed copies): structure only; no variable or pinning checks.
 */

import { isMap, isScalar, isSeq, parseDocument, type Node as YAMLNode } from 'yaml';
import type { z } from 'zod/v4';
import {
  AppSchema, BundleSchema, CatalogSchema, PINNED_IMAGE, SetupSchema,
  type AppDocument, type BundleDocument, type CatalogDocument, type SetupDocument,
} from './schema';
import { checkVariable, isConnectPurpose, variableReferences, type VariableScope } from './variables';

export const MAX_DOCUMENT_BYTES = 1024 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class AppFormatError extends Error {
  readonly issues: string[];
  constructor(what: string, issues: string[]) {
    super(`${what}: ${issues.slice(0, 8).join('; ')}${issues.length > 8 ? ` (+${issues.length - 8} more)` : ''}`);
    this.name = 'AppFormatError';
    this.issues = issues;
  }
}

export interface ParseOptions {
  /** Frozen installed copies: structure only. */
  lenient?: boolean;
  /** Tests and development only: accept image tags that are not digest-pinned. */
  allowUnpinned?: boolean;
  /**
   * The manifest comes from a market (or a URL): a native app (`source:`) must name its package (`source.package`),
   * because the box installs and updates it from exactly that file.
   */
  market?: boolean;
}

/** Safe YAML (or JSON, which is YAML) to plain data. */
export function readYAML(text: string, what = 'document'): unknown {
  if (typeof text !== 'string') throw new AppFormatError(what, ['is not text']);
  if (Buffer.byteLength(text, 'utf8') > MAX_DOCUMENT_BYTES) throw new AppFormatError(what, ['is larger than 1 MiB']);
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false, merge: false });
  if (doc.errors.length > 0) throw new AppFormatError(what, doc.errors.map((error) => error.message.split('\n')[0]));
  const forbidden: string[] = [];
  const visit = (node: unknown, path: string) => {
    if (isMap(node)) {
      for (const pair of node.items) {
        const key = isScalar(pair.key) ? String(pair.key.value) : '';
        if (FORBIDDEN_KEYS.has(key)) forbidden.push(`${path || '<root>'}: key "${key}" is not allowed`);
        visit(pair.value, path ? `${path}.${key}` : key);
      }
    } else if (isSeq(node)) {
      node.items.forEach((item, index) => visit(item, `${path}[${index}]`));
    }
  };
  visit(doc.contents as YAMLNode | null, '');
  if (forbidden.length > 0) throw new AppFormatError(what, forbidden);
  try {
    return doc.toJS({ maxAliasCount: 0 });
  } catch (error) {
    throw new AppFormatError(what, [error instanceof Error ? error.message : 'YAML aliases are not allowed']);
  }
}

function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => `${issue.path.length ? issue.path.join('.') : '<root>'}: ${issue.message}`);
}

function validate<T>(schema: z.ZodType<T>, raw: unknown, what: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new AppFormatError(what, formatIssues(result.error));
  return result.data;
}

/** Every string value under `value`, with its path; `x-` keys and the listing are skipped. */
function* strings(value: unknown, path: string): Generator<[string, string]> {
  if (typeof value === 'string') {
    yield [path, value];
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* strings(item, `${path}[${index}]`);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key.startsWith('x-') || (path === '' && key === 'listing')) continue;
      // Keys of free-form maps may hold variables too (rare, but checked).
      yield* strings(key.includes('${') ? key : undefined, path ? `${path}.${key}` : key);
      yield* strings(item, path ? `${path}.${key}` : key);
    }
  }
}

/**
 * Where an app document may use `${input.<name>}` and `${access.youeye_sign_in}`: what a change in Settings renders
 * again (env, `command`, file templates). Setup files may use an input anywhere; connect files never (variables.ts).
 */
const INPUT_PLACES = /^(?:(?:sso|ai|smtp)\.)?env\.[^.[]+$|^(?:(?:sidecars|jobs)\[\d+\]\.)?(?:env\.[^.[]+|command\[\d+\])$|^files\[\d+\]\.template$/;

/** Names a change in Settings (or of the box's address) renders again: only in INPUT_PLACES. */
const RENDERED_AGAIN = /^(input|access|remote_access)\.|^platform\.lan_/;

function checkVariables(value: unknown, scope: VariableScope): string[] {
  const issues: string[] = [];
  for (const [path, text] of strings(value, '')) {
    for (const name of variableReferences(text)) {
      if (scope.setupFor === undefined && /^remote_access\./.test(path)) {
        issues.push(`${path}: remote_access: is read as written, with no variables`);
        continue;
      }
      if (scope.setupFor === undefined && RENDERED_AGAIN.test(name) && !INPUT_PLACES.test(path)) {
        issues.push(`${path || '<root>'}: \${${name}} works only in env, command and files[].template`);
        continue;
      }
      // A job runs on its own schedule with what it was given: the sign-in switch renders the app and its sidecars.
      if (scope.setupFor === undefined && /^(access|remote_access)\.|^platform\.lan_/.test(name) && /^jobs\[/.test(path)) {
        issues.push(`${path}: \${${name}} works only in the app's and its sidecars' env, command and files[].template, not a job's`);
        continue;
      }
      const problem = checkVariable(name, scope);
      if (problem) issues.push(`${path || '<root>'}: ${problem}`);
    }
  }
  return issues;
}

/**
 * The `connects` entry a connect file belongs to: the entry that names the file (`setup:`) for the file's peer
 * (`connect:<app>`) or type (`connect-type:<type>`). Undefined for other files, and for a file no entry names.
 */
export function connectEntryOf(app: AppDocument, setupFor: string | undefined, name?: string): NonNullable<AppDocument['connects']>[number] | undefined {
  if (!setupFor || !isConnectPurpose(setupFor)) return undefined;
  const matches = (connect: NonNullable<AppDocument['connects']>[number]) => (setupFor.startsWith('connect-type:')
    ? connect.type === setupFor.slice('connect-type:'.length) : connect.app === setupFor.slice('connect:'.length));
  const entries = (app.connects ?? []).filter(matches);
  return entries.find((connect) => name !== undefined && connect.setup === name) ?? entries.find((connect) => connect.setup) ?? entries[0];
}

export function variableScope(app: AppDocument, setupFor?: string, name?: string): VariableScope {
  const entry = connectEntryOf(app, setupFor, name);
  return {
    sidecars: new Map((app.sidecars ?? []).map((sidecar) => [sidecar.name, { port: sidecar.port }])),
    database: Boolean(app.database && app.database !== 'none'),
    sso: Boolean(app.sso),
    smtp: Boolean(app.smtp),
    ai: Boolean(app.ai),
    exec: Boolean(app.exec?.length),
    gateBypass: Boolean(app.gate_bypass?.length),
    ...(app.remote_access ? { remoteAccess: { exitNode: app.remote_access.exit_node === true } } : {}),
    gpu: appAsksGpu(app),
    inputs: new Set(Object.keys(app.inputs ?? {})),
    routes: new Set((app.routes ?? []).map((route) => route.name)),
    setupFor,
    ...(entry ? { connect: { link: entry.link === true, ...(entry.type ? { type: entry.type } : {}) } } : {}),
  };
}

// ─── Public parsers ───────────────────────────────────────

export function parseApp(text: string, options: ParseOptions = {}): AppDocument {
  const app = validate(AppSchema, readYAML(text, 'youeye-app.yaml'), 'youeye-app.yaml');
  if (options.lenient) return app;
  const issues: string[] = [];
  const images: Array<[string, string | undefined]> = [
    ['image', app.image],
    ...(app.sidecars ?? []).map((sidecar, index): [string, string | undefined] => [`sidecars[${index}].image`, sidecar.image]),
    ...(app.sidecars ?? []).flatMap((sidecar, index) => Object.entries(sidecar.gpu?.images ?? {})
      .map(([vendor, image]): [string, string | undefined] => [`sidecars[${index}].gpu.images.${vendor}`, image as string | undefined])),
    ...(app.jobs ?? []).map((job, index): [string, string | undefined] => [`jobs[${index}].image`, job.image]),
  ];
  if (!options.allowUnpinned) {
    for (const [path, image] of images) {
      if (image && !PINNED_IMAGE.test(image)) issues.push(`${path}: image must be pinned by digest (@sha256:…)`);
    }
  }
  if (options.market && app.source && !app.source.package) {
    issues.push('source.package: a native app from a market names its package (url, sha256 and size of its standalone.tar)');
  }
  issues.push(...checkVariables(app, variableScope(app)));
  // The YouEye sign-in switch turns the app's own login off and on: a manifest with the list says how.
  if (app.gate_bypass?.length && ![...strings(app, '')].some(([path, text]) => INPUT_PLACES.test(path)
    && variableReferences(text).includes('access.youeye_sign_in'))) {
    issues.push('gate_bypass: the app turns its own login off with ${access.youeye_sign_in} (env, command or files[].template), '
      + 'or the YouEye sign-in switch would change nothing');
  }
  if (app.api_key && !appSecretNames(app).has(app.api_key.secret)) {
    issues.push(`api_key.secret: "${app.api_key.secret}" is not a secret of this app (declare it under secrets: or use \${secret.${app.api_key.secret}})`);
  }
  if (issues.length > 0) throw new AppFormatError('youeye-app.yaml', issues);
  return app;
}

/** The secrets a manifest declares (`secrets:`, `credentials[].password`) or uses (`${secret.<name>}`). */
export function appSecretNames(app: AppDocument): Set<string> {
  const names = new Set<string>(Object.keys(app.secrets ?? {}));
  for (const credential of app.credentials ?? []) names.add(credential.password);
  for (const [, text] of strings(app, '')) {
    for (const name of variableReferences(text)) {
      const match = /^secret\.([a-z0-9_]{1,40})$/.exec(name);
      if (match) names.add(match[1]);
    }
  }
  return names;
}

export interface ParseSetupOptions extends ParseOptions {
  /** The app the setup file belongs to; required for variable checks in strict mode. */
  app?: AppDocument;
  /** File name for messages, e.g. `setup/sso.yaml`. */
  name?: string;
}

export function parseSetup(text: string, options: ParseSetupOptions = {}): SetupDocument {
  const what = options.name ?? 'setup file';
  const setup = validate(SetupSchema, readYAML(text, what), what);
  if (options.lenient) return setup;
  const issues: string[] = [];
  if (options.app) {
    const scope = variableScope(options.app, setup.for, options.name);
    issues.push(...checkVariables({ steps: setup.steps, remove: setup.remove }, scope));
    const containers = new Set(['main', ...(options.app.sidecars ?? []).map((sidecar) => sidecar.name)]);
    const steps = [...setup.steps, ...(setup.remove ?? [])];
    for (const step of steps) {
      const container = 'restart' in step ? step.restart
        : 'http' in step ? step.http.container
          : 'exec' in step ? step.exec.container
            : 'file' in step ? step.file.container
              : 'wait' in step ? step.wait.container : undefined;
      if (container && !containers.has(container)) issues.push(`${what}: unknown container "${container}"`);
      if ('http' in step && step.http.target === 'peer' && !isConnectPurpose(setup.for)) {
        issues.push(`${what}: target: peer is only allowed in connect files`);
      } else if ('http' in step && step.http.target === 'peer' && scope.connect?.link) {
        issues.push(`${what}: target: peer is not allowed in a link's file (link: true): it makes no network path between the apps`);
      }
    }
  }
  for (const step of [...setup.steps, ...(setup.remove ?? [])]) {
    if ('http' in step && typeof step.http.body === 'string' && step.http.body.includes('${')) {
      // Raw interpolation into a text body breaks it when a value holds " or \ (a generated password can).
      issues.push(`${what}: a text body must not use \${…}; use form: (form-encoded) or a structured body (JSON)`);
    }
  }
  if (issues.length > 0) throw new AppFormatError(what, issues);
  return setup;
}

export function parseBundle(text: string): BundleDocument {
  return validate(BundleSchema, readYAML(text, 'bundle.yaml'), 'bundle.yaml');
}

export function parseCatalog(text: string): CatalogDocument {
  return validate(CatalogSchema, readYAML(text, 'catalog.yaml'), 'catalog.yaml');
}

// ─── App package (manifest + setup files) ─────────────────

export interface AppSource {
  /** `youeye-app.yaml` text. */
  manifest: string;
  /** Setup file name (`setup/<name>.yaml`) → text. */
  setups?: Record<string, string>;
}

export interface ParsedApp {
  app: AppDocument;
  /** Raw data (for the digest). */
  raw: unknown;
  setups: Array<{ name: string; setup: SetupDocument; raw: unknown }>;
  source: { manifest: string; setups: Record<string, string> };
}

/** Setup files for purposes other than connections are named after their purpose. */
export const PURPOSE_SETUP_FILES = ['setup/sso.yaml', 'setup/install.yaml', 'setup/url-change.yaml'] as const;
/** `for: gpu`: only for an app whose manifest has `gpu:` (an older box never fetches it). */
export const GPU_SETUP_FILE = 'setup/gpu.yaml';

/** The app or one of its sidecars says `gpu:`. */
export function appAsksGpu(app: Pick<AppDocument, 'gpu' | 'sidecars'>): boolean {
  return Boolean(app.gpu || (app.sidecars ?? []).some((sidecar) => sidecar.gpu));
}

/**
 * Every setup file an app can have: `setup/<for>.yaml` for sso, install and url-change,
 * plus the files its `connects[].setup` name. Sources that cannot list folders fetch these.
 */
export function setupFileNames(app: AppDocument): string[] {
  const names = new Set<string>(PURPOSE_SETUP_FILES);
  if (appAsksGpu(app)) names.add(GPU_SETUP_FILE);
  for (const connect of app.connects ?? []) if (connect.setup) names.add(connect.setup);
  return [...names];
}

/**
 * Parse an app with its setup files and check the references between them:
 * a `for: sso|install|url-change` file is named `setup/<for>.yaml`; a `for: connect:<app>`
 * file is named by a `connects[].setup` for that app; no other files exist.
 */
export function parseAppSource(source: AppSource, options: ParseOptions = {}): ParsedApp {
  const app = parseApp(source.manifest, options);
  const raw = readYAML(source.manifest, 'youeye-app.yaml');
  const setupTexts = source.setups ?? {};
  const issues: string[] = [];
  const setups: ParsedApp['setups'] = [];
  for (const name of Object.keys(setupTexts).sort()) {
    if (!/^setup\/[a-z0-9][a-z0-9-]{0,62}\.yaml$/.test(name)) {
      issues.push(`${name}: setup files are named setup/<name>.yaml`);
      continue;
    }
    const setup = parseSetup(setupTexts[name], { ...options, app, name });
    if (setup.for.startsWith('connect:')) {
      const peer = setup.for.slice('connect:'.length);
      if (!(app.connects ?? []).some((connect) => connect.setup === name && connect.app === peer)) {
        issues.push(`${name}: no connects entry for app "${peer}" names this file`);
      }
    } else if (setup.for.startsWith('connect-type:')) {
      const type = setup.for.slice('connect-type:'.length);
      if (!(app.connects ?? []).some((connect) => connect.setup === name && connect.type === type)) {
        issues.push(`${name}: no connects entry of type "${type}" names this file`);
      }
    } else if (name !== `setup/${setup.for}.yaml`) {
      issues.push(`${name}: a for: ${setup.for} file is named setup/${setup.for}.yaml`);
    } else if (setup.for === 'gpu' && !appAsksGpu(app)) {
      issues.push(`${name}: a for: gpu file needs gpu: in the manifest (on the app or a sidecar)`);
    }
    setups.push({ name, setup, raw: readYAML(setupTexts[name], name) });
  }
  for (const [index, connect] of (app.connects ?? []).entries()) {
    if (connect.setup && !setups.some((item) => item.name === connect.setup)) {
      issues.push(`connects[${index}].setup: ${connect.setup} does not exist`);
    }
    // One file per entry: a file's checks (a link's file has no network path) follow the entry that names it.
    if (!options.lenient && connect.setup && (app.connects ?? []).findIndex((other) => other.setup === connect.setup) !== index) {
      issues.push(`connects[${index}].setup: ${connect.setup} is named by another connects entry too`);
    }
  }
  if (issues.length > 0) throw new AppFormatError(app.id, issues);
  return { app, raw, setups, source: { manifest: source.manifest, setups: { ...setupTexts } } };
}

/** Fetch an app's setup files with `read` (null when a file does not exist) and parse it all. */
export async function readAppSource(
  manifest: string,
  read: (name: string) => Promise<string | null>,
  options: ParseOptions = {},
): Promise<ParsedApp> {
  const app = parseApp(manifest, options);
  const setups: Record<string, string> = {};
  for (const name of setupFileNames(app)) {
    const text = await read(name);
    if (text !== null) setups[name] = text;
  }
  return parseAppSource({ manifest, setups }, options);
}
