/**
 * Market engine types.
 *
 * `AppManifest` is the engine's internal app model. It is plain TypeScript: no YAML is ever
 * parsed into it. `app-format/compile.ts` builds it from a parsed `youeye.app.v1` manifest
 * and its setup files.
 */

import type { AppDocument, SetupStep } from './app-format/schema';
import type { DriveDeclaration } from './app-format/drive';
import type { GateOnlyReason } from './public-access';
import type { GateBypassEntry } from '../admission/gate-bypass';

// ─── Internal app model ────────────────────────────────────

export interface AppMetadata {
  id: string;
  name: string;
  description: string;
  icon: string;
  iconUrl?: string;
  category: string;
  website?: string;
  developer?: string;
  license?: string;
  sourceCode?: string;
  support?: string;
  docs?: string;
  tagline?: string;
  tags: string[];
  defaultSubdomain: string;
}

interface HealthCheckCommon {
  /** Milliseconds. */
  timeout: number;
  retries: number;
  startPeriod: number;
  autoRestart: boolean;
}

/** An HTTP path on the container, or `pg_isready` as `user` (PostgreSQL sidecars). */
export type HealthCheckSpec =
  | (HealthCheckCommon & { type: 'http'; path: string })
  | (HealthCheckCommon & { type: 'postgres'; user: string })
  /** An app with no web page (manifest `health.tcp`, or its first TCP port): a TCP connect to the container. */
  | (HealthCheckCommon & { type: 'tcp'; port: number })
  /**
   * Manifest `health.command`: the argv run in the container, healthy on exit 0. Waited for at start (install, update,
   * rollback, restore); never run at rest (app-prober.ts).
   */
  | (HealthCheckCommon & { type: 'command'; command: string[] });

export interface VolumeSpec {
  backup?: boolean;
  name: string;
  /** Mount path inside the container. */
  container: string;
  type: 'config' | 'data' | 'media' | 'cache';
  read_only: boolean;
  /** Shared folder group (`shared:` in the manifest). */
  storageGroup?: string;
  /** An alias of another volume of this app: its logical name, and the container that declares it (default: this
   * one). A sidecar's `data: [{path, from: main}]` mounts main's volume this way. */
  sourceVolume?: string;
  sourceContainer?: string;
  sourcePath?: string;
  /**
   * A household folder mounted alone (`folders: { <kind>: <path> }`): the kind. The install resolves it to its space
   * (`storageGroup`) and its place there (`sourcePath`), household-folders.ts `resolveHouseholdFolders`; a part of a
   * folder with parts also names its part.
   */
  householdFolder?: string;
  householdPart?: string;
}

/** One `folders:` declaration of a container: the kind, its path when it is mounted alone, and whether it writes. */
export interface HouseholdFolderDeclaration {
  kind: string;
  /** Mounted alone here; absent: the folder is a place inside a space the container mounts whole (`shared:`). */
  path?: string;
  write: boolean;
}

/** A native app's package (`source.package`): its `standalone.tar` by address, SHA-256 and size. */
export interface NativePackageSpec {
  url: string;
  sha256: string;
  size: number;
}

export interface ContainerSource {
  /** Node.js major version of a native app runtime. The app dir is always /opt/app. */
  node: '22' | '24';
  /** The package the box installs (manifests from a market always name one; older frozen copies have none). */
  package?: NativePackageSpec;
  /** SHA-256 of the package (`package.sha256`). */
  artifactSHA256?: string;
}

export interface ContainerSpec {
  /** Logical name: `main` for the app, the sidecar name otherwise. */
  name: string;
  type: 'lxd' | 'oci';
  primary: boolean;
  image: string;
  port?: number;
  /** OCI entrypoint, shell-quoted from the manifest's argv. */
  command?: string;
  /** Container-specific environment (sidecars); the app's `env` is `AppManifest.env_mapping`. */
  environment: Record<string, string>;
  volumes: VolumeSpec[];
  healthCheck?: HealthCheckSpec;
  source?: ContainerSource;
  /**
   * Manifest `image_file:` (main only): `image` comes as an OCI archive file, downloaded and checked by size and SHA-256,
   * then loaded by Spine when it is the image `image`'s digest names (app-image-file.ts). No registry is asked.
   */
  imageFile?: NativePackageSpec;
  network: 'isolated' | 'internet';
  /** USB devices the owner may forward to this container (manifest `usb:`). */
  usb?: UsbDeviceSpec[];
  /** Ports this container serves on the box's address (manifest `ports:`). */
  ports?: PortSpec[];
  /** The container uses the box's GPU (manifest `gpu:`, `gpu.ts`). */
  gpu?: GpuSpec;
  /** More names the app's other containers reach this one by (manifest `aliases:`; app-network.ts `appShortNameLines`). */
  aliases?: string[];
  /** The household folders it uses (manifest `folders:`); the ones with a path are also in `volumes`. */
  folders?: HouseholdFolderDeclaration[];
}

/** Manifest `routes:`: another web address of the app, `<subdomain>-<name>.<domain>` (`app-routes.ts`). */
export interface RouteSpec {
  name: string;
  /** The container's manifest name (`main` or a sidecar). */
  container: string;
  port: number;
  description?: string;
}

/** A route as the install record keeps it: the host follows the record's subdomain and domain (`routeHost`). */
export interface AppRouteMeta {
  name: string;
  /** The Incus instance it proxies to. */
  containerName: string;
  port: number;
}

/** One `jobs:` entry of the manifest: a container `app-<id>-<name>` made for one run and deleted after it. */
export interface JobSpec {
  /** Unique with the sidecars' names, never `main`. */
  name: string;
  /** Pinned by digest. */
  image: string;
  /** The argv with `${…}` unresolved; absent: the image's own entrypoint and command. */
  command?: string[];
  /** The job's env (`${…}` unresolved), as a sidecar's. */
  environment: Record<string, string>;
  /** Main's data volumes the job mounts: at `path`, main's volume at `mainPath`. */
  data: Array<{ path: string; mainPath: string }>;
  /** When it runs: at install (not when data came back), at each update. */
  when: Array<'install' | 'update'>;
  /** Milliseconds the command may run. */
  timeout: number;
}

/** One `gpu:` of the manifest (the app's or a sidecar's): the container gets the box's render node. */
export interface GpuSpec {
  use: Array<'video' | 'compute'>;
  /** `required`: the app does not install on a box without a GPU. */
  need: 'optional' | 'required';
  /** Sidecars only: the image this container runs on a box with that vendor's GPU while the app uses it. */
  images?: { intel?: string; amd?: string };
  /** The render node's group and mode in the container (default 0 and 0660). */
  gid?: number;
  mode?: string;
  /**
   * The memory (MiB) the box needs before this container uses the GPU: on a box with less it runs as if there were
   * none (its own image, no render node). For a GPU model compile that takes more than the processor's path.
   */
  memory?: number;
}

/** One `ports:` entry of the manifest: a port the app serves on the box's own address, outside the YouEye gate. */
export interface PortSpec {
  /** Unique in the app; the Incus devices are `port-<name>-tcp` and `port-<name>-udp`. */
  name: string;
  protocol: 'tcp' | 'udp' | 'both';
  /** Where the container listens. */
  containerPort: number;
  /** The box's port the manifest asks for. */
  host: number;
  /** Another free port is fine when `host` is taken. */
  flexible: boolean;
  description?: string;
}

/** One `usb:` entry of the manifest. */
export interface UsbDeviceSpec {
  /** Unique in the app; the Incus device is `usb-<name>`. */
  name: string;
  kind: 'serial' | 'raw';
  label: string;
  /** The devices the app is made for (the picker shows them first). */
  match: { vendorid: string; productid?: string }[];
  /** `serial` only: the device node in the container. */
  path?: string;
}

/** Manifest `lan:`: the app may join the home network. */
export interface LanSpec {
  reason: string;
  discovery: ('mdns' | 'ssdp' | 'broadcast')[];
}

export interface SecretSpec {
  name: string;
  /** `secrets/<name>`: the file under the app's private directory (/var/lib/youeye/app-<id>). */
  file: string;
  generator: 'password' | 'secretKey' | 'hexToken';
  length: number;
}

