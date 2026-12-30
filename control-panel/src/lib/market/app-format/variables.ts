/**
 * The app variable registry: every `${…}` name an app manifest or setup file may use.
 * `docs/app-environment.md` lists exactly these names (checked by tests/app-format.test.ts).
 */
import type { AppManifest } from '../types';

/** When a variable is usable in a manifest or setup file. */
export type VariableAvailability =
  | 'always'      // every manifest and setup file
  | 'sidecars'    // only for a sidecar the app declares (and `.url` only when it has a port)
  | 'database'    // only when `database:` is set (not `none`)
  | 'sso'         // only when `sso:` is set
  | 'smtp'        // only when `smtp:` is set
  | 'ai'          // only when `ai:` is set
  | 'notify'      // only when `notify:` is set (the manifest and the notify setup files)
  | 'exec'        // only when `exec:` is set
  | 'opens_wopi'  // only when `opens.wopi` is set (the manifest only)
  | 'gate_bypass' // only when `gate_bypass:` is set (the manifest only)
  | 'remote_access' // only when `remote_access:` is set (the manifest only)
  | 'gpu'         // only in the `gpu` setup file of an app with `gpu:` (on the app or a sidecar)
  | 'input'       // only for an input the app declares (`inputs:`)
  | 'credential'  // only for a credentials entry the app declares with an `id`
  | 'routes'      // only for a route the app declares (`routes:`)
  | 'setup'       // only in setup files
  | 'api-user'    // only in the files run for one person (`api-user`, `notify-user`)
  | 'connect'     // only in connect files (`connect:<app>`, `connect-type:<type>`)
  | 'page';       // only in the connect file of a `type: page` entry

export interface VariableDefinition {
  /** The name as written in the docs, e.g. `sidecar.<name>.host`. */
  doc: string;
  /** Matches the full variable name (without `${` and `}`). */
  pattern: RegExp;
  description: string;
  available: VariableAvailability;
}

const SEGMENT = '[A-Za-z0-9_-]+';
const exact = (name: string) => new RegExp(`^${name.replace(/\./g, '\\.')}$`);

const define = (doc: string, description: string, available: VariableAvailability, pattern = exact(doc)): VariableDefinition =>
  ({ doc, pattern, description, available });

