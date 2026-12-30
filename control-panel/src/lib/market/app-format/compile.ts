/**
 * Compile a parsed `youeye.app.v1` manifest (+ setup files) into the engine's internal model
 * (`AppManifest` in ../types.ts). The engine never sees the YAML format.
 */

import { getContainerName } from '../engine-helpers';
import { SYSTEM_BASE_IMAGE_ALIAS } from '../../infrastructure/base-image';
import type {
  AppManifest, ConfigFileSpec, ContainerSpec, FrozenAppSource, HealthCheckSpec, InputSpec, JobSpec, PortSpec, SecretSpec, SetupFile,
  SurfaceSpec, UsbDeviceSpec, GpuSpec, VolumeSpec, HouseholdFolderDeclaration,
} from '../types';
import { manifestDigest } from './digest';
import { AppFormatError, parseAppSource, readAppSource, type AppSource, type ParseOptions, type ParsedApp } from './parse';
import { DEFAULT_JOB_TIMEOUT_SECONDS, type AppDocument } from './schema';
import { variableReferences } from './variables';
import { quoteArgv } from './command';
import { readDriveDeclaration } from './drive';
import { MIN_PASSWORD_LENGTH } from './sign-in';

export { quoteArgv };

/**
 * A native app runs on the box's own Debian base (the schema gives it no image): the local alias of the image the
 * System image pins. An app installed on an older base (records say `debian/12`, the image server's name for it)
 * moves onto this one at its next update.
 */
export const NATIVE_BASE_IMAGE = SYSTEM_BASE_IMAGE_ALIAS;
const DEFAULT_SECRET_LENGTH = 32;
const DEFAULT_HEALTH_TIMEOUT_SECONDS = 120;

type SidecarHealthDocument = NonNullable<NonNullable<AppDocument['sidecars']>[number]['health']>;
type HealthDocument = SidecarHealthDocument | NonNullable<AppDocument['health']>;

function health(value: HealthDocument | undefined): HealthCheckSpec | undefined {
  if (!value) return undefined;
  const common = { retries: 3, startPeriod: 0, autoRestart: true };
  if (typeof value === 'string') return { type: 'http', path: value, timeout: DEFAULT_HEALTH_TIMEOUT_SECONDS * 1000, ...common };
  const timeout = ((value.timeout as number | undefined) ?? DEFAULT_HEALTH_TIMEOUT_SECONDS) * 1000;
  if ('postgres' in value) return { type: 'postgres', user: String(value.postgres), timeout, ...common };
  if ('tcp' in value) return { type: 'tcp', port: Number(value.tcp), timeout, ...common };
  if ('command' in value) return { type: 'command', command: [...(value.command as string[])], timeout, ...common };
  return { type: 'http', path: String(value.path), timeout, ...common };
}

/**
 * The health of the app's own container. An app with no web page (no `port`) and no `health:` is checked by a TCP
 * connect to its first TCP port; one with only UDP ports has no check (its container running is enough).
 */
function mainHealth(app: AppDocument): HealthCheckSpec | undefined {
  if (app.health || app.port !== undefined) return health(app.health);
  const first = (app.ports ?? []).find((port) => port.protocol !== 'udp');
  return first ? health({ tcp: first.container }) : undefined;
}

type PortsDocument = NonNullable<AppDocument['ports']>;
function ports(list: PortsDocument | undefined): PortSpec[] | undefined {
  if (!list?.length) return undefined;
  return list.map((port) => ({
    name: port.name,
    protocol: port.protocol,
    containerPort: port.container,
    host: port.host,
    flexible: port.flexible === true,
    ...(port.description ? { description: port.description } : {}),
  }));
}

/** A volume name from its mount path: the last path segment, made unique per container. */
function volumeName(mountPath: string, taken: Set<string>): string {
  const last = mountPath.split('/').filter(Boolean).pop() ?? 'data';
  const base = last.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'data';
  let name = /^[a-z0-9]/.test(base) ? base : `v${base}`;
  for (let index = 2; taken.has(name); index += 1) name = `${base}-${index}`;
  taken.add(name);
  return name;
}