/** Manifest `inputs:`: a value the owner types (an API key, a client ID or secret), `${input.<name>}`. */
export interface InputSpec {
  name: string;
  label: string;
  /** May hold `${app.url}`, `${app.fqdn}`, `${app.subdomain}`, `${app.name}`, `${platform.domain}`, `${platform.site_name}`. */
  help?: string;
  /** An https:// page where the owner gets the value. */
  link?: string;
  /** Never shown again after it is saved (Settings shows only that it is set). */
  secret: boolean;
  /** The install (and an update that adds it) refuses until it has a value. */
  required: boolean;
  /** Plain optional inputs only: the value when the owner gives none. */
  default?: string;
}

export interface CredentialSpec {
  label: string;
  username: string;
  passwordSecret: string;
  /** The entry's id (`${credential.<id>.username}`, the sign-in store's file name); required with `choose`. */
  id?: string;
  /** What the owner may choose (`credentials[].choose`, app-format/sign-in.ts). */
  choose?: import('./app-format/sign-in').SignInChoice;
}

export interface DatabaseSpec {
  mode: 'shared' | 'own' | 'none';
  name?: string;
  user?: string;
  /** Own database: the sidecar that runs it. */
  container?: string;
  /**
   * Own database: this version's engine image may differ from the installed one, and an update moves the data by
   * dump and restore (`database.engine_upgrade`, read since 0.6.22). Without it an engine change is refused.
   */
  engineUpgrade?: 'dump-restore';
}

export interface ConfigFileSpec {
  container: string;
  path: string;
  permission: string;
  directoryPermission: string;
  template: string;
}

/**
 * A per-app claim YouEye ID adds to the app's tokens and userinfo when the app requests it as a scope:
 * `admin_value` for YouEye ID admins, `default_value` for everyone else. A list value is sent as a JSON array.
 */
export interface RoleClaim { claim: string; admin_value: string | string[]; default_value: string | string[] }

export interface SSOConfig {
  /** Path on the app; may contain ${sso.slug}. */
  callback_path: string;
  entry_url?: string;
  /** Further callback paths on the app. */
  additional_callbacks: string[];
  backchannel_logout_path?: string;
  /** The group that marks admins (unused when `role_claim` is set). */
  admin_group: string;
  /** Admins are marked by a claim value; the claim is requested as an OAuth scope. */
  role_claim?: RoleClaim;
  /** The client's issuer is the public https one (`https://id.<box>/application/o/<slug>/`), not the internal one. */
  public_issuer?: boolean;
}

export interface LinkHandlerSpec {
  type: string;
  description: string;
  endpoint?: string;
  triggers: string[];
}

/**
 * Manifest `remote_access:`: an "Away from home" app (docs/app-manifest.md). `routes`: `advertised` (the app advertises
 * `${remote_access.routes}`) or `dashboard` (the owner enters the box's address in the service's dashboard).
 */
export interface RemoteAccessSpec {
  network: string;
  routes: 'advertised' | 'dashboard';
  console?: string;
  status?: string[];
  exitNode?: true;
  getApp?: string;
}

export interface RemoteAccessRecord {
  homeNetwork: boolean;
  exitNode: boolean;
}

export interface Capabilities {
  /** Manifest `remote_access:`: an away-from-home app. */
  remote_access?: RemoteAccessSpec;
  notifications?: boolean | 'push';
  smtp?: boolean;
  ai_api?: boolean;
  events?: string[];
  widgets?: boolean;
  info_cards?: boolean;
  settings_panel?: boolean;
  link_handlers?: LinkHandlerSpec[];
}

export interface SurfaceSettingsField {
  key: string;
  type: string;
  label: string;
  description?: string;
  required?: boolean;
  default?: unknown;
  choices?: { value: string; label: string }[];
}

export interface SurfaceSpec {
  id: string;
  kind: 'widget' | 'info-card' | 'timeline-card' | 'notification' | 'settings-panel';
  placement: 'dashboard' | 'timeline' | 'notification-center' | 'app-settings' | 'app-detail';
  name?: string;
  description?: string;
  embedPath: string;
  permissions: string[];
  defaultSize?: { width: number; height: number };
  minSize?: { width: number; height: number };
  maxSize?: { width: number; height: number };
  refreshInterval?: number;
  settingsSchema: SurfaceSettingsField[];
  triggers: string[];
}

export interface ProvidesSpec {
  type: string;
  description?: string;
  port?: number;
  scope: 'user' | 'service';
  /** `type: page` only: the page's title, icon (`mdi:<name>`) and who sees it in the app that shows it. */
  page?: { title?: string; icon?: string; audience?: 'admins' | 'everyone' };
}

export interface ProxyScopeSpec {
  paths: string[];
  methods: string[];
}

/** A connection this app can make (`connects:` in the manifest). */
export interface WantSpec {
  appId?: string;
  type?: string;
  name: string;
  description?: string;
  defaultPort?: number;
  proxy?: ProxyScopeSpec;
  scope: 'user' | 'service';
  /**
   * Setup file (`setup/<name>.yaml`, `for: connect:<app>`, or `for: connect-type:<type>` on a type entry, run once per
   * provider) run when the connection is approved, or for a link when it is made.
   */
  setup?: string;
  /** A link: no network path, no grant, no approval; made when both apps are installed (`lib/bridges/links.ts`). */
  link?: true;
  /** A type entry that takes every installed provider of its type, one approval each. */
  many?: true;
  /**
   * `person`: `${peer.api_key}` is the key of the person who made the connection (`Bridge.person`), their own key
   * for the other app from their vault (`lib/vault/keys.ts`), made on first need or pasted.
   */
  key?: 'person';
  /** The install dialog offers it switched off: everyone who uses this app sees what the connection brings in. */
  offAtInstall?: true;
}

/** An outside host the app may call through the UI gateway; each user grants it. */
export interface InternetProxyScopeSpec extends ProxyScopeSpec {
  host: string;
}

/**
 * Internet access. `internet: true|false` in the manifest is the app network's NAT (on/off for
 * all of its containers; see ContainerSpec.network) — there is no per-host allowlist. The
 * UI-gateway `proxy:` scopes below are the only per-host mechanism.
 */
export interface InternetSpec {
  proxy: InternetProxyScopeSpec[];
}

export interface BackupSpec {
  ownPostgres?: { container: string; database: string; user?: string };
}

export interface AppDetail {
  longDescription: string;
  releaseNotes?: string;
  screenshots: { path: string; caption?: string }[];
}

export interface ApiSpec {
  base?: string;
  spec?: string;
  /** `principal`, `scheme` and `provision` are free text in a frozen copy; see `API_AUTH` (app-format/schema.ts). */
  auth?: { id: string; principal: string; scheme: string; provision: string; hint?: string; check?: string }[];
  identity?: string;
  /** Tools an AI agent may call in the app as the person (docs/app-manifest.md, "Tools for AI agents"). */
  tools?: ApiToolSpec[];
  /** The app's own MCP server. */
  mcp?: { path: string; container?: string; port?: number };
}

/** One `api.tools[]` entry. */
export interface ApiToolSpec {
  name: string;
  description: string;
  access: 'read' | 'change';
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  input?: Record<string, { type: 'string' | 'integer' | 'number' | 'boolean'; in: 'path' | 'query' | 'body'; description: string; required?: boolean }>;
}

/** A parsed `youeye.setup.v1` file. Run by the setup runner (`setup-runner.ts`). */
export interface SetupFile {
  /** `setup/<name>.yaml` */
  name: string;
  for: string;
  steps: SetupStep[];
  remove?: SetupStep[];
}

/** The source an installed app was installed from (its frozen copy). */
export interface FrozenAppSource {
  schema: 'youeye.frozen-app.v1';
  /** `youeye-app.yaml` text. */
  manifest: string;
  /** Setup file name → text. */
  setups: Record<string, string>;
  /** Manifest digest (see app-format/digest.ts). */
  digest: string;
  /** Native product releases: the release version, which replaces the manifest's `version`. */
  version?: string;
}

/** Manifest `notify.inbox:`: a person's own list of notifications in the app, read with their key. */
export interface NotifyInboxSpec {
  path: string;
  headers?: Record<string, string>;
  list?: string;
  id: string;
  changed?: string;
  when?: Record<string, string | number | boolean | null>;
  kind?: string;
  titles?: Record<string, string>;
  title?: string;
  message?: string;
  link?: string;
}

export interface NotifySpec {
  /** Who gets a message that names no person. */
  audience: 'everyone' | 'admins';
  /** The person's vault value that is the app's own id of them. */
  account?: string;
  /** Where the app answers a person's key for one of its items (`{id}`). */
  items?: { path: string };
  inbox?: NotifyInboxSpec;
}