export const APP_VARIABLES: readonly VariableDefinition[] = [
  define('platform.domain', "the box's domain", 'always'),
  define('platform.version', 'the installed YouEye release name', 'always'),
  define('platform.locale', 'the box language (e.g. en)', 'always'),
  define('platform.timezone', 'the box time zone (e.g. Europe/Prague)', 'always'),
  define('platform.site_name', "the box's display name", 'always'),
  define('platform.lan_address', "the box's address on the home network (e.g. 192.168.1.20)", 'always'),
  define('platform.lan_cidr', 'the home network in CIDR form (e.g. 192.168.1.0/24)', 'always'),
  define('app.id', 'the app id', 'always'),
  define('app.name', 'the app name', 'always'),
  define('app.subdomain', 'the chosen subdomain', 'always'),
  define('app.fqdn', '<subdomain>.<domain>', 'always'),
  define('app.url', 'https://<subdomain>.<domain>', 'always'),
  define('app.internal_url', "the main container's URL on the app network", 'always'),
  define('app.network_cidr', 'the app network in CIDR form (its /27); Caddy reaches the app from it', 'always'),
  define('app.proxy_address', "the one address requests of YouEye's reverse proxy come from on the app network (e.g. 10.76.0.62), fixed for this app", 'always'),
  define('sidecar.<name>.host', "a sidecar's host name on the app network", 'sidecars', /^sidecar\.([a-z0-9-]{1,30})\.host$/),
  define('sidecar.<name>.url', 'http://<host>:<port> of a sidecar', 'sidecars', /^sidecar\.([a-z0-9-]{1,30})\.url$/),
  define('route.<name>.url', 'https://<subdomain>-<name>.<domain>, another web address of the app (`routes:`)', 'routes',
    /^route\.([a-z][a-z0-9-]{0,15})\.url$/),
  define('route.<name>.fqdn', '<subdomain>-<name>.<domain>', 'routes', /^route\.([a-z][a-z0-9-]{0,15})\.fqdn$/),
  define('secret.<name>', 'a generated secret', 'always', /^secret\.([a-z0-9_]{1,40})$/),
  define('input.<name>', 'a value the owner typed (`inputs:`); an optional one without a value is its default or empty', 'input',
    /^input\.([a-z][a-z0-9_]{0,39})$/),
  define('credential.<id>.username', 'the user name of a credentials entry: the one the owner chose (`choose:`), else the entry\'s `username`',
    'credential', /^credential\.([a-z][a-z0-9_]{0,39})\.username$/),
  define('database.url', 'postgresql://user:password@host:port/name', 'database'),
  define('database.host', 'database host', 'database'),
  define('database.port', 'database port', 'database'),
  define('database.name', 'database name', 'database'),
  define('database.user', 'database user', 'database'),
  define('database.password', 'database password', 'database'),
  define('sso.slug', "the app's OAuth client slug", 'sso'),
  define('sso.issuer', 'the YouEye ID issuer', 'sso'),
  define('sso.discovery_url', 'discovery document, reachable from the app network', 'sso'),
  define('sso.authorize_url', 'browser authorize endpoint', 'sso'),
  define('sso.client_id', "the app's OAuth client id", 'sso'),
  define('sso.client_secret', "the app's OAuth client secret", 'sso'),
  define('sso.callback_url', 'app.url + sso.callback', 'sso'),
  define('sso.logout_url', 'YouEye ID end-session endpoint', 'sso'),
  define('sso.admin_group', 'the group that marks admins', 'sso'),
  define('identity.name', "the identity provider's display name", 'always'),
  define('identity.external_url', 'YouEye ID for the browser', 'always'),
  define('identity.internal_url', 'YouEye ID for the app network', 'always'),
  define('smtp.host', 'mail host', 'smtp'),
  define('smtp.port', 'mail port', 'smtp'),
  define('smtp.user', 'mail user', 'smtp'),
  define('smtp.password', 'mail password', 'smtp'),
  define('smtp.from', 'mail sender', 'smtp'),
  define('smtp.security', 'mail transport security', 'smtp'),
  define('ai.openai_base_url', "Pointer's OpenAI-compatible endpoint", 'ai'),
  define('ai.anthropic_base_url', "Pointer's Anthropic-compatible endpoint", 'ai'),
  define('ai.google_base_url', "Pointer's Google-compatible endpoint", 'ai'),
  define('ai.api_key', "the app's Pointer key", 'ai'),
  define('ai.default_model', 'default model chosen by the owner', 'ai'),
  define('ai.utility_model', 'utility model chosen by the owner', 'ai'),
  define('ai.image_model', 'model for making images, empty without one', 'ai'),
  define('ai.video_model', 'model for making video, empty without one', 'ai'),
  define('ai.stt_model', 'model for speech to text, empty without one', 'ai'),
  define('ai.tts_model', 'model for text to speech, empty without one', 'ai'),
  define('ai.tts_voice', 'voice for text to speech, empty without such a model', 'ai'),
  define('ai.embedding_model', "embedding model's own name, empty without one", 'ai'),
  define('ai.rerank_model', 'model for re-ranking, empty without one', 'ai'),
  define('ai.decision_model', 'model for decisions, empty without one', 'ai'),
  define('notify.url', "where the app's notifications go in YouEye; empty while they are off, like every `notify.*`", 'notify'),
  define('notify.ntfy_url', 'the same as an ntfy server (the topic follows: a user name, or youeye for no one in particular)', 'notify'),
  define('notify.gotify_url', 'the same as a Gotify server (`/message` follows)', 'notify'),
  define('notify.webhook_url', 'a webhook address that carries the token', 'notify'),
  define('notify.apprise_url', 'the webhook as an Apprise URL (`json://…`), for an app that has the Apprise library', 'notify'),
  define('notify.apprise_api_url', 'the same as an Apprise API server (`/notify` follows)', 'notify'),
  define('notify.token', "the token the addresses without one take: the app's, in the notify-user file the person's own", 'notify'),
  define('exec.docker_host', "the app's Docker API stand-in (DOCKER_HOST), for main only", 'exec'),
  define('opens.wopi_host', "the address an office app's server reaches Drive at (its network's gateway), port 3004", 'opens_wopi'),
  define('gpu.vendor', 'the GPU the app uses now: amd, intel, or none (no GPU, or the switch is off)', 'gpu'),
  define('gpu.render', "the GPU's render node in the container (/dev/dri/renderD128)", 'gpu'),
  define('gpu.on', 'true while the app uses the GPU, else false', 'gpu'),
  define('access.youeye_sign_in', 'true while the app signs in with YouEye only (its own login off), else false', 'gate_bypass'),
  define('remote_access.routes', "what the app advertises: <lan_address>/32, or <lan_cidr> while \"Your whole home network\" is on",
    'remote_access'),
  define('remote_access.exit_node', 'true while "Use as exit node" is on, else false (needs remote_access.exit_node: true)', 'remote_access'),
  define('youeye.gateway_url', 'the YouEye app gateway', 'always'),
  define('youeye.app_token', "the app's gateway token", 'always'),
  define('vars.<name>…', 'a value saved by an earlier step', 'setup', new RegExp(`^vars\\.${SEGMENT}(\\.${SEGMENT})*$`)),
  define('item', 'the current item of a for_each step whose list holds plain values (YouEye 0.14.0+)', 'setup'),
  define('item.<field>', 'the current item of a for_each step', 'setup', new RegExp(`^item\\.${SEGMENT}(\\.${SEGMENT})*$`)),
  define('person.sub', "the person's YouEye ID (a UUID): the `sub` of their sign-in, which an app that signs in with YouEye ID keeps", 'api-user'),
  define('person.username', "the person's user name", 'api-user'),
  define('person.email', "the person's email address (empty when they have none)", 'api-user'),
  define('person.name', "the person's display name", 'api-user'),
  define('vault.<name>', "a value kept in the person's vault entry for the app by an earlier run (`keep: { into: vault }`)", 'api-user',
    /^vault\.([a-z0-9_]{1,40})$/),
  define('peer.id', 'the connected app id', 'connect'),
  define('peer.host', 'the connected app host', 'connect'),
  define('peer.url', 'the connected app URL', 'connect'),
  define('peer.api_key', "the connected app's API key", 'connect'),
  define('peer.name', "the connected app's name", 'connect'),
  define('peer.public_url', "https://<subdomain>.<domain> of the connected app's web page (absent when it has none)", 'connect'),
  define('peer.page.title', "the page's title (the provider's page.title, else its name)", 'page'),
  define('peer.page.icon', "the page's icon, mdi:<name> (mdi:application when the provider names none)", 'page'),
  define('peer.page.audience', 'who sees the page: admins (the default) or everyone', 'page'),
  define('self.host', 'this app host as seen by a peer', 'connect'),
  define('self.url', 'this app URL as seen by a peer', 'connect'),
  define('self.api_key', "this app's API key", 'connect'),
];

