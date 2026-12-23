import type { AppManifest } from '../types';

/** Only a colon after the final slash is a tag. Keep a registry's port. */
export function combinedPinProblem(image: string): string | null {
  const at = image.indexOf('@sha256:');
  if (at < 0) return null;
  const colon = image.lastIndexOf(':', at);
  if (colon <= image.lastIndexOf('/', at)) return null;
  return `Use ${image.slice(0, colon)}${image.slice(at)} and put the version tag in a comment above the image.`;
}

/** Match the writer's deepest mount, including the app id expansion. A
 * variable whose value is unknown until install must not be able to
 * redirect a generated file into a folder without a recovery point. */
export function unprotectedConfigPath(path: string, appId: string, mounts: { path: string; excluded: boolean }[]) {
  const target = path.replace(/\$\{\s*app\.id\s*\}/g, appId);
  const prefix = target.split('${', 1)[0];
  const folders = mounts.map(m => ({ ...m, path: m.path.replace(/\/$/, '') + '/' }));
  if (prefix !== target && folders.some(m => m.excluded && m.path.startsWith(prefix))) return true;
  return folders.filter(m => target.startsWith(m.path)).sort((a, b) => b.path.length - a.path.length)[0]?.excluded === true;
}

export class ConfigAccessError extends Error {
  readonly code = 'config-unreadable';
  readonly name = 'ConfigAccessError';
}

/** Files and their parent folders are written as root. The OCI process can
 * use the group bits only when the image explicitly gives it group zero. */
export function checkConfigMode(app: string, folder: string, directoryMode: string, user?: string, fileMode?: string) {
  const [uid, group] = (user ?? '').split(':');
  if (!uid || uid === 'root' || /^0+$/.test(uid)) return;
  const shift = group === 'root' || /^0+$/.test(group ?? '') ? 3 : 0;
  const who = /^[a-zA-Z0-9_.:-]{1,80}$/.test(user!) ? user : 'non-root';
  const bits = (mode: string) => parseInt(mode.replace(/^0o/, ''), 8);
  const problem = !(bits(directoryMode) & (1 << shift)) ? ['folder', directoryMode]
    : fileMode && !(bits(fileMode) & (4 << shift)) ? ['file', fileMode] : null;
  if (problem) throw new ConfigAccessError(
    `${app}'s files in ${folder} can't be read by the user the app runs as (${who}). `
    + `The ${problem[0]} mode is ${bits(problem[1]).toString(8).padStart(4, '0')}.`);
}

export function checkConfigAccess(manifest: AppManifest, container: string, user?: string) {
  for (const file of manifest.configFiles.filter(f => f.container === container)) {
    const folder = file.path.slice(0, file.path.lastIndexOf('/')) || '/';
    checkConfigMode(manifest.metadata.id, folder, file.directoryPermission, user, file.permission);
  }
}
