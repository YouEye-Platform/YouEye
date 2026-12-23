/**
 * Config file writer for youeye-file.yaml manifests.
 * Renders template-based config files directly into their Incus custom volumes
 * before OCI containers start. LXD callers may still target an instance path.
 *
 * Also reads language config from the manifest and injects the language
 * environment variable into the container during install.
 */

import { resolveVariables } from './variables';
import type { AppManifest, ConfigFileSpec, StorageVolumeMeta, VariableContext } from './types';
import {
  execInImagePath,
  incusCreateVolumeDirectory,
  incusDeleteVolumeFile,
  incusDownloadFile,
  incusDownloadVolumeFile,
  incusInspectVolumeFile,
  incusUploadFile,
  incusUploadVolumeFile,
} from '../incus/server';
import path from 'path';
import { waitForContainerExec } from '../incus/snapshot';

/** Full-word language names for manifests that use format: "full" */
const FULL_LANG_NAMES: Record<string, string> = {
  en: 'english',
  ru: 'russian',
  es: 'spanish',
  de: 'german',
  fr: 'french',
};

/**
 * Parse an octal permission string like "0o644" to a number.
 */
function permissionDigits(permission: string): string {
  if (!/^(?:0o)?[0-7]{3,4}$/.test(permission)) {
    throw new Error('App configuration permission is invalid');
  }
  const digits = permission.startsWith('0o') ? permission.slice(2) : permission;
  const parsed = Number.parseInt(digits, 8);
  if (parsed > 0o7777) throw new Error('App configuration permission is invalid');
  return parsed.toString(8).padStart(4, '0');
}

function resolvedConfigPath(spec: ConfigFileSpec, ctx: Partial<VariableContext>): string {
  const resolvedPath = resolveVariables(spec.path, ctx);
  if (!resolvedPath.startsWith('/') || resolvedPath.includes('\0') || path.posix.normalize(resolvedPath) !== resolvedPath) {
    throw new Error('App configuration target is invalid');
  }
  return resolvedPath;
}

/**
 * Write a single config file from a template with variable substitution.
 */
export async function writeConfigFile(
  containerName: string,
  spec: ConfigFileSpec,
  ctx: Partial<VariableContext>
): Promise<void> {
  const resolvedPath = resolvedConfigPath(spec, ctx);
  const content = Buffer.from(resolveVariables(spec.template, ctx), 'utf8');
  const filePermission = permissionDigits(spec.permission);
  permissionDigits(spec.directoryPermission);
  await incusUploadFile(containerName, resolvedPath, content, {
    mode: filePermission,
    createDirs: true,
  });
  if (!content.equals(await incusDownloadFile(containerName, resolvedPath))) {
    throw new Error('App configuration did not read back exactly');
  }
}

/**
 * Re-assert manifest permissions after the container's entrypoint has run.
 * OCI entrypoints commonly chown mounted configuration trees at startup. The
 * Incus files API sets the file mode before first boot; this second exact
 * check also tightens the mounted directory and catches entrypoints that
 * broaden either mode.
 */
export async function enforceConfigFilePermissions(
  containerName: string,
  spec: ConfigFileSpec,
  ctx: Partial<VariableContext>,
  volumes?: StorageVolumeMeta[],
): Promise<void> {
  const resolvedPath = resolvedConfigPath(spec, ctx);
  // Running state alone does not mean Incus can execute the permission checks.
  // Wait for transport readiness, then enforce and verify every exact mode.
  const readiness = await waitForContainerExec(containerName);
  // An image without a shell: no chmod or stat to run, and no entrypoint script to change modes.
  if (readiness?.shell === false) return verifyConfigFilePermissionsInStorage(containerName, spec, ctx, volumes);
  const targets = [
    { path: path.posix.dirname(resolvedPath), mode: permissionDigits(spec.directoryPermission) },
    { path: resolvedPath, mode: permissionDigits(spec.permission) },
  ];

  // chmod and stat are looked up through the image's PATH and then the standard directories.
  for (const target of targets) {
    const chmod = await execInImagePath(containerName, ['chmod', target.mode, target.path], { timeout: 10_000 });
    if (chmod.exitCode !== 0) throw new Error('App configuration permissions could not be applied');
    const stat = await execInImagePath(containerName, ['stat', '-c', '%a', target.path], { timeout: 10_000 });
    const expected = target.mode.replace(/^0+/, '') || '0';
    if (stat.exitCode !== 0 || stat.stdout.trim() !== expected) {
      throw new Error('App configuration permissions did not read back exactly');
    }
  }
}

