/**
 * Jobs (manifest `jobs:`): containers that run to completion after the sidecars are healthy and before main starts,
 * at install and at each update. Never containers of the app: a job's container `app-<id>-<job>` is made for one run
 * (the app's ownership tags plus `user.youeye.job`, no autostart, a NIC on the app's bridge behind the app's egress
 * ACL, main's data volumes the job names, its env), started on an idle init, given the job's command (default: the
 * image's entrypoint and command, as its own user and directory) by exec with the job's timeout, and deleted
 * whatever the outcome. The exit code decides; the last lines of output go to the event log.
 *
 * A container left by a Control Panel restart mid-run is a leftover: the market reconciler and the uninstaller delete
 * it by its tag (`deleteLeftoverJobs`), never start it.
 */

import type { OCIManifest } from '../infrastructure/types';
import type { InstanceOwner } from './instance-ownership';
import type { AppManifest, JobSpec, StorageVolumeMeta } from './types';
import { jobMessage } from './job-message';

/** The tag a job's container carries (its job name), beside the app's ownership tags. */
export const JOB_TAG = 'user.youeye.job';
/** Lines of a job's output kept for the event log. */
export const JOB_OUTPUT_LINES = 50;
/**
 * The idle init of the update's migration runner (update-provider.ts `IDLE_INIT`, kept there too so its test harnesses
 * need no module of jobs): it idles until a clean stop, which a bare `sleep` as PID 1 would ignore.
 */
export const IDLE_INIT = 'trap : 1 2 3 15 28 30 37; sleep 86400 & wait';
const IDLE_ENTRYPOINT = `/bin/sh -c '${IDLE_INIT}'`;

/** The Incus instance of a job: always `app-<id>-<job>`, whatever the app's container count. */
export function jobContainerName(appId: string, job: string): string {
  return `app-${appId}-${job}`;
}

/** The jobs that run at `phase` (`install` is not run when data came back: a restore, a keep-data reinstall). */
export function jobsFor(manifest: Pick<AppManifest, 'jobs'>, phase: 'install' | 'update'): JobSpec[] {
  return (manifest.jobs ?? []).filter((job) => job.when.includes(phase));
}

/**
 * An update's start with its jobs: every container but main in start order, each of them healthy, then the jobs in
 * order, then main. Without jobs, the start order as it is. A job that throws stops it there (main is not started):
 * the update rolls back.
 */
export async function startAroundJobs<J>(input: {
  order: readonly string[];
  main: string;
  jobs: readonly J[];
  start: (name: string) => Promise<void>;
  waitHealthy: (name: string) => Promise<void>;
  runJob: (job: J) => Promise<void>;
}): Promise<void> {
  if (!input.jobs.length) {
    for (const name of input.order) await input.start(name);
    return;
  }
  const others = input.order.filter((name) => name !== input.main);
  for (const name of others) await input.start(name);
  for (const name of others) await input.waitHealthy(name);
  for (const job of input.jobs) await input.runJob(job);
  if (input.order.includes(input.main)) await input.start(input.main);
}

/** The jobs an install runs: `install` ones, or `update` ones when the app's data came back (a restore, a keep-data
 * reinstall), whose data is already past what an install job sets up. */
export function installJobs(manifest: Pick<AppManifest, 'jobs'>, dataCameBack: boolean): JobSpec[] {
  return jobsFor(manifest, dataCameBack ? 'update' : 'install');
}

/** A job's mounts: main's data volumes (its record) at the paths the job names. */
export function jobVolumes(job: JobSpec, mainVolumes: readonly StorageVolumeMeta[]): OCIManifest['volumes'] {
  return job.data.map((item) => {
    const volume = mainVolumes.find((candidate) => candidate.containerPath === item.mainPath);
    if (!volume) throw new Error(`The job ${job.name} mounts ${item.mainPath}, which main has no volume at`);
    return {
      kind: 'custom' as const,
      pool: volume.pool,
      source: volume.sourcePath ? `${volume.name}/${volume.sourcePath}` : volume.name,
      container: item.path,
      readOnly: false,
    };
  });
}

/** A job that did not succeed: its exit status (or why it did not run) and the last lines of its output. */
export class AppJobError extends Error {
  readonly code = 'app-job-failed';
  constructor(message: string, readonly output: string, readonly job: string,
    /** What the job's own `youeye-message:` line says to a person (job-message.ts). */
    readonly personMessage?: string) {
    super(message);
    this.name = 'AppJobError';
  }
}