export interface AppManifest {
  integration: 'native' | 'basic';
  version: string;
  requires?: { youeye: string };
  /**
   * Manifest `manual_update:`: an update from an installed version below `before` needs a person; automatic updates
   * hold it with `reason` (the owner's Update runs it as before).
   */
  manualUpdate?: { before: string; reason: string };
  metadata: AppMetadata;
  database?: DatabaseSpec;
  /** Declaration of app-enforced UUID namespaces, never an admission grant. */
  data_ownership?: { per_user: 'identity_uuid' };
  /** The app's environment (`env` plus `sso.env`, `ai.env`, `smtp.env`, `notify.env`); main container only. */
  env_mapping: Record<string, string>;
  containers: ContainerSpec[];
  /**
   * Manifest `jobs:`: containers that run to completion after the sidecars are healthy and before main starts, at
   * install and at each update (`app-jobs.ts`). Never containers of the app: not in `containers`, the record, backups,
   * the prober or the dashboard.
   */
  jobs?: JobSpec[];
  /** More web addresses of the app (manifest `routes:`); absent when it declares none. */
  routes?: RouteSpec[];
  secrets: SecretSpec[];
  credentials: CredentialSpec[];
  /** Values the owner types (`inputs:`); absent when the app declares none. */
  inputs?: InputSpec[];
  configFiles: ConfigFileSpec[];
  capabilities?: Capabilities;
  surfaces: SurfaceSpec[];
  provides: ProvidesSpec[];
  wants: WantSpec[];
  /** The secret (in the app's secret store) that holds its API key. */
  apiKey?: { secret: string };
  internet?: InternetSpec;
  /** Manifest `notify:`: the app sends its notifications into YouEye (docs/app-notifications.md). */
  notify?: NotifySpec;
  /** Manifest `lan:`: the app may join the home network. */
  lan?: LanSpec;
  /**
   * Manifest `lan_access:`: the app needs devices on the home network (a NAS share, a printer, a media player), so
   * "Can reach devices on your home network" starts on at install. An app with `lan:` asks for it too.
   */
  lanAccess?: { reason: string };
  /** Manifest `default_access: owner`: a new install is for its installer only ("Only me") unless they choose otherwise. */
  defaultAccess?: 'owner';
  /** The manifest has no `port`: the app has no web address (no route, no HTTP health); people connect to its ports. */
  noWebAddress?: true;
  /** `listing.web_page: false`: the app's address answers, but has no page for people. */
  webPage?: false;
  /** `listing.how_to_connect`: what the dashboard tells people about connecting to the app. */
  howToConnect?: string;
  /** Manifest `exec:`: the sidecars main may run commands in through the Docker API stand-in. */
  exec?: string[];
  forwardAuth?: 'default' | 'enabled' | 'disabled';
  /** Manifest `public_access: true`: the app protects itself, so installs default to public access. */
  publicAccess?: true;
  /**
   * Manifest `gate_bypass:`: an app that signs in with YouEye only; the paths where it checks its own API key, which
   * the gate lets through (`admission/gate-bypass.ts`).
   */
  gateBypass?: GateBypassEntry[];
  sso?: SSOConfig;
  backup?: BackupSpec;
  detail?: AppDetail;
  /** File handlers exposed to Drive after admission. */
  opens?: AppDocument['opens'];
  api?: ApiSpec;
  /** Manifest `drive:`: the person's own files in the app, shown in Drive (none when a frozen copy breaks a rule). */
  drive?: DriveDeclaration;
  /** Setup files, run by the setup runner. */
  setups: SetupFile[];
  /** The source this model was compiled from; stored as the installed app's frozen copy. */
  frozen?: FrozenAppSource;
}

export interface MarketCategory {
  id: string;
  label: string;
  icon?: string;
  order?: number;
  tile?: { bg: string; fg: string };
}

export interface MarketCuration {
  spotlight?: { title?: string; apps: string[] };
  collections: { id: string; label: string; apps: string[] }[];
}

/** Bundles: install-and-wire recipes. A bundle is not an app (no subdomain). */
export interface MarketBundle {
  id: string;
  name: string;
  description: string;
  icon?: string;
  category?: string;
  setupSummary?: string;
  /** Install order (providers before consumers). */
  members: string[];
  connections: { from: string; to: string; scope: 'user' | 'service' }[];
  storageGroups: string[];
  /** The Market source the bundle (and every member it installs) comes from. */
  sourceId?: string;
  sourceName?: string;
  /** The source is a custom one the owner has not accepted: listed, but refused for install. */
  sourceNotAccepted?: true;
}

/** One app of a Market source. */
export interface CatalogEntry {
  id: string;
  /** Native apps come from their product release on the box's channel. */
  integration: 'native' | 'basic';
  /** App folder (`apps/<id>`) of a container app. */
  path?: string;
}

/** A Market source's catalog, from the index of its market (or, in the generator, from a catalog repository's files). */
export interface Catalog {
  apps: CatalogEntry[];
  bundles: string[];
  categories: MarketCategory[];
  curation?: MarketCuration;
}

// ─── Install Config ────────────────────────────────────────

/**
 * The Market bundle an app was installed with (its id and name as the bundle's market lists it). Kept in install.json
 * and sent with the app's dashboard registration, so the dashboard keeps the bundle's apps together in one folder.
 */
export interface InstallBundleRecord {
  id: string;
  name: string;
}