/**
 * Every bit the manifest wants, plus at most extra traversal (`x`) bits, never extra reading or writing ones and never
 * fewer bits than wanted (a 0711 root for a wanted 0755 fails closed). No catalog app with a shell-less image
 * has `files:` in a volume root today, so nothing needs a mode the root cannot have.
 */
function onlyTraversalBeyond(actual: string, wanted: string): boolean {
  const have = Number.parseInt(actual, 8);
  const want = Number.parseInt(wanted, 8);
  return (want & ~have) === 0 && (have & ~want & 0o7666) === 0;
}

/**
 * The permission check for a container without a shell, host-side through the Incus storage-volume files
 * API. An OCI app's `files:` live on its custom volume and were written there before the first start with their exact
 * file and directory modes (`writeConfigFileToStorage`); this reads both back, as the stat readback does, and fails
 * closed on a difference. The Incus files API sets a mode only when it creates a path, so nothing can be re-applied
 * without a shell. One allowance: when the directory is the volume's root, which neither the write nor the files API
 * can chmod, it may carry extra traverse (`x`) bits, never read or write ones (a new volume root is 0711, the manifest
 * default 0700). The file's own mode is always exact.
 */
async function verifyConfigFilePermissionsInStorage(
  containerName: string,
  spec: ConfigFileSpec,
  ctx: Partial<VariableContext>,
  volumes?: StorageVolumeMeta[],
): Promise<void> {
  if (!volumes?.length) {
    throw new Error(`${containerName} has no shell and its configuration is not on app storage: permissions can't be checked`);
  }
  const target = configVolumeTarget(spec, volumes, ctx);
  const fileMode = permissionDigits(spec.permission);
  const directoryMode = permissionDigits(spec.directoryPermission);
  const file = await incusInspectVolumeFile(target.pool, target.volume, target.path);
  if (!file || file.type !== 'file' || file.mode !== fileMode) {
    throw new Error('App configuration permissions did not read back exactly');
  }
  const parent = path.posix.dirname(target.path);
  const directory = await incusInspectVolumeFile(target.pool, target.volume, parent);
  if (!directory || directory.type !== 'directory' || !directory.mode) {
    throw new Error('App configuration permissions did not read back exactly');
  }
  if (directory.mode === directoryMode) return;
  if (parent === '/' && onlyTraversalBeyond(directory.mode, directoryMode)) return;
  throw new Error('App configuration permissions did not read back exactly');
}

export async function enforceAllConfigFilePermissions(
  configFiles: ConfigFileSpec[],
  logicalContainerName: string,
  runtimeContainerName: string,
  ctx: Partial<VariableContext>,
  volumes?: StorageVolumeMeta[],
): Promise<void> {
  for (const spec of configFiles.filter((candidate) => candidate.container === logicalContainerName)) {
    await enforceConfigFilePermissions(runtimeContainerName, spec, ctx, volumes);
  }
}

/**
 * Write all config files from a manifest.
 */
export interface ConfigVolumeTarget {
  pool: string;
  volume: string;
  path: string;
  readOnly: boolean;
}

export interface ConfigStorageMount {
  containerPath: string;
  readOnly: boolean;
  ephemeral: boolean;
}