function volumes(data: AppDocument['data'], shared?: AppDocument['shared'], folders?: AppDocument['folders']): VolumeSpec[] {
  const taken = new Set<string>();
  const result: VolumeSpec[] = [];
  for (const [group, mountPath] of Object.entries(shared ?? {})) {
    taken.add(group);
    result.push({ name: group, container: mountPath, type: 'media', read_only: false, storageGroup: group });
  }
  for (const item of data ?? []) {
    const spec = typeof item === 'string' ? { path: item, kind: undefined } : item;
    result.push({ name: volumeName(spec.path, taken), container: spec.path, type: spec.kind ?? 'data', read_only: false,
      ...(spec.backup === false ? { backup: false } : {}) });
  }
  // Household folders mounted alone, last (so the names of the others never change): read-only unless they write.
  // Their space and place come from the box's dictionary at install (household-folders.ts).
  for (const declaration of householdFolders(folders)) {
    if (declaration.path === undefined) continue;
    result.push({ name: volumeName(`/${declaration.kind}`, taken), container: declaration.path, type: 'media',
      read_only: !declaration.write, householdFolder: declaration.kind });
  }
  return result;
}

/** A container's `folders:` as declarations: a plain path is `{ path }`, read-only. */
function householdFolders(folders: AppDocument['folders'] | undefined): HouseholdFolderDeclaration[] {
  return Object.entries(folders ?? {}).map(([kind, value]) => typeof value === 'string'
    ? { kind, path: value, write: false }
    : { kind, ...(value.path !== undefined ? { path: value.path } : {}), write: value.write === true });
}

/** A sidecar's volumes: its shared folders and its own, plus aliases of main's data volumes (`from: main`). */
function sidecarVolumes(sidecar: string, data: NonNullable<AppDocument['sidecars']>[number]['data'], main: VolumeSpec[],
  shared?: NonNullable<AppDocument['sidecars']>[number]['shared'],
  folders?: NonNullable<AppDocument['sidecars']>[number]['folders']): VolumeSpec[] {
  const own = (data ?? []).filter((item) => typeof item === 'string' || !('from' in item)) as AppDocument['data'];
  const result = volumes(own, shared, folders);
  const taken = new Set(result.map((volume) => volume.name));
  for (const item of data ?? []) {
    if (typeof item === 'string' || !('from' in item)) continue;
    const mainPath = item.main_path ?? item.path;
    const source = main.find((volume) => volume.container === mainPath);
    const where = `sidecars.${sidecar}.data: ${item.path}`;
    if (!source) throw new AppFormatError('youeye-app.yaml', [`${where}: main has no data volume at ${mainPath}`]);
    if (source.type === 'cache') throw new AppFormatError('youeye-app.yaml', [`${where}: a kind: cache path is not a volume and cannot be shared`]);
    if (source.storageGroup) {
      throw new AppFormatError('youeye-app.yaml', [`${where}: ${mainPath} is main's shared folder ${source.storageGroup}; `
        + `a sidecar mounts a shared folder itself (shared: { ${source.storageGroup}: ${item.path} } on the sidecar), not from main`]);
    }
    if (source.householdFolder) {
      throw new AppFormatError('youeye-app.yaml', [`${where}: ${mainPath} is main's household folder ${source.householdFolder}; `
        + `a sidecar declares a household folder itself (folders: { ${source.householdFolder}: ${item.path} } on the sidecar), not from main`]);
    }
    result.push({ name: volumeName(item.path, taken), container: item.path, type: source.type, read_only: false,
      sourceVolume: source.name, sourceContainer: 'main' });
  }
  return result;
}

type UsbDocument = NonNullable<AppDocument['usb']>;
function usb(list: UsbDocument | undefined): UsbDeviceSpec[] | undefined {
  if (!list?.length) return undefined;
  return list.map((device) => ({
    name: device.name,
    kind: device.kind,
    label: device.label,
    match: (device.match ?? []).map((item) => ({ vendorid: item.vendorid, ...(item.productid ? { productid: item.productid } : {}) })),
    ...(device.path ? { path: device.path } : {}),
  }));
}

