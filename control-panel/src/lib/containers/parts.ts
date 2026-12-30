/**
 * YouEye's own containers: one list of them, in the order Usage shows them (docs/control-panel.md "Usage").
 */
export type YouEyePart = 'dashboard' | 'control-panel' | 'id' | 'drive' | 'ai' | 'agents' | 'database' | 'caddy' | 'pihole';

export interface PartDefinition {
  part: YouEyePart;
  container: string;
  /** Its name in Health (`service.<slug>.down`) and in System → Services; absent: Health has no service for it. */
  slug?: string;
  /** Restarted from Settings through `POST /api/health/services/<restart>/restart`; absent: YouEye restarts it itself. */
  restart?: string;
}

export const YOUEYE_PARTS: readonly PartDefinition[] = [
  { part: 'dashboard', container: 'youeye-ui', slug: 'ui', restart: 'ui' },
  { part: 'control-panel', container: 'youeye-control', slug: 'control-panel', restart: 'control-panel' },
  { part: 'id', container: 'youeye-id', slug: 'id', restart: 'id' },
  { part: 'drive', container: 'youeye-drive' },
  { part: 'ai', container: 'youeye-pointer', slug: 'pointer', restart: 'pointer' },
  { part: 'agents', container: 'youeye-api' },
  { part: 'database', container: 'youeye-postgres', slug: 'postgres', restart: 'postgres' },
  { part: 'caddy', container: 'youeye-caddy', slug: 'caddy', restart: 'caddy' },
  { part: 'pihole', container: 'youeye-pihole', slug: 'pihole', restart: 'pihole' },
];

const byContainer = new Map(YOUEYE_PARTS.map((definition) => [definition.container, definition]));

export function youeyePart(container: string): PartDefinition | undefined {
  return byContainer.get(container);
}

/** What a replaced part's old container is called until the new one is proven (Spine's corepart, lib/pointer/runtime.ts). */
export const PREVIOUS_SUFFIX = '-previous';

/** The part whose old container this is, else undefined. */
export function previousPart(container: string): PartDefinition | undefined {
  return container.endsWith(PREVIOUS_SUFFIX) ? youeyePart(container.slice(0, -PREVIOUS_SUFFIX.length)) : undefined;
}