export interface InstallConfig {
  appId: string;
  /** Set by the bundle installer for each member it installs; never accepted from an install request. */
  bundle?: InstallBundleRecord;
  /** Server-resolved authenticated installation actor; never accepted from JSON. */
  admissionActorId?: string;
  /** Explicit authenticated owner request to reuse retained data. */
  adoptRetainedData?: boolean;
  /** Set by the engine after authoritative ownership resolution. */
  /** Internal: the install closed a kept open policy for YouEye sign-in before it made the containers. */
  youeyeSignInClosedGate?: boolean;
  /** Internal: that close also made a kept "everyone" nobody chose "Only me". */
  youeyeSignInOnlyMe?: boolean;
  /** Internal: the household folders the install resolved (household-folders.ts), for its install record. */
  householdFolders?: InstallMetadata['householdFolders'];
  admissionInstallationId?: string;
  admissionDataOwnerId?: string;
  admissionResourceOwners?: Record<string, string>;
  /** Stable catalog identity, currently sourceId:itemKind:itemId */
  catalogKey?: string;
  /** Market source selected by the user for catalog installs */
  sourceId?: string;
  sourceName?: string;
  sourceRepoUrl?: string;
  /** In-memory acknowledgement required for the first install of an Added source. */
  acceptUnverifiedPublisher?: boolean;
  /** Second, explicit approval to run the setup files of an app from an Added (URL) source. */
  allowSetup?: boolean;
  /** Resolved manifest location and content hash used for catalog installs */
  manifestPath?: string;
  manifestRepo?: string;
  manifestBranch?: string;
  manifestDigest?: string;
  subdomain: string;
  domain: string;
  /** Custom display name chosen by user at install time */
  customName?: string;
  /** Custom icon chosen by user at install time */
  customIcon?: string;
  /** `youeye-id` when the owner chose YouEye ID sign-in for an app whose SSO needs a setup file */
  selectedIntegrations?: string[];
  /** User's install-time choice for platform account-login protection */
  protectWithAccountLogin?: boolean;
  /**
   * Before 0.6.19: the install dialog's extra gate for apps with their own YouEye ID login. Still accepted:
   * `true` means "Only <site> users" (public access off); `false` is no choice (`public-access.ts`).
   * Older meaning: explicit install-time choice for the forward-auth proxy gate, kept SEPARATE from
   * `protectWithAccountLogin`. For apps that do their own YouEye ID login (native SSO or
   * an identity integration), `protectWithAccountLogin` controls that login/integration —
   * the forward-auth gate is an optional extra gate the owner can turn on here (default
   * off). For apps with no login of their own, the gate IS the login and is driven by
   * `protectWithAccountLogin`; this field is left undefined.
   */
  forwardAuthGate?: boolean;
  /**
   * The installing administrator's public-access choice: the "Only <site> users" switch inverted.
   * Undefined = the manifest's `public_access` default
   * (Market installs); URL installs set it to false unless the administrator chose public access.
   */
  publicAccess?: boolean;
  /**
   * Who in the household may use a newly installed app: `all_users` (the default) or `owner` ("Only me").
   * Applies only when the app's access policy is created; a reinstall that kept a policy keeps it.
   */
  accessMode?: 'all_users' | 'owner';
  /**
   * For an app with `gate_bypass:` from a market: sign in with YouEye only (its own login off; the default) or, when
   * false, with the app's own login as before. With it on, "Only <site> users" stays on and a new policy starts
   * "Only me" (everyone let in is the app's administrator). Undefined: on.
   */
  youeyeSignIn?: boolean;
  /** The installer's internet choice (bridge NAT). Undefined: what the manifest's `internet:` says. */
  allowInternet?: boolean;
  /**
   * The installer's "Can reach devices on your home network". Undefined: on only when the manifest asks for it
   * (`lan_access:` or `lan:`).
   */
  lanAccess?: boolean;
  /**
   * Server-set only (restore): the backed-up record's `lanAccess` and `internet`, each present only when that record
   * held it. When set, the install records exactly these (a record from before the switch stays without them).
   */
  restoredReach?: { lanAccess?: boolean; internet?: boolean };
  /**
   * Server-set only: an away-from-home app's switches. A restore sets the backed-up record's (`restoredRemoteAccess`);
   * the install decides `remoteAccess` (kept data's, else both off), so the record and every render agree.
   */
  restoredRemoteAccess?: RemoteAccessRecord;
  remoteAccess?: RemoteAccessRecord;
  /** Server-set only (restore): the backed-up record's `autoUpdate: false`, kept on the restored app. */
  autoUpdate?: false;
  /**
   * AI Settings choice. The route overwrites owner identity and all runtime
   * fields server-side; callers may select only enabled/modelGroupId.
   */
  aiSettings?: {
    enabled: boolean;
    modelGroupId?: string;
    ownerUserId?: string;
    ownerDisplayName?: string;
    /** In-memory only during install; never written to metadata or logs. */
    runtimeCredential?: string;
    externalInstallationId?: string;
    pointerInstallationId?: string;
    pointerInstanceId?: string;
    pointerOwnerId?: string;
    groupName?: string;
    keyPreview?: string;
  };
  /**
   * Server-set only: the YouEye AI jobs the app was given besides chat (the record's `aiModels`), for the values of
   * their variables. An install decides them again, whatever a request says.
   */
  aiModels?: import('./ai-jobs').AIModels;
  /** App data placement. Hidden when only one eligible pool exists. */
  storage?: {
    pool?: string;
    placements?: Partial<Record<'config' | 'data' | 'media', string>>;
  };
  /**
   * "Join your home network", for an app whose manifest has `lan:`. Undefined = on. Never for
   * an app the YouEye gate alone protects (`home-network.ts`).
   */
  joinHomeNetwork?: boolean;
  /** The owner's USB picks: slot name → a choice value from `usbChoices` (`usb-devices.ts`). */
  usb?: Record<string, string>;
  /**
   * The owner's values for the manifest's `inputs:` by name. A queued install keeps them in its private job request
   * until it ends. Install writes them to the app's private store (`app-inputs.ts`), outside metadata, events and logs.
   */
  inputs?: Record<string, string>;
  /**
   * The sign-in the owner chose (`credentials[].choose`) by entry id: a user name and a password, either optional (an
   * empty one keeps the generated or default value). Like `inputs`, a queued install keeps them in its private job
   * request until it ends. The password goes to the app's secret file, the user name to its sign-in store
   * (`app-sign-in.ts`), outside metadata, events and logs.
   */
  signIn?: Record<string, import('./app-format/sign-in').SignInValues>;
  /**
   * "Uses the GPU", for an app whose manifest has `gpu:` (`gpu.ts`). Undefined = on when the box has a GPU.
   */
  gpu?: boolean;
  /** Server-set only (restore): the `lan0` MAC address and the USB devices of the backed-up record. */
  restoredLanHwaddr?: string;
  restoredUsbDevices?: unknown[];
  /** Server-set only (restore): the backed-up record's GPU switch (`gpu.on`). */
  restoredGpu?: boolean;
  /**
   * The owner's port choices at install: port name → the box's port to use instead of the manifest's, or `closed`
   * (not opened). Ports not named open on the manifest's number (on a reinstall from kept data: as the kept record had
   * them).
   */
  ports?: Record<string, number | 'closed'>;
  /** Server-set only (restore): the open ports of the backed-up record. */
  restoredPorts?: unknown[];
  /** Server-set only (reinstall from kept data): the open ports of the kept record, for ports the owner did not choose. */
  keptPorts?: unknown[];
  /**
   * The connections the owner ticked in the install dialog ("Connect to"): each `from` → `to` names this app on one
   * side and an installed app on the other. Made once the app is installed, as Settings' Approve makes them; one that
   * fails stays a suggestion and never fails the install. An empty list: the dialog showed them and none was ticked.
   * Undefined (the CLI, a bundle, a dialog with nothing to offer): none is made.
   */
  connections?: Array<{ from: string; to: string }>;
  /**
   * Server-set only: the YouEye ID person who asked for the install (`sessionPerson`): the connections it makes are
   * theirs (`Bridge.person`), so one that carries a person's key uses their key. Never accepted from a request.
   */
  connectionsPerson?: string;
  /**
   * Server-set only: a bundle installs this app with `members` and wires `connections` itself. Those are not left "to
   * approve", nor waited for ("1 more when …"); the app's other suggestions are.
   */
  bundleWiring?: { members: string[]; connections: Array<{ from: string; to: string }> };
}

/**
 * An open port of an installed app, kept in install.json: the box's `host` port forwarded to `containerPort` of the
 * app's `container`. `manifest`: one of the manifest's `ports:`; `owner`: one the owner opened in the app's Ports
 * section. A manifest port that is not here is closed.
 */
export interface AppPortRecord {
  name: string;
  /** The manifest container name (`main` or a sidecar's name). */
  container: string;
  protocol: 'tcp' | 'udp' | 'both';
  containerPort: number;
  host: number;
  source: 'manifest' | 'owner';
}

/**
 * A USB device the owner gave an app, kept in install.json: what Incus is told to forward, so the same
 * device comes back after a restart, an update and a restore. `serial`: the port's stable name under
 * /dev/serial/by-id; `raw`: the device by vendor, product and (when it has one) serial number.
 */
export interface UsbAssignment {
  /** The manifest's `usb[].name`. */
  name: string;
  /** The manifest container name (`app` or a sidecar's name). */
  container: string;
  kind: 'serial' | 'raw';
  vendorid: string;
  productid: string;
  /** The device's own serial number, when it has one. */
  serial?: string;
  /** serial: the by-id name of the port. */
  byId?: string;
  /** What the device calls itself (for the owner), as it was when picked. */
  product?: string;
}

/** A connection approved by the user at install time */
// ─── Install Metadata (persisted to install.json) ──────────

export interface ContainerMeta {
  name: string;
  containerName: string;
  type: 'lxd' | 'oci';
  /** True when this is the app's primary user-facing container */
  primary?: boolean;
  /** Optional lifecycle role used to order app start/stop operations */
  role?: 'app' | 'database' | 'cache' | 'worker' | 'sidecar';
  /** Network mode from manifest: 'isolated' (default) or 'internet' */
  network?: 'isolated' | 'internet';
  /** Primary listening port from manifest (used by health checker) */
  port?: number;
  /** Manifest `aliases:`: more short names on the app's bridge (a record without them: the name only). */
  aliases?: string[];
  /** Health check config from manifest (used by background health checker) */
  healthCheck?: {
    type: 'http' | 'postgres' | 'tcp' | 'command' | 'none';
    path?: string;
    /** `tcp`: the container port to connect to. */
    port?: number;
    /** `command`: the argv run in the container (exit 0 is healthy). */
    command?: string[];
    timeout?: number;
    retries?: number;
    startPeriod?: number;
    autoRestart?: boolean;
  };
}

export interface CredentialMeta {
  label: string;
  /** The manifest's user name; a chosen one is in the app's sign-in store (`app-sign-in.ts`), never here. */
  username: string;
  passwordSecret: string;
  id?: string;
  choose?: import('./app-format/sign-in').SignInChoice;
}

export interface StorageVolumeMeta {
  appId: string;
  installationId?: string;
  dataOwnerId?: string;
  shareId?: string;
  name: string;
  logicalName: string;
  pool: string;
  containerName: string;
  containerPath: string;
  type: 'config' | 'data' | 'media';
  sharedGroup?: string;
  sourcePath?: string;
  attachmentOnly?: boolean;
  readOnly: boolean;
  backup: boolean;
}

