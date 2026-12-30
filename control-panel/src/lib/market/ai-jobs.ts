/**
 * Which YouEye AI jobs an app can use, which it was given, and the values its settings get for them.
 *
 * An app can use a job when its manifest names the job's variable (docs/app-environment.md); chat always counts. What
 * it was given is `aiModels` in its install record, written by a person's choice only: an install, turning AI on, or
 * the app's AI settings. Every other render (an update, a new address, a restore) takes the values from the record,
 * never from the model group as it is now.
 */
import { AI_JOB_KINDS, aiModelName, firstAIJobModel, readAIJobs, type AIJob, type AIJobKind, type AIJobModel } from '../pointer/model-jobs';
import type { AppManifest, InstallMetadata, VariableContext } from './types';

/** The jobs an install record names: every one but chat, which an app with AI on always has. */
export type AIModelKind = Exclude<AIJobKind, 'chat'>;
/** `default` (the group's first model of the job, whatever it is then), or for `embedding` the model's own name. */
export type AIModels = Partial<Record<AIModelKind, string>>;

const JOB_VARIABLES = {
  image: ['image_model'],
  video: ['video_model'],
  speech: ['stt_model'],
  tts: ['tts_model', 'tts_voice'],
  embedding: ['embedding_model'],
  rerank: ['rerank_model'],
  decision: ['decision_model'],
} as const satisfies Record<AIModelKind, readonly string[]>;

export type AIModelVariable = (typeof JOB_VARIABLES)[AIModelKind][number];

const MODEL_KINDS = AI_JOB_KINDS.filter((kind): kind is AIModelKind => kind !== 'chat');

/** `ai.*` paths that may be empty while an app's AI is on: a job it was not given. */
export function isAIJobVariable(path: string): boolean {
  return path.startsWith('ai.') && MODEL_KINDS.some((kind) => (JOB_VARIABLES[kind] as readonly string[]).includes(path.slice(3)));
}

/** The jobs an app can use, in the screens' order; none for an app without `ai:`. */
export function appAIJobs(
  manifest: Pick<AppManifest, 'env_mapping' | 'containers' | 'configFiles' | 'jobs' | 'capabilities'>,
): AIJobKind[] {
  if (manifest.capabilities?.ai_api !== true) return [];
  const text = JSON.stringify([manifest.env_mapping, manifest.containers, manifest.configFiles, manifest.jobs]);
  const named = new Set([...text.matchAll(/\$\{\s*ai\.([a-z_]+)\s*\}/g)].map((match) => match[1]));
  return AI_JOB_KINDS.filter((kind) => kind === 'chat' || JOB_VARIABLES[kind].some((name) => named.has(name)));
}

/** A record's `aiModels`, read safely (it can come from a backup). */
export function readAIModels(value: unknown): AIModels {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const models: AIModels = {};
  for (const kind of MODEL_KINDS) {
    const model = Object.hasOwn(value, kind) ? aiModelName((value as Record<string, unknown>)[kind]) : null;
    if (model) models[kind] = model;
  }
  return models;
}

/**
 * What an app gets from a model group: each job it can use that the group has a model for. An embedding model it has
 * already stays, whatever the group holds: a search index can't be read with another one. An older YouEye AI, which
 * says nothing about jobs, gives chat only.
 */
export function aiModelsFromGroup(
  manifest: Parameters<typeof appAIJobs>[0], group: { jobs?: unknown } | null | undefined, had?: unknown,
): AIModels {
  const jobs = readAIJobs(group?.jobs);
  const kept = readAIModels(had).embedding;
  const models: AIModels = {};
  for (const kind of appAIJobs(manifest)) {
    if (kind === 'chat') continue;
    const first = firstAIJobModel(jobs, kind);
    if (kind === 'embedding') {
      if (kept || first) models.embedding = kept ?? first!.model;
    } else if (first) models[kind] = 'default';
  }
  // Also while the app's release does not ask for it: a later one can again, with the same index.
  if (kept) models.embedding = kept;
  return models;
}

/** The record's field for `models`: left out when there is nothing to say. */
export function aiModelsField(models: AIModels | undefined): { aiModels?: AIModels } {
  return models && Object.keys(models).length ? { aiModels: models } : {};
}

