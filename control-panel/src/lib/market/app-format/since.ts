/**
 * Field, since version: manifest and setup-file fields that did not exist in the first released
 * version of the app format (`youeye.app.v1` shipped with YouEye 0.6.3), with the YouEye version
 * that first reads them. A box older than that refuses the field as unknown, so an app that uses
 * one must say `requires: { youeye: ">=<version>" }`; the Market generator enforces it for every row
 * newer than the oldest YouEye that reads a generated market at all (`OLDEST_MARKET_READER`): an
 * older box never sees the app, so a row at or below that floor is kept as a record but needs no
 * `requires.youeye`.
 *
 * Add a row whenever schema.ts gains a field (tests/app-format-since.spec.ts checks every row
 * against the schema).
 */

import type { ParsedApp } from './parse';
import { variableReferences } from './variables';

/** The YouEye version that first read `youeye.app.v1`. Fields it knows need no row. */
export const FIRST_FORMAT_VERSION = '0.6.3';

/**
 * The oldest YouEye that reads the static market format (market.json, the index and app bundles) at all.
 * A market built by scripts/market-build.ts reaches no older box, so the generator enforces only rows newer than this.
 */
export const OLDEST_MARKET_READER = '0.6.11';

export interface FieldSince {
  /** `app` is youeye-app.yaml, `setup` any setup file. */
  document: 'app' | 'setup';
  /** Dotted path from the document root; `[]` walks every item of a list. */
  field: string;
  /** The first YouEye version that reads the field (X.Y.Z). */
  since: string;
  /**
   * A value row: only this value of a field older boxes read (`page` of `provides[].type`). A trailing `*` matches
   * by prefix (`connect-type:*`); a `*` at both ends, a value that holds the text between (`*{int}*`).
   */
  value?: string;
}

