/**
 * Zod schemas for the app formats (docs/app-manifest.md):
 * `youeye.app.v1`, `youeye.setup.v1`, `youeye.bundle.v1`, `youeye.catalog.v1`.
 *
 * Every object is strict: an unknown key is an error, except keys starting with `x-`, which are
 * kept and never read. Free-form maps (env, headers, bodies) are not objects of this kind.
 */

import { combinedPinProblem, unprotectedConfigPath } from './oci';
import { z } from 'zod/v4';
import { RESERVED_ROLE_CLAIMS } from '@/lib/identity/reserved-claims';
import { INPUT_HELP_VARIABLES, InputValueError, isInputName, MAX_INPUTS, checkInputValue } from './inputs';
import { checkSignInValue, isCredentialId, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, SignInValueError } from './sign-in';
import { isRecordableHostPort, reservedHostPortReason } from './reserved-ports';
import { GATE_BYPASS_METHODS, MAX_GATE_BYPASS_PATHS, gateBypassPatternProblem } from '@/lib/admission/gate-bypass';
import { FOLDER_ID, ICON_NAME, folderNameProblem, overlappingPlaces, placeProblem } from '../household-dictionary';

// ─── Helpers ──────────────────────────────────────────────

/** A strict object that keeps (and ignores) `x-` keys. */
export function xobject<T extends z.ZodRawShape>(shape: T) {
  return z.looseObject(shape).superRefine((value, ctx) => {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (!Object.hasOwn(shape, key) && !key.startsWith('x-')) {
        ctx.addIssue({ code: 'custom', path: [key], message: `unknown field "${key}"` });
      }
    }
  });
}

const SYSTEM_APP_IDS = ['postgres', 'caddy', 'pihole', 'control', 'ui'];

export const AppId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'id must be 1–32 chars of [a-z0-9-] and start with a letter');
export const ContainerName = z.string().regex(/^[a-z0-9-]{1,30}$/, 'container name must be 1–30 chars of [a-z0-9-]');
export const SecretName = z.string().regex(/^[a-z0-9_]{1,40}$/, 'secret name must be 1–40 chars of [a-z0-9_]');
const GroupName = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, 'shared folder group must be 1–32 chars of [a-z0-9-]');
const Version = z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/, 'version must be a plain version string');
const DbIdentifier = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/, 'database identifiers are [a-z0-9_]');
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'environment variable names are [A-Za-z0-9_]');
const Text = z.string().min(1);
const Url = z.url({ protocol: /^https?$/ });
/** An OCI image reference; strict parsing additionally requires `@sha256:<64 hex>`. */
export const ImageRef = z.string().regex(/^[a-z0-9][a-z0-9._/:-]*(@sha256:[0-9a-f]{64})?$/, 'image must be an OCI image reference')
  .superRefine((image, ctx) => {
    const message = combinedPinProblem(image);
    if (message) ctx.addIssue({ code: 'custom', message });
  });
export const PINNED_IMAGE = /@sha256:[0-9a-f]{64}$/;

const scalarString = z.union([z.string(), z.number(), z.boolean()]).transform(String);
const EnvMap = z.record(EnvName, scalarString);

/** An absolute, normalized container path (no `..`, no `//`, not `/`). */
export function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') && value.length > 1 && !value.endsWith('/') && !value.includes('//')
    && !value.includes('\0') && !value.split('/').some((part) => part === '..' || part === '.');
}
const AbsPath = z.string().refine(isAbsolutePath, 'must be an absolute path without "..", "." or "//"');

/** A path on the app's own HTTP server: starts with `/`, no `//`, no scheme or host, no `..`. */
export function isRelativeHttpPath(value: string): boolean {
  if (!value.startsWith('/') || value.includes('//') || value.includes('\\') || /\s/.test(value)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value.slice(1)) || value.includes('://')) return false;
  const pathPart = value.split(/[?#]/, 1)[0];
  return !pathPart.split('/').some((part) => part === '..' || part === '.' || /^%2e%2e$/i.test(part));
}
const HttpPath = z.string().refine(isRelativeHttpPath, 'must be a path on the app itself: starts with "/", no "//", "..", scheme or host');

/** A file next to the manifest (icon, screenshot, setup file). */
export function isRelativeFile(value: string): boolean {
  return /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(value) && !value.split('/').some((part) => part === '..' || part === '.');
}
const RelativeFile = z.string().refine(isRelativeFile, 'must be a file path next to the manifest');

/** Largest native app package (`standalone.tar`): 1 GiB. The box streams it to disk, never into memory. */
export const MAX_NATIVE_PACKAGE_BYTES = 1024 * 1024 * 1024;

/**
 * A native app package's address: an exact HTTPS URL without credentials, query or fragment. The box downloads it as
 * named (redirects are followed by the release-download rules) and checks its size and SHA-256.
 */
export function isPackageURL(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
    && !value.includes('?') && !value.includes('#') && url.href === value && url.pathname.length > 1;
}
/** `source.package`: the native app's `standalone.tar`, pinned as a container image is pinned by digest. */
const NativePackage = xobject({
  url: z.string().max(2000).refine(isPackageURL, 'package url must be an exact https:// URL without credentials, query or fragment'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'package sha256 must be 64 lowercase hex characters'),
  size: z.number().int().positive().max(MAX_NATIVE_PACKAGE_BYTES, 'package size must be at most 1 GiB (1073741824 bytes)'),
});
/**
 * `image_file`: the app's image (`image:`, pinned by digest) as a file, a standard OCI image archive (what `docker save`
 * or `skopeo copy … oci-archive:` writes). The box downloads it as it downloads a native package, checks its size and
 * SHA-256, and loads it only when the archive is the image `image:`'s digest names: no registry is asked.
 */
const ImageFile = xobject({
  url: z.string().max(2000).refine(isPackageURL, 'image_file url must be an exact https:// URL without credentials, query or fragment'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'image_file sha256 must be 64 lowercase hex characters'),
  size: z.number().int().positive().max(MAX_NATIVE_PACKAGE_BYTES, 'image_file size must be at most 1 GiB (1073741824 bytes)'),
});
const SetupRef = z.string().regex(/^setup\/[a-z0-9][a-z0-9-]{0,62}\.yaml$/, 'must name a file setup/<name>.yaml');

const Seconds = z.number().int().positive().max(3600);
const Port = z.number().int().min(1).max(65535);

/** `api.auth[]` values the strict parser takes (docs/app-manifest.md, "App keys"). */
export const API_AUTH = {
  principal: ['user', 'admin'],
  provision: ['setup', 'manual', 'identity'],
  /** `bearer`, `basic` (the person's user name with the key as password) or `header:<Name>`. */
  scheme: /^(bearer|basic|token|header:[A-Za-z0-9-]{1,64})$/,
} as const;
export const MAX_AUTH_HINT = 400;
const Methods = z.array(z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])).min(1);

/** `api.tools[]` (docs/app-manifest.md, "Tools for AI agents"): what an agent may call in the app as the person. */
export const MAX_API_TOOLS = 32;
/** `api.tools` as JSON at most: the app's catalog entry in YouEye ID (64 KiB with its name, address and sign-in) holds them. */
export const MAX_API_TOOLS_BYTES = 48 * 1024;
export const API_TOOL_NAME = /^[a-z][a-z0-9_]{0,39}$/;
export const API_TOOL_PARAM = /^[a-z][a-z0-9_]{0,39}$/;
/** PUT, PATCH and DELETE change things: a tool that uses one is `access: change`. */
export const API_TOOL_CHANGE_METHODS: ReadonlySet<string> = new Set(['PUT', 'PATCH', 'DELETE']);
/** An agent sees a tool as `<app id>__<name>`; agents take names of at most this many characters. */
export const MAX_AGENT_TOOL_NAME = 64;
/** A path on the app with `{name}` places for `in: path` inputs. */
export function isApiToolPath(value: string): boolean {
  return isRelativeHttpPath(value.replace(/\{[a-z][a-z0-9_]{0,39}\}/g, 'x')) && !/[?#{}]/.test(value.replace(/\{[a-z][a-z0-9_]{0,39}\}/g, 'x'));
}
const ApiToolInput = xobject({
  type: z.enum(['string', 'integer', 'number', 'boolean']),
  in: z.enum(['path', 'query', 'body']),
  description: z.string().trim().min(1).max(300),
  required: z.boolean().optional(),
});
const ApiTool = xobject({
  name: z.string().regex(API_TOOL_NAME, 'a tool name is 1–40 chars of [a-z0-9_], starting with a letter'),
  description: z.string().trim().min(1).max(500),
  /** `read` tools only look; `change` tools may change the person's things, offered only when the person allows it. */
  access: z.enum(['read', 'change']),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().max(500).refine(isApiToolPath, 'path must be a path on the app with {name} places only, no query'),
  /** Fixed query values sent with every call. */
  query: z.record(z.string().regex(/^[A-Za-z0-9_.\-[\]]{1,64}$/), z.string().max(500)).optional(),
  /** Fixed JSON body fields sent with every call (POST, PUT, PATCH, DELETE). */
  body: z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), z.unknown()).optional(),
  /** What the agent fills in: name → type, where it goes and what it means. */
  input: z.record(z.string().regex(API_TOOL_PARAM, 'an input name is 1–40 chars of [a-z0-9_], starting with a letter'), ApiToolInput).optional(),
});
/** `api.mcp`: the app's own MCP server (Streamable HTTP), called with the person's key. */
const ApiMcp = xobject({
  path: HttpPath,
  /** The container that serves it (`main` or a sidecar's name; default main). */
  container: ContainerName.optional(),
  /** Its port in that container (default the app's web port). */
  port: Port.optional(),
});
const Scope = z.enum(['user', 'service']);