export interface AppJobRun {
  owner: InstanceOwner;
  job: JobSpec;
  /** The image as a registry reference (install), or a frozen local image (update). */
  image: string;
  imageFingerprint?: string;
  /** The job's command with its variables resolved; absent: the image's own entrypoint and command. */
  command?: string[];
  /** Resolved env (platform variables included). */
  environment: Record<string, string>;
  /** The secrets among its environment and command (`jobSecrets`): its line for people never shows one. */
  secrets: readonly string[];
  volumes: OCIManifest['volumes'];
  /** The app network NIC (`buildAppNIC`). */
  nic: Record<string, Record<string, string>>;
  signal?: AbortSignal;
}

export interface AppJobResult {
  exitCode: 0;
  /** The last JOB_OUTPUT_LINES lines of stdout and stderr. */
  output: string;
  seconds: number;
}

type IncusAnswer<T> = { type?: string; error?: string; operation?: string; metadata?: T };
export interface AppJobDeps {
  deploy: (manifest: OCIManifest, hostIP: string, nic: Record<string, Record<string, string>>,
    options: { start: false; owner: InstanceOwner; signal?: AbortSignal; config: Record<string, string> }) => Promise<void>;
  request: <T>(method: string, path: string, body?: unknown) => Promise<IncusAnswer<T>>;
  /** Waits for a change `request` started (lib/incus/operations waitForIncusOperation); throws when it failed. */
  wait: (answer: IncusAnswer<unknown>, seconds: number, label: string) => Promise<unknown>;
  start: (name: string) => Promise<void>;
  waitExec: (name: string) => Promise<{ shell: boolean }>;
  exec: (name: string, command: string[], options: { timeout: number; user?: number; group?: number; workingDir?: string })
    => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  readConfig: (name: string) => Promise<Record<string, string> | null>;
  remove: (name: string, owner: InstanceOwner) => Promise<unknown>;
  now: () => number;
}

async function defaultDeps(): Promise<AppJobDeps> {
  const [{ deployOCIContainer, startOCIContainer }, server, { waitForContainerExec }, ownership, operations] = await Promise.all([
    import('../infrastructure/oci-deployer'), import('../incus/server'), import('../incus/snapshot'), import('./instance-ownership'),
    import('../incus/operations'),
  ]);
  return {
    deploy: deployOCIContainer,
    request: (method, path, body) => server.incusRequest(method, path, body),
    wait: (answer, seconds, label) => operations.waitForIncusOperation(answer, seconds, label),
    start: (name) => startOCIContainer(name),
    waitExec: (name) => waitForContainerExec(name),
    exec: (name, command, options) => server.execInImagePath(name, command, options),
    readConfig: ownership.readInstanceConfig,
    remove: ownership.deleteOwnedInstance,
    now: Date.now,
  };
}

/** Job containers this process is running now: never leftovers. On `globalThis` (Next.js may load this twice). */
const RUNNING_KEY = Symbol.for('youeye.app-jobs-running');
function running(): Set<string> {
  const holder = globalThis as unknown as Record<symbol, Set<string> | undefined>;
  return holder[RUNNING_KEY] ??= new Set();
}
export function isAppJobRunning(name: string): boolean {
  return running().has(name);
}

/** The last `lines` lines of a text. */
export function lastLines(text: string, lines = JOB_OUTPUT_LINES): string {
  return text.replace(/\s+$/, '').split('\n').slice(-lines).join('\n');
}

/** A numeric uid or gid of the instance's `oci.uid`/`oci.gid`; undefined when absent. */
function numeric(value: string | undefined): number | undefined {
  return value !== undefined && /^\d{1,10}$/.test(value) ? Number(value) : undefined;
}

/**
 * Run one job to completion. Throws AppJobError when it exits non-zero, runs past its timeout or cannot start; the
 * container is deleted in every case (a delete that fails is logged: the reconciler deletes the leftover).
 */
