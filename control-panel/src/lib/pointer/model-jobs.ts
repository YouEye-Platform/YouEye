/**
 * What a YouEye AI model group can do, by job, as YouEye AI tells the Control Panel: `jobs` on each group and on the
 * group an app's connection uses, and the kinds it serves at all in its capabilities. Pure: the screens use it too.
 *
 * YouEye AI is released on its own, so an older one says nothing about jobs: its groups are for chat, and whether one
 * has a chat model is what its count of models says, as before.
 */

/** The jobs an app can use, in the order the screens list them. The words are the ones YouEye AI stores. */
export const AI_JOB_KINDS = ['chat', 'image', 'video', 'speech', 'tts', 'embedding', 'rerank', 'decision'] as const;
export type AIJobKind = (typeof AI_JOB_KINDS)[number];

export interface AIJobModel {
  /** The exact name a request sends. */
  model: string;
  /** The name for the screen. */
  name: string;
  provider: string;
}

/**
 * A group's models for one job, in its order: the first is the one used. Only models that can answer now: one whose
 * provider is stopped is missing here, and counts in the group's `unavailableRouteCount`.
 */
export interface AIJob {
  kind: AIJobKind;
  models: AIJobModel[];
}

export function isAIJobKind(value: unknown): value is AIJobKind {
  return typeof value === 'string' && (AI_JOB_KINDS as readonly string[]).includes(value);
}

/** A model's name as a request sends it: one line of printable text, since it goes into an app's settings. */
export function aiModelName(value: unknown): string | null {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 300
    && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
}

/**
 * A group's jobs as YouEye AI sent them, in the screens' order; null when it says nothing about jobs (an older one).
 * A kind this Control Panel does not know, and an entry without a usable name, are left out.
 */
export function readAIJobs(value: unknown): AIJob[] | null {
  if (!Array.isArray(value)) return null;
  const models = new Map<AIJobKind, AIJobModel[]>();
  for (const entry of value as Array<{ kind?: unknown; models?: unknown } | null>) {
    if (!isAIJobKind(entry?.kind) || !Array.isArray(entry.models)) continue;
    const list = models.get(entry.kind) ?? [];
    for (const item of entry.models as Array<{ model?: unknown; name?: unknown; provider?: unknown } | null>) {
      const model = aiModelName(item?.model);
      if (!model) continue;
      list.push({ model, name: typeof item?.name === 'string' && item.name ? item.name : model,
        provider: typeof item?.provider === 'string' ? item.provider : '' });
    }
    models.set(entry.kind, list);
  }
  return AI_JOB_KINDS.flatMap((kind) => models.get(kind)?.length ? [{ kind, models: models.get(kind)! }] : []);
}

/** The model a group uses for a job; null when it has none. */
export function firstAIJobModel(jobs: readonly AIJob[] | null, kind: AIJobKind): AIJobModel | null {
  return jobs?.find((job) => job.kind === kind)?.models[0] ?? null;
}

/** The kinds YouEye AI serves, from its capabilities; null when it does not say (an older one: chat only). */
export function readAIModelKinds(capabilities: unknown): AIJobKind[] | null {
  const kinds = (capabilities as { protocols?: { modelKinds?: unknown } } | null)?.protocols?.modelKinds;
  return Array.isArray(kinds) ? AI_JOB_KINDS.filter((kind) => kinds.includes(kind)) : null;
}

/**
 * Whether a group has a chat model, which every app that uses YouEye AI needs: by its jobs, or for an older YouEye AI
 * by its count of models. A group with models that can't answer now is not refused: one of them may be for chat.
 */
export function groupHasChatModel(
  group: { status?: string; enabledModelCount: number; unavailableRouteCount?: number; jobs?: unknown } | null | undefined,
): boolean {
  if (!group || group.status === 'empty' || group.enabledModelCount <= 0) return false;
  const jobs = readAIJobs(group.jobs);
  return jobs === null || firstAIJobModel(jobs, 'chat') !== null || (group.unavailableRouteCount ?? 0) > 0;
}

/** What an app gets from a group for one job, before it is connected. */
export interface AIJobPreview {
  kind: AIJobKind;
  /**
   * `gets`: this model. `chat`: a chat model, which one an older YouEye AI does not say. `kept`: the embedding model
   * the app's data was made with, which this group does not have. `none`: the group has no model for it. `older`: this
   * YouEye AI does not serve it yet.
   */
  state: 'gets' | 'chat' | 'kept' | 'none' | 'older';
  model?: AIJobModel;
}

/**
 * What an app that uses `kinds` gets from a group. `served`: the kinds YouEye AI serves (null: an older one, chat
 * only). `embedding`: the model the app's kept data was made with; it stays, whatever the group has.
 */
export function aiJobsPreview(
  kinds: readonly AIJobKind[], group: { jobs?: readonly AIJob[] | null } | undefined, served: readonly AIJobKind[] | null | undefined,
  embedding?: string,
): AIJobPreview[] {
  const jobs = group?.jobs ?? null;
  return kinds.map((kind): AIJobPreview => {
    if (kind === 'embedding' && embedding) {
      const own = jobs?.find((job) => job.kind === kind)?.models.find((model) => model.model === embedding);
      return own ? { kind, state: 'gets', model: own } : { kind, state: 'kept', model: { model: embedding, name: embedding, provider: '' } };
    }
    if (jobs === null) return { kind, state: kind === 'chat' ? 'chat' : 'older' };
    const model = firstAIJobModel(jobs, kind);
    if (model) return { kind, state: 'gets', model };
    return { kind, state: kind === 'chat' || !served || served.includes(kind) ? 'none' : 'older' };
  });
}