/** Every `${…}` reference in a string. A fresh regex per call (no shared lastIndex). */
export function variableReferences(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(/\$\{([^}]*)\}/g)) names.push(match[1].trim());
  return names;
}

/** Whether anything in `value` (a template, a manifest, its setup files) uses one of these variables. */
export function usesVariable(value: unknown, names: readonly string[]): boolean {
  return variableReferences(JSON.stringify(value) ?? '').some((name) => names.includes(name));
}

/** The variables that follow the app's network: a reinstall or a restore gets a new one, so they change with it. */
export const APP_NETWORK_VARIABLES = ['app.network_cidr', 'app.proxy_address'] as const;

/** Whether a template has one of the notification addresses: they name the box as the app's network reaches it. */
export const usesNotify = (template: string | undefined): boolean =>
  variableReferences(template ?? '').some((name) => name.startsWith('notify.'));

/** Whether the app uses `${app.proxy_address}` (the manifest only, NOT_IN_SETUP): Caddy then gets a fixed address on its network. */
export function usesProxyAddress(manifest: Partial<Pick<AppManifest, 'env_mapping' | 'containers' | 'configFiles' | 'jobs'>>): boolean {
  const { env_mapping, containers, configFiles, jobs } = manifest;
  return usesVariable([env_mapping, containers, configFiles, jobs], ['app.proxy_address']);
}

