/**
 * Which part of a container's deployment failed, and why, from two fixed lists. The deployers mark the error they
 * throw with its part (`inDeployPhase`) and leave its text as it is; the app engine turns it into a `DeployError`,
 * whose sentence holds nothing but the container's name and words from here. Incus's own text stays in the cause,
 * which only the Control Panel's log shows.
 */
import { errorChainText, isTransientImageFetchError, isUnavailableImageError } from './image-fetch-retry';
import { transientDownloadError } from '../releases/transient-error';

/**
 * image: find, download, unpack or load it. create: the container with its devices and volumes. configure: its
 * environment, platform values and files. start: until it runs. read-back: asking the box what it did.
 */
export const DEPLOY_PHASES = ['image', 'create', 'configure', 'start', 'read-back'] as const;
export type DeployPhase = (typeof DEPLOY_PHASES)[number];
/** busy: an earlier Incus operation on it still runs. refused: the box or the registry said no. */
export const DEPLOY_REASONS = ['timeout', 'no-space', 'not-found', 'busy', 'refused', 'unknown'] as const;
export type DeployReason = (typeof DEPLOY_REASONS)[number];

export const isDeployPhase = (value: unknown): value is DeployPhase => DEPLOY_PHASES.includes(value as DeployPhase);
export const isDeployReason = (value: unknown): value is DeployReason => DEPLOY_REASONS.includes(value as DeployReason);

const PHASE_WORDS: Record<DeployPhase, string> = {
  image: 'its image could not be downloaded or unpacked',
  create: 'the container could not be created',
  configure: 'the container could not be set up',
  start: 'the container did not start',
  'read-back': 'the box did not confirm the container',
};
const REASON_WORDS: Record<DeployReason, string> = {
  timeout: 'it took too long',
  'no-space': 'the box has no free space left',
  'not-found': 'something it needs was not found',
  busy: 'an earlier operation on it is still running; try again once it ended',
  refused: 'the box refused it',
  unknown: '',
};
const IMAGE_REASON_WORDS: Partial<Record<DeployReason, string>> = {
  timeout: 'network/DNS timeout; try again',
  'not-found': 'its registry does not have it',
  refused: 'its registry does not have it or refuses it',
};

/** The one sentence a person reads: "Failed to deploy app-x: the container did not start (it took too long)". */
export function deployFailureMessage(container: string, phase: DeployPhase, reason: DeployReason): string {
  const why = (phase === 'image' && IMAGE_REASON_WORDS[reason]) || REASON_WORDS[reason];
  return `Failed to deploy ${container}: ${PHASE_WORDS[phase]}${why ? ` (${why})` : ''}`;
}

export class DeployError extends Error {
  constructor(readonly container: string, readonly phase: DeployPhase, readonly reason: DeployReason, cause?: unknown) {
    super(deployFailureMessage(container, phase, reason), { cause });
    this.name = 'DeployError';
  }
}

/** An earlier Incus operation on the instance outlasted the wait for it. */
export class EarlierOperationError extends Error {
  constructor(instance: string) {
    super(`An earlier Incus operation on ${instance} is still running; try the install again once it ended`);
    this.name = 'EarlierOperationError';
  }
}

// On the error itself: the bundler may load this file twice, so no map of this module.
const PHASE = Symbol.for('youeye.deploy-phase');

function chainOf(error: unknown): Error[] {
  const chain: Error[] = [];
  for (let current = error; current instanceof Error && !chain.includes(current);
    current = (current as Error & { cause?: unknown }).cause) chain.push(current);
  return chain;
}

function markedPhase(error: unknown): DeployPhase | undefined {
  for (const current of chainOf(error)) {
    const phase = (current as unknown as Record<symbol, unknown>)[PHASE];
    if (isDeployPhase(phase)) return phase;
  }
  return undefined;
}

/** `error` itself, marked with the part it failed in unless an inner part did that already. */
export function markDeployPhase<E>(phase: DeployPhase, error: E): E {
  if (error instanceof Error && Object.isExtensible(error) && !markedPhase(error)) {
    Object.defineProperty(error, PHASE, { value: phase });
  }
  return error;
}

/** Run one part of a deployment. What it throws goes on unchanged, marked with the part. */
export async function inDeployPhase<T>(phase: DeployPhase | ((error: unknown) => DeployPhase), run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw markDeployPhase(typeof phase === 'function' ? phase(error) : phase, error);
  }
}

/**
 * Incus downloads the image and creates the container in one operation. It is the image's failure when the registry
 * or the way to it says so, or when it could not be unpacked; else the create's.
 */
export function imageOrCreate(fromRegistry: boolean): (error: unknown) => DeployPhase {
  return (error) => {
    const text = errorChainText(error);
    if (/unpack/i.test(text)) return 'image';
    if (!fromRegistry) return 'create';
    if (/getting remote image|skopeo|docker:\/\//i.test(text)) return 'image';
    // The box's own parts can be "not found" too.
    if (/storage (?:pool|volume)|\bprofile\b|\bdevice\b|network "/i.test(text)) return 'create';
    return isUnavailableImageError(error) || isTransientImageFetchError(error) ? 'image' : 'create';
  };
}

function reasonOf(error: unknown, phase: DeployPhase): DeployReason {
  const chain = chainOf(error);
  const text = errorChainText(error).replace(/[0-9a-f]{32,}/gi, '');
  if (/no space left|\bENOSPC\b|quota exceeded|not enough (?:free )?space/i.test(text)) return 'no-space';
  if (chain.some((item) => item.name === 'EarlierOperationError') || /\bis busy running\b/i.test(text)) return 'busy';
  if (phase === 'image') {
    if (/\b(?:unauthorized|denied|forbidden|401|403)\b/i.test(text)) return 'refused';
    if (isUnavailableImageError(error)) return 'not-found';
    if (isTransientImageFetchError(error) || transientDownloadError(error)) return 'timeout';
  }
  const outcomes = chain.map((item) => (item as { outcome?: unknown }).outcome);
  if (outcomes.includes('timeout') || /timed out|\btimeout\b|deadline exceeded|did not reach Running|did not become ready/i.test(text)) return 'timeout';
  if (/not found|no such file/i.test(text)) return 'not-found';
  if (outcomes.includes('request') || /already exists|\brefus|\bdenied\b|forbidden|not permitted|not allowed|could not start: /i.test(text)) return 'refused';
  return 'unknown';
}

/** The failure of one container's deployment; a part nobody marked is its set-up, the steps between the others. */
export function deployError(container: string, error: unknown): DeployError {
  const existing = chainOf(error).find((item): item is DeployError => item.name === 'DeployError');
  if (existing) return existing;
  const phase = markedPhase(error) ?? 'configure';
  return new DeployError(container, phase, reasonOf(error, phase), error);
}