function normalizedMountPath(mount: string): string {
  return mount === '/' ? '/' : mount.replace(/\/$/, '');
}

function pathInsideMount(target: string, mount: string): boolean {
  return mount === '/' ? target.startsWith('/') : target === mount || target.startsWith(`${mount}/`);
}

function relativePathInMount(target: string, mount: string): string {
  return mount === '/' ? target.slice(1) : target.slice(mount.length).replace(/^\//, '');
}

export function deepestConfigStorageMount<T extends ConfigStorageMount>(
  mounts: T[],
  target: string,
): { mount: T; relativePath: string } | null {
  const match = mounts.reduce<{ mount: T; normalized: string } | null>((current, mount) => {
    const normalized = normalizedMountPath(mount.containerPath);
    if (!pathInsideMount(target, normalized)) return current;
    return !current || normalized.length > current.normalized.length ? { mount, normalized } : current;
  }, null);
  if (!match) return null;
  return { mount: match.mount, relativePath: relativePathInMount(target, match.normalized) };
}

export function configVolumeTarget(
  spec: ConfigFileSpec,
  volumes: StorageVolumeMeta[],
  ctx: Partial<VariableContext>,
): ConfigVolumeTarget {
  const resolvedPath = resolvedConfigPath(spec, ctx);
  const match = deepestConfigStorageMount(
    volumes.map((volume) => ({ ...volume, ephemeral: false })),
    resolvedPath,
  );
  if (!match) throw new Error('App configuration does not resolve to durable app storage');
  if (!match.relativePath) throw new Error('App configuration must target a file inside durable app storage');
  if (match.mount.backup === false) throw new Error('Generated files need a backed-up folder for restore and rollback.');
  const volumePath = [match.mount.sourcePath, match.relativePath].filter(Boolean).join('/');
  return {
    pool: match.mount.pool,
    volume: match.mount.name,
    path: `/${volumePath}`,
    readOnly: match.mount.readOnly,
  };
}

// The writer cannot change an existing file's mode and leaves an existing
// mount root alone. Check both before opening an update.
export async function checkStoredConfigFolders(
  spec: ConfigFileSpec, ctx: Partial<VariableContext>, volumes: StorageVolumeMeta[],
  check: (folder: string, mode: string, fileMode?: string) => void,
) {
  const target = configVolumeTarget(spec, volumes, ctx);
  const parent = path.posix.dirname(target.path);
  // Resolve for storage only. The path can contain a secret or owner input.
  const shown = path.posix.dirname(spec.path);
  let current = '/';
  for (const part of ['', ...parent.split('/').filter(Boolean)]) {
    if (part) current = path.posix.join(current, part);
    const info = await incusInspectVolumeFile(target.pool, target.volume, current);
    if (!info && current !== '/') break;
    if (!info || info.type !== 'directory') throw new Error('App configuration folder is unavailable');
    const levels = path.posix.relative(current, parent).split('/').filter(Boolean).length;
    const folder = path.posix.resolve(shown, ...Array<string>(levels).fill('..'));
    check(folder, info.mode);
    if (current === parent) {
      const file = await incusInspectVolumeFile(target.pool, target.volume, target.path);
      if (file) {
        if (file.type !== 'file') throw new Error('App configuration target is not a regular file');
        check(folder, info.mode, file.mode);
        if (file.mode !== permissionDigits(spec.permission)) {
          throw new Error(`The app file in ${folder} has mode ${file.mode}; YouEye writes it with ${permissionDigits(spec.permission)}`);
        }
      }
    }
    if (current === parent && current !== '/' && info.mode !== permissionDigits(spec.directoryPermission)) {
      throw new Error(`The app folder ${folder} has mode ${info.mode}; YouEye writes it with ${permissionDigits(spec.directoryPermission)}`);
    }
  }
}

async function ensureVolumeConfigParent(target: ConfigVolumeTarget, mode: string): Promise<void> {
  const parent = path.posix.dirname(target.path);
  if (parent === '/') {
    const root = await incusInspectVolumeFile(target.pool, target.volume, '/');
    if (!root || root.type !== 'directory') {
      throw new Error('App configuration directory is unavailable in durable storage');
    }
    return;
  }

  const segments = parent.split('/').filter(Boolean);
  let current = '';
  for (const [index, segment] of segments.entries()) {
    current += `/${segment}`;
    const expectedMode = index === segments.length - 1 ? mode : '0755';
    const existing = await incusInspectVolumeFile(target.pool, target.volume, current);
    if (!existing) {
      await incusCreateVolumeDirectory(target.pool, target.volume, current, expectedMode);
      continue;
    }
    if (existing.type !== 'directory') throw new Error('App configuration parent is not a directory');
    if (index === segments.length - 1 && existing.mode !== mode) {
      throw new Error('App configuration directory permissions do not match durable storage');
    }
  }
}

export async function readConfigFile(
  containerName: string,
  spec: ConfigFileSpec,
  ctx: Partial<VariableContext>,
  volumes?: StorageVolumeMeta[],
): Promise<Buffer> {
  if (!volumes) return incusDownloadFile(containerName, resolvedConfigPath(spec, ctx));
  const target = configVolumeTarget(spec, volumes, ctx);
  return incusDownloadVolumeFile(target.pool, target.volume, target.path);
}

export async function writeConfigFileToStorage(
  containerName: string,
  spec: ConfigFileSpec,
  ctx: Partial<VariableContext>,
  volumes?: StorageVolumeMeta[],
  content = Buffer.from(resolveVariables(spec.template, ctx), 'utf8'),
): Promise<void> {
  const filePermission = permissionDigits(spec.permission);
  const directoryPermission = permissionDigits(spec.directoryPermission);
  if (!volumes) {
    const resolvedPath = resolvedConfigPath(spec, ctx);
    await incusUploadFile(containerName, resolvedPath, content, { mode: filePermission, createDirs: true });
    if (!content.equals(await incusDownloadFile(containerName, resolvedPath))) {
      throw new Error('App configuration did not read back exactly');
    }
    return;
  }
  const target = configVolumeTarget(spec, volumes, ctx);
  if (target.readOnly) throw new Error('App configuration cannot target read-only storage');
  const existingFile = await incusInspectVolumeFile(target.pool, target.volume, target.path);
  if (existingFile?.type !== undefined && existingFile.type !== 'file') {
    throw new Error('App configuration target is not a regular file');
  }
  if (existingFile && existingFile.mode !== filePermission) {
    throw new Error('App configuration file permissions do not match durable storage');
  }
  await ensureVolumeConfigParent(target, directoryPermission);
  await incusUploadVolumeFile(target.pool, target.volume, target.path, content, { mode: filePermission });
  if (!content.equals(await incusDownloadVolumeFile(target.pool, target.volume, target.path))) {
    throw new Error('App configuration did not read back exactly from durable storage');
  }
  const file = await incusInspectVolumeFile(target.pool, target.volume, target.path);
  if (!file || file.type !== 'file' || file.mode !== filePermission) {
    throw new Error('App configuration file permissions do not match durable storage');
  }
}

/**
 * Adoption keeps user edits. A generated start script with its read bits lost
 * can prevent even the first start. Incus only applies a mode on file creation,
 * so recreate it only when every byte matches the original manifest render.
 * Leave missing, private, templated or user-edited files alone.
 */
export async function repairKeptScript(
  containerName: string, spec: ConfigFileSpec, ctx: Partial<VariableContext>, volumes: StorageVolumeMeta[],
  state = retainedRepairState,
): Promise<void> {
  const mode = parseInt(permissionDigits(spec.permission), 8);
  if (!(mode & 0o111) || spec.template.includes('${')) return;
  const target = configVolumeTarget(spec, volumes, ctx);
  if (target.readOnly || !volumes.some(v => v.pool === target.pool && v.name === target.volume
    && !v.attachmentOnly && !v.sharedGroup && !v.sourcePath)) return;
  const file = await incusInspectVolumeFile(target.pool, target.volume, target.path);
  const repair = await state(volumes[0].appId, target, spec);
  const content = Buffer.from(spec.template, 'utf8');
  if (file && (file.type !== 'file' || file.mode !== '0000' || file.size !== content.length)) {
    if (repair.pending) await repair.save(false);
    return;
  }
  if (!file && !repair.pending) return;
  await ensureVolumeConfigParent(target, permissionDigits(spec.directoryPermission));
  if (file) {
    if (!content.equals(await incusDownloadVolumeFile(target.pool, target.volume, target.path))) {
      if (repair.pending) await repair.save(false);
      return;
    }
    await repair.save(true);
    await incusDeleteVolumeFile(target.pool, target.volume, target.path);
  }
  await writeConfigFileToStorage(containerName, spec, ctx, volumes, content);
  await repair.save(false);
}

async function retainedRepairState(appId: string, target: ConfigVolumeTarget, spec: ConfigFileSpec) {
  const { readRetainedInstallMetadata, saveRetainedInstallMetadata } = await import('./metadata');
  const metadata = await readRetainedInstallMetadata(appId);
  const roots = metadata?.retainedRoots;
  if (!metadata || roots?.state !== 'ready') throw new Error('Missing retained configuration record');
  const { createHash } = await import('node:crypto');
  const key = createHash('sha256').update(JSON.stringify([metadata.installationId, target, spec])).digest('hex');
  return {
    pending: roots.scriptRepairs?.includes(key) === true,
    async save(pending: boolean) {
      const repairs = new Set(roots.scriptRepairs);
      if (pending) repairs.add(key);
      else repairs.delete(key);
      if (repairs.size) roots.scriptRepairs = [...repairs];
      else delete roots.scriptRepairs;
      await saveRetainedInstallMetadata(metadata);
    },
  };
}

export async function writeAllConfigFiles(
  configFiles: ConfigFileSpec[],
  logicalContainerName: string,
  runtimeContainerName: string,
  ctx: Partial<VariableContext>,
  volumes?: StorageVolumeMeta[],
  allowRootFiles = false,
): Promise<void> {
  for (const spec of configFiles.filter((candidate) => candidate.container === logicalContainerName)) {
    // A stopped native instance exposes its root, but not custom-volume mounts.
    // Select the scoped volume transport for every declared mounted path; native
    // root files remain covered by the runtime checkpoint. OCI stays volume-only.
    const backing = allowRootFiles && !deepestConfigStorageMount(
      (volumes ?? []).map(volume => ({ ...volume, ephemeral: false })), resolvedConfigPath(spec, ctx),
    ) ? undefined : volumes;
    await writeConfigFileToStorage(runtimeContainerName, spec, ctx, backing);
  }
}

/**
 * Read the language config from a manifest and return the env var name + value
 * that should be set on each container.
 *
 * Returns null if the manifest has no language config.
 */
export function readLanguageConfig(
  _manifest: AppManifest,
  _systemLang: string
): { envVar: string; value: string } | null {
  // Language is now handled via env_mapping with ${platform.locale}
  return null;
}

/**
 * Inject the language environment variable into every container spec
 * in the manifest.  Mutates containerSpec.environment in place.
 *
 * Called by the install engine AFTER config files are written and BEFORE
 * containers are deployed, so that the first boot already has the
 * correct language.
 */
export function applyLanguageToContainers(
  manifest: AppManifest,
  systemLang: string
): void {
  const langConfig = readLanguageConfig(manifest, systemLang);
  if (!langConfig) return;

  for (const containerSpec of manifest.containers) {
    containerSpec.environment[langConfig.envVar] = langConfig.value;
  }
}