/**
 * `install.json` (`youeye.install.v1`) in /var/lib/youeye/app-<id>/: the installed app's record.
 * Uninstall, updates and repairs decide from it plus the frozen copy, never the live catalog.
 */
export interface InstallMetadata {
  schema?: 'youeye.install.v1';
  appId: string;
  /**
   * The installation id (random, created at install with the app's admission policy). Every
   * Incus instance, custom volume and network the install creates carries it as
   * `user.youeye.installation_id`; cleanup acts only on resources with this tag.
   */
  installationId?: string;
  /** Shared folders (`shared:` groups) the owner approved by installing the app. */
  sharedFolders?: string[];
  /** The admin gave the app its icon at install: a Market refresh never replaces it (app-icons-sync.ts). */
  customIcon?: true;
  /**
   * The household folders the app uses (manifest `folders:` and the kinds inside a whole `shared:` space): per
   * container, the kind, how (read, write, whole) and the place it resolved to (household-folders.ts).
   */
  householdFolders?: Array<{ kind: string; container: string; access: 'read' | 'write' | 'whole'; space: string; at?: string;
    parts?: Array<{ id: string; at: string }>; private?: true }>;
  /** Set when an uninstall or cleanup could not remove everything; the next one retries. */
  cleanupPending?: boolean;
  /** The box's address changed while the app was stopped: its url-change (and sso) setup runs at the next start. */
  urlChangeSetupPending?: boolean;
  /** Last time the record was written (installedAt is when it was created). */
  updatedAt?: string;
  admissionOwnerId?: string;
  /** Isolated roots while a failed update is being removed. Only a keep publishes them for adoption. */
  removalRoots?: { operationId: string; map: NonNullable<InstallMetadata['retainedRoots']> };
  /**
   * The app's own description (`youeye-app.yaml` and setup files) as it was removed, so its kept data comes back in that
   * version whatever the Market has by then (kept-source.ts). Optional: a record an earlier YouEye wrote has none.
   */
  keptSource?: FrozenAppSource;
  /** Confirmed losses. Only surviving resources are listed in storageVolumes. */
  missingData?: import('./missing-data').MissingAppData;
  /** Offline root copies; original data owners remain independent of administration. */
  retainedRoots?: {
    schemaVersion: 1;
    /** A byte-matched generated file whose repair may have stopped after removal. */
    scriptRepairs?: string[];
    state: 'preparing' | 'ready' | 'incomplete' | 'adopted';
    roots: Array<{ sourceName: string; retainedName: string; ownerId: string; pool: string }>;
  };
  /** Durable lifecycle marker. `installing` is the restart-recovery map; `active` is user-visible state. */
  lifecycleState?: 'installing' | 'active';
  /** Runtime/verifier convergence is required before app services are ready. */
  serviceCredentialState?: 'pending' | 'ready' | 'revoked';
  serviceCredentialDesiredState?: 'running' | 'stopped';
  /** Restores retain pre-existing datasets when an interrupted install is reconciled. */
  recoveryPreserveData?: boolean;
  /**
   * A restore from a backup is removing the app to put it back (uninstaller.ts, `preserveAdmission`): a clean-up that
   * finishes this removal leaves the access record, which the same restore asks for again. A removal the owner asks
   * for clears it. Optional: an older release ignores it.
   */
  removalForRestore?: boolean;
  /**
   * Secrets a restore generated in this install (no earlier YouEye wrote them; recordRestoreGeneratedSecret): the
   * cleanup of the install, if it never finishes, removes them while it keeps the app's data. Recovery record only.
   */
  restoreGeneratedSecrets?: string[];
  /** Exact Incus custom-volume ownership and attachment map. */
  storageVolumes?: StorageVolumeMeta[];
  catalogKey?: string;
  itemKind?: 'app' | string;
  sourceId?: string;
  sourceName?: string;
  sourceRepoUrl?: string;
  manifestPath?: string;
  manifestRepo?: string;
  manifestBranch?: string;
  /** Digest of the frozen copy (app-format/digest.ts): `sha256:<hex>`. */
  manifestDigest?: string;
  nativeArtifacts?: Array<{
    productRelease?: import('../releases/product-release').InstalledProductReceipt;
    runtimeUUID?: string;
    containerName: string;
    sourceRepo: string;
    releaseTag: string;
    version: string;
    artifactName: 'standalone.tar';
    sha256: string;
    bytes: number;
    /** `product-release`: bound by the digests of an accepted product release document. */
    verification: 'manifest' | 'product-release';
    productReleaseSHA256?: string;
  }>;
  productReleaseFloors?: import('../releases/product-release').ProductSequenceFloors;
  integration: 'native' | 'basic';
  /** Private namespaces use the immutable OIDC subject; app enforces row privacy. */
  perUserData?: 'identity_uuid';
  subdomain: string;
  domain: string;
  enableSSO: boolean;
  forwardAuthEnabled?: boolean;
  protectWithAccountLogin?: boolean;
  /**
   * The paths the gate lets through on the app's own API key (the manifest's `gate_bypass:`, from a market only;
   * absent when none). Written by the install and each update; the admission binding copies it to YouEye ID, where
   * forward auth reads it. Optional and additive (v1).
   */
  gateBypass?: GateBypassEntry[];
  /**
   * The owner's choice for an app with `gateBypass`: false = the app's own login (as before the list); absent or
   * true = YouEye sign-in only (`youeyeSignInOn`). Written by the install, each update and the switch in Access
   * settings. Optional and additive (v1).
   */
  youeyeSignIn?: boolean;
  installedAt: string;
  installedVersion?: string;
  /** Catalog version at install time — persisted so update detection never
   *  starts from a null baseline (0.5.5 install-metadata fix) */
  catalogVersion?: string;
  /** False when the owner intentionally turned this app off */
  enabled?: boolean;
  /** Persisted desired runtime state for watchdog/reboot reconciliation */
  desiredState?: 'running' | 'stopped';
  /** Owner-controlled automatic recovery policy; defaults to enabled. */
  autoRestart?: boolean;
  disabledAt?: string;
  disabledBy?: string;
  /** YouEye turned the app off because this folder's place is a link or a file; the next start or stop clears it. */
  refusedPlace?: import('./household-folders').RefusedPlace;
  lastPowerAction?: 'start' | 'stop' | 'restart';
  /** Crash-safe lifecycle intent and per-container convergence record. */
  lifecycleOperation?: {
    id: string;
    action: 'start' | 'stop' | 'restart';
    desiredState: 'running' | 'stopped';
    state: 'applying' | 'completed' | 'partial';
    actor: string;
    startedAt: string;
    updatedAt: string;
    error?: string;
    containers: Array<{
      name: string;
      bootAutostart: 'pending' | 'applied';
      runtime: 'pending' | 'applied';
    }>;
  };
  containers: ContainerMeta[];
  /**
   * The containers of the app's jobs (manifest `jobs:`, `app-<id>-<job>`), made for each run and deleted after: held
   * against other apps' names like the app's own containers. Absent: no jobs.
   */
  jobContainers?: string[];
  /**
   * The jobs' pinned images (manifest `jobs[].image`): the image prune keeps them, since no container names a job's
   * image between runs and the next update would download it again. Absent: no jobs.
   */
  jobImages?: string[];
  /** The app's other web addresses (manifest `routes:`), behind its gate like its own. Absent: none. */
  routes?: AppRouteMeta[];
  ssoSlug?: string;
  ssoClientId?: string;
  forwardAuthSlug?: string;
  manifestSource?: string;
  /** Admin-visible default credentials (references secrets by name) */
  credentials?: CredentialMeta[];
  /**
   * Secrets an update generated that the app's install setup alone uses (`setup/install.yaml`): that setup never ran
   * with them on this box, so a credential built on one was never set up, and the Credentials card says so. Set by
   * updates since 0.9.0 (absent: none).
   */
  lateSecrets?: string[];
  /** `youeye-id` when YouEye ID sign-in was chosen for an app whose SSO needs a setup file */
  selectedIntegrations?: string[];
  /** SSO entry URL path (e.g. /sso/OID/start/provider) — appended to app URL for direct login */
  ssoEntryUrl?: string;
  /** Database mode from manifest — used by ACL migration to determine postgres access */
  databaseMode?: 'shared' | 'own' | 'none';
  /** Exact shared-database resources recorded before creation for restart-safe cleanup. */
  databaseName?: string;
  databaseUser?: string;
  /**
   * True only once this installation created the shared database and role (or a backup
   * restore created them for it, or it adopted retained data whose record had this set).
   * Delete-data uninstall drops them only when this is set.
   */
  sharedDatabaseCreated?: boolean;
  /** Exact file under the private app directory; preserved by retained-data recovery. */
  databasePasswordFile?: string;
  /** Whether this app has SSO configured — used by ACL migration to determine identity access */
  hasSSO?: boolean;
  /** Capability types this app provides (from manifest `provides` field) */
  provides?: ProvidesSpec[];
  /** Connection wants this app declares (from manifest `wants` field). Persisted so the
   *  reverse-scan can suggest connections to existing consumers when a provider installs. */
  wants?: WantSpec[];
  /**
   * Manifest `exec:`: the sidecars main may run commands in through Spine's Docker API stand-in. The CP
   * registers them with Spine from this record at install, update, rollback, restore and every reconcile pass.
   */
  execSidecars?: string[];
  /** Non-secret Pointer lifecycle state for a Market-managed AI connection. */
  aiConnection?: {
    externalInstallationId: string;
    pointerInstallationId: string;
    pointerInstanceId: string;
    ownerUserId: string;
    pointerOwnerId: string;
    modelGroupId: string;
    groupName: string;
    keyPreview: string;
    credentialSecret: 'pointer_api_key';
    defaultModel: 'default';
    state: 'active' | 'disabled' | 'needs_attention';
    /**
     * Why `state` is `disabled`: true when an admin turned AI off for the app, so a start leaves it off. Without it an
     * older YouEye's stop did it, and false says that a start could not turn it on because YouEye AI did not answer:
     * the next start turns it on.
     */
    turnedOff?: boolean;
  };
  /**
   * The YouEye AI jobs the app was given besides chat: `default`, or for `embedding` the model's own name
   * (ai-jobs.ts). Beside `aiConnection`, which is written anew from YouEye AI's answer. Without it: chat only.
   */
  aiModels?: import('./ai-jobs').AIModels;
  /** Crash-recovery owner recorded before Pointer provisioning begins. */
  aiConnectionPending?: {
    externalInstallationId: string;
    ownerUserId: string;
  };
  /** @deprecated All apps use per-app bridge networking now. Kept for install.json compat. */
  usePerAppBridge?: boolean;
  /**
   * The app on the home network (only for a manifest with `lan:`): `enabled` is the owner's switch; `hwaddr` the
   * MAC address its `lan0` keeps, so the household router gives it the same address after a restore.
   */
  lan?: { enabled: boolean; hwaddr?: string };
  /**
   * "Can reach devices on your home network" (its egress policy, `appEgressRuleList`). Absent: installed before the
   * switch existed; the home network stays reachable whenever the bridge NATs, as it always was.
   */
  lanAccess?: boolean;
  /**
   * The install's internet choice: the bridge NATs when this or `lanAccess` is true (the reconciler keeps it so).
   * Absent: installed before it was recorded; the bridge keeps the NAT it has.
   */
  internet?: boolean;
  /**
   * "Update automatically": `false` keeps the app out of the nightly automatic updates. Absent: the app follows the
   * box's switch (Settings → Updates).
   */
  autoUpdate?: boolean;
  /** The USB devices the owner gave the app. */
  usbDevices?: UsbAssignment[];
  /**
   * The GPU (only for a manifest with `gpu:`): `on` is the owner's switch (absent record = off); `applied` the GPU the
   * app's devices, images and `gpu` setup file were last set for (`none` while it used none), so a change of the box's
   * GPU is noticed (`gpu-watch.ts`). `setupPending`: the `gpu` setup file still has to run for `applied` (it failed,
   * the app was stopped, or a restored database brought back another setting); the GPU watch runs it while the app runs.
   * `held`: the containers that stayed on the processor when `applied` was set, the box having less memory than they
   * need for the GPU (`gpu.memory`): their own image, no GPU device. Absent: none.
   */
  gpu?: { on: boolean; applied?: 'amd' | 'intel' | 'none'; held?: string[]; setupPending?: true };
  /** The app's open ports on the box's address (manifest `ports:` and the owner's own). */
  ports?: AppPortRecord[];
  /** The app has no web address (its manifest has no `port`): no route, no HTTP health. */
  noWebAddress?: true;
  /**
   * An away-from-home app's switches (manifest `remote_access:`): `homeNetwork` "Your whole home network" (it also
   * sets `lanAccess`), `exitNode` "Use as exit node". Absent on other apps.
   */
  remoteAccess?: RemoteAccessRecord;
  /** The Market bundle that installed the app. Absent: installed on its own (or before bundles were recorded). */
  bundle?: InstallBundleRecord;
}

