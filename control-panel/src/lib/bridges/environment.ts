import { waitForIncusOperation } from '../incus/operations';
import { incusDownloadFile, incusRequest, incusUploadFile } from '../incus/server';
import type { ContainerMeta, InstallMetadata } from '../market/types';
import type { Bridge, EnvMapping } from './store';

const PREFIX = 'environment.';
const BASE_PREFIX = 'user.youeye.bridge-env-base.';
const APP_TOKEN = 'YOUEYE_APP_TOKEN';

export function primaryConnectionContainer(meta: InstallMetadata | null | undefined): ContainerMeta | undefined {
  const containers = meta?.containers ?? [];
  return containers.length > 1
    ? containers.find(container => container.primary || container.name === 'main' || container.name === 'server') ?? containers[0]
    : containers[0];
}

function mappingsWithValues(mappings: EnvMapping[]): Array<[string, string]> {
  return mappings.flatMap(({ key, resolved }) => {
    if (!resolved) return [];
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\r\n\0]/.test(resolved)) {
      throw new Error('Connection environment mapping is invalid');
    }
    return [[key, resolved]];
  });
}

/** Activation writes the connecting app's primary container. If two active connections set the same
 * key, the one activated last owns its value. The updater and disconnect use the same ordering.
 */
export function activeConnectionEnvironment(bridges: Bridge[], appId: string, exceptId?: string): Map<string, string> {
  const ordered = bridges.filter(bridge => bridge.active && bridge.from === appId && bridge.id !== exceptId)
    .sort((a, b) => (a.activatedAt ?? a.approvedAt).localeCompare(b.activatedAt ?? b.approvedAt));
  return new Map(ordered.flatMap(bridge => mappingsWithValues(bridge.envMappings)));
}

function baseValue(value: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null) return undefined;
    if (typeof parsed === 'string') return parsed;
  } catch {
    // The stored value can contain a secret. Report the record, never its contents.
  }
  throw new Error('Invalid saved connection environment value');
}

/** Render updates from the app's own values, including the ones shadowed by a connection. */
export function ociEnvironmentForUpdate(config: Record<string, string>): Record<string, string> {
  const env = new Map(Object.entries(config)
    .filter(([key]) => key.startsWith(PREFIX)).map(([key, value]) => [key.slice(PREFIX.length), value]));
  for (const [key, value] of Object.entries(config)) {
    if (!key.startsWith(BASE_PREFIX)) continue;
    const name = key.slice(BASE_PREFIX.length);
    const base = baseValue(value);
    if (base === undefined) env.delete(name);
    else env.set(name, base);
  }
  return Object.fromEntries(env);
}

/** Replace the runtime environment and record the newly rendered defaults under the active overrides. */
export function renderOCIConnectionEnvironment(
  config: Record<string, string>, env: Record<string, string>, overrides: ReadonlyMap<string, string>,
): Record<string, string> {
  const next = Object.fromEntries(Object.entries(config)
    .filter(([key]) => !key.startsWith(PREFIX) && !key.startsWith(BASE_PREFIX)));
  for (const [key, value] of Object.entries(env)) next[PREFIX + key] = value;
  for (const [key, value] of overrides) {
    next[BASE_PREFIX + key] = JSON.stringify(next[PREFIX + key] ?? null);
    next[PREFIX + key] = value;
  }
  return next;
}

type Environment = { config: Record<string, string> } | { file: Buffer };

async function readEnvironment(container: string, oci: boolean): Promise<Environment> {
  try {
    if (!oci) return { file: await incusDownloadFile(container, envPath(container)) };
    const response = await incusRequest<{ config?: Record<string, string> }>('GET', instancePath(container));
    if (response.type !== 'error' && response.metadata?.config) return { config: response.metadata.config };
  } catch {
    // An Incus error may include the contents of a setting. Only report the failed action.
  }
  throw new Error(`Could not read the connection environment for ${container}`);
}

const envPath = (container: string) => `/etc/${container}.env`;
const instancePath = (container: string) => `/1.0/instances/${encodeURIComponent(container)}`;

export async function readConnectionAppToken(container: string, oci: boolean): Promise<string> {
  const environment = await readEnvironment(container, oci);
  const token = 'config' in environment ? environment.config[PREFIX + APP_TOKEN]
    : environment.file.toString('utf8').split(/\r?\n/).filter(line => line.startsWith(`${APP_TOKEN}=`))
      .at(-1)?.slice(APP_TOKEN.length + 1).trim();
  if (!token?.trim()) throw new Error(`Could not read the app token for the scoped connection from ${container}`);
  return token;
}

async function writeFile(container: string, file: Buffer): Promise<void> {
  try {
    await incusUploadFile(container, envPath(container), file, { timeout: 10_000, mode: '0600' });
    if (file.equals(await incusDownloadFile(container, envPath(container)))) return;
  } catch {
    // Keep file contents and provider errors out of the connection log.
  }
  throw new Error(`Could not verify the connection environment file for ${container}`);
}

async function writeConfig(container: string, changes: Record<string, string>): Promise<void> {
  if (Object.keys(changes).length === 0) return;
  try {
    const response = await incusRequest('PATCH', instancePath(container), { config: changes });
    await waitForIncusOperation(response, 30, 'Connection environment write');
    const current = await readEnvironment(container, true);
    // Incus uses an empty config value to unset a key.
    if ('config' in current && Object.entries(changes).every(([key, value]) => (current.config[key] ?? '') === value)) return;
  } catch {
    // Config and operation errors can echo the values being written.
  }
  throw new Error(`Could not verify the connection environment config for ${container}`);
}

/** Prepare both writes before changing anything, so activation can undo even an unverified write. */
export async function prepareConnectionEnvironment(
  container: string, oci: boolean, mappings: EnvMapping[], remaining?: ReadonlyMap<string, string>,
): Promise<{ apply: () => Promise<void>; restore: () => Promise<void> } | undefined> {
  const values = mappingsWithValues(mappings);
  if (values.length === 0) return;
  const before = await readEnvironment(container, oci);
  if ('config' in before) {
    const changes: Record<string, string> = {};
    for (const [key, value] of values) {
      const envKey = PREFIX + key;
      const baseKey = BASE_PREFIX + key;
      const base = before.config[baseKey];
      if (!remaining) {
        changes[baseKey] = base ?? JSON.stringify(before.config[envKey] ?? null);
        changes[envKey] = value;
      } else if (remaining.has(key)) {
        changes[envKey] = remaining.get(key)!;
      } else if (base !== undefined) {
        changes[envKey] = baseValue(base) ?? '';
        changes[baseKey] = '';
      }
    }
    const previous = Object.fromEntries(Object.keys(changes).map(key => [key, before.config[key] ?? '']));
    return { apply: () => writeConfig(container, changes), restore: () => writeConfig(container, previous) };
  }
  let lines = before.file.toString('utf8').split('\n').filter(Boolean);
  for (const [key, value] of values) {
    if (remaining) {
      lines = lines.filter(line => !line.startsWith(`${key}=`));
    } else {
      const index = lines.findIndex(line => line.startsWith(`${key}=`));
      if (index >= 0) lines[index] = `${key}=${value}`;
      else lines.push(`${key}=${value}`);
    }
  }
  const after = Buffer.from(lines.length ? `${lines.join('\n')}\n` : '');
  return { apply: () => writeFile(container, after), restore: () => writeFile(container, before.file) };
}