const Health = z.union([HttpPath, xobject({ path: HttpPath, timeout: Seconds.optional() })]);
/** The health of an app with no web page (no `port`): a TCP connect to one of its declared container ports. */
const TcpHealth = xobject({ tcp: Port, timeout: Seconds.optional() });
const OctalMode = z.string().regex(/^0?[0-7]{3}$/, 'mode is an octal string like "0644"');

/** A path on the app (may contain `${…}`, e.g. `${sso.slug}`). */
const AppPathTemplate = (what: string) => z.string()
  .refine((value) => isRelativeHttpPath(value.replace(/\$\{[^}]*\}/g, 'x')), `${what} must be a path on the app`);
/** A native-app redirect such as `app.immich:///oauth-callback`: a custom scheme, never http(s). */
export function isCustomSchemeUri(value: string): boolean {
  const match = /^([a-z][a-z0-9+.-]{1,63}):(\/\/\/?)?[^\s]*$/i.exec(value);
  return Boolean(match) && !['http', 'https', 'javascript', 'data', 'file', 'vbscript'].includes(match![1].toLowerCase());
}
const DataKind = z.enum(['data', 'config', 'media', 'cache']);
const OwnFolder = xobject({ path: AbsPath, kind: DataKind.optional(), backup: z.boolean().optional() })
  .refine(folder => folder.kind !== 'cache' || folder.backup === undefined,
    'A cache is temporary. Only an app’s own persistent folders can specify backup.');
const DataList = z.array(z.union([AbsPath, OwnFolder]));
const SharedFolder = z.preprocess((value, ctx) => {
  if (value && typeof value === 'object' && 'backup' in value) {
    ctx.addIssue({ code: 'custom', message: 'A shared folder has its own backup settings. Give only its path.' });
    return z.NEVER;
  }
  return value;
}, AbsPath);
/** A household folder kind (`movies`): an id of the Market's dictionary (catalog.yaml `folders:`). */
const FolderKind = z.string().regex(FOLDER_ID, 'a folder kind is 1–32 chars of [a-z0-9-] and starts with a letter');
/**
 * `folders: { <kind>: <path> | { path?, write? } }`: the household folders this container uses (docs/app-manifest.md,
 * "Household folders"). With `path` the folder alone is mounted there, read-only unless `write: true`; without, the
 * container mounts the kind's space whole (`shared:`) and the folder is its place inside that mount.
 */
const HouseholdFolder = z.union([AbsPath, xobject({ path: AbsPath.optional(), write: z.boolean().optional() })
  .refine(folder => folder.path !== undefined || folder.write === undefined,
    'write is for a folder mounted alone (path): inside a whole space the folder is writable like the rest of it')]);
const HouseholdFolders = z.record(FolderKind, HouseholdFolder);
/** A sidecar's data may also mount one of main's data volumes: `{ path, from: main }` (`main_path` when main mounts it
 * elsewhere). */
const SidecarDataList = z.array(z.union([
  AbsPath,
  OwnFolder,
  xobject({ path: AbsPath, from: z.literal('main'), main_path: AbsPath.optional(), backup: z.boolean().optional() }),
]).refine(folder => typeof folder === 'string' || !('from' in folder) || folder.backup === undefined,
  'A folder mounted from main follows its backup setting. Set backup on main.'));
/** A command's argv. Any text reaches the process (compile.ts quoteArgv); only NUL, which no argv can hold, is refused. */
const Argv = z.array(z.string().refine((arg) => !arg.includes('\0'), 'a command argument cannot hold the NUL character (U+0000)')).min(1);
/**
 * `health: { command: [...] }`: the argv run in the container, healthy on exit 0 (each try at most 10 s, every 2 s, until
 * `timeout`). Waited for when the container starts (install, update, restore); never run while the app just runs.
 */
const CommandHealth = xobject({ command: Argv, timeout: Seconds.optional() });
/** A sidecar's health: an HTTP path, `{ postgres: <user> }` (pg_isready as that user) or a command. */
const SidecarHealth = z.union([Health, xobject({ postgres: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/), timeout: Seconds.optional() }), CommandHealth]);

/**
 * `lan:`: the app joins the household network with a second NIC (`lan0`, on the box's macvlan network
 * `yelan`) when the owner leaves "Join your home network" on. Container apps with their own sign-in only.
 */
const Lan = xobject({
  /** Shown to the owner next to the switch: why the app needs the home network. */
  reason: Text,
  /** How it finds devices there (shown to the owner; the NIC is the same for all). */
  discovery: z.array(z.enum(['mdns', 'ssdp', 'broadcast'])).min(1).optional(),
});
const UsbId = z.string().regex(/^[0-9a-f]{4}$/, 'a USB vendor or product id is 4 lowercase hex digits');
/** A device node inside the container: an absolute path under /dev/. */
const DevicePath = AbsPath.refine((value) => /^\/dev\/[A-Za-z0-9._/-]+$/.test(value), 'path must be a device path under /dev/');
/**
 * `usb:`: USB devices the owner can forward to the container (any device, not one kind). `serial`: a serial
 * port (Zigbee, Z-Wave, UPS), passed by its stable `/dev/serial/by-id/` name at `path`; `raw`: the USB device itself
 * under /dev/bus/usb, for apps that drive it with libusb. `match` lists the devices the app is made for: the picker
 * shows them first. The owner picks the device by name at install or later; the app starts without it.
 */
const UsbList = z.array(xobject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/, 'a USB device name is 1–24 chars of [a-z0-9-] and starts with a letter'),
  kind: z.enum(['serial', 'raw']),
  label: Text,
  match: z.array(xobject({ vendorid: UsbId, productid: UsbId.optional() })).min(1).max(32).optional(),
  path: DevicePath.optional(),
}).superRefine((device, ctx) => {
  if (device.kind === 'serial' && !device.path) ctx.addIssue({ code: 'custom', path: ['path'], message: 'a serial device needs path (where it appears in the container, e.g. /dev/ttyUSB0)' });
  if (device.kind === 'raw' && device.path) ctx.addIssue({ code: 'custom', path: ['path'], message: 'a raw device appears under /dev/bus/usb; it has no path' });
})).min(1).max(4);

/**
 * `gpu:`: the container uses the box's GPU: AMD or Intel, its render node at /dev/dri/renderD128, when the box has
 * one and the owner leaves "Uses the GPU" on. `use` says what for (shown to the owner); `need: required` refuses the
 * install on a box without a GPU. `images` (sidecars only): the image the container runs instead on a box with that
 * vendor's GPU. `gid`/`mode`: the render node's group and mode in the container, for an image that runs as a user.
 * `memory` (MiB): the box's memory this container needs before it uses the GPU; on a box with less it runs as if there
 * were none (its own image, no render node). Not with `need: required`.
 */
const Gpu = xobject({
  use: z.array(z.enum(['video', 'compute'])).min(1).max(2)
    .refine((list) => new Set(list).size === list.length, 'use lists video and compute at most once each'),
  need: z.enum(['optional', 'required']).optional(),
  images: xobject({ intel: ImageRef.optional(), amd: ImageRef.optional() })
    .refine((images) => Boolean(images.intel || images.amd), 'images names an image for intel or amd').optional(),
  gid: z.number().int().min(0).max(65535).optional(),
  mode: OctalMode.optional(),
  memory: z.number().int().min(512).max(1048576).optional(),
}).refine((gpu) => !(gpu.memory && gpu.need === 'required'),
  { message: 'memory is for a container that can do without the GPU; it cannot go with need: required', path: ['memory'] });

/** Most host ports an app may declare (`ports:` on the app and its sidecars together). */
export const MAX_APP_PORTS = 16;
export const PortName = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/, 'a port name is 1–24 chars of [a-z0-9-] and starts with a letter');
/**
 * `ports:`: ports the app serves on the box's own address that are not its web page (voice, MQTT, game servers).
 * They are not behind the YouEye gate: the app's own login protects them. `container` is where the app listens,
 * `host` the box's port (the owner may pick another at install); `flexible`: another free port is fine when `host` is
 * taken (the app tells its clients the port itself, or they are told it).
 */
const PortList = z.array(xobject({
  name: PortName,
  protocol: z.enum(['tcp', 'udp', 'both']),
  container: Port,
  host: Port,
  flexible: z.boolean().optional(),
  description: Text.optional(),
}).superRefine((port, ctx) => {
  // This schema also reads installed copies. The strict reader checks newly reserved ports below.
  const reason = !isRecordableHostPort(port.host) && reservedHostPortReason(port.host);
  if (reason) ctx.addIssue({ code: 'custom', path: ['host'], message: reason });
})).min(1).max(MAX_APP_PORTS);

// ─── App manifest ─────────────────────────────────────────

