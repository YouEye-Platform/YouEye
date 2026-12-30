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
  API_AUTH, API_TOOL_CHANGE_METHODS, AppSchema, FrozenAppSchema, MAX_AGENT_TOOL_NAME, MAX_API_TOOLS_BYTES, BundleSchema, CatalogSchema, PINNED_IMAGE, SetupSchema,
  type AppDocument, type BundleDocument, type CatalogDocument, type KeepSpec, type SetupDocument, type SetupStep,
} from './schema';
import { checkVariable, isConnectPurpose, isPersonPurpose, variableReferences, type VariableScope } from './variables';
import { MIN_PASSWORD_LENGTH } from './sign-in';
import { driveProblems } from './drive';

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

/**
 * Every string value under `value`, with its path; `x-` keys, the listing and `drive:` (its own variables, checked by
 * `driveProblems`) are skipped.
 */
function* strings(value: unknown, path: string): Generator<[string, string]> {
  if (typeof value === 'string') {
    yield [path, value];
  } else if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) yield* strings(item, `${path}[${index}]`);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key.startsWith('x-') || (path === '' && (key === 'listing' || key === 'drive'))) continue;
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
const INPUT_PLACES = /^(?:(?:sso|ai|smtp|notify)\.)?env\.[^.[]+$|^(?:(?:sidecars|jobs)\[\d+\]\.)?(?:env\.[^.[]+|command\[\d+\])$|^files\[\d+\]\.template$/;

/** Names a change in Settings (or of the box's address) renders again, and Drive's address for an office app: only in INPUT_PLACES. */
const RENDERED_AGAIN = /^(input|access|remote_access|credential|opens|notify)\.|^platform\.lan_/;

function checkVariables(value: unknown, scope: VariableScope): string[] {
  const issues: string[] = [];
  for (const [path, text] of strings(value, '')) {
    // Drive's schema checks the per-file placeholders in their own fields, including messages.
    if (scope.setupFor === undefined && path.startsWith('opens.')) continue;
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
      if (scope.setupFor === undefined && /^(access|remote_access|notify)\.|^platform\.lan_/.test(name) && /^jobs\[/.test(path)) {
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
    notify: Boolean(app.notify),
    exec: Boolean(app.exec?.length),
    opensWopi: Boolean(app.opens?.wopi),
    gateBypass: Boolean(app.gate_bypass?.length),
    ...(app.remote_access ? { remoteAccess: { exitNode: app.remote_access.exit_node === true } } : {}),
    gpu: appAsksGpu(app),
    inputs: new Set(Object.keys(app.inputs ?? {})),
    routes: new Set((app.routes ?? []).map((route) => route.name)),
    credentials: new Set((app.credentials ?? []).flatMap((credential) => credential.id ? [credential.id] : [])),
    setupFor,
    ...(entry ? { connect: { link: entry.link === true, ...(entry.type ? { type: entry.type } : {}) } } : {}),
  };
}

// ─── Public parsers ───────────────────────────────────────

export function parseApp(text: string, options: ParseOptions = {}): AppDocument {
  const app = validate(options.lenient ? FrozenAppSchema : AppSchema, readYAML(text, 'youeye-app.yaml'), 'youeye-app.yaml');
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
  issues.push(...chooseProblems(app));
  issues.push(...apiAuthProblems(app));
  issues.push(...apiToolProblems(app));
  issues.push(...notifyProblems(app));
  issues.push(...driveProblems(app));
  if (issues.length > 0) throw new AppFormatError('youeye-app.yaml', issues);
  return app;
}

/** The app's `api.auth[]` entry for a person's own key (`principal: user`, made by YouEye or pasted), if any. */
export function personKeyAuth(app: Pick<AppDocument, 'api'>): NonNullable<NonNullable<AppDocument['api']>['auth']>[number] | undefined {
  return app.api?.auth?.find((entry) => entry.principal === 'user' && (entry.provision === 'setup' || entry.provision === 'manual'));
}

/** YouEye makes each person's key in the app (`setup/api-user.yaml`). */
export function appMakesPersonKeys(app: Pick<AppDocument, 'api'>): boolean {
  return personKeyAuth(app)?.provision === 'setup';
}

/**
 * `api.auth[]` values the strict parser refuses: an unknown principal, scheme or provision; more than one entry for a
 * person's own key (the vault keeps one key per person and app); a hint or check on an entry no person adds a key for.
 */
function apiAuthProblems(app: AppDocument): string[] {
  const issues: string[] = [];
  const entries = app.api?.auth ?? [];
  const ids = new Set<string>();
  entries.forEach((entry, index) => {
    const at = `api.auth[${index}]`;
    if (ids.has(entry.id)) issues.push(`${at}.id: "${entry.id}" is listed twice`);
    ids.add(entry.id);
    if (!(API_AUTH.principal as readonly string[]).includes(entry.principal)) {
      issues.push(`${at}.principal: "${entry.principal}" is not one of ${API_AUTH.principal.join(', ')}`);
    }
    if (!(API_AUTH.provision as readonly string[]).includes(entry.provision)) {
      issues.push(`${at}.provision: "${entry.provision}" is not one of ${API_AUTH.provision.join(', ')}`);
    }
    if (!API_AUTH.scheme.test(entry.scheme)) issues.push(`${at}.scheme: "${entry.scheme}" is not bearer, basic, token or header:<Name>`);
    const personKey = entry.principal === 'user' && (entry.provision === 'setup' || entry.provision === 'manual');
    if (!personKey && entry.hint !== undefined) issues.push(`${at}.hint: a hint is for a person's own key (principal: user, provision: setup or manual)`);
    if (!personKey && entry.check !== undefined) issues.push(`${at}.check: a check is for a person's own key (principal: user, provision: setup or manual)`);
  });
  const personKeys = entries.filter((entry) => entry.principal === 'user' && (entry.provision === 'setup' || entry.provision === 'manual'));
  if (personKeys.length > 1) issues.push('api.auth: one entry for a person\'s own key (principal: user with provision: setup or manual); YouEye keeps one key per person and app');
  return issues;
}

/** What `notify:` reads with each person's own key needs that key. */
function notifyProblems(app: AppDocument): string[] {
  const issues: string[] = [];
  for (const field of ['items', 'inbox'] as const) {
    if (app.notify?.[field] && !personKeyAuth(app)) {
      issues.push(`notify.${field} reads with each person's own key: it needs an api.auth entry with principal: user (provision: setup or manual)`);
    }
  }
  if (app.notify?.account && !appMakesPersonKeys(app)) {
    issues.push(`notify.account is a value ${API_USER_SETUP_FILE} keeps: it needs an api.auth entry with principal: user and provision: setup`);
  }
  return issues;
}

/** The entry agents' calls into the app use: the person's own key, or a YouEye ID token (`provision: identity`). */
export function agentAuth(app: Pick<AppDocument, 'api'>): NonNullable<NonNullable<AppDocument['api']>['auth']>[number] | undefined {
  return personKeyAuth(app) ?? app.api?.auth?.find((entry) => entry.principal === 'user' && entry.provision === 'identity');
}

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * `api.tools` and `api.mcp` that could not work: no entry for the person's key or token, a tool name listed twice or
 * too long for agents as `<app>__<name>`, `{name}` places in a path without their `in: path` input (or the other way
 * round), a body on a method that sends none, an input that a fixed value already sets, and an MCP server in a
 * container the app does not have or without a port.
 */
function apiToolProblems(app: AppDocument): string[] {
  const issues: string[] = [];
  const tools = app.api?.tools ?? [];
  const mcp = app.api?.mcp;
  if ((tools.length > 0 || mcp) && !agentAuth(app)) {
    issues.push('api: tools and mcp act as the person: they need an api.auth entry with principal: user (provision: setup, manual or identity)');
  }
  if (JSON.stringify(tools).length > MAX_API_TOOLS_BYTES) {
    issues.push(`api.tools: ${MAX_API_TOOLS_BYTES / 1024} KiB at most altogether (shorter descriptions, fewer fixed values)`);
  }
  const names = new Set<string>();
  tools.forEach((tool, index) => {
    const at = `api.tools[${index}]`;
    if (names.has(tool.name)) issues.push(`${at}.name: "${tool.name}" is listed twice`);
    names.add(tool.name);
    if (`${app.id}__${tool.name}`.length > MAX_AGENT_TOOL_NAME) {
      issues.push(`${at}.name: agents see it as "${app.id}__${tool.name}", longer than ${MAX_AGENT_TOOL_NAME} characters`);
    }
    const inputs = Object.entries(tool.input ?? {});
    const places = [...tool.path.matchAll(/\{([a-z][a-z0-9_]*)\}/g)].map((match) => match[1]);
    for (const place of places) {
      const input = tool.input?.[place];
      if (!input || input.in !== 'path') issues.push(`${at}.path: {${place}} needs an input "${place}" with in: path`);
      else if (input.required === false) issues.push(`${at}.input.${place}: a path input is always required (leave out required, or write required: true)`);
    }
    if (new Set(places).size !== places.length) issues.push(`${at}.path: a place is named twice`);
    for (const [name, input] of inputs) {
      if (input.in === 'path' && !places.includes(name)) issues.push(`${at}.input.${name}: in: path, but the path has no {${name}}`);
      if (input.in === 'body' && !BODY_METHODS.has(tool.method)) issues.push(`${at}.input.${name}: in: body, but ${tool.method} sends no body`);
      if (input.in === 'query' && tool.query && Object.hasOwn(tool.query, name)) issues.push(`${at}.input.${name}: query already sets ${name}`);
      if (input.in === 'body' && tool.body && Object.hasOwn(tool.body, name)) issues.push(`${at}.input.${name}: body already sets ${name}`);
    }
    if (tool.body && !BODY_METHODS.has(tool.method)) issues.push(`${at}.body: ${tool.method} sends no body`);
    if (tool.access === 'read' && API_TOOL_CHANGE_METHODS.has(tool.method)) {
      issues.push(`${at}.access: ${tool.method} changes things: a ${tool.method} tool is access: change`);
    }
  });
  if (mcp) {
    const container = mcp.container ?? 'main';
    const sidecar = (app.sidecars ?? []).find((entry) => entry.name === container);
    if (container !== 'main' && !sidecar) issues.push(`api.mcp.container: "${container}" is not a container of this app (main or a sidecar's name)`);
    if (mcp.port === undefined && (container === 'main' ? app.port === undefined : sidecar?.port === undefined)) {
      issues.push(`api.mcp.port: ${container} has no port of its own: say which port serves the MCP server`);
    }
  }
  return issues;
}

/**
 * `credentials[].choose` that could not work: a user name chosen for an app whose password is its API key (connected
 * apps sign in with the fixed user name), a chosen user name nothing uses, and `change: restart` where a restart would
 * change nothing (what may be chosen is in no env value, `command` or file template).
 */
function chooseProblems(app: AppDocument): string[] {
  const issues: string[] = [];
  // What a restart applies: the containers' env, command and files; a job runs once and is not run again by a change.
  const rendered = [...strings(app, '')].filter(([path]) => INPUT_PLACES.test(path) && !path.startsWith('jobs['))
    .map(([, text]) => text);
  (app.credentials ?? []).forEach((entry, index) => {
    const { choose, id } = entry;
    if (!choose || !id) return;
    const at = `credentials[${index}].choose`;
    if (choose.password && entry.password === 'db_password') {
      issues.push(`${at}.password: db_password is the app database's own password, which YouEye sets in the database; `
        + 'an app account the owner chooses needs a secret of its own');
    }
    if (choose.password) {
      (app.credentials ?? []).forEach((other, otherIndex) => {
        if (otherIndex === index || other.password !== entry.password) return;
        if (!other.choose?.password || (other.choose.change ?? 'none') !== (choose.change ?? 'none')) {
          issues.push(`${at}.password: credentials[${otherIndex}] uses the same secret (${entry.password}) without the same `
            + 'choose.password and change, so choosing or changing this password would change that account\'s too');
        } else if ((other.choose.min_length ?? MIN_PASSWORD_LENGTH) !== (choose.min_length ?? MIN_PASSWORD_LENGTH)
          || other.choose.password_chars !== choose.password_chars) {
          issues.push(`${at}.password: credentials[${otherIndex}] shares this secret and must use the same min_length and password_chars`);
        }
      });
    }
    const usesName = (text: string) => variableReferences(text).includes(`credential.${id}.username`);
    if (choose.username && app.api_key?.secret === entry.password) {
      issues.push(`${at}.username: the password is the app's API key (api_key.secret), and connected apps sign in with the `
        + `fixed user name "${entry.username}"; only the password may be chosen`);
    }
    if (choose.change === 'restart') {
      const usesPassword = (text: string) => variableReferences(text).includes(`secret.${entry.password}`);
      if (choose.password && !rendered.some(usesPassword)) {
        issues.push(`${at}.change: restart: \${secret.${entry.password}} is in no env value, command or files[].template, so a restart `
          + 'would not apply a new password (use change: none for an account the app keeps in its own database)');
      }
      if (choose.username && !rendered.some(usesName)) {
        issues.push(`${at}.change: restart: \${credential.${id}.username} is in no env value, command or files[].template, so a restart `
          + 'would not apply a new user name (use change: none for an account the app keeps in its own database)');
      }
    }
  });
  return issues;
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
  issues.push(...keepProblems(setup, what, options.app));
  issues.push(...personTextProblems(setup, what));
  for (const step of [...setup.steps, ...(setup.remove ?? [])]) {
    if ('http' in step && typeof step.http.body === 'string' && step.http.body.includes('${')) {
      // Raw interpolation into a text body breaks it when a value holds " or \ (a generated password can).
      issues.push(`${what}: a text body must not use \${…}; use form: (form-encoded) or a structured body (JSON)`);
    }
  }
  if (issues.length > 0) throw new AppFormatError(what, issues);
  return setup;
}

/** The `keep` steps of a list of steps. */
export function keepsOf(steps: readonly SetupStep[]): KeepSpec[] {
  return steps.flatMap((step) => ('keep' in step ? [step.keep] : []));
}

/** Person values the person (or an admin) can change: free text, so never in a command, a path, a header or a file. */
const PERSON_TEXT = /^person\.(username|email|name)$/;

/**
 * A person's file (`for: api-user`, `for: notify-user`) may send the person's user name, email and display name only as JSON or form values (`body`,
 * `form`, `set`), which are encoded, and compare them in `if:`. In a command, a path, a header or a file they could
 * change what the step does (a name with a quote in an SQL line); `${person.sub}` (a UUID) may go anywhere.
 */
function personTextProblems(setup: SetupDocument, what: string): string[] {
  if (!isPersonPurpose(setup.for)) return [];
  const issues: string[] = [];
  const check = (value: unknown, where: string) => {
    for (const [, text] of strings(value, '')) {
      const name = variableReferences(text).find((reference) => PERSON_TEXT.test(reference));
      if (name) issues.push(`${what}: \${${name}} in ${where}: use it only in body, form or set (encoded), or use \${person.sub}`);
    }
  };
  for (const step of [...setup.steps, ...(setup.remove ?? [])]) {
    if ('http' in step) {
      const encoded = new Set(['body', 'form', 'set', 'if']);
      check(Object.fromEntries(Object.entries(step.http).filter(([key]) => !encoded.has(key))), 'an http step\'s path, headers or for_each');
    } else if ('exec' in step) check(step.exec, 'a command');
    else if ('file' in step) check(step.file, 'a file');
    else if ('wait' in step) check(step.wait, 'a wait');
  }
  // A kept value (`keep`'s `value`) and a condition (`if:`) are compared and stored, never run: any person value may go there.
  return issues;
}

/**
 * `keep:` where it could not work: in `remove:` steps (nothing is kept from an undo), into the vault outside a
 * `for: api-user` file (only a person's run has a vault entry), into a secret from a person's run (one person's run
 * never changes the app for everyone) or into a secret the app does not declare, and an api-user file that keeps no key.
 * The notify files keep nothing: what they set up in the app is found again by its address when it is taken out.
 */
function keepProblems(setup: SetupDocument, what: string, app?: AppDocument): string[] {
  const issues: string[] = [];
  if (keepsOf(setup.remove ?? []).length > 0) issues.push(`${what}: keep is for steps:, not remove:`);
  if (setup.for === 'notify' || setup.for === 'notify-user') {
    if (keepsOf(setup.steps).length > 0) issues.push(`${what}: a for: ${setup.for} file has no keep step`);
    return issues;
  }
  const personRun = setup.for === 'api-user';
  const secrets = app ? appSecretNames(app) : undefined;
  const names = new Set<string>();
  const unguarded = new Set<string>();
  for (const keep of keepsOf(setup.steps)) {
    if (keep.into === 'vault' && !personRun) issues.push(`${what}: keep into: vault is only for a for: api-user file`);
    if (keep.into === 'secret' && personRun) issues.push(`${what}: a for: api-user file keeps into: vault (the person's key), never an app secret`);
    if (keep.into === 'secret' && secrets && !secrets.has(keep.name)) {
      issues.push(`${what}: keep into: secret names "${keep.name}", which is not a secret of this app (declare it under secrets:)`);
    }
    // The same value from two steps only as alternatives: each with its own if:.
    const id = `${keep.into}:${keep.name}`;
    if (names.has(id) && (unguarded.has(id) || !keep.if)) issues.push(`${what}: ${keep.name} is kept into ${keep.into} by two steps without if:`);
    names.add(id);
    if (!keep.if) unguarded.add(id);
  }
  if (personRun && !names.has('vault:key')) {
    issues.push(`${what}: a for: api-user file keeps the person's key: - keep: { into: vault, name: key, value: \${vars.<saved>} }`);
  }
  return issues;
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
/** `for: api-user`: only for an app whose `api.auth[]` has YouEye make each person's key (an older box never fetches it). */
export const API_USER_SETUP_FILE = 'setup/api-user.yaml';
/** `for: notify` and `for: notify-user`: only for an app whose manifest has `notify:` (an older box never fetches them). */
export const NOTIFY_SETUP_FILE = 'setup/notify.yaml';
export const NOTIFY_USER_SETUP_FILE = 'setup/notify-user.yaml';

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
  if (appMakesPersonKeys(app)) names.add(API_USER_SETUP_FILE);
  if (app.notify) names.add(NOTIFY_SETUP_FILE).add(NOTIFY_USER_SETUP_FILE);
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
    } else if (setup.for === 'api-user' && !appMakesPersonKeys(app)) {
      issues.push(`${name}: a for: api-user file needs an api.auth entry with principal: user and provision: setup`);
    } else if ((setup.for === 'notify' || setup.for === 'notify-user') && !app.notify) {
      issues.push(`${name}: a for: ${setup.for} file needs notify: in the manifest`);
    } else if (setup.for === 'notify-user' && !personKeyAuth(app)) {
      issues.push(`${name}: a for: notify-user file acts with the person's own key: it needs an api.auth entry with principal: user (provision: setup or manual)`);
    }
    setups.push({ name, setup, raw: readYAML(setupTexts[name], name) });
  }
  if (!options.lenient && appMakesPersonKeys(app) && !setups.some((item) => item.name === API_USER_SETUP_FILE)) {
    issues.push(`api.auth: provision: setup for a person's key needs ${API_USER_SETUP_FILE} (for: api-user), which makes it`);
  }
  const account = app.notify?.account;
  if (!options.lenient && account && !setups.some((item) => item.setup.for === 'api-user'
    && keepsOf(item.setup.steps).some((keep) => keep.into === 'vault' && keep.name === account))) {
    issues.push(`notify.account: ${API_USER_SETUP_FILE} keeps no vault value named "${account}"`);
  }
  for (const [index, connect] of (app.connects ?? []).entries()) {
    if (connect.setup && !setups.some((item) => item.name === connect.setup)) {
      issues.push(`connects[${index}].setup: ${connect.setup} does not exist`);
    }
    // `key: person` hands the person's key to the entry's file as ${peer.api_key}: an entry without a file that uses
    // it would make a key in the other app for nothing.
    if (!options.lenient && connect.key !== undefined) {
      const file = setups.find((item) => item.name === connect.setup);
      if (connect.key !== 'person') issues.push(`connects[${index}].key: "${connect.key}" is not person`);
      else if (!connect.setup) issues.push(`connects[${index}].key: person needs a setup file, which gets the key as \${peer.api_key}`);
      else if (file && ![...strings((file.raw as { steps?: unknown } | null)?.steps, '')].some(([, text]) => variableReferences(text).includes('peer.api_key'))) {
        issues.push(`connects[${index}].key: person gives ${connect.setup} the person's key as \${peer.api_key}, which it does not use`);
      }
    }
    // One file per entry: a file's checks (a link's file has no network path) follow the entry that names it.
    if (!options.lenient && connect.setup && (app.connects ?? []).findIndex((other) => other.setup === connect.setup) !== index) {
      issues.push(`connects[${index}].setup: ${connect.setup} is named by another connects entry too`);
    }
  }
  // A user name the owner may choose reaches the app only through ${credential.<id>.username} (manifest or setup file).
  if (!options.lenient) {
    (app.credentials ?? []).forEach((entry, index) => {
      if (!entry.choose?.username || !entry.id) return;
      const name = `credential.${entry.id}.username`;
      const used = [...strings(app, ''), ...setups.flatMap((item) => [...strings(item.raw, '')])]
        .some(([, text]) => variableReferences(text).includes(name));
      if (!used) {
        issues.push(`credentials[${index}].choose.username: \${${name}} is used nowhere (env, command, files[].template or a setup file), `
          + 'so a chosen user name would reach no app');
      }
    });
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
