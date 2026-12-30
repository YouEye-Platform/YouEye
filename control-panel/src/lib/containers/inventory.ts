/**
 * Every container of the box, of all Incus projects, in one read (docs/control-panel.md "Usage"): whose it is, whether
 * it runs, and what is wrong with it now. `recursion=1` only: with 2 Incus measures inside every container.
 *
 * Whose a container is comes from the install records and the labels YouEye sets, never from its name alone. What is
 * wrong is only read: from its state, and from what Health already found. Nothing is checked a second time here.
 */
import type { HealthIssue } from '@/lib/health/issues';
import type { ContainerMeta, InstallMetadata } from '@/lib/market/types';
import { previousPart, youeyePart, type YouEyePart } from './parts';

export const DEFAULT_PROJECT = 'default';
export const CONTAINERS_SCHEMA = 'youeye.containers.v1';

export type ContainerKind = 'app' | 'youeye' | 'kept' | 'unknown';
/** Why a stopped copy is there: an app's update, an update of a YouEye part or of YouEye AI, or a removal that kept the data. */
export type KeptReason = 'app-update' | 'part-update' | 'ai-update' | 'removed-app';
export type ContainerTrouble =
  /** Stopped although its app is on (or a YouEye part that is stopped). */
  | { code: 'stopped'; since: string | null }
  /** It crashed again and again; YouEye waits longer between its starts. */
  | { code: 'keeps-stopping'; since: string }
  /** It runs, but doesn't answer. */
  | { code: 'not-answering'; since: string }
  /** The record names it, Incus has no such container. */
  | { code: 'missing'; since: null };
/** `yes`: Usage can restart it. `self`: YouEye does that itself. `off`: its app is turned off. */
export type RestartWay = 'yes' | 'self' | 'off' | 'not-running' | 'none';

export interface ContainerEntry {
  project: string;
  name: string;
  kind: ContainerKind;
  state: string;
  /** Running: since when. An app turned off: since when it is. Otherwise not known (null). */
  since: string | null;
  image: { name: string; version: string | null } | null;
  trouble: ContainerTrouble | null;
  restart: RestartWay;
  /** kind `app`, and a kept one whose app is known. */
  appId?: string;
  /** What it is within its app. */
  role?: 'main' | 'database' | 'cache' | 'other';
  /** Its short name within its app ("machine-learning"). */
  part?: string;
  /** kind `youeye`, and the kept old container of one. */
  youeye?: YouEyePart;
  kept?: KeptReason;
  /** An unknown container that System updates wait for. */
  holdsUpdates?: true;
}

export interface ContainerApp {
  id: string;
  name: string;
  icon: string | null;
  iconDark?: string;
  category?: string;
  /** false: turned off. */
  enabled: boolean;
  offSince: string | null;
  /** Its data is in the shared database. */
  database?: true;
  /** Its install record can't be read. */
  damaged?: true;
}

export interface ContainerInventory {
  schema: typeof CONTAINERS_SCHEMA;
  containers: ContainerEntry[];
  apps: ContainerApp[];
  /** Apps whose install record can't be read: their containers can't be told from unknown ones. */
  damaged: string[];
}

export interface IncusInstance {
  name: string;
  project?: string;
  status?: string;
  created_at?: string;
  last_used_at?: string;
  config?: Record<string, string>;
}

export interface InventoryInput {
  instances: IncusInstance[];
  apps: InstallMetadata[];
  damaged: string[];
  /** Removed apps whose data is kept. */
  retained: InstallMetadata[];
  issues: HealthIssue[];
  /** An operation (an update, a backup) holds the container: a stop is part of it. Asked only about a container in trouble. */
  held: (name: string) => boolean;
  names: Map<string, Pick<ContainerApp, 'name' | 'icon' | 'iconDark' | 'category'>>;
}

export const containerKey = (project: string, name: string) => `${project}/${name}`;