// ─── Install Events (SSE) ──────────────────────────────────

import type { AppUpdateStage } from './update-stages';
export type { AppUpdateStage } from './update-stages';

export interface InstallEvent {
  step: number;
  totalSteps: number;
  status: 'running' | 'success' | 'error' | 'skipped' | 'warning';
  message: string;
  detail?: string;
  /** A refusal the screen shows in the owner's language (`home-network-*`); `message` stays for the CLI. */
  code?: string;
  /**
   * `message` is written only from fixed words and names the updater knows (a database move's stages, an image
   * download's percentage): an app update's stream passes it on. Without it the stream shows a generic text, since
   * other messages can carry command output, paths or secrets.
   */
  shown?: true;
  /**
   * An app update's stage, from the updater's fixed list (`APP_UPDATE_STAGES`): the stream names it in place of the
   * event's own message, the screens in the owner's language, the CLI once per stage.
   */
  updateStage?: AppUpdateStage;
  phase?: 'install' | 'verify';
  duration?: number;
  errorContext?: {
    url?: string;
    method?: string;
    statusCode?: number;
    responseBody?: string;
    resolvedVars?: Record<string, string>;
    suggestion?: string;
    /** A failed deployment's part and reason, from the lists of `infrastructure/deploy-error.ts`. */
    phase?: string;
    reason?: string;
  };
}

export type InstallEventCallback = (event: InstallEvent) => void;

// ─── App Status ────────────────────────────────────────────

export type AppStatus = 'not-installed' | 'installing' | 'running' | 'stopped' | 'error' | 'partial';

export interface AppStatusInfo {
  appId: string;
  status: AppStatus;
  containers: ContainerStatusInfo[];
  subdomain?: string;
  domain?: string;
  url?: string;
  /** The app's other web addresses (manifest `routes:`), by route name. */
  otherUrls?: Array<{ name: string; url: string }>;
  installedAt?: string;
  installedVersion?: string;
  catalogVersion?: string | null;
  updateAvailable?: boolean;
  healthStatus?: 'healthy' | 'unhealthy' | 'unknown';
  healthCheckedAt?: string | null;
  storageStatus?: 'connected' | 'disconnected';
  storageDetail?: string;
  forwardAuthEnabled?: boolean;
  catalogKey?: string;
  sourceId?: string;
  sourceName?: string;
  sourceRepoUrl?: string;
  manifestPath?: string;
  manifestRepo?: string;
  manifestBranch?: string;
  manifestDigest?: string;
  /** Why the last update check offers no update, when the reason is not "nothing newer" (installed-apps.ts). */
  updateBlocked?: UpdateBlocked | null;
}

/** Why an installed app gets no updates (`InstalledApp.updateBlocked`). `message` is safe to show. */
export interface UpdateBlocked {
  code: 'source-changed' | 'source-unavailable' | 'source-not-accepted' | 'requires-newer-youeye' | 'not-in-market' | 'draft-needs-request';
  message: string;
  /** With `requires-newer-youeye`, when known: the YouEye line (X.Y.Z) the new version needs. */
  needsYouEye?: string;
}

/**
 * Where an installed app takes its updates from, as its install recorded it (`GET /api/market/app/<id>`, field
 * `installed`): kept apart from the catalog entry the page shows, which may be another market's variant.
 */
export interface MarketAppInstalledSource {
  sourceId: string | null;
  sourceName: string | null;
  /** The market address (or, for an app added by URL, its manifest URL) the app follows. */
  sourceAddress: string | null;
  version: string | null;
  updateBlocked: UpdateBlocked | null;
}

/**
 * An app this one works with (`GET /api/market/app/<id>`, field `worksWith`): one this app connects to (its
 * `connects:` names it, or a `type` it `provides:`), or one that connects to this app. Only apps in a market of the
 * box are listed.
 */