type GpuDocument = NonNullable<AppDocument['gpu']>;
function gpu(value: GpuDocument | undefined): GpuSpec | undefined {
  if (!value) return undefined;
  const images = value.images ? {
    ...(value.images.intel ? { intel: value.images.intel } : {}),
    ...(value.images.amd ? { amd: value.images.amd } : {}),
  } : undefined;
  return {
    use: [...value.use],
    need: value.need ?? 'optional',
    ...(images ? { images } : {}),
    ...(value.gid !== undefined ? { gid: value.gid } : {}),
    ...(value.mode ? { mode: value.mode.padStart(4, '0') } : {}),
    ...(value.memory !== undefined ? { memory: value.memory } : {}),
  };
}

function env(map: Record<string, string> | undefined): Record<string, string> {
  return { ...(map ?? {}) };
}

function surface(item: NonNullable<AppDocument['surfaces']>[number]): SurfaceSpec {
  const size = (value?: [number, number]) => (value ? { width: value[0], height: value[1] } : undefined);
  return {
    id: item.id,
    kind: item.kind,
    placement: item.placement,
    name: item.name,
    description: item.description,
    embedPath: item.embed,
    permissions: item.permissions ?? [],
    defaultSize: size(item.size?.default),
    minSize: size(item.size?.min),
    maxSize: size(item.size?.max),
    refreshInterval: item.refresh,
    settingsSchema: (item.settings ?? []).map((field) => ({ ...field })),
    triggers: item.triggers ?? [],
  };
}

/** Every `${secret.<name>}` the app or its setup files use. */
function referencedSecrets(parsed: ParsedApp): string[] {
  const names = new Set<string>();
  const scan = (value: unknown, top: boolean): void => {
    if (typeof value === 'string') {
      for (const name of variableReferences(value)) {
        const match = /^secret\.([a-z0-9_]{1,40})$/.exec(name);
        if (match) names.add(match[1]);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item) => scan(item, false));
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (key.startsWith('x-') || (top && key === 'listing')) continue;
        scan(item, false);
      }
    }
  };
  scan(parsed.app, true);
  for (const setup of parsed.setups) scan(setup.setup, true);
  return [...names];
}

function secrets(parsed: ParsedApp, database: boolean): SecretSpec[] {
  const declared = parsed.app.secrets ?? {};
  const names = new Set<string>(Object.keys(declared));
  for (const name of referencedSecrets(parsed)) names.add(name);
  for (const credential of parsed.app.credentials ?? []) names.add(credential.password);
  if (database) names.add('db_password');
  const generator = { password: 'password', key: 'secretKey', hex: 'hexToken' } as const;
  return [...names].sort().map((name) => {
    const spec = declared[name] ?? {};
    return {
      name,
      file: `secrets/${name}`,
      generator: generator[spec.kind ?? 'password'],
      length: spec.length ?? DEFAULT_SECRET_LENGTH,
    };
  });
}

function inputs(declared: NonNullable<AppDocument['inputs']>): InputSpec[] {
  return Object.entries(declared).map(([name, input]) => ({
    name,
    label: input.label,
    ...(input.help ? { help: input.help } : {}),
    ...(input.link ? { link: input.link } : {}),
    secret: input.secret === true,
    required: input.required === true,
    ...(input.default !== undefined ? { default: input.default.trim() } : {}),
  }));
}