const Listing = xobject({
  tagline: z.string().optional(),
  description: z.string().optional(),
  long_description: z.string().optional(),
  release_notes: z.string().optional(),
  category: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
  tags: z.array(z.string().min(1).max(40)).optional(),
  icon: z.string().regex(/^[a-z0-9-]{1,60}$/, 'icon is a Lucide icon name').optional(),
  icon_file: RelativeFile.optional(),
  screenshots: z.array(xobject({ path: RelativeFile, caption: z.string().optional() })).optional(),
  website: Url.optional(),
  developer: z.string().optional(),
  license: z.string().optional(),
  source_code: Url.optional(),
  support: Url.optional(),
  docs: Url.optional(),
  /** false: the app's address answers, but has no page for people (a sync server): the dashboard shows how to connect. */
  web_page: z.boolean().optional(),
  /** Plain text the dashboard shows people under "How to connect" (apps with no web page). */
  how_to_connect: z.string().min(1).max(1000).optional(),
});

/**
 * `database.engine_upgrade`: how an update moves the app's own database to the engine image a new version declares.
 * `dump-restore` dumps it with the old engine, starts the new image on an emptied data volume and loads the dump (a
 * newer PostgreSQL major). Checked with the whole app below, for messages that name the field: only an own database
 * (`sidecar:`) has one, since the shared server is YouEye's.
 */
const ENGINE_UPGRADES = ['dump-restore'];

const Database = z.union([
  z.literal('none'),
  z.literal('postgres'),
  xobject({ postgres: xobject({ name: DbIdentifier, user: DbIdentifier }), engine_upgrade: z.string().optional() }),
  xobject({ sidecar: ContainerName, name: DbIdentifier, user: DbIdentifier.optional(), engine_upgrade: z.string().optional() }),
]);

const ClaimValue = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/);
// A role claim value: one string, or a list (sent as a JSON array) for apps that read a list of roles.
const RoleClaimValue = z.union([ClaimValue, z.array(z.string().regex(/^[A-Za-z0-9_.: -]{1,64}$/)).min(1).max(16)]);
const Sso = xobject({
  callback: AppPathTemplate('callback'),
  entry: AppPathTemplate('entry').optional(),
  /** Paths on the app, or custom-scheme URIs of the app's own clients (never http(s) URLs). */
  extra_callbacks: z.array(z.string().refine(
    (value) => isRelativeHttpPath(value.replace(/\$\{[^}]*\}/g, 'x')) || isCustomSchemeUri(value),
    'extra callbacks are paths on the app or custom-scheme URIs (e.g. app.immich:///oauth-callback)',
  )).optional(),
  backchannel_logout: HttpPath.optional(),
  admin_group: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/).optional(),
  /** Admins are marked by a claim value instead of a group (also requested as an OAuth scope). */
  role_claim: xobject({
    claim: ClaimValue.refine((claim) => !RESERVED_ROLE_CLAIMS.has(claim.toLowerCase()),
      'role_claim.claim names a standard claim or scope (sub, email, groups, is_admin, …); choose an app-specific name'),
    admin_value: RoleClaimValue,
    default_value: RoleClaimValue,
  })
    .refine((value) => Array.isArray(value.admin_value) === Array.isArray(value.default_value),
      'role_claim admin_value and default_value are both strings or both lists')
    .optional(),
  env: EnvMap.optional(),
  /**
   * The app's client gets the public https issuer (`https://id.<box>/application/o/<slug>/`) instead of the internal
   * one: for OIDC clients that refuse an http issuer (go-oidc, Python libraries that insist on https). Its
   * `${sso.issuer}` and `${sso.discovery_url}` are then the https ones, and so is `iss` in its tokens.
   */
  public_issuer: z.boolean().optional(),
}).refine((value) => !(value.admin_group && value.role_claim), 'sso has admin_group or role_claim, not both');

/**
 * `aliases:`: more names the app's other containers reach this one by, inside the app only (each container already
 * answers to its own name: a sidecar's `name`, and `main`). Not `id` (YouEye ID), `localhost` or `main`.
 */
export const MAX_ALIASES = 4;
const RESERVED_ALIASES = ['id', 'localhost', 'main'];
const Aliases = z.array(ContainerName
  .refine((name) => !RESERVED_ALIASES.includes(name), 'an alias cannot be id (YouEye ID), localhost or main')
  .refine((name) => !/^(app|youeye)-/.test(name), 'an alias cannot start with app- or youeye- (the box\'s own container names)'))
  .min(1).max(MAX_ALIASES);

const Sidecar = xobject({
  name: ContainerName.refine((name) => name !== 'main', '"main" is reserved for the app itself'),
  aliases: Aliases.optional(),
  image: ImageRef,
  port: Port.optional(),
  data: SidecarDataList.optional(),
  env: EnvMap.optional(),
  command: Argv.optional(),
  health: SidecarHealth.optional(),
  usb: UsbList.optional(),
  ports: PortList.optional(),
  gpu: Gpu.optional(),
  /** Household shared folders (group → path) this sidecar mounts, as main's `shared:` (since 0.9.0). */
  shared: z.record(GroupName, SharedFolder).optional(),
  /** Household folders (kind → path) this sidecar uses, as main's `folders:`. */
  folders: HouseholdFolders.optional(),
});

/**
 * `jobs:`: a container that runs to completion after the sidecars are healthy and before main starts, at install and at
 * each update (`when`). Its own image and command (default: the image's), env and variables as a sidecar's, and main's
 * data (`from: main`; a job keeps nothing of its own). A failure fails the install or rolls the update back.
 */
export const MAX_JOBS = 4;
export const DEFAULT_JOB_TIMEOUT_SECONDS = 600;
const Job = xobject({
  name: ContainerName.refine((name) => name !== 'main', '"main" is reserved for the app itself'),
  image: ImageRef,
  command: Argv.optional(),
  env: EnvMap.optional(),
  data: z.array(xobject({ path: AbsPath, from: z.literal('main'), main_path: AbsPath.optional() })).min(1).optional(),
  when: z.array(z.enum(['install', 'update'])).min(1).max(2)
    .refine((list) => new Set(list).size === list.length, 'when lists install and update at most once each').optional(),
  timeout: Seconds.optional(),
});

/**
 * `routes:`: another web address of the app, `https://<subdomain>-<name>.<domain>`, to a port of main or a sidecar,
 * behind the app's own sign-in rules (its gate, public access and who may use it apply to every address).
 */
export const MAX_ROUTES = 4;
export const ROUTE_NAME = /^[a-z][a-z0-9-]{0,15}$/;
const Route = xobject({
  name: z.string().regex(ROUTE_NAME, 'a route name is 1–16 chars of [a-z0-9-] and starts with a letter')
    .refine((name) => !name.endsWith('-'), 'a route name does not end with -'),
  container: ContainerName.optional(),
  port: Port,
  description: z.string().max(200).optional(),
});

const SurfaceSize = z.tuple([z.number().positive(), z.number().positive()]);
const SettingsField = xobject({
  key: Text,
  type: Text,
  label: Text,
  description: z.string().optional(),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
  choices: z.array(xobject({ value: z.string(), label: z.string() })).optional(),
});
const Surface = xobject({
  id: z.string().regex(/^[a-z0-9-]{1,64}$/),
  kind: z.enum(['widget', 'info-card', 'timeline-card', 'notification', 'settings-panel']),
  placement: z.enum(['dashboard', 'timeline', 'notification-center', 'app-settings', 'app-detail']),
  name: z.string().optional(),
  description: z.string().optional(),
  embed: HttpPath,
  permissions: z.array(Text).optional(),
  size: xobject({ default: SurfaceSize.optional(), min: SurfaceSize.optional(), max: SurfaceSize.optional() }).optional(),
  refresh: z.number().int().positive().optional(),
  settings: z.array(SettingsField).optional(),
  triggers: z.array(Text).optional(),
});

/**
 * `credentials:` the sign-in YouEye makes for the app, shown to admins. An entry with `id` and `choose` lets the owner
 * choose its user name and password at install (and change them later with `change: restart`); docs/app-manifest.md,
 * "Credentials".
 */
const Choose = xobject({
  username: z.enum(['name', 'email']).optional(),
  password: z.literal(true).optional(),
  change: z.enum(['restart', 'none']).optional(),
  password_chars: z.enum(['url-safe']).optional(),
  min_length: z.number().int().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH).optional(),
}).superRefine((choose, ctx) => {
  if (!choose.username && !choose.password) ctx.addIssue({ code: 'custom', path: [], message: 'choose names username, password or both' });
  if (!choose.password && (choose.password_chars || choose.min_length !== undefined)) {
    ctx.addIssue({ code: 'custom', path: [], message: 'password_chars and min_length need password: true' });
  }
});
const Credential = xobject({
  label: Text,
  username: Text,
  password: SecretName,
  id: z.string().optional(),
  choose: Choose.optional(),
}).superRefine((entry, ctx) => {
  if (entry.id !== undefined && !isCredentialId(entry.id)) {
    ctx.addIssue({ code: 'custom', path: ['id'], message: 'an id is 1–40 chars of [a-z0-9_], starts with a letter and is not "constructor"' });
  }
  if (entry.choose && entry.id === undefined) ctx.addIssue({ code: 'custom', path: ['choose'], message: 'an entry with choose: has an id' });
  // The user name offered in the dialog must be one the owner could type.
  if (entry.choose?.username) {
    try {
      checkSignInValue({ username: entry.choose.username, change: 'none', minLength: MIN_PASSWORD_LENGTH }, 'username', entry.username, 'username');
    } catch (error) {
      if (!(error instanceof SignInValueError)) throw error;
      ctx.addIssue({ code: 'custom', path: ['username'], message: `with choose.username, the default ${error.message.replace(/^username user name: /, '')}` });
    }
  }
});

