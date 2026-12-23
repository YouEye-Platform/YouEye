/**
 * An app's own files in Drive (manifest `drive:`, docs/app-manifest.md "Files in Drive"): what Drive's config says of
 * them, and the declaration as Drive's door hands it to Drive, with the person's values filled in.
 */
import type { DriveDeclaration } from '@/lib/market/app-format/drive';
import type { AppManifest, InstallMetadata } from '@/lib/market/types';
import { variableReferences } from '@/lib/market/app-format/variables';
import type { DriveAppFiles } from './config';
import type { DriveAppTarget } from './container';

/** What Drive's config says of an app's files (the people are added by the keeper). */
export function driveFilesSummary(drive: DriveDeclaration, appName: string): Omit<DriveAppFiles, 'people'> {
  const kind = drive.webdav ? 'webdav' : 'tree';
  const write = drive.webdav ? drive.webdav.write === true
    : (drive.tree ?? []).some(entry => Boolean(entry.upload || entry.files.delete));
  const upload = drive.webdav ? write : (drive.tree ?? []).some(entry => Boolean(entry.upload));
  return { name: drive.name ?? appName, kind, view: drive.view ?? 'files', write, upload };
}

/**
 * Keys under which a value is sent as it is: Drive puts it in a query (`query`, `*_query`), a JSON body (`body`) or a
 * form (`form`) and encodes it there, or it is the basic scheme's user name. Everywhere else (paths and the app's
 * pages) a value is part of a path and is filled in encoded (a `/` in a user name stays inside one segment).
 */
const RAW_KEYS = new Set(['query', 'download_query', 'thumbnail_query', 'body', 'form', 'user']);

export class MissingDriveValueError extends Error {
  constructor(readonly variable: string) {
    super(`\${${variable}} has no value for this person`);
    this.name = 'MissingDriveValueError';
  }
}

/**
 * The declaration with `${person.sub}`, `${person.username}` and `${vault.<name>}` filled in (`{id}`, `{dir}` and
 * `${file.*}` stay: Drive fills them in). `vault` is the person's entry's kept values (never the key); a pasted key
 * keeps none, so `${vault.user}` is then the person's user name, the name YouEye sends with a pasted key. Any other
 * missing value throws MissingDriveValueError (the key needs to be made again).
 */
export function renderDriveDeclaration(drive: DriveDeclaration, person: { sub: string; username: string },
  vault: Record<string, string>): DriveDeclaration {
  const value = (name: string): string | null => {
    if (name === 'person.sub') return person.sub;
    if (name === 'person.username') return person.username;
    if (name.startsWith('vault.')) {
      const key = name.slice('vault.'.length);
      if (key === 'key') return null;
      if (Object.hasOwn(vault, key) && typeof vault[key] === 'string') return vault[key];
      if (key === 'user') return person.username;
    }
    return null;
  };
  const fill = (text: string, raw: boolean): string => {
    if (!text.includes('${')) return text;
    let out = text;
    for (const name of variableReferences(text)) {
      if (name.startsWith('file.')) continue;
      const found = value(name);
      if (found === null) throw new MissingDriveValueError(name);
      out = out.split(`\${${name}}`).join(raw ? found : encodeURIComponent(found));
    }
    return out;
  };
  const walk = (item: unknown, raw: boolean): unknown => {
    if (typeof item === 'string') return fill(item, raw);
    if (Array.isArray(item)) return item.map(entry => walk(entry, raw));
    if (item && typeof item === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(item)) {
        if (key.startsWith('x-')) continue;
        out[key] = walk(entry, raw || RAW_KEYS.has(key));
      }
      return out;
    }
    return item;
  };
  return walk(drive, false) as DriveDeclaration;
}

/** Where Drive reaches an app's own files: its main container on the app's network, at its web port. */
export async function driveAppTarget(meta: InstallMetadata, manifest: AppManifest): Promise<DriveAppTarget | undefined> {
  const main = manifest.containers.find(spec => spec.primary) ?? manifest.containers[0];
  if (!main?.port) return undefined;
  const [{ setupContainers }, { appContainerAddress }] = await Promise.all([
    import('@/lib/market/setup-context'), import('@/lib/incus/app-network')]);
  const address = await appContainerAddress(setupContainers(manifest, meta)[main.name], meta.appId, 'eth0', { allowStopped: true });
  return { app: meta.appId, address, port: main.port };
}