export function findVariable(name: string): { definition: VariableDefinition; match: RegExpExecArray } | null {
  for (const definition of APP_VARIABLES) {
    const match = definition.pattern.exec(name);
    if (match) return { definition, match };
  }
  return null;
}

/** What a manifest offers to its variables (used to check availability). */
export interface VariableScope {
  sidecars: Map<string, { port?: number }>;
  database: boolean;
  sso: boolean;
  smtp: boolean;
  ai: boolean;
  /** The app says `notify:`. */
  notify?: boolean;
  exec: boolean;
  /** The app is an office app (`opens.wopi`). */
  opensWopi?: boolean;
  /** The app lists `gate_bypass:`. */
  gateBypass?: boolean;
  /** The app says `remote_access:`; `exitNode` when it says `exit_node: true`. */
  remoteAccess?: { exitNode: boolean };
  /** The app or a sidecar says `gpu:`. */
  gpu?: boolean;
  /** The names under `inputs:`. */
  inputs?: ReadonlySet<string>;
  /** The names under `routes:`. */
  routes?: ReadonlySet<string>;
  /** The `id`s of the `credentials:` entries. */
  credentials?: ReadonlySet<string>;
  /** `undefined` for the manifest itself; the setup file's `for:` otherwise. */
  setupFor?: string;
  /** A connect file: the `connects` entry that names it (a link has no network path; `type` of a type entry). */
  connect?: { link: boolean; type?: string };
}

/** A connect file's `for:` (`connect:<app>` or `connect-type:<type>`). */
export function isConnectPurpose(setupFor: string | undefined): boolean {
  return Boolean(setupFor && (setupFor.startsWith('connect:') || setupFor.startsWith('connect-type:')));
}

/** A setup file run for one person, as that person: their key (`api-user`) or their notifications (`notify-user`). */
export function isPersonPurpose(setupFor: string | undefined): boolean {
  return setupFor === 'api-user' || setupFor === 'notify-user';
}

/** Names a link's file never gets: a link makes no network path between the two apps. */
export const NOT_IN_LINK = /^(peer|self)\.(host|url|api_key)$/;

/**
 * Names no setup file gets: re-runs (url-change, the sign-in toggle) have no gateway token and no Pointer key, the
 * Docker API stand-in and Drive's doorway answer the app's own server, never a setup step, and the YouEye sign-in switch
 * renders env, command and files again but runs no setup file. The box's home-network values and the away-from-home
 * switches change after install and are rendered again the same way, so no setup file reads them either. Nor the
 * proxy's address: a reinstall or restore over kept data gets a new one but runs no install setup, so what a setup step
 * once wrote into the app would go on trusting the old address.
 */
const NOT_IN_SETUP = /^(youeye\.app_token|ai\.|exec\.|opens\.|access\.|remote_access\.|platform\.lan_|app\.proxy_address$)/;
/**
 * Besides vars, item, peer and self, a connect:<app> file gets only the consumer's own identity and secrets (never an
 * input: the owner's values stay with the app they were given to).
 */