export const FIELDS_SINCE: readonly FieldSince[] = [
  { document: 'app', field: 'opens', since: '0.11.0' },
  { document: 'app', field: 'data[].backup', since: '0.11.0' },
  { document: 'app', field: 'sidecars[].data[].backup', since: '0.11.0' },
  // Stable 0.6.3 is build 0.6.3-dev.20, before the field; the first stable release that reads it is 0.6.4.
  { document: 'app', field: 'public_access', since: '0.6.4' },
  { document: 'setup', field: 'steps[].http.form', since: '0.6.9' },
  { document: 'setup', field: 'remove[].http.form', since: '0.6.9' },
  { document: 'app', field: 'sidecars[].data[].from', since: '0.6.9' },
  // Native apps are Market apps from 0.6.20: an older box reads native apps from its channel index only.
  { document: 'app', field: 'source.package', since: '0.6.20' },
  // Apps on the home network and USB devices.
  { document: 'app', field: 'lan', since: '0.6.21' },
  { document: 'app', field: 'usb', since: '0.6.21' },
  { document: 'app', field: 'sidecars[].usb', since: '0.6.21' },
  // Commands in the app's own sidecars through Spine's Docker API stand-in.
  { document: 'app', field: 'exec', since: '0.6.21' },
  // Values the owner types at install (`inputs:`); the row covers `${input.<name>}`, which needs a declared input.
  { document: 'app', field: 'inputs', since: '0.6.21' },
  // Ports on the box's address and apps with no web page.
  { document: 'app', field: 'ports', since: '0.6.21' },
  { document: 'app', field: 'sidecars[].ports', since: '0.6.21' },
  { document: 'app', field: 'health.tcp', since: '0.6.21' },
  { document: 'app', field: 'listing.web_page', since: '0.6.21' },
  { document: 'app', field: 'listing.how_to_connect', since: '0.6.21' },
  // Reaching the home network only when allowed, and installs that start on "Only me".
  { document: 'app', field: 'lan_access', since: '0.6.22' },
  { document: 'app', field: 'default_access', since: '0.6.22' },
  // The box's GPU (AMD and Intel); the row covers setup/gpu.yaml (`for: gpu`), which needs `gpu:` in the manifest.
  { document: 'app', field: 'gpu', since: '0.6.22' },
  { document: 'app', field: 'sidecars[].gpu', since: '0.6.22' },
  // An update moves the app's own PostgreSQL to the newer engine this version declares (dump and restore).
  { document: 'app', field: 'database.engine_upgrade', since: '0.6.22' },
  // Updates that need a person: automatic app updates hold them.
  { document: 'app', field: 'manual_update', since: '0.6.22' },
  // Compose features: more short names, command health checks, jobs before main starts, more web addresses. Short names
  // themselves (a sidecar's name) need no field: an app that relies on them says requires.youeye (no row can see a
  // name in env). The `routes` row covers `${route.<name>.*}`, which needs a declared route.
  { document: 'app', field: 'aliases', since: '0.6.24' },
  { document: 'app', field: 'sidecars[].aliases', since: '0.6.24' },
  { document: 'app', field: 'health.command', since: '0.6.24' },
  { document: 'app', field: 'sidecars[].health.command', since: '0.6.24' },
  { document: 'app', field: 'jobs', since: '0.6.24' },
  // `${route.<name>.*}` needs `routes:` (variables.ts), so this row covers the variables too.
  { document: 'app', field: 'routes', since: '0.6.24' },
  // Connections by type with their own file (one run per provider), links (no network path) and pages of one app
  // shown inside another. A connect file for a type entry is a value row of setup `for`.
  { document: 'app', field: 'connects[].link', since: '0.6.24' },
  { document: 'app', field: 'connects[].many', since: '0.6.24' },
  { document: 'app', field: 'provides[].page', since: '0.6.24' },
  { document: 'app', field: 'provides[].type', value: 'page', since: '0.6.24' },
  { document: 'setup', field: 'for', value: 'connect-type:*', since: '0.6.24' },
  // Native apps as OCI images: `platform: native` marks an image: app as built for YouEye, and its image may come as
  // a file the box downloads and loads (`image_file`).
  { document: 'app', field: 'platform', since: '0.8.0' },
  { document: 'app', field: 'image_file', since: '0.8.0' },
  // A YouEye ID client with the public https issuer, for OIDC clients that refuse an http one (SiYuan, Hermes).
  { document: 'app', field: 'sso.public_issuer', since: '0.11.0' },
  // Apps that sign in with YouEye only: the paths the gate lets through on the app's own API key.
  { document: 'app', field: 'gate_bypass', since: '0.9.0' },
  // A sidecar mounts a household shared folder itself (main's `shared:` is in the first format).
  { document: 'app', field: 'sidecars[].shared', since: '0.9.0' },
  // A bypass path with a segment of digits (`/{int}/api`, Prowlarr's per-indexer feeds): an older box refuses the path.
  { document: 'app', field: 'gate_bypass[].paths[]', value: '*{int}*', since: '0.10.0' },
  // An app that serves AI models (an OpenAI-compatible API at `http://<app>:<port>/v1`) becomes a YouEye AI provider.
  { document: 'app', field: 'provides[].type', value: 'ai-models', since: '0.10.0' },
  // Away-from-home apps (Tailscale, NetBird, Pangolin): no web page, a status command, the box's own address.
  { document: 'app', field: 'remote_access', since: '0.10.0' },
  // A sign-in the owner chooses: `credentials[].id` also covers `${credential.<id>.username}`, which needs a declared id.
  { document: 'app', field: 'credentials[].id', since: '0.11.0' },
  { document: 'app', field: 'credentials[].choose', since: '0.11.0' },
  { document: 'setup', field: 'steps[].http.timeout', since: '0.11.0' },
  { document: 'setup', field: 'remove[].http.timeout', since: '0.11.0' },
  // App keys: YouEye makes each person's key through the app's API (`setup/api-user.yaml`, whose `keep` step keeps it in the
  // person's vault entry) or the person pastes one; `hint` says where to find it, `check` tries a key.
  { document: 'app', field: 'api.auth[].hint', since: '0.11.0' },
  { document: 'app', field: 'api.auth[].check', since: '0.11.0' },
  // The person's own files in the app, shown in Drive.
  { document: 'app', field: 'drive', since: '0.11.0' },
  { document: 'setup', field: 'steps[].keep', since: '0.11.0' },
  { document: 'setup', field: 'steps[].exec.save', since: '0.11.0' },
  { document: 'setup', field: 'remove[].exec.save', since: '0.11.0' },
  { document: 'setup', field: 'for', value: 'api-user', since: '0.11.0' },
  // Agents use apps as the person: tools the app lists, and the app's own MCP server.
  { document: 'app', field: 'api.tools', since: '0.11.0' },
  { document: 'app', field: 'api.mcp', since: '0.11.0' },
  // A connection that carries the person's own key for the other app (`${peer.api_key}` from their vault).
  { document: 'app', field: 'connects[].key', since: '0.11.0' },
  // Household folders: the kinds an app uses (`movies`, `photos`), mounted alone or as places inside a whole space.
  { document: 'app', field: 'folders', since: '0.11.0' },
  { document: 'app', field: 'sidecars[].folders', since: '0.11.0' },
  // An app that takes files by messages says when it has changes it has not handed over, and when it has none any more.
  { document: 'app', field: 'opens.files[].message.changed', since: '0.13.0' },
  { document: 'app', field: 'opens.files[].message.clean', since: '0.13.0' },
  // A connection the install dialog offers switched off. Builds called 0.13.0 exist that refuse it.
  { document: 'app', field: 'connects[].off_at_install', since: '0.14.0' },
  // Notifications into YouEye: `notify:` covers `${notify.*}` and the files setup/notify.yaml and setup/notify-user.yaml.
  { document: 'app', field: 'notify', since: '0.14.0' },
];