export function appEnabled(meta: Pick<InstallMetadata, 'enabled' | 'desiredState'>): boolean {
  return meta.enabled !== false && meta.desiredState !== 'stopped';
}

/** A time Incus wrote; it writes year 1 (or 1970) for "never". */
function realTime(value: string | undefined): string | null {
  const at = Date.parse(value ?? '');
  return Number.isFinite(at) && at > 86_400_000 ? new Date(at).toISOString() : null;
}

/** What it was made from, as a person would name it: never a whole config, only these labels. */
export function imageOf(config: Record<string, string> | undefined): ContainerEntry['image'] {
  const description = (config?.['image.description'] ?? '').trim();
  if (!description) return null;
  const version = config?.['user.youeye.market.version'] || config?.['image.oci.version'] || null;
  const oci = description.replace(/\s*\(OCI[^)]*\)$/, '');
  // YouEye's own images carry no registry name.
  if (/^OCI image$/.test(oci)) return { name: 'YouEye', version };
  return { name: oci, version };
}

export function mainContainer(meta: Pick<InstallMetadata, 'containers'>): ContainerMeta | undefined {
  return meta.containers.find((container) => container.primary) ?? meta.containers.find((container) => container.role === 'app')
    ?? meta.containers[0];
}

function roleOf(meta: InstallMetadata, container: ContainerMeta): NonNullable<ContainerEntry['role']> {
  if (mainContainer(meta)?.containerName === container.containerName) return 'main';
  return container.role === 'database' || container.role === 'cache' ? container.role : 'other';
}