export interface MarketAppPeer {
  appId: string;
  /** The market the peer is listed from (the official one first). */
  sourceId?: string;
  /**
   * The declared connections between the two apps, consumer first: `from` connects to `to`. With both apps installed
   * (and an admin asking): `connected` when the connection is made (`bridgeId` names it, and `setupFailed` says why
   * its connect file failed the last time it ran), `connectable` when Connect may make it (the installed apps declare
   * it and it adds no second provider of a type the consumer already uses).
   */
  connections: {
    from: string; to: string; description?: string;
    connected?: true; bridgeId?: string; setupFailed?: { reason: string };
    connectable?: true;
  }[];
  /**
   * `get`: the peer is not installed. `installed`: the peer is, and there is nothing to connect here (this app is not
   * installed, the installed releases do not declare the connection, or the asker is not an admin). `connect`: both
   * are, and a connection Connect may make is not made. `setup-failed`: a connection is made but its connect file
   * failed the last time it ran (Try again runs it again). `connected`: both are, a declared connection is made
   * (approved, whether or not its setup has run yet) and none is left to make.
   */
  state: 'get' | 'installed' | 'connect' | 'setup-failed' | 'connected';
}

/**
 * A bundle this app is a member of (`GET /api/market/app/<id>`, field `packs`): the bundle, and its members this box
 * does not have. Listed only while one is missing.
 */
export interface MarketAppPack {
  bundle: MarketBundle;
  missing: string[];
}

/** Another enabled market (or an Added app) that carries the same app id (`GET /api/market/app/<id>`, field `variants`). */
export interface MarketAppVariant {
  sourceId: string;
  sourceName: string;
  version: string | null;
  sourceNotAccepted?: true;
  needsYouEye?: string;
  installBlocked?: true;
}

export interface ContainerStatusInfo {
  name: string;
  status: 'running' | 'stopped' | 'not-found';
  ip?: string;
}

// ─── Variable Context ──────────────────────────────────────
// Values for the `${…}` names of the variable registry (app-format/variables.ts).

export interface VariableContext {
  platform: {
    domain: string;
    version: string;
    locale: string;
    timezone: string;
    site_name: string;
    /** The box's address on the home network. Absent when unknown: a template that uses it fails to render. */
    lan_address?: string;
    /** The home network (CIDR). Absent when unknown (an older Spine): a template that uses it fails to render. */
    lan_cidr?: string;
  };
  /** The away-from-home switches (`remote_access:` only): what the app advertises and whether it is an exit node. */
  remote_access?: { routes?: string; exit_node: 'true' | 'false' };
  app: {
    id: string;
    name: string;
    subdomain: string;
    fqdn: string;
    url: string;
    internal_url: string;
    /**
     * The app network (its IPAM lease, a /27 in CIDR form); Caddy's NIC on the app bridge is in it. Absent when the
     * lease is unknown, so a template that uses it fails to render instead of rendering an empty value.
     */
    network_cidr?: string;
    /**
     * The one address Caddy has on the app network, fixed for this app and proved (`provedAppProxyAddress`). Absent
     * when it is not, so a template that uses it fails to render instead of trusting another container's address.
     */
    proxy_address?: string;
  };
  sidecar: Record<string, { host: string; url?: string }>;
  /** The app's other web addresses (manifest `routes:`), by route name. */
  route?: Record<string, { url: string; fqdn: string }>;
  secret: Record<string, string>;
  /** The owner's values (`inputs:`): every declared input, an optional one without a value as its default or ''. */
  input: Record<string, string>;
  /** The credentials entries with an `id`: the chosen user name, else the entry's (`${credential.<id>.username}`). */
  credential?: Record<string, { username: string }>;
  database: {
    url: string;
    host: string;
    port: string;
    name: string;
    user: string;
    password: string;
  };
  sso: {
    slug: string;
    issuer: string;
    discovery_url: string;
    authorize_url: string;
    client_id: string;
    client_secret: string;
    callback_url: string;
    logout_url: string;
    admin_group: string;
  };
  identity: {
    name: string;
    external_url: string;
    internal_url: string;
  };
  /** Where the app's notifications go in YouEye (managed-notify.ts); every value empty while they are off. */
  notify: {
    url: string;
    ntfy_url: string;
    gotify_url: string;
    webhook_url: string;
    apprise_url: string;
    apprise_api_url: string;
    token: string;
  };
  smtp: {
    host: string;
    port: string;
    user: string;
    password: string;
    from: string;
    security: string;
  };
  ai: {
    openai_base_url: string;
    anthropic_base_url: string;
    google_base_url: string;
    api_key: string;
    default_model: string;
    utility_model: string;
  } & Record<import('./ai-jobs').AIModelVariable, string>;
  youeye: {
    gateway_url: string;
    app_token: string;
  };
  /** Apps with `exec:` only: the Docker API stand-in on the app's gateway. */
  exec?: { docker_host: string };
  /** Office apps (`opens.wopi`) only: where the app's server reaches Drive, on its own network's gateway. */
  opens?: { wopi_host: string };
  /** Setup files of apps with `gpu:` only: the GPU the app uses now (`gpu.ts` gpuVariables). */
  gpu?: { vendor: 'amd' | 'intel' | 'none'; render: string; on: 'true' | 'false' };
  /** Apps with `gate_bypass:` only (manifest, not setup files): whether the app signs in with YouEye only now. */
  access?: { youeye_sign_in: 'true' | 'false' };
  /** Setup files only: values saved by earlier steps. */
  vars?: Record<string, unknown>;
  /** Setup files only: the current item of a for_each step. */
  item?: Record<string, unknown>;
  /** Connect files only (`connect:<app>`, `connect-type:<type>`); a link's file gets no host, url or api_key. */
  peer?: {
    id: string; host?: string; url?: string; api_key?: string; name?: string; public_url?: string;
    page?: { title: string; icon: string; audience: 'admins' | 'everyone' };
  };
  self?: { host: string; url: string; api_key: string };
}

// ─── Catalog App (UI display) ──────────────────────────────