/**
 * `inputs:` values the owner types (API keys, client IDs and secrets only they have), asked at install and changed in
 * Settings → Apps; `${input.<name>}` in env, command, files and setup files.
 */
const OneLine = (max: number) => z.string().min(1).max(max).refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'must be one line');
const Input = xobject({
  label: OneLine(80),
  help: z.string().max(1000).optional(),
  link: z.url({ protocol: /^https$/ }).max(2000).optional(),
  secret: z.boolean().optional(),
  required: z.boolean().optional(),
  default: z.string().max(4096).optional(),
}).superRefine((input, ctx) => {
  const issue = (path: string[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  if (input.label.includes('${')) issue(['label'], 'a label holds no variables');
  for (const match of (input.help ?? '').matchAll(/\$\{([^}]*)\}/g)) {
    if (!(INPUT_HELP_VARIABLES as readonly string[]).includes(match[1].trim())) {
      issue(['help'], `help may use only ${INPUT_HELP_VARIABLES.map((name) => `\${${name}}`).join(', ')}`);
    }
  }
  if (input.default !== undefined) {
    if (input.secret) issue(['default'], 'a secret input has no default');
    if (input.required) issue(['default'], 'a required input has no default (the owner gives its value)');
    if (input.default.includes('${')) issue(['default'], 'a default holds no variables');
    try { checkInputValue(input.default, 'default'); } catch (error) {
      if (error instanceof InputValueError) issue(['default'], error.message);
    }
  }
});

const Connect = xobject({
  app: AppId.refine((id) => !SYSTEM_APP_IDS.includes(id), 'connections cannot target system containers').optional(),
  type: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
  name: Text,
  description: z.string().optional(),
  scope: Scope.optional(),
  setup: SetupRef.optional(),
  port: Port.optional(),
  proxy: xobject({ paths: z.array(HttpPath.or(z.string().regex(/^\/[A-Za-z0-9._~/*-]*$/))).min(1), methods: Methods.optional() }).optional(),
  /**
   * A link: the consumer's file configures the consumer alone (a page of the other app in its menu). No network
   * path, no grant and no approval: made when both apps are installed; the owner can turn one off.
   */
  link: z.boolean().optional(),
  /** A connection by type that takes every installed provider of the type (one approval each), not just one. */
  many: z.boolean().optional(),
  /**
   * `person`: the connection carries the key of the person who made it (their own key for the other app, from their
   * vault), as `${peer.api_key}`, so the consumer sees what that person sees there. Any text here (a frozen copy is
   * read as it is); the strict parser takes only `person`.
   */
  key: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/).optional(),
  /**
   * The install dialog offers it switched off and says why: everyone who uses the app sees what the connection
   * brings in. Never for one the app needs to work well. It changes nothing anywhere else.
   */
  off_at_install: z.boolean().optional(),
}).superRefine((value, ctx) => {
  const issue = (path: string[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  if (Boolean(value.app) === Boolean(value.type)) issue([], 'a connection names exactly one of app or type');
  if (value.link) {
    for (const field of ['scope', 'port', 'proxy', 'many', 'key', 'off_at_install'] as const) {
      if (value[field] !== undefined) issue([field], `a link (link: true) has no ${field}: it makes no network path and needs no approval`);
    }
  }
  if (value.many && !value.type) issue(['many'], 'many is for a connection by type (type:)');
});

const HttpsLink = z.url({ protocol: /^https$/ }).max(2000);

/**
 * `remote_access:`: what YouEye needs to show the app's state and its switches. `routes: advertised`: the app
 * advertises `${remote_access.routes}` itself; `dashboard`: the owner enters the box's address in the service's own
 * dashboard. `status`: a command run in main whose output says the state (docs/app-manifest.md, the status contract).
 */
const RemoteAccess = xobject({
  network: Text,
  routes: z.enum(['advertised', 'dashboard']),
  console: HttpsLink.optional(),
  status: Argv.optional(),
  exit_node: z.literal(true).optional(),
  get_app: HttpsLink.optional(),
});

/** What a page provider's page is called and who sees it in the app that shows it. */
const PageSpec = xobject({
  title: Text.optional(),
  icon: z.string().regex(/^mdi:[a-z0-9-]{1,64}$/, 'icon is mdi:<name>').optional(),
  audience: z.enum(['admins', 'everyone']).optional(),
});

/** Drive fills these values only after the person has chosen a file. Nothing here is an install-time variable. */
function messageBlock(load = false) {
  return z.record(z.string().refine(key => !key.includes('${')), z.json()).superRefine((block, ctx) => {
    const json = JSON.stringify(block);
    if (!Object.keys(block).length || new TextEncoder().encode(json).length > 4096) {
      ctx.addIssue({ code: 'custom', message: 'a message must be a nonempty JSON object of at most 4096 bytes' });
    }
    const inspect = (value: unknown): boolean => {
      if (typeof value === 'string') return !value.includes('${') || (load && /^\$\{open\.(text|dataurl|name|type|readonly)\}$/.test(value));
      return !value || typeof value !== 'object'
        || Object.entries(value).every(([key, item]) => !key.includes('${') && inspect(item));
    };
    if (!inspect(block)) ctx.addIssue({ code: 'custom', message: 'only load values may use whole Drive placeholders' });
  });
}

const MessageExchange = xobject({
  ready: messageBlock(),
  load: messageBlock(true),
  save: z.array(xobject({
    match: messageBlock(),
    field: Text.refine(key => !key.includes('${')),
  })).max(4).optional(),
  saved: messageBlock().optional(),
  /** The app has changes it has not handed over yet, and that it has none any more. */
  changed: messageBlock().optional(),
  clean: messageBlock().optional(),
  close: messageBlock().optional(),
  encoding: z.enum(['json-text', 'object']).default('json-text'),
});

const FileHandler = xobject({
  types: z.array(z.string().regex(/^[a-z0-9][a-z0-9_+-]{0,31}$/, 'use a lowercase file ending of up to 32 characters, without the dot')).min(1).max(32),
  name: Text.refine(name => !name.includes('${')).optional(),
  url: AppPathTemplate('url').refine(value => !value.includes('#') && !/\p{Cc}/u.test(value), 'use a path and optional query'),
  write: z.boolean().default(false),
  by: z.enum(['link', 'message']).default('link'),
  message: MessageExchange.optional(),
}).superRefine((handler, ctx) => {
  const messages = handler.by === 'message';
  if (messages !== !!handler.message) {
    ctx.addIssue({ code: 'custom', path: ['message'], message: 'by: message and message must be used together' });
  }
  const allowed = ['name', 'type'];
  if (!messages) allowed.push('read');
  if (!messages && handler.write) allowed.push('save');
  const rest = handler.url.replace(/\$\{open\.([a-z]+)\}/g, (token, name) => allowed.includes(name) ? '' : token);
  if (rest.includes('${')) {
    ctx.addIssue({ code: 'custom', path: ['url'], message: 'unknown or unavailable Drive variable for this handler' });
  }
});

const Opens = xobject({
  wopi: xobject({
    discovery: HttpPath.refine(path => !/[?#]|\p{Cc}|\$\{|%(?![0-9a-f]{2})/iu.test(path), 'use only the discovery path'),
  }).optional(),
  files: z.array(FileHandler).min(1).max(8).optional(),
}).refine(value => value.wopi || value.files, 'opens needs wopi or files');

/** Who gets an app's message that names no person. */
export const NOTIFY_AUDIENCES = ['everyone', 'admins'] as const;
export type NotifyAudience = typeof NOTIFY_AUDIENCES[number];

/** A field of the app's answer: names and list positions with dots between them. */
export const NOTIFY_FIELD = /^[A-Za-z_][A-Za-z0-9_-]{0,63}(?:\.(?:[A-Za-z_][A-Za-z0-9_-]{0,63}|\d{1,3})){0,7}$/;
/** Text with `{field}` places, filled from one entry of the app's answer. */
export const NOTIFY_PLACE = /\{([^{}]*)\}/g;
const NotifyField = z.string().regex(NOTIFY_FIELD, 'a field of the answer, like subject.title');
const NotifyText = z.string().trim().min(1).max(300)
  .refine((value) => !value.includes('${') && [...value.matchAll(NOTIFY_PLACE)].every((match) => NOTIFY_FIELD.test(match[1]))
    && !/[{}]/.test(value.replace(NOTIFY_PLACE, '')), 'text with {field} places, no ${…}');
const NotifyPath = z.string().max(500).refine(isRelativeHttpPath, 'a path on the app, starting with /').refine((value) => !/[${}#]/.test(value), 'a fixed path, no ${…} or {…}');

const NotifyInbox = xobject({
  path: NotifyPath,
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), z.string().max(200).refine((value) => !/[\u0000-\u001f\u007f]|\$\{/.test(value), 'one line, no ${…}')).optional(),
  /** Where the list is in the answer; absent: the answer is the list. */
  list: NotifyField.optional(),
  id: NotifyField,
  /** A field that changes when the app raises the same entry again. */
  changed: NotifyField.optional(),
  /** Only entries with these values (`unread: true`, `read_at: null`). */
  when: z.record(NotifyField, z.union([z.string().max(200), z.number(), z.boolean(), z.null()])).optional(),
  /** The field that says what kind of entry it is, and the title of each kind; a kind not listed takes `title`, else is left out. */
  kind: NotifyField.optional(),
  titles: z.record(z.string().min(1).max(100), NotifyText).optional(),
  title: NotifyText.optional(),
  message: NotifyText.optional(),
  link: NotifyText.optional(),
}).refine((value) => value.title || value.titles, 'inbox needs title or titles')
  .refine((value) => Boolean(value.kind) === Boolean(value.titles), 'kind and titles go together');

const Notify = xobject({
  env: EnvMap.optional(),
  audience: z.enum(NOTIFY_AUDIENCES).optional(),
  /** The value `setup/api-user.yaml` keeps in the vault that is the app's own id of the person. */
  account: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).optional(),
  /** Where the app answers a person's own key for one of its items: only people who may see it get a message about it. */
  items: xobject({
    path: z.string().max(500).refine((value) => value.split('{id}').length === 2 && isRelativeHttpPath(value.replace('{id}', 'x')) && !/[${}#]/.test(value.replace('{id}', 'x')),
      'a path on the app with {id} in it once'),
  }).optional(),
  /** The person's own list of notifications in the app, read with their key. */
  inbox: NotifyInbox.optional(),
});

export const FrozenAppSchema = xobject({
  schema: z.literal('youeye.app.v1'),
  id: AppId,
  version: Version,
  name: Text,
  requires: xobject({ youeye: z.string().regex(/^>=\d+\.\d+\.\d+$/, 'requires.youeye must be ">=X.Y.Z"') }).optional(),
  /**
   * An update from a version below `before` needs a person (a manual data move, a step the app can't do by itself): an
   * automatic update holds it and tells the owner `reason`; the owner's own Update still runs it. Kept on later
   * versions, so a box that skips versions is still held.
   */
  manual_update: xobject({ before: Version, reason: Text }).optional(),
  subdomain: z.string().regex(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/).optional(),
  listing: Listing.optional(),

  image: ImageRef.optional(),
  /** `image:` as a file (an OCI archive) the box downloads and checks, instead of a registry pull. */
  image_file: ImageFile.optional(),
  /**
   * `platform: native`: an app built for YouEye (its app token, dashboard surfaces, `profile:read`, sign-out with the
   * account, the version shown as YouEye shows it). An app with `source:` is native without it.
   */
  platform: z.literal('native').optional(),
  /** A native app in a system container: its Node.js runtime and, from a market, its package (`source.package`, required there). */
  source: xobject({ node: z.enum(['22', '24']), package: NativePackage.optional() }).optional(),
  /** The app's web page (HTTP). Optional only for an app that declares `ports:` or `remote_access:` (it has no web page then). */
  port: Port.optional(),
  /** More names main answers to inside the app (it always answers to `main`). */
  aliases: Aliases.optional(),
  health: z.union([Health, TcpHealth, CommandHealth]).optional(),
  command: Argv.optional(),
  internet: z.boolean().optional(),
  lan: Lan.optional(),
  /**
   * The app needs devices on the home network (a NAS share, a printer, a media player): "Can reach devices on your
   * home network" starts on at install. The reason is shown next to the switch.
   */
  lan_access: xobject({ reason: Text }).optional(),
  /**
   * An "Away from home" app (Tailscale, NetBird, Pangolin): it connects the box to a VPN service, so the household's
   * phones and laptops reach the box and its apps from anywhere as at home. It has no web page of its own (no `port`
   * needed), needs the internet and never joins the home network. docs/app-manifest.md, "Away from home apps".
   */
  remote_access: RemoteAccess.optional(),
  usb: UsbList.optional(),
  ports: PortList.optional(),
  gpu: Gpu.optional(),

  database: Database.optional(),
  data: DataList.optional(),
  shared: z.record(GroupName, SharedFolder).optional(),
  folders: HouseholdFolders.optional(),

  env: EnvMap.optional(),
  secrets: z.record(SecretName, z.union([
    z.null(),
    xobject({ kind: z.enum(['password', 'key', 'hex']).optional(), length: z.number().int().min(8).max(256).optional() }),
  ])).optional(),
  credentials: z.array(Credential).superRefine((entries, ctx) => {
    const seen = new Set<string>();
    entries.forEach((entry, index) => {
      if (!entry.id) return;
      if (seen.has(entry.id)) ctx.addIssue({ code: 'custom', path: [index, 'id'], message: `id "${entry.id}" is used by another credentials entry` });
      seen.add(entry.id);
    });
  }).optional(),
  inputs: z.record(z.string(), Input).superRefine((inputs, ctx) => {
    for (const name of Object.keys(inputs)) {
      if (!isInputName(name)) ctx.addIssue({ code: 'custom', path: [name], message: 'an input name is 1–40 chars of [a-z0-9_], starts with a letter and is not "constructor"' });
    }
    if (Object.keys(inputs).length > MAX_INPUTS) ctx.addIssue({ code: 'custom', path: [], message: `at most ${MAX_INPUTS} inputs` });
  }).optional(),
  files: z.array(xobject({
    path: AbsPath,
    container: ContainerName.optional(),
    mode: OctalMode.optional(),
    dir_mode: OctalMode.optional(),
    template: z.string(),
  })).optional(),

  sso: Sso.optional(),
  ai: xobject({ env: EnvMap }).optional(),
  smtp: xobject({ env: EnvMap }).optional(),
  /**
   * The app sends its notifications into YouEye (`${notify.*}`, docs/app-notifications.md). `env` is what the app reads
   * the address from (an app set up through its own API has `setup/notify.yaml` instead); `audience` is who gets a
   * message that names no person: everyone who may open the app (the default) or the admins among them.
   */
  notify: Notify.optional(),
  forward_auth: z.boolean().optional(),
  // The app protects itself (its own password, PINs or accounts): install with public access on, shown to the
  // owner as a pre-selected choice. Market catalog installs only; apps added by URL default to off.
  public_access: z.boolean().optional(),
  // Who may use a new install: `owner` starts the install on "Only me" (an agent that acts for one person).
  default_access: z.enum(['owner']).optional(),
  /**
   * A single-admin app that may sign in with YouEye only (the owner's switch, on by default; its own login off behind
   * YouEye's proxy through `${access.youeye_sign_in}`): the paths where the app itself always checks its own API key,
   * which the gate then lets through without YouEye sign-in (phone apps, browser extensions, other servers).
   * `admission/gate-bypass.ts`.
   */
  gate_bypass: z.array(xobject({
    paths: z.array(z.string().superRefine((path, ctx) => {
      const problem = gateBypassPatternProblem(path);
      if (problem) ctx.addIssue({ code: 'custom', message: problem });
    })).min(1),
    methods: z.array(z.enum(GATE_BYPASS_METHODS)).min(1),
    why: z.string().trim().min(1).max(500),
  })).min(1).optional(),

  sidecars: z.array(Sidecar).optional(),
  jobs: z.array(Job).min(1).max(MAX_JOBS).optional(),
  routes: z.array(Route).min(1).max(MAX_ROUTES).optional(),
  /**
   * Sidecars the main container may run commands in, through the app's Docker API stand-in (`${exec.docker_host}`).
   * Only this app's own sidecars; Spine serves it on the app's gateway, to main alone.
   */
  exec: z.array(ContainerName).min(1).optional(),

  provides: z.array(xobject({
    type: z.string().regex(/^[a-z0-9-]{1,40}$/),
    description: z.string().optional(),
    port: Port.optional(),
    scope: Scope.optional(),
    /** `type: page` only: the app's page as another app shows it. */
    page: PageSpec.optional(),
  }).refine((value) => value.page === undefined || value.type === 'page', { path: ['page'], message: 'page: is for type: page' })).optional(),
  opens: Opens.optional(),
  connects: z.array(Connect).optional(),
  /** The secret that holds this app's API key (`${peer.api_key}`/`${self.api_key}` in connect files). */
  api_key: xobject({ secret: SecretName }).optional(),
  api: xobject({
    base: HttpPath.optional(),
    spec: z.union([z.literal('none'), HttpPath]).optional(),
    /**
     * How the app's API takes a key (docs/app-manifest.md, "App keys"). Free text in the first format; the strict
     * parser takes only the values in `API_AUTH` (an installed app's frozen copy is read as it is).
     */
    auth: z.array(xobject({
      id: z.string().regex(/^[a-z0-9-]{1,40}$/),
      principal: Text,
      scheme: Text,
      provision: Text,
      /** Where a person finds their own key in the app (Settings → Keys and access, "Add key"). */
      hint: z.string().min(1).max(MAX_AUTH_HINT).optional(),
      /** A GET on the app that answers 2xx with a working key, and 401 or 403 with one the app refuses. */
      check: HttpPath.optional(),
    })).optional(),
    identity: Text.optional(),
    /** Tools an AI agent may call in the app as the person (YouEye 0.11.0+). */
    tools: z.array(ApiTool).min(1).max(MAX_API_TOOLS).optional(),
    /** The app's own MCP server, whose tools an agent may call as the person (YouEye 0.11.0+). */
    mcp: ApiMcp.optional(),
  }).optional(),
  /**
   * The person's own files in the app, shown in Drive (YouEye 0.11.0+; docs/app-manifest.md, "Files in Drive"). Its
   * shape and rules are in `./drive.ts`: the strict parser checks them, a frozen copy that breaks one only loses its
   * folder in Drive.
   */
  drive: z.unknown().optional(),

  data_ownership: xobject({ per_user: z.literal('identity_uuid') }).optional(),
  capabilities: xobject({
    widgets: z.boolean().optional(),
    settings_panel: z.boolean().optional(),
    notifications: z.union([z.boolean(), z.literal('push')]).optional(),
    info_cards: z.boolean().optional(),
    events: z.array(Text).optional(),
  }).optional(),
  surfaces: z.array(Surface).optional(),
  proxy: z.array(xobject({
    // A DNS name, optionally with one leading wildcard label (`*.wikipedia.org`).
    host: z.string().regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'proxy host must be a DNS name, optionally *.<name>'),
    paths: z.array(z.string().regex(/^\/[A-Za-z0-9._~/*%-]*$/)).min(1),
    methods: Methods.optional(),
  })).optional(),
  link_handlers: z.array(xobject({
    type: Text,
    description: z.string(),
    endpoint: HttpPath.optional(),
    triggers: z.array(Text).min(1),
  })).optional(),
}).superRefine((app, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  if (Boolean(app.image) === Boolean(app.source)) issue(['image'], 'an app has exactly one of image (container app) or source (native app)');
  const sidecars = new Set<string>();
  for (const [index, sidecar] of (app.sidecars ?? []).entries()) {
    if (sidecars.has(sidecar.name)) issue(['sidecars', index, 'name'], `duplicate sidecar "${sidecar.name}"`);
    sidecars.add(sidecar.name);
  }
  if (app.image_file && !app.image) issue(['image_file'], 'image_file is the file of the app\'s image: it needs image:');
  else if (app.image_file && !/@sha256:[0-9a-f]{64}$/.test(app.image ?? '')) {
    issue(['image_file'], 'image_file needs image: pinned by digest (@sha256:…): the file must be that image');
  }
  if (app.source && sidecars.size > 0) issue(['sidecars'], 'apps with source: have no sidecars');
  // Short names: every container's name and aliases are one set inside the app.
  const shortNames = new Set<string>(['main', ...sidecars]);
  const aliasesOf = (where: (string | number)[], list: string[] | undefined) => {
    for (const [index, alias] of (list ?? []).entries()) {
      if (shortNames.has(alias)) issue([...where, index], `the name "${alias}" is used twice in the app`);
      shortNames.add(alias);
    }
  };
  aliasesOf(['aliases'], app.aliases);
  for (const [index, sidecar] of (app.sidecars ?? []).entries()) aliasesOf(['sidecars', index, 'aliases'], sidecar.aliases);
  // Jobs: container apps only; their names (`app-<id>-<name>`) are unique with the sidecars'.
  if (app.source && app.jobs) issue(['jobs'], 'jobs: are for container apps (image:)');
  const jobNames = new Set<string>();
  for (const [index, job] of (app.jobs ?? []).entries()) {
    if (sidecars.has(job.name) || jobNames.has(job.name)) issue(['jobs', index, 'name'], `the name "${job.name}" is used twice in the app`);
    jobNames.add(job.name);
  }
  // Routes: names unique; to main or a sidecar the app declares; only an app with a web page has more addresses.
  const routeNames = new Set<string>();
  for (const [index, route] of (app.routes ?? []).entries()) {
    if (routeNames.has(route.name)) issue(['routes', index, 'name'], `duplicate route "${route.name}"`);
    routeNames.add(route.name);
    if (route.container && route.container !== 'main' && !sidecars.has(route.container)) {
      issue(['routes', index, 'container'], `unknown container "${route.container}"`);
    }
  }
  if (app.routes && app.port === undefined) issue(['routes'], 'routes needs a web page: an app without port has no web address');
  if (app.aliases && sidecars.size === 0) issue(['aliases'], 'aliases are names main\'s sidecars reach it by: an app without sidecars has none');
  if (app.source && app.lan) issue(['lan'], 'lan: is for container apps (image:); an app with source: cannot join the home network');
  if (app.source && app.usb) issue(['usb'], 'usb: is for container apps (image:)');
  if (app.source && app.gpu) issue(['gpu'], 'gpu: is for container apps (image:)');
  if (app.gpu?.images) issue(['gpu', 'images'], 'images is for sidecars: the app\'s own container runs its image');
  // On the home network the app's replies to a device in the house leave by lan0, not back through the box, so a
  // port forwarded by the box would never answer: devices reach such an app at its own home-network address.
  if (app.lan && app.ports?.length) {
    issue(['ports'], 'an app with lan: is reached at its own address on the home network: its own container takes no ports: (a sidecar may)');
  }
  const usbNames = new Set<string>();
  const usbPaths = new Map<string, Set<string>>();
  const usbOf = (where: (string | number)[], container: string, list: z.infer<typeof UsbList> | undefined) => {
    for (const [index, device] of (list ?? []).entries()) {
      if (usbNames.has(device.name)) issue([...where, index, 'name'], `duplicate USB device "${device.name}"`);
      usbNames.add(device.name);
      const paths = usbPaths.get(container) ?? new Set<string>();
      if (device.path && paths.has(device.path)) issue([...where, index, 'path'], `two USB devices at ${device.path}`);
      if (device.path) paths.add(device.path);
      usbPaths.set(container, paths);
    }
  };
  usbOf(['usb'], 'main', app.usb);
  for (const [index, sidecar] of (app.sidecars ?? []).entries()) usbOf(['sidecars', index, 'usb'], sidecar.name, sidecar.usb);
  for (const [index, file] of (app.files ?? []).entries()) {
    if (file.container && file.container !== 'main' && !sidecars.has(file.container)) {
      issue(['files', index, 'container'], `unknown container "${file.container}"`);
    }
    const folders = !file.container || file.container === 'main'
      ? app.data : app.sidecars?.find(c => c.name === file.container)?.data;
    const mounts = (folders ?? []).map(v => {
      const path = typeof v === 'string' ? v : v.path;
      const owner = typeof v !== 'string' && 'from' in v
        ? app.data?.find(main => typeof main !== 'string' && main.path === (v.main_path ?? path)) : v;
      return { path, excluded: typeof owner === 'object' && owner.backup === false };
    });
    if (unprotectedConfigPath(file.path, app.id, mounts)) {
      issue(['files', index, 'path'], 'Generated files need a backed-up folder for restore and rollback. Move this file or remove backup: false.');
    }
  }
  // Household folders mounted alone (`folders:` with a path): neither the same as, inside nor above another mount of
  // the container (its data, its shared folders, its other folders). Two folders may sit side by side.
  const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const foldersOf = (where: (string | number)[], data: Array<string | { path: string }> | undefined,
    shared: Record<string, string> | undefined, folders: z.infer<typeof HouseholdFolders> | undefined) => {
    const mounts = [...(data ?? []).map(v => typeof v === 'string' ? v : v.path), ...Object.values(shared ?? {})];
    const own: string[] = [];
    for (const [kind, folder] of Object.entries(folders ?? {})) {
      const path = typeof folder === 'string' ? folder : folder.path;
      if (path === undefined) continue;
      const clash = [...mounts, ...own].find(other => overlaps(other, path));
      if (clash) issue([...where, kind], `${path} is ${clash === path ? 'the same as' : 'inside or above'} ${clash}, another mount of the container`);
      own.push(path);
    }
  };
  foldersOf(['folders'], app.data, app.shared, app.folders);
  for (const [index, sidecar] of (app.sidecars ?? []).entries()) {
    foldersOf(['sidecars', index, 'folders'], sidecar.data, sidecar.shared, sidecar.folders);
  }
  const execNames = new Set<string>();
  for (const [index, name] of (app.exec ?? []).entries()) {
    if (name === 'main') issue(['exec', index], 'exec names sidecars; main is the container that calls them');
    else if (!sidecars.has(name)) issue(['exec', index], `unknown sidecar "${name}"`);
    if (execNames.has(name)) issue(['exec', index], `duplicate exec sidecar "${name}"`);
    execNames.add(name);
  }
  // Ports (`ports:`): names unique in the app, at most MAX_APP_PORTS in all; an app without `port` has no web page.
  const portNames = new Set<string>();
  const hostPorts = new Set<string>();
  const declaredPorts: Array<{ container: string; port: number; protocol: string }> = [];
  const portsOf = (where: (string | number)[], container: string, list: z.infer<typeof PortList> | undefined) => {
    for (const [index, port] of (list ?? []).entries()) {
      if (portNames.has(port.name)) issue([...where, index, 'name'], `duplicate port "${port.name}"`);
      portNames.add(port.name);
      for (const protocol of port.protocol === 'both' ? ['tcp', 'udp'] : [port.protocol]) {
        if (hostPorts.has(`${protocol}:${port.host}`)) issue([...where, index, 'host'], `two ports of the app use host port ${port.host} (${protocol})`);
        hostPorts.add(`${protocol}:${port.host}`);
      }
      declaredPorts.push({ container, port: port.container, protocol: port.protocol });
    }
  };
  portsOf(['ports'], 'main', app.ports);
  for (const [index, sidecar] of (app.sidecars ?? []).entries()) portsOf(['sidecars', index, 'ports'], sidecar.name, sidecar.ports);
  if (declaredPorts.length > MAX_APP_PORTS) issue(['ports'], `an app declares at most ${MAX_APP_PORTS} ports (sidecars included)`);
  // An away-from-home app reaches the internet for its VPN service and serves the box to it: never on the home network.
  if (app.remote_access) {
    if (app.internet !== true) issue(['internet'], 'an app with remote_access: connects to its VPN service over the internet: it needs internet: true');
    if (app.lan) issue(['lan'], 'an app with remote_access: never joins the home network (lan:): it reaches the box at the box\'s own address');
    if (app.source) issue(['remote_access'], 'remote_access: is for container apps (image:)');
    // Its page is the box's own (Settings → Apps → the app → Away from home), with the switches only an app without
    // a web page gets; what it reaches at home is the "Your whole home network" switch, not lan_access:.
    if (app.port !== undefined) issue(['port'], 'an app with remote_access: has no web page of its own: leave out port');
    if (app.lan_access) issue(['lan_access'], 'an app with remote_access: reaches the home network by its "Your whole home network" switch: leave out lan_access:');
  }
  if (app.port === undefined) {
    if (app.opens) issue(['opens'], 'a file handler needs the app’s web port');
    if (declaredPorts.length === 0 && !app.remote_access) {
      issue(['port'], 'port is required: the app\'s web page, or ports: or remote_access: for an app with no web page');
    }
    if (app.source) issue(['port'], 'an app with source: has a web page: port is required');
    for (const field of ['sso', 'forward_auth', 'public_access', 'gate_bypass', 'surfaces', 'api', 'proxy', 'link_handlers'] as const) {
      if (app[field] !== undefined) issue([field], `${field} needs a web page: an app without port cannot have it`);
    }
    if (app.listing?.web_page === true) issue(['listing', 'web_page'], 'web_page: true needs port (the web page)');
    // Connections reach an app with no web page on the port of what it provides: never a guessed one.
    for (const [index, provided] of (app.provides ?? []).entries()) {
      if (provided.port === undefined) issue(['provides', index, 'port'], 'an app without port is reached on the port of what it provides: provides needs port');
    }
  }
  // An app's AI models are one YouEye AI provider, reached on the port of its OpenAI-compatible API.
  const aiModels = (app.provides ?? []).flatMap((provided, index) => (provided.type === 'ai-models' ? [index] : []));
  for (const index of aiModels.slice(1)) issue(['provides', index, 'type'], 'an app provides ai-models once: its models are one YouEye AI provider');
  for (const index of aiModels) {
    if (app.provides![index].port === undefined) issue(['provides', index, 'port'], 'type: ai-models needs port: the port of its OpenAI-compatible API (http://<app>:<port>/v1)');
  }
  // A page another app shows is the app's web page.
  for (const [index, provided] of (app.provides ?? []).entries()) {
    if (provided.type !== 'page') continue;
    if (app.port === undefined) issue(['provides', index, 'type'], 'type: page needs a web page: an app without port cannot provide one');
    else if (app.listing?.web_page === false) issue(['provides', index, 'type'], 'type: page needs a web page: not with listing.web_page: false');
  }
  const tcpHealth = app.health && typeof app.health === 'object' && 'tcp' in app.health ? Number(app.health.tcp) : undefined;
  if (tcpHealth !== undefined) {
    if (app.port !== undefined) issue(['health', 'tcp'], 'health.tcp is for an app without port; an app with a web page checks a path');
    else if (!declaredPorts.some((port) => port.container === 'main' && port.port === tcpHealth && port.protocol !== 'udp')) {
      issue(['health', 'tcp'], `health.tcp must be a TCP port of the app's own ports: (${tcpHealth} is not one)`);
    }
  } else if (app.health && app.port === undefined && !(typeof app.health === 'object' && 'command' in app.health)) {
    issue(['health'], 'an app without port has no web page to check: use health: { tcp: <one of its ports> } or { command: [...] }');
  }
  const ownDatabase = app.database && typeof app.database === 'object' && 'sidecar' in app.database
    ? String(app.database.sidecar) : undefined;
  if (ownDatabase && !sidecars.has(ownDatabase)) issue(['database', 'sidecar'], `unknown sidecar "${ownDatabase}"`);
  // The app's own database keeps its image across every update and restore: it never takes the GPU.
  for (const [index, sidecar] of (app.sidecars ?? []).entries()) {
    if (sidecar.name === ownDatabase && sidecar.data?.some(v => {
      if (typeof v === 'string') return false;
      if (!('from' in v)) return v.backup === false;
      return app.data?.some(main => typeof main !== 'string' && main.path === (v.main_path ?? v.path) && main.backup === false);
    })) {
      issue(['sidecars', index, 'data'], 'The database needs its data for rollback. Keep its folders in backups.');
    }
    if (sidecar.name === ownDatabase && sidecar.gpu) issue(['sidecars', index, 'gpu'], 'the app\'s own database sidecar does not use the GPU');
  }
  const engineUpgrade = app.database && typeof app.database === 'object' ? app.database.engine_upgrade : undefined;
  if (engineUpgrade !== undefined && !ownDatabase) {
    issue(['database', 'engine_upgrade'], 'engine_upgrade is for a database the app runs itself (database: { sidecar: … }); '
      + 'the shared PostgreSQL is YouEye\'s');
  } else if (engineUpgrade !== undefined && !ENGINE_UPGRADES.includes(engineUpgrade)) {
    issue(['database', 'engine_upgrade'], `unknown engine_upgrade "${engineUpgrade}" (the one way is "dump-restore")`);
  }
  // The bypass list is for a single-admin app the owner may put behind YouEye sign-in only (its own login off, the gate
  // locked on). With the switch off it is the app it was: its own login (credentials:) and its public_access default.
  // Never with a YouEye ID login of its own, without the gate, or with its own address on the home network.
  if (app.gate_bypass) {
    if (app.sso) issue(['gate_bypass'], 'gate_bypass is for an app with one admin account: not with sso:');
    if (app.forward_auth === false) issue(['gate_bypass'], 'gate_bypass needs the YouEye gate: not with forward_auth: false');
    if (app.lan) issue(['gate_bypass'], 'gate_bypass: an app behind YouEye sign-in only cannot have its own address on the home network (lan:)');
    // Its web page on the box's own address would skip the gate with the app's login off.
    for (const [index, port] of (app.ports ?? []).entries()) {
      if (port.container === app.port && port.protocol !== 'udp') {
        issue(['ports', index, 'container'], 'gate_bypass: the web port cannot also be a port on the box\'s address (ports:), where the YouEye gate does not reach');
      }
    }
    const seen = new Set<string>();
    let count = 0;
    for (const [index, entry] of app.gate_bypass.entries()) {
      for (const [at, path] of entry.paths.entries()) {
        count++;
        if (seen.has(path)) issue(['gate_bypass', index, 'paths', at], `the path ${path} is listed twice`);
        seen.add(path);
      }
      if (new Set(entry.methods).size !== entry.methods.length) issue(['gate_bypass', index, 'methods'], 'a method is listed twice');
    }
    if (count > MAX_GATE_BYPASS_PATHS) issue(['gate_bypass'], `gate_bypass lists at most ${MAX_GATE_BYPASS_PATHS} paths`);
  }
  const ids = new Set<string>();
  for (const [index, surface] of (app.surfaces ?? []).entries()) {
    if (ids.has(surface.id)) issue(['surfaces', index, 'id'], `duplicate surface "${surface.id}"`);
    ids.add(surface.id);
  }
});

export const AppSchema = FrozenAppSchema.superRefine((app, ctx) => {
  const check = (ports: typeof app.ports, path: (string | number)[]) => {
    ports?.forEach((port, i) => {
      const reason = reservedHostPortReason(port.host);
      if (reason && isRecordableHostPort(port.host)) {
        ctx.addIssue({ code: 'custom', path: [...path, 'ports', i, 'host'], message: reason });
      }
    });
  };
  check(app.ports, []);
  app.sidecars?.forEach((sidecar, i) => check(sidecar.ports, ['sidecars', i]));
});

export type AppDocument = z.infer<typeof AppSchema>;

// ─── Setup file ───────────────────────────────────────────

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** A dotted key path (for `set:`/`save:`) that never walks into the prototype chain. */
const KeyPath = z.string().regex(/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/, 'must be a dotted key path')
  .refine((value) => !value.split('.').some((part) => FORBIDDEN_KEYS.has(part)), 'must not use __proto__, constructor or prototype');
const VarName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine((value) => !FORBIDDEN_KEYS.has(value), 'reserved name');

const CONDITIONS = ['equals', 'not_equals', 'empty', 'not_empty'] as const;
const Condition = xobject({
  equals: z.tuple([z.string(), z.string()]).optional(),
  not_equals: z.tuple([z.string(), z.string()]).optional(),
  empty: z.string().optional(),
  not_empty: z.string().optional(),
}).refine((value) => CONDITIONS.filter((key) => value[key] !== undefined).length === 1,
  'a condition has exactly one of equals, not_equals, empty or not_empty');

/** A JSON path into a response: `$` (the whole body) or a dotted path (`data.items[0].id`). */
const ResponsePath = z.string().regex(/^(\$|[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+|\[\d+\])*)$/, 'must be "$" or a dotted path')
  .refine((value) => !value.split(/[.[\]]/).some((part) => FORBIDDEN_KEYS.has(part)), 'must not use __proto__, constructor or prototype');

const StepContainer = ContainerName.optional();

/**
 * A `keep` step: `value` (interpolated, e.g. `${vars.api_key}` an earlier step saved) kept after the run, when `if:`
 * holds. `into: secret` writes the app's secret `name` (one the manifest declares); `into: vault` writes `name` into
 * the person's vault entry for the app, in a `for: api-user` file only (`key` is the key itself). One line of text.
 * A run keeps its values only once every step has succeeded.
 */
const KeepStep = xobject({
  into: z.enum(['secret', 'vault']),
  name: z.string().regex(/^[a-z0-9_]{1,40}$/, 'a kept value\'s name is 1–40 chars of [a-z0-9_]'),
  value: z.string().min(1),
  if: Condition.optional(),
});
export type KeepSpec = z.infer<typeof KeepStep>;

const HttpStep = xobject({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional(),
  path: HttpPath,
  timeout: z.number().int().min(1).max(20 * 60).optional(),
  container: StepContainer,
  target: z.literal('peer').optional(),
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]{1,64}$/), z.string()).optional(),
  body: z.unknown().optional(),
  body_from: KeyPath.optional(),
  set: z.record(KeyPath, z.unknown()).optional(),
  /** Form fields, sent as `application/x-www-form-urlencoded` (values are interpolated, then encoded). */
  form: z.record(z.string().regex(/^[A-Za-z0-9_.[\]-]{1,128}$/), z.string()).optional(),
  save: z.record(VarName, ResponsePath).optional(),
  ok: z.array(z.number().int().min(100).max(599)).min(1).optional(),
  allow_failure: z.boolean().optional(),
  if: Condition.optional(),
  for_each: xobject({ path: HttpPath, where: z.record(z.string(), z.unknown()).optional(), items: ResponsePath.optional() }).optional(),
}).refine((value) => !(value.body !== undefined && value.body_from), 'a step has body or body_from, not both')
  .refine((value) => !value.set || value.body_from || value.body === undefined, 'set merges into body_from')
  .refine((value) => !value.form || (value.body === undefined && !value.body_from && !value.set),
    'a step has form or body/body_from/set, not both');

const FileStep = xobject({
  container: StepContainer,
  path: AbsPath,
  mode: OctalMode.optional(),
  json: z.unknown().optional(),
  yaml: z.unknown().optional(),
  ini: z.record(z.string(), z.unknown()).optional(),
  text: z.string().optional(),
}).refine((value) => ['json', 'yaml', 'ini', 'text'].filter((key) => (value as Record<string, unknown>)[key] !== undefined).length === 1,
  'a file step has exactly one of json, yaml, ini or text');

const ExecStep = xobject({
  container: StepContainer,
  run: Argv,
  timeout: Seconds.optional(),
  allow_failure: z.boolean().optional(),
  /**
   * Values of what the command printed on stdout, into `${vars.<name>}` like an http step's `save:`: the output
   * (trimmed) as JSON when it is a JSON object, array or string, else its last non-empty line, as JSON when it is,
   * else `$` is that line's text, trimmed (`commandOutput` in setup-runner.ts).
   */
  save: z.record(VarName, ResponsePath).optional(),
});

const WaitStep = xobject({ http: HttpPath, container: StepContainer, timeout: Seconds.optional() });

const STEP_SCHEMAS = {
  wait: WaitStep,
  http: HttpStep,
  file: FileStep,
  exec: ExecStep,
  keep: KeepStep,
  restart: ContainerName,
  sleep: z.number().int().min(1).max(600),
} as const;

export type SetupStep =
  | { wait: z.infer<typeof WaitStep> }
  | { http: z.infer<typeof HttpStep> }
  | { file: z.infer<typeof FileStep> }
  | { exec: z.infer<typeof ExecStep> }
  | { keep: KeepSpec }
  | { restart: string }
  | { sleep: number };

/** One step: an object with exactly one step key (plus optional `x-` keys). */
const Step = z.record(z.string(), z.unknown()).transform((value, ctx): SetupStep => {
  const keys = Object.keys(value).filter((key) => !key.startsWith('x-'));
  const kind = keys[0] as keyof typeof STEP_SCHEMAS;
  if (keys.length !== 1 || !Object.hasOwn(STEP_SCHEMAS, kind)) {
    ctx.addIssue({ code: 'custom', message: `a step has exactly one of: ${Object.keys(STEP_SCHEMAS).join(', ')}` });
    return z.NEVER;
  }
  const parsed = STEP_SCHEMAS[kind].safeParse(value[kind]);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue({ code: 'custom', path: [kind, ...issue.path], message: issue.message });
    return z.NEVER;
  }
  return { [kind]: parsed.data } as SetupStep;
});

export const SETUP_FOR = /^(sso|install|url-change|gpu|api-user|notify|notify-user|connect:[a-z][a-z0-9-]{0,31}|connect-type:[a-z0-9-]{1,40})$/;

export const SetupSchema = xobject({
  schema: z.literal('youeye.setup.v1'),
  for: z.string().regex(SETUP_FOR, 'for is sso, install, url-change, gpu, api-user, notify, notify-user, connect:<app> or connect-type:<type>'),
  steps: z.array(Step).min(1),
  remove: z.array(Step).optional(),
});

export type SetupDocument = z.infer<typeof SetupSchema>;

// ─── Other kinds ──────────────────────────────────────────

export const BundleSchema = xobject({
  schema: z.literal('youeye.bundle.v1'),
  id: AppId,
  name: Text,
  description: Text,
  icon: z.string().optional(),
  category: z.string().optional(),
  summary: z.string().optional(),
  members: z.array(AppId).min(1),
  connections: z.array(xobject({ from: AppId, to: AppId, scope: Scope.optional() })).optional(),
  shared: z.array(GroupName).optional(),
});

export type BundleDocument = z.infer<typeof BundleSchema>;

/** A name people see for a household folder or space (it becomes a folder name in Drive and over SMB). */
const FolderName = z.string().superRefine((name, ctx) => {
  const problem = folderNameProblem(name);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});
const FolderNames = xobject({ en: FolderName, ru: FolderName, es: FolderName, de: FolderName, fr: FolderName });
const Place = z.string().superRefine((at, ctx) => {
  const problem = placeProblem(at);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});
/** `spaces.<id>`: a household space, a shared folder group (`media` is ye-shared-media). */
const CatalogSpace = xobject({
  names: FolderNames,
  private: z.boolean().optional(),
  whole: z.array(AppId).optional(),
}).refine(space => !(space.private && space.whole?.length), { message: 'a private space is never mounted whole: no whole list', path: ['whole'] });
/** `folders.<kind>`: a folder kind, a place in a space (`at`) or several (`parts`). */
const CatalogFolder = xobject({
  names: FolderNames,
  icon: z.string().regex(ICON_NAME, 'icon is a Lucide icon name such as film'),
  space: GroupName,
  at: Place.optional(),
  parts: z.record(FolderKind, xobject({ names: FolderNames, at: Place })).optional(),
  people: z.enum(['read', 'edit']).optional(),
  working: z.boolean().optional(),
}).superRefine((folder, ctx) => {
  if ((folder.at === undefined) === (folder.parts === undefined)) {
    ctx.addIssue({ code: 'custom', message: 'a folder has exactly one of at (its place) or parts (several places)' });
  }
  if (folder.parts && Object.keys(folder.parts).length === 0) ctx.addIssue({ code: 'custom', path: ['parts'], message: 'parts has at least one part' });
});

export const CatalogSchema = xobject({
  schema: z.literal('youeye.catalog.v1'),
  /** Household spaces (docs/market-format.md, "Household folders"). */
  spaces: z.record(GroupName, CatalogSpace).optional(),
  /** Household folder kinds. */
  folders: z.record(FolderKind, CatalogFolder).optional(),
  categories: z.array(xobject({
    id: z.string().regex(/^[a-z0-9-]{1,40}$/),
    label: Text,
    icon: z.string().optional(),
    order: z.number().optional(),
    tile: xobject({ bg: Text, fg: Text }).optional(),
  })).optional(),
  curation: xobject({
    spotlight: xobject({ title: z.string().optional(), apps: z.array(AppId) }).optional(),
    collections: z.array(xobject({ id: Text, label: Text, apps: z.array(AppId) })).optional(),
  }).optional(),
  /** Gone in 0.6.20: a native app is an app folder like any other, with `source.package`. */
  native: z.unknown().optional(),
}).superRefine((catalog, ctx) => {
  if (catalog.native !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['native'], message: 'native: is gone; a native app is an apps/<id>/ folder whose manifest has source.package' });
  }
  for (const [id, folder] of Object.entries(catalog.folders ?? {})) {
    if (!catalog.spaces?.[folder.space]) {
      ctx.addIssue({ code: 'custom', path: ['folders', id, 'space'], message: `space "${folder.space}" is not in spaces` });
    }
  }
  for (const problem of overlappingPlaces(catalog.folders ?? {})) ctx.addIssue({ code: 'custom', path: ['folders'], message: problem });
});

export type CatalogDocument = z.infer<typeof CatalogSchema>;