export function compileApp(parsed: ParsedApp): AppManifest {
  const { app } = parsed;
  // A native app uses the platform (app token, surfaces, profile, sign-out): one in a system container (`source:`),
  // or an OCI image that says so (`platform: native`). Only `source:` decides the kind of container.
  const native = Boolean(app.source) || app.platform === 'native';
  const network = app.internet ? 'internet' as const : 'isolated' as const;
  const sidecars = app.sidecars ?? [];
  const containerCount = 1 + sidecars.length;

  const main: ContainerSpec = {
    name: 'main',
    type: app.source ? 'lxd' : 'oci',
    primary: true,
    image: app.image ?? NATIVE_BASE_IMAGE,
    port: app.port,
    command: app.command ? quoteArgv(app.command) : undefined,
    environment: {},
    volumes: volumes(app.data, app.shared, app.folders),
    healthCheck: mainHealth(app),
    source: app.source ? {
      node: app.source.node,
      ...(app.source.package ? {
        package: { url: app.source.package.url, sha256: app.source.package.sha256, size: app.source.package.size },
        artifactSHA256: app.source.package.sha256,
      } : {}),
    } : undefined,
    ...(app.image_file ? { imageFile: { url: app.image_file.url, sha256: app.image_file.sha256, size: app.image_file.size } } : {}),
    network,
    ...(app.usb ? { usb: usb(app.usb) } : {}),
    ...(app.ports ? { ports: ports(app.ports) } : {}),
    ...(app.gpu ? { gpu: gpu(app.gpu) } : {}),
    ...(app.aliases ? { aliases: [...app.aliases] } : {}),
    ...(app.folders ? { folders: householdFolders(app.folders) } : {}),
  };
  // Sidecars (database, cache, workers) come first, in their declared order, and
  // `main` last: the engine creates, starts and health-checks containers in this
  // order, and main's health check usually needs its sidecars (Immich cannot
  // start before its Postgres resolves). Code that needs main uses `primary`.
  const containers: ContainerSpec[] = [...sidecars.map((sidecar): ContainerSpec => ({
    name: sidecar.name,
    type: 'oci',
    primary: false,
    image: sidecar.image,
    port: sidecar.port,
    command: sidecar.command ? quoteArgv(sidecar.command) : undefined,
    environment: env(sidecar.env),
    volumes: sidecarVolumes(sidecar.name, sidecar.data, main.volumes, sidecar.shared, sidecar.folders),
    healthCheck: health(sidecar.health),
    network,
    ...(sidecar.usb ? { usb: usb(sidecar.usb) } : {}),
    ...(sidecar.ports ? { ports: ports(sidecar.ports) } : {}),
    ...(sidecar.gpu ? { gpu: gpu(sidecar.gpu) } : {}),
    ...(sidecar.aliases ? { aliases: [...sidecar.aliases] } : {}),
    ...(sidecar.folders ? { folders: householdFolders(sidecar.folders) } : {}),
  })), main];

  // Jobs mount main's data volumes by path (`from: main`): only main's own data, never a cache or a shared folder.
  const jobs = (app.jobs ?? []).map((job): JobSpec => {
    const data = (job.data ?? []).map((item) => {
      const mainPath = item.main_path ?? item.path;
      const source = main.volumes.find((volume) => volume.container === mainPath);
      const where = `jobs.${job.name}.data: ${item.path}`;
      if (!source) throw new AppFormatError('youeye-app.yaml', [`${where}: main has no data volume at ${mainPath}`]);
      if (source.type === 'cache') throw new AppFormatError('youeye-app.yaml', [`${where}: a kind: cache path is not a volume and cannot be shared`]);
      if (source.storageGroup || source.householdFolder) throw new AppFormatError('youeye-app.yaml', [`${where}: ${mainPath} is a shared folder; only main's own data can be mounted from main`]);
      return { path: item.path, mainPath };
    });
    return {
      name: job.name,
      image: job.image,
      ...(job.command ? { command: [...job.command] } : {}),
      environment: env(job.env),
      data,
      when: [...(job.when ?? ['install', 'update'])],
      timeout: (job.timeout ?? DEFAULT_JOB_TIMEOUT_SECONDS) * 1000,
    };
  });

  const database = (() => {
    const value = app.database;
    if (!value || value === 'none') return { mode: 'none' as const };
    const fallback = app.id.replace(/-/g, '_');
    if (value === 'postgres') return { mode: 'shared' as const, name: fallback, user: fallback };
    if ('postgres' in value) {
      const postgres = value.postgres as { name: string; user: string };
      return { mode: 'shared' as const, name: postgres.name, user: postgres.user };
    }
    const own = value as { sidecar: string; name: string; user?: string; engine_upgrade?: string };
    return { mode: 'own' as const, container: own.sidecar, name: own.name, user: own.user ?? own.name,
      ...(own.engine_upgrade === 'dump-restore' ? { engineUpgrade: 'dump-restore' as const } : {}) };
  })();

  const configFiles: ConfigFileSpec[] = (app.files ?? []).map((file) => ({
    container: file.container ?? 'main',
    path: file.path,
    permission: file.mode ? `0o${file.mode.replace(/^0/, '')}` : '0o644',
    directoryPermission: file.dir_mode ? `0o${file.dir_mode.replace(/^0/, '')}` : '0o700',
    template: file.template,
  }));

  const setups: SetupFile[] = parsed.setups.map(({ name, setup }) => ({
    name,
    for: setup.for,
    steps: setup.steps,
    remove: setup.remove,
  }));

  const listing = app.listing ?? {};
  const frozen: FrozenAppSource = {
    schema: 'youeye.frozen-app.v1',
    manifest: parsed.source.manifest,
    setups: { ...parsed.source.setups },
    digest: manifestDigest(parsed.raw, parsed.setups),
  };

  return {
    integration: native ? 'native' : 'basic',
    version: app.version,
    requires: app.requires ? { youeye: app.requires.youeye } : undefined,
    ...(app.manual_update ? { manualUpdate: { before: app.manual_update.before, reason: app.manual_update.reason } } : {}),
    metadata: {
      id: app.id,
      name: app.name,
      description: listing.description ?? listing.tagline ?? app.name,
      icon: listing.icon ?? 'package',
      iconUrl: listing.icon_file,
      category: listing.category ?? 'other',
      website: listing.website,
      developer: listing.developer,
      license: listing.license,
      sourceCode: listing.source_code,
      support: listing.support,
      docs: listing.docs,
      tagline: listing.tagline,
      tags: listing.tags ?? [],
      defaultSubdomain: app.subdomain ?? app.id,
    },
    database,
    data_ownership: app.data_ownership ? { per_user: app.data_ownership.per_user } : undefined,
    env_mapping: { ...env(app.env), ...env(app.smtp?.env), ...env(app.ai?.env), ...env(app.notify?.env), ...env(app.sso?.env) },
    containers,
    ...(jobs.length ? { jobs } : {}),
    ...(app.routes?.length ? { routes: app.routes.map((route) => ({
      name: route.name, container: route.container ?? 'main', port: route.port,
      ...(route.description ? { description: route.description } : {}),
    })) } : {}),
    secrets: secrets(parsed, database.mode !== 'none'),
    credentials: (app.credentials ?? []).map((credential) => ({
      label: credential.label,
      username: credential.username,
      passwordSecret: credential.password,
      ...(credential.id ? { id: credential.id } : {}),
      ...(credential.choose ? { choose: {
        ...(credential.choose.username ? { username: credential.choose.username } : {}),
        ...(credential.choose.password ? { password: true } : {}),
        change: credential.choose.change ?? 'none',
        ...(credential.choose.password_chars ? { passwordChars: credential.choose.password_chars } : {}),
        minLength: credential.choose.min_length ?? MIN_PASSWORD_LENGTH,
      } } : {}),
    })),
    ...(app.inputs && Object.keys(app.inputs).length ? { inputs: inputs(app.inputs) } : {}),
    configFiles,
    capabilities: {
      ...(app.remote_access ? { remote_access: {
        network: app.remote_access.network,
        routes: app.remote_access.routes,
        ...(app.remote_access.console ? { console: app.remote_access.console } : {}),
        ...(app.remote_access.status ? { status: [...app.remote_access.status] } : {}),
        ...(app.remote_access.exit_node ? { exitNode: true as const } : {}),
        ...(app.remote_access.get_app ? { getApp: app.remote_access.get_app } : {}),
      } } : {}),
      widgets: app.capabilities?.widgets,
      settings_panel: app.capabilities?.settings_panel,
      notifications: app.capabilities?.notifications,
      info_cards: app.capabilities?.info_cards,
      events: app.capabilities?.events,
      smtp: app.smtp ? true : undefined,
      ai_api: app.ai ? true : undefined,
      link_handlers: app.link_handlers?.map((handler) => ({ ...handler, endpoint: handler.endpoint ?? '/' })),
    },
    surfaces: (app.surfaces ?? []).map(surface),
    provides: (app.provides ?? []).map((item) => ({
      type: item.type,
      description: item.description,
      port: item.port,
      scope: item.scope ?? 'user',
      ...(item.page ? { page: { ...item.page } } : {}),
    })),
    wants: (app.connects ?? []).map((item) => ({
      appId: item.app,
      type: item.type,
      name: item.name,
      description: item.description,
      defaultPort: item.port,
      proxy: item.proxy ? { paths: item.proxy.paths, methods: item.proxy.methods ?? ['GET'] } : undefined,
      scope: item.scope ?? 'user',
      setup: item.setup,
      ...(item.link ? { link: true as const } : {}),
      ...(item.many ? { many: true as const } : {}),
      // Only `person` means something (a frozen copy is read leniently): anything else is a connection without it.
      ...(item.key === 'person' ? { key: 'person' as const } : {}),
      ...(item.off_at_install ? { offAtInstall: true as const } : {}),
    })),
    apiKey: app.api_key ? { secret: app.api_key.secret } : undefined,
    ...(app.notify ? { notify: {
      audience: app.notify.audience ?? 'everyone',
      ...(app.notify.account ? { account: app.notify.account } : {}),
      ...(app.notify.items ? { items: { path: app.notify.items.path } } : {}),
      ...(app.notify.inbox ? { inbox: structuredClone(app.notify.inbox) } : {}),
    } } : {}),
    ...(app.lan ? { lan: { reason: app.lan.reason, discovery: [...(app.lan.discovery ?? [])] } } : {}),
    ...(app.lan_access ? { lanAccess: { reason: app.lan_access.reason } } : {}),
    ...(app.default_access ? { defaultAccess: app.default_access } : {}),
    ...(app.port === undefined ? { noWebAddress: true as const } : {}),
    ...(listing.web_page === false ? { webPage: false as const } : {}),
    ...(listing.how_to_connect ? { howToConnect: listing.how_to_connect } : {}),
    exec: app.exec?.length ? [...app.exec] : undefined,
    internet: {
      proxy: (app.proxy ?? []).map((item) => ({
        host: item.host,
        paths: item.paths,
        methods: item.methods ?? ['GET'],
      })),
    },
    forwardAuth: app.forward_auth === undefined ? 'default' : app.forward_auth ? 'enabled' : 'disabled',
    publicAccess: app.public_access === true ? true : undefined,
    ...(app.gate_bypass?.length ? { gateBypass: app.gate_bypass.map((entry) => ({
      paths: [...entry.paths], methods: [...entry.methods], why: entry.why,
    })) } : {}),
    sso: app.sso ? {
      callback_path: app.sso.callback,
      entry_url: app.sso.entry,
      additional_callbacks: app.sso.extra_callbacks ?? [],
      backchannel_logout_path: app.sso.backchannel_logout,
      admin_group: app.sso.admin_group ?? 'admin',
      role_claim: app.sso.role_claim ? { ...app.sso.role_claim } : undefined,
      ...(app.sso.public_issuer ? { public_issuer: true } : {}),
    } : undefined,
    backup: database.mode === 'own' ? {
      ownPostgres: {
        container: getContainerName(app.id, database.container!, containerCount),
        database: database.name!,
        user: database.user,
      },
    } : undefined,
    detail: {
      longDescription: listing.long_description ?? listing.description ?? app.name,
      releaseNotes: listing.release_notes,
      screenshots: (listing.screenshots ?? []).map((item) => ({ path: item.path, caption: item.caption })),
    },
    ...(app.opens && { opens: app.opens }),
    api: app.api ? { ...app.api } : undefined,
    drive: readDriveDeclaration(app) ?? undefined,
    setups,
    frozen,
  };
}

/** Parse (strict unless `lenient`) and compile an app with its setup files. */
export function loadApp(source: AppSource, options: ParseOptions = {}): AppManifest {
  return compileApp(parseAppSource(source, options));
}

/** The installed app's model from its frozen copy (lenient: structure only). */
export function loadFrozenApp(frozen: Pick<FrozenAppSource, 'manifest' | 'setups' | 'version'>): AppManifest {
  const manifest = loadApp({ manifest: frozen.manifest, setups: frozen.setups }, { lenient: true });
  if (frozen.version) {
    manifest.version = frozen.version;
    manifest.frozen!.version = frozen.version;
  }
  return manifest;
}

/** Parse and compile an app whose setup files `read` fetches by name (null: no such file). */
export async function fetchApp(
  manifest: string,
  read: (name: string) => Promise<string | null>,
  options: ParseOptions = {},
): Promise<AppManifest> {
  return compileApp(await readAppSource(manifest, read, options));
}