/** The inventory from what was read: no I/O, so every case has a spec. */
export function buildInventory(input: InventoryInput): ContainerInventory {
  const issues = new Map(input.issues.filter((issue) => issue.state !== 'resolved').map((issue) => [issue.id, issue]));
  const owners = new Map<string, { meta: InstallMetadata; container: ContainerMeta }>();
  for (const meta of input.apps) for (const container of meta.containers) owners.set(container.containerName, { meta, container });
  const jobs = new Map(input.apps.flatMap((meta) => (meta.jobContainers ?? []).map((name): [string, InstallMetadata] => [name, meta])));
  const installed = new Map(input.apps.map((meta) => [meta.appId, meta]));
  const kept = new Map(input.retained.flatMap((meta) => (meta.retainedRoots?.roots ?? [])
    .map((root): [string, { meta: InstallMetadata; source: string }] => [root.retainedName, { meta, source: root.sourceName }])));

  const seen = new Set<string>();
  const containers = input.instances.map((instance): ContainerEntry => {
    const project = instance.project || DEFAULT_PROJECT;
    const config = instance.config ?? {};
    const state = (instance.status ?? 'unknown').toLowerCase();
    const running = state === 'running';
    const base = { project, name: instance.name, state, since: running ? realTime(instance.last_used_at) : null, image: imageOf(config) };
    // YouEye works in the default project only: what is anywhere else is somebody's own.
    if (project !== DEFAULT_PROJECT) return { ...base, kind: 'unknown', trouble: null, restart: 'none' };

    const owner = owners.get(instance.name);
    if (owner) {
      seen.add(instance.name);
      const on = appEnabled(owner.meta);
      const trouble = on && owner.meta.lifecycleState !== 'installing'
        ? troubleOf(instance.name, state, issues, roleOf(owner.meta, owner.container) === 'main' ? `app.${owner.meta.appId}.health` : undefined) : null;
      const role = roleOf(owner.meta, owner.container);
      return {
        ...base, kind: 'app', appId: owner.meta.appId, role, part: owner.container.name,
        since: !running && !on ? owner.meta.disabledAt ?? null : base.since,
        trouble: trouble && input.held(instance.name) ? null : trouble,
        restart: !on ? 'off' : running ? 'yes' : 'not-running',
      };
    }
    const job = jobs.get(instance.name);
    if (job && config['user.youeye.app_id'] === job.appId) {
      return { ...base, kind: 'app', appId: job.appId, role: 'other', part: instance.name.replace(`app-${job.appId}-`, ''), trouble: null, restart: 'none' };
    }
    const part = youeyePart(instance.name);
    if (part) {
      seen.add(instance.name);
      const trouble = troubleOf(instance.name, state, issues, part.slug && `service.${part.slug}.down`);
      return {
        ...base, kind: 'youeye', youeye: part.part, trouble: trouble && input.held(instance.name) ? null : trouble,
        restart: !part.restart ? 'self' : 'yes',
      };
    }
    const labelled = config['user.youeye.app_id'];
    const removed = kept.get(instance.name);
    if (removed) return { ...base, kind: 'kept', kept: 'removed-app', appId: removed.meta.appId, trouble: null, restart: 'none' };
    // The copy an app's update keeps until it is sure: it carries that update's labels, and no install record names it.
    if (config['user.youeye.update_operation'] && !running) {
      const source = config['user.youeye.update_source'];
      const of = labelled && installed.has(labelled) ? labelled : source ? owners.get(source)?.meta.appId : undefined;
      return { ...base, kind: 'kept', kept: 'app-update', ...(of ? { appId: of } : {}), trouble: null, restart: 'none' };
    }
    // YouEye labelled it for this app, but no readable record names it: the record is damaged, or an update is at work.
    if (labelled && (installed.has(labelled) || input.damaged.includes(labelled))) {
      return { ...base, kind: 'app', appId: labelled, role: 'other', part: instance.name, trouble: null, restart: 'none' };
    }
    const previous = !running ? previousPart(instance.name) : undefined;
    if (previous) {
      return { ...base, kind: 'kept', kept: previous.part === 'ai' ? 'ai-update' : 'part-update', youeye: previous.part, trouble: null, restart: 'none' };
    }
    return { ...base, kind: 'unknown', trouble: null, restart: 'none', holdsUpdates: true };
  });

  // A container the record names and Incus doesn't have: said, never left out.
  for (const [name, { meta, container }] of owners) {
    if (seen.has(name) || meta.lifecycleState === 'installing') continue;
    containers.push({
      project: DEFAULT_PROJECT, name, kind: 'app', appId: meta.appId, role: roleOf(meta, container), part: container.name,
      state: 'missing', since: null, image: null, trouble: input.held(name) ? null : { code: 'missing', since: null }, restart: 'none',
    });
  }

  const app = (meta: InstallMetadata): ContainerApp => ({
    id: meta.appId, name: meta.appId, icon: null, ...input.names.get(meta.appId),
    enabled: appEnabled(meta), offSince: appEnabled(meta) ? null : meta.disabledAt ?? null,
  });
  const removed = input.retained.filter((meta) => !installed.has(meta.appId));
  return {
    schema: CONTAINERS_SCHEMA,
    containers: containers.sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name)),
    apps: [
      ...input.apps.map((meta) => ({ ...app(meta), ...(meta.databaseMode === 'shared' || meta.databaseName ? { database: true as const } : {}) })),
      ...removed.map((meta) => ({ ...app(meta), enabled: false, offSince: null })),
      ...input.damaged.map((id): ContainerApp => ({ id, name: id, icon: null, ...input.names.get(id), enabled: true, offSince: null, damaged: true })),
    ],
    damaged: [...input.damaged].sort(),
  };
}

/** What is wrong with a container that should run, from its state and from what Health found. */
function troubleOf(name: string, state: string, issues: Map<string, HealthIssue>, answers: string | undefined): ContainerTrouble | null {
  const loop = issues.get(`container.${name}.crash-loop`);
  if (loop) return { code: 'keeps-stopping', since: loop.firstSeen };
  if (state === 'stopped' || state === 'error') return { code: 'stopped', since: null };
  const silent = answers ? issues.get(answers) : undefined;
  return silent && state === 'running' ? { code: 'not-answering', since: silent.firstSeen } : null;
}