/** The values of the jobs' variables; every one is empty for a job the app was not given. */
export function aiModelValues(models: unknown): Record<AIModelVariable, string> {
  const given = readAIModels(models);
  return Object.fromEntries(MODEL_KINDS.flatMap((kind) =>
    JOB_VARIABLES[kind].map((name) => [name, given[kind] ?? '']))) as Record<AIModelVariable, string>;
}

/**
 * An update's or a saved setting's context with the jobs' values from the install record. An app that is not connected
 * to YouEye AI keeps every one empty.
 */
export function withAIModels(
  ctx: Partial<VariableContext>, record: Pick<InstallMetadata, 'aiConnection' | 'aiModels'>,
): Partial<VariableContext> {
  return record.aiConnection ? { ...ctx, ai: { ...ctx.ai!, ...aiModelValues(record.aiModels) } } : ctx;
}

/** Whether a template, or a map of them, names an AI value. */
export function namesAI(value: unknown): boolean {
  return /\$\{\s*ai\./.test(typeof value === 'string' ? value : JSON.stringify(value) ?? '');
}

/**
 * The lines of a container's own environment that hold an AI value: main's from the app's environment, a sidecar's
 * from its `env:` only. A container that names none gets none, so it never holds the app's key.
 */
export function containerAITemplates(
  manifest: Pick<AppManifest, 'env_mapping' | 'containers'>, containerName: string,
): Record<string, string> {
  const spec = manifest.containers.find((container) => container.name === containerName);
  const main = spec ? spec.primary : containerName === 'main';
  return Object.fromEntries(Object.entries({ ...(main ? manifest.env_mapping : {}), ...spec?.environment })
    .filter(([, template]) => namesAI(template)));
}

/**
 * Names an earlier YouEye wrote into a sidecar when AI was turned on after the install: main's AI lines went into
 * every container. Those the sidecar does not declare itself are taken out again.
 */
export function leftoverAINames(manifest: Pick<AppManifest, 'env_mapping' | 'containers'>, containerName: string): string[] {
  const spec = manifest.containers.find((container) => container.name === containerName);
  if (!spec || spec.primary) return [];
  const main = manifest.containers.find((container) => container.primary);
  return main ? Object.keys(containerAITemplates(manifest, main.name)).filter((name) => !Object.hasOwn(spec.environment, name)) : [];
}

/** How one job of a connected app stands, for its AI settings. */
export interface AppAIJob {
  kind: AIJobKind;
  /**
   * `on`: it works. `off`: the app was not given it, and the group has no model for it. `new`: not given, but the
   * group has a model now. `lost`: given, and the group has no model for it any more. `replaced`: the embedding model
   * the app's search index was built with is not in the group. `unknown`: YouEye AI does not say (an older one).
   */
  state: 'on' | 'off' | 'new' | 'lost' | 'replaced' | 'unknown';
  /** The model it uses, or for `new` would use; for `replaced` only its name is known. */
  model?: AIJobModel;
  /** For `replaced`: the group's own embedding model, when it has one. */
  other?: AIJobModel;
}

export function appAIJobStatus(kinds: readonly AIJobKind[], given: unknown, jobs: readonly AIJob[] | null): AppAIJob[] {
  const models = readAIModels(given);
  return kinds.map((kind): AppAIJob => {
    const first = firstAIJobModel(jobs, kind) ?? undefined;
    const has = kind === 'chat' ? 'default' : models[kind];
    if (jobs === null) return kind === 'embedding' && has
      ? { kind, state: 'on', model: { model: has, name: has, provider: '' } } : { kind, state: kind === 'chat' ? 'on' : 'unknown' };
    if (!has) return first ? { kind, state: 'new', model: first } : { kind, state: 'off' };
    if (kind !== 'embedding') return first ? { kind, state: 'on', model: first } : { kind, state: 'lost' };
    const own = jobs.find((job) => job.kind === kind)?.models.find((model) => model.model === has);
    return own ? { kind, state: 'on', model: own }
      : { kind, state: 'replaced', model: { model: has, name: has, provider: '' }, ...(first ? { other: first } : {}) };
  });
}