/**
 * Variables (`${…}`) newer than the first format, like FIELDS_SINCE: an older box refuses an unknown variable, so an
 * app that uses one must say `requires: { youeye: ">=<version>" }` (and an older box then lists it from the market's
 * index as "Needs YouEye …" without reading its manifest). Add a row whenever variables.ts gains a name.
 */
export const VARIABLES_SINCE: readonly { variable: string; since: string }[] = [
  { variable: 'app.network_cidr', since: '0.6.15' },
  { variable: 'exec.docker_host', since: '0.6.21' },
  { variable: 'gpu.vendor', since: '0.6.22' },
  { variable: 'gpu.render', since: '0.6.22' },
  { variable: 'gpu.on', since: '0.6.22' },
  { variable: 'peer.name', since: '0.6.24' },
  { variable: 'peer.public_url', since: '0.6.24' },
  { variable: 'peer.page.title', since: '0.6.24' },
  { variable: 'peer.page.icon', since: '0.6.24' },
  { variable: 'peer.page.audience', since: '0.6.24' },
  { variable: 'access.youeye_sign_in', since: '0.9.0' },
  { variable: 'platform.lan_address', since: '0.10.0' },
  { variable: 'platform.lan_cidr', since: '0.10.0' },
  { variable: 'remote_access.routes', since: '0.10.0' },
  { variable: 'remote_access.exit_node', since: '0.10.0' },
  { variable: 'person.sub', since: '0.11.0' },
  { variable: 'person.username', since: '0.11.0' },
  { variable: 'person.email', since: '0.11.0' },
  { variable: 'person.name', since: '0.11.0' },
  { variable: 'opens.wopi_host', since: '0.11.0' },
  { variable: 'ai.image_model', since: '0.14.0' },
  { variable: 'ai.video_model', since: '0.14.0' },
  { variable: 'ai.stt_model', since: '0.14.0' },
  { variable: 'ai.tts_model', since: '0.14.0' },
  { variable: 'ai.tts_voice', since: '0.14.0' },
  { variable: 'ai.embedding_model', since: '0.14.0' },
  { variable: 'ai.rerank_model', since: '0.14.0' },
  { variable: 'ai.decision_model', since: '0.14.0' },
  { variable: 'item', since: '0.14.0' },
  { variable: 'app.proxy_address', since: '0.14.0' },
];

export interface FieldUse extends FieldSince {
  /** `youeye-app.yaml` or the setup file's name (`setup/<name>.yaml`). */
  file: string;
}