const IN_CONNECT = /^(app\.(id|name|subdomain|fqdn|url)|secret\.)/;

/** An error message when `name` is not usable in `scope`, or null. */
export function checkVariable(name: string, scope: VariableScope): string | null {
  const found = findVariable(name);
  if (!found) return `unknown variable \${${name}}`;
  const { definition, match } = found;
  const connect = isConnectPurpose(scope.setupFor);
  if (connect && definition.available !== 'setup' && definition.available !== 'connect' && definition.available !== 'page'
    && !IN_CONNECT.test(name)) {
    return `\${${name}} is not available in connect files (use \${self.*} and \${peer.*})`;
  }
  if (connect && scope.connect?.link && NOT_IN_LINK.test(name)) {
    return `\${${name}} is not available in a link's file (link: true): it makes no network path between the apps`;
  }
  if (scope.setupFor && NOT_IN_SETUP.test(name)) return `\${${name}} is not available in setup files`;
  switch (definition.available) {
    case 'always':
      return null;
    case 'sidecars': {
      const sidecar = scope.sidecars.get(match[1]);
      if (!sidecar) return `\${${name}} names a sidecar the app does not declare`;
      if (name.endsWith('.url') && !sidecar.port) return `\${${name}} needs a port on sidecar "${match[1]}"`;
      return null;
    }
    case 'database':
    case 'sso':
    case 'smtp':
    case 'ai':
    case 'exec':
      return scope[definition.available] ? null : `\${${name}} needs \`${definition.available}:\` in the manifest`;
    case 'notify':
      if (!scope.notify) return `\${${name}} needs \`notify:\` in the manifest`;
      // Turning notifications on or off runs the notify files only: any other setup file would keep an old address.
      return scope.setupFor === undefined || scope.setupFor === 'notify' || scope.setupFor === 'notify-user' ? null
        : `\${${name}} is only available in the manifest and in setup/notify.yaml and setup/notify-user.yaml`;
    case 'opens_wopi':
      return scope.opensWopi ? null : `\${${name}} needs \`opens.wopi\` in the manifest`;
    case 'gate_bypass':
      return scope.gateBypass ? null : `\${${name}} needs \`gate_bypass:\` in the manifest`;
    case 'remote_access':
      if (!scope.remoteAccess) return `\${${name}} needs \`remote_access:\` in the manifest`;
      if (name === 'remote_access.exit_node' && !scope.remoteAccess.exitNode) {
        return `\${${name}} needs \`exit_node: true\` under remote_access:`;
      }
      return null;
    case 'gpu':
      if (scope.setupFor !== 'gpu') return `\${${name}} is only available in the gpu setup file (setup/gpu.yaml)`;
      return scope.gpu ? null : `\${${name}} needs \`gpu:\` in the manifest`;
    case 'input':
      return scope.inputs?.has(match[1]) ? null : `\${${name}} names an input the app does not declare under inputs:`;
    case 'credential':
      return scope.credentials?.has(match[1]) ? null : `\${${name}} names a credentials entry the app does not declare with that id`;
    case 'routes':
      return scope.routes?.has(match[1]) ? null : `\${${name}} names a route the app does not declare under routes:`;
    case 'setup':
      return scope.setupFor ? null : `\${${name}} is only available in setup files`;
    case 'api-user':
      return isPersonPurpose(scope.setupFor) ? null
        : `\${${name}} is only available in the files run for one person (setup/api-user.yaml, setup/notify-user.yaml)`;
    case 'connect':
      return connect ? null : `\${${name}} is only available in connect files (connect:<app>, connect-type:<type>)`;
    case 'page':
      return connect && scope.connect?.type === 'page' ? null : `\${${name}} is only available in the connect file of a type: page entry`;
  }
}
