/**
 * The addresses of Settings → System → Usage (docs/control-panel.md "Usage"): `<app id>`, `<app id>/<container>`,
 * `_youeye` for YouEye itself, `_other/<project>/<name>` for a container that is nobody's, or kept. An app's id is
 * lower-case letters, digits and hyphens, so no app can take a name that starts with an underscore.
 */
import type { ContainerEntry } from '@/lib/containers/inventory';

export const USAGE_PAGE = '/settings/system/usage';
export const YOUEYE_GROUP = '_youeye';
const OTHER = '_other';
export const otherGroup = (project: string, name: string) => `${OTHER}/${project}/${name}`;
export const isOtherGroup = (group: string) => group.startsWith(`${OTHER}/`);

/** The group a container's numbers are in: its app, YouEye itself, or one of its own. */
export function groupIdOf(entry: Pick<ContainerEntry, 'project' | 'name' | 'kind' | 'appId'>): string {
  if (entry.kind === 'app') return entry.appId!;
  return entry.kind === 'youeye' ? YOUEYE_GROUP : otherGroup(entry.project, entry.name);
}

export function usageHref(group: string, container?: string): string {
  return [USAGE_PAGE, ...group.split('/'), ...(container === undefined ? [] : [container])]
    .map((part, index) => (index ? encodeURIComponent(part) : part)).join('/');
}

export interface UsageAddress { group: string; container?: string }

/** What the segments behind `/settings/system/usage` name; null for the start, undefined for no such page. */
export function usageAddress(segments: readonly string[]): UsageAddress | null | undefined {
  const [group, ...rest] = segments;
  if (group === undefined) return null;
  if (group === OTHER) return rest.length === 2 ? { group: otherGroup(rest[0], rest[1]) } : undefined;
  return rest.length > 1 ? undefined : { group, ...(rest.length ? { container: rest[0] } : {}) };
}