export async function runAppJob(run: AppJobRun, deps?: AppJobDeps): Promise<AppJobResult> {
  const use = deps ?? await defaultDeps();
  const { owner, job } = run;
  const name = jobContainerName(owner.appId, job.name);
  if (isAppJobRunning(name)) throw new AppJobError(`The job ${job.name} is already running`, '', job.name);
  running().add(name);
  const started = use.now();
  let created = false;
  try {
    // A leftover of this installation's own (a run cut by a restart) goes first; anything else of that name is
    // refused and left untouched.
    const existing = await use.readConfig(name);
    if (existing) {
      if (existing[JOB_TAG] !== job.name || existing['user.youeye.app_id'] !== owner.appId
        || existing['user.youeye.installation_id'] !== owner.installationId) {
        throw new AppJobError(`An Incus instance named ${name} already exists and is not this app's job; it is left untouched`, '', job.name);
      }
      await use.remove(name, owner);
    }
    created = true;
    await use.deploy({
      name: owner.appId, displayName: name, image: run.image, imageFingerprint: run.imageFingerprint, containerName: name,
      ports: [], environment: run.environment, volumes: run.volumes, autostart: false,
    }, '', run.nic, { start: false, owner, signal: run.signal, config: { [JOB_TAG]: job.name } });
    // What the image runs (Incus took it from the image's configuration), then the idle init in its place.
    const instance = await use.request<{ config?: Record<string, string> }>('GET', `/1.0/instances/${encodeURIComponent(name)}`);
    const config = instance.metadata?.config;
    if (instance.type === 'error' || !config) throw new AppJobError(`The job container ${name} could not be read`, '', job.name);
    let argv = run.command;
    if (!argv) {
      const { commandArgv } = await import('./app-format/command');
      argv = config['oci.entrypoint'] ? commandArgv(config['oci.entrypoint']) : [];
      if (argv.length === 0) throw new AppJobError(`The image of the job ${job.name} names no command: give the job a command`, '', job.name);
    }
    const patched = await use.request('PATCH', `/1.0/instances/${encodeURIComponent(name)}`, { config: { 'oci.entrypoint': IDLE_ENTRYPOINT } });
    try {
      await use.wait(patched, 60, `Preparing the job container ${name}`);
    } catch (error) {
      throw new AppJobError(`The job container ${name} could not be prepared: ${(error as { reason?: string }).reason
        ?? (error instanceof Error ? error.message : 'Incus refused')}`, '', job.name);
    }
    try {
      await use.start(name);
      const ready = await use.waitExec(name);
      if (!ready.shell) throw new Error('no shell');
    } catch (error) {
      throw new AppJobError(`The job ${job.name} could not start: its image needs /bin/sh to run as a job `
        + `(${error instanceof Error ? error.message : String(error)})`, '', job.name);
    }
    let result: { exitCode: number; stdout: string; stderr: string };
    try {
      result = await use.exec(name, argv, {
        timeout: job.timeout,
        user: numeric(config['oci.uid']),
        group: numeric(config['oci.gid']),
        ...(config['oci.cwd'] ? { workingDir: config['oci.cwd'] } : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AppJobError(/timed out/i.test(reason)
        ? `The job ${job.name} did not finish within ${Math.round(job.timeout / 1000)} s`
        : `The job ${job.name} could not run: ${reason}`, '', job.name);
    }
    const output = lastLines([result.stdout, result.stderr].filter(Boolean).join('\n'));
    if (result.exitCode !== 0) {
      throw new AppJobError(`The job ${job.name} exited with status ${result.exitCode}`, output, job.name, jobMessage(result, run.secrets));
    }
    return { exitCode: 0, output, seconds: Math.round((use.now() - started) / 1000) };
  } finally {
    if (created) {
      await Promise.resolve(use.remove(name, owner)).catch((error) => {
        console.warn(`[market] The job container ${name} was not deleted (the reconciler deletes it): ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    running().delete(name);
  }
}

/**
 * Delete the job containers of `owner` left by a run that did not finish (a Control Panel restart): those carrying
 * its ownership tags and JOB_TAG that no run of this process holds. Returns the names deleted.
 */
export async function deleteLeftoverJobs(owner: InstanceOwner, deps?: Pick<AppJobDeps, 'request' | 'remove'>): Promise<string[]> {
  const use = deps ?? await defaultDeps();
  const listed = await use.request<Array<{ name?: string; config?: Record<string, string> }>>('GET', '/1.0/instances?recursion=1');
  if (listed.type === 'error' || !Array.isArray(listed.metadata)) throw new Error('The containers cannot be listed');
  const deleted: string[] = [];
  for (const instance of listed.metadata) {
    const config = instance.config ?? {};
    if (!instance.name || !config[JOB_TAG] || config['user.youeye.app_id'] !== owner.appId
      || config['user.youeye.installation_id'] !== owner.installationId || isAppJobRunning(instance.name)) continue;
    await use.remove(instance.name, owner);
    deleted.push(instance.name);
  }
  return deleted;
}