export interface MarketApp {
  id: string;
  catalogKey?: string;
  itemKind?: 'app';
  sourceId?: string;
  sourceName?: string;
  sourceRepoUrl?: string;
  /** An Added app whose files are read from the owner's home network (`directMarketAppToMarketApp`); apps listed from
   *  a market never carry it (Sources labels such a market instead). */
  sourceOnHomeNetwork?: boolean;
  manifestPath?: string;
  manifestRepo?: string;
  manifestBranch?: string;
  manifestDigest?: string;
  name: string;
  description: string;
  icon: string;
  iconUrl?: string;
  /** The icon in dark mode: a second picture, or `tile` (`iconUrl` on a light tile); absent, `iconUrl` as it is. */
  iconDarkUrl?: string;
  category: string;
  integration: 'native' | 'basic';
  version?: string;
  /** `>=X.Y.Z` when the app needs a newer YouEye than some boxes run. */
  requiresYouEye?: string;
  defaultSubdomain: string;
  supportsSSO: boolean;
  /** Signing out of YouEye ID signs the person out of the app too (native, or `sso.backchannel_logout`; signs-out.ts). */
  signsOutWithAccount: boolean;
  website?: string;
  developer?: string;
  license?: string;
  sourceCode?: string;
  support?: string;
  docs?: string;
  tagline?: string;
  tags: string[];
  detail?: {
    longDescription: string;
    releaseNotes?: string;
    screenshots: { url: string; caption?: string }[];
  };
  /** Setup files the install runs (shown in the install dialog). */
  setups?: { name: string; for: string }[];
  /** Install-time toggles. Only `youeye-id` (YouEye ID sign-in through a setup file) exists. */
  integrations?: {
    id: string;
    name: string;
    description?: string;
    type: 'identity';
    recommended?: boolean;
    installByDefault?: boolean;
    required?: boolean;
    permissions?: string[];
  }[];
  /** The app sends its notifications into YouEye (manifest `notify:`): who gets one that names no person. */
  notify?: 'everyone' | 'admins';
  forwardAuth?: 'default' | 'enabled' | 'disabled';
  /** Manifest `public_access: true`: the app protects itself, so installs default to public access. */
  publicAccess?: true;
  /**
   * Set when the app must stay for the site's users only ("Only <site> users" locked on), with the reason; for an
   * app that offers YouEye sign-in only (`youeyeSignIn`), the reason with that switch off.
   */
  gateOnly?: GateOnlyReason;
  /**
   * The app offers to sign in with YouEye only (manifest `gate_bypass:`, from a market): the install dialog's
   * "Sign in with YouEye" switch, on by default.
   */
  youeyeSignIn?: true;
  /**
   * The manifest's `lan:`: the install dialog's "Join your home network" row. `refused`: the app is protected
   * only by the YouEye gate, so it cannot join (the switch is off and locked).
   */
  lan?: { reason: string; discovery: string[]; refused?: true };
  /**
   * Whether the app asks to reach devices on the home network (manifest `lan_access:`, or `lan:`): the install
   * dialog's "Can reach devices on your home network" row starts on. `reason`: the manifest's, when it gave one.
   */
  lanAccess?: { reason?: string };
  /** Manifest `default_access: owner`: the install dialog starts on "Only me". */
  defaultAccess?: 'owner';
  /**
   * The manifest's `gpu:`: the install dialog's "Uses the GPU" row. `use`: what for; `required`: the app does not
   * install on a box without a GPU; `memory`: what its containers with `gpu.memory` use it for, and the most memory
   * one of them needs (MiB): on a box with less, those uses stay on the processor.
   */
  gpu?: { use: Array<'video' | 'compute'>; required?: true; memory?: { use: Array<'video' | 'compute'>; mib: number } };
  /** The app's USB device slots: the install dialog's "USB device" pickers. */
  usb?: { name: string; container: string; kind: 'serial' | 'raw'; label: string; match: { vendorid: string; productid?: string }[] }[];
  /** The values the owner types at install (`inputs:`): what the dialog asks for. */
  inputs?: import('./app-format/inputs').InputPrompt[];
  /** The sign-in the owner may choose at install (`credentials[].choose`): label, default user name, rules; no value. */
  signIn?: import('./app-format/sign-in').SignInPrompt[];
  /** Host ports the app opens on the box (manifest `ports:`): the install dialog lists them. */
  ports?: { name: string; container: string; protocol: 'tcp' | 'udp' | 'both'; containerPort: number; host: number; flexible?: true; description?: string }[];
  /** The app has no web page (no `port`): devices connect to its ports; no sign-in or public access choices. */
  noWebAddress?: true;
  /** How people connect to it (manifest `listing.how_to_connect`). */
  howToConnect?: string;
  /** An away-from-home app (manifest `remote_access:`): the network it joins the box to. */
  remoteAccess?: { network: string };
  /** The app's source is a custom one the owner has not accepted: listed, but refused for install. */
  sourceNotAccepted?: true;
  /**
   * This box cannot install the app: it needs a newer YouEye (the market's `requires.youeye` is above the box, or the
   * app is of a kind this YouEye does not know). The app is listed from the market's index alone; install and update
   * refuse it with this message.
   */
  installBlocked?: { code: 'requires-newer-youeye'; message: string };
  /** With `installBlocked`: the YouEye version the app needs (`X.Y.Z`), when the market states one above this box. */
  needsYouEye?: string;
  /** Images of an app added by URL (shown in its install confirmation). */
  images?: string[];
  /**
   * The market's popularity score and trend (0–1) and the public numbers behind them (stars, downloads, last release),
   * from its index. The Market orders apps by the score and states the numbers; missing when the market gives none.
   */
  popularity?: import('./popularity-view').MarketAppPopularity;
  capabilities?: {
    widgets?: boolean;
    notifications?: boolean | 'push';
    smtp?: boolean;
    ai_api?: boolean;
    link_handlers?: Array<{ type: string; description: string; endpoint?: string; triggers: string[] }>;
  };
  /** The YouEye AI jobs the app can use (ai-jobs.ts), for an app that uses YouEye AI. */
  aiJobs?: import('../pointer/model-jobs').AIJobKind[];
  surfaces?: SurfaceSpec[];
  /** What the app can connect to (`connects:`): another app by id, or any app that provides a type. */
  connects?: { app?: string; type?: string; description?: string }[];
  /** The types the app provides to apps that connect to it (`provides:`). */
  provides?: string[];
  /**
   * A native app: what it gets beyond a container app, for the install screen (shown for a native app from any market
   * other than the official one). `surfaces`: names of its dashboard surfaces; `gatewayToken`: it holds a
   * YouEye UI gateway token (it calls the dashboard's app API); `notifications`: it may send notifications;
   * `proxyHosts`: outside hosts it may call through the UI gateway (each person grants them).
   */
  nativeAccess?: { surfaces: string[]; gatewayToken: true; notifications: boolean; proxyHosts: string[] };
}

// ─── Restore Options ─────────────────────────────────────

export interface RestoreOptions {
  /** The household folders of the restored install record: a kind the box has no record of keeps its place. */
  keptHouseholdFolders?: InstallMetadata['householdFolders'];
  /** The spaces the restored install record mounted whole: kept, whatever its market grants now. */
  keptWholeSpaces?: string[];
  skipSecrets: boolean;
  skipDatabase: boolean;
  skipConfigFiles: boolean;
  /** Restore must reinject/probe credentials after all archived runtime data. */
  deferServiceCredentialReadiness?: boolean;
  /** Validated archived identity and runtime intent; not accepted from HTTP input. */
  restoredIdentity?: { installationId: string; ownerId: string };
  /** Existing installation identity verified when its retained data is adopted. */
  keptInstallationId?: string;
  /** The backup's AI connection as the restore goes on with it, checked with YouEye AI (backup/app-restore-ai.ts). */
  restoredManagedAI?: NonNullable<InstallMetadata['aiConnection']>;
  /** The backed-up or kept record's `aiModels`: a restore keeps them all, a reinstall over kept data the embedding model. */
  keptAIModels?: unknown;
  desiredState?: 'running' | 'stopped';
  runtimeImages?: Record<string, string>;
  /**
   * The GPU the kept containers' images were chosen for (`gpu.applied` of the backed-up or retained record; `none`
   * without one): a restore runs the backed-up images and a reinstall from kept data the kept copies, whatever this
   * box's GPU is. The new record says so (with `held`, the containers then on the processor for lack of memory), and
   * the GPU watch swaps the images through an update when they differ. As the record had them: the install checks
   * them (`recordedGpuPlacement`).
   */
  keptImageGpu?: { applied?: unknown; held?: unknown };
  /**
   * The backed-up or kept record's `lateSecrets`: the data comes back without running the install setup, so a
   * credential that was never set up on this box stays shown as such.
   */
  lateSecrets?: string[];
  /** Archived native runtimes; `dataOwnerId`: the app's present owner, when the archive names a former one. */
  runtimeInstances?: Record<string, { archivePath: string; pool: string; dataOwnerId?: string }>;
  /** Verified offline root copies; never accepted from an HTTP request body. */
  retainedRuntimes?: Record<string, { name: string; ownerId: string; pool: string }>;
  /** The earlier install record's native releases, kept for the runtimes recovered above (verified again). */
  recoveredNativeArtifacts?: unknown;
  /** Imported recovery volumes owned by this transaction and removed on rollback. */
  recoveryCreatedStorage?: string[];
  /** The shared database and role (skipped by `skipDatabase`) were created for this app. */
  sharedDatabaseCreated?: boolean;
  /**
   * The restore checked the install gate (no open critical Health issue) before it changed anything: an issue that
   * opens while it runs refuses neither its reinstall nor its rollback, which would leave the app removed. In memory
   * only.
   */
  criticalIssuesChecked?: boolean;
  /**
   * The app's own database is loaded from the backup after the install (an own-database dump): `sso.yaml` is not run
   * by the install, against the empty database, but by the restore once the dump is in and the app is healthy.
   */
  ssoSetupAfterDatabase?: boolean;
}

// ─── Uninstall Options ────────────────────────────────────

export interface UninstallOptions {
  keepData: boolean;
}

// ─── Uninstall Verification ───────────────────────────────

export interface UninstallVerification {
  containerRemoved: boolean;
  networkRemoved: boolean;
  leaseReleased: boolean;
  caddyRouteRemoved: boolean;
  identityClientRemoved: boolean;
  dnsRemoved: boolean;
  databaseDropped: boolean | null;
  dataRemoved: boolean | null;
  warnings: string[];
}

// ─── Orphan Resource ──────────────────────────────────────

export type OrphanType = 'caddy-route' | 'postgres-db' | 'storage-volume' | 'container';

export interface OrphanResource {
  type: OrphanType;
  identifier: string;
  detail?: string;
  action: 'can-remove';
}