/** Whether a field's value is `expected` (a trailing `*` matches by prefix, `*text*` a value that holds the text). */
function valueMatches(node: unknown, expected: string): boolean {
  if (typeof node !== 'string') return false;
  if (expected.length > 2 && expected.startsWith('*') && expected.endsWith('*')) return node.includes(expected.slice(1, -1));
  return expected.endsWith('*') ? node.startsWith(expected.slice(0, -1)) : node === expected;
}

/**
 * True when `field` (see FieldSince.field) is present anywhere in the raw document `value`; with `expected`, only
 * where it holds that value (`valueMatches`).
 */
export function hasField(value: unknown, field: string, expected?: string): boolean {
  const walk = (node: unknown, parts: string[]): boolean => {
    if (parts.length === 0) return expected === undefined || valueMatches(node, expected);
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    const [head, ...rest] = parts;
    const list = head.endsWith('[]');
    const key = list ? head.slice(0, -2) : head;
    if (!Object.hasOwn(node, key)) return false;
    const child = (node as Record<string, unknown>)[key];
    if (child === undefined) return false;
    if (!list) return walk(child, rest);
    return Array.isArray(child) && child.some((item) => walk(item, rest));
  };
  return walk(value, field.split('.'));
}

/** Every field of the table that the app (manifest and setup files, as raw YAML data) uses. */
export function newerFieldsUsed(app: Pick<ParsedApp, 'raw' | 'setups'>): FieldUse[] {
  const uses: FieldUse[] = [];
  for (const row of FIELDS_SINCE) {
    if (row.document === 'app') {
      if (hasField(app.raw, row.field, row.value)) uses.push({ ...row, file: 'youeye-app.yaml' });
    } else {
      for (const setup of app.setups) if (hasField(setup.raw, row.field, row.value)) uses.push({ ...row, file: setup.name });
    }
  }
  const referenced = (raw: unknown) => new Set(variableReferences(JSON.stringify(raw) ?? ''));
  for (const row of VARIABLES_SINCE) {
    const field = `\${${row.variable}}`;
    if (referenced(app.raw).has(row.variable)) uses.push({ document: 'app', field, since: row.since, file: 'youeye-app.yaml' });
    for (const setup of app.setups) {
      if (referenced(setup.raw).has(row.variable)) uses.push({ document: 'setup', field, since: row.since, file: setup.name });
    }
  }
  return uses;
}

function triple(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) throw new Error(`not an X.Y.Z version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compare two X.Y.Z versions. */
export function compareVersions(a: string, b: string): number {
  const [x, y] = [triple(a), triple(b)];
  for (let index = 0; index < 3; index += 1) if (x[index] !== y[index]) return x[index] - y[index];
  return 0;
}

/** The highest YouEye version the app's fields need, and the first field that needs it; null when none. */
export function youeyeVersionNeeded(app: Pick<ParsedApp, 'raw' | 'setups'>): FieldUse | null {
  let highest: FieldUse | null = null;
  for (const use of newerFieldsUsed(app)) {
    if (!highest || compareVersions(use.since, highest.since) > 0) highest = use;
  }
  return highest;
}

/**
 * Problems when the app uses a field newer than its `requires.youeye` (missing counts as the first version). Rows at
 * or below `floor` (the oldest YouEye that can read where the app is published; the generator passes
 * `OLDEST_MARKET_READER`) are not enforced: no box that old reads the app.
 */
export function requiresProblems(app: Pick<ParsedApp, 'app' | 'raw' | 'setups'>, floor: string = FIRST_FORMAT_VERSION): string[] {
  const declared = app.app.requires?.youeye.slice(2) ?? null;
  const problems: string[] = [];
  for (const use of newerFieldsUsed(app)) {
    if (compareVersions(use.since, floor) <= 0) continue;
    if (declared && compareVersions(declared, use.since) >= 0) continue;
    problems.push(`${use.file}: ${use.field}${use.value ? `: ${use.value}` : ''} needs YouEye ${use.since}, but requires.youeye is `
      + `${declared ? `">=${declared}"` : 'missing'} (write requires: { youeye: ">=${use.since}" })`);
  }
  return problems;
}
