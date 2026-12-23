/**
 * The fixed list of what an admin's AI agent may do to the box through the agent door (door.ts; the tools are
 * youeye-api's, api/internal/admintools). Each action runs as the admin would in Settings (agent-session.ts), through
 * the same code and its own checks; most call the very route Settings calls. What it answers is picked field by
 * field: no secrets, no credentials, no addresses of the box's containers.
 *
 * Removing an app, updating YouEye, and an install or update the Market would ask the person about (not from a
 * market, or with setup files) are not run here: they make a request that waits for the person's tap on the box
 * (requests.ts, request-runner.ts); the agent never answers the Market's questions itself. Restoring a backup and removing a person are not offered at all.
 */
import { NextRequest } from 'next/server';
import type { AgentCaller } from '@/lib/identity/agents';
import { agentAdminSession, type AgentAdmin } from '@/lib/auth/agent-session';
import type { BoxManageTool } from './box-manage-tools';
import {
  AgentRequestRefusal, agentRequestView, agentRequestWhat, createAgentRequest, getAgentRequest, noteAgentRequestNotices,
  type AgentRequest, type AgentRequestCaution,
} from './requests';
import type { AppManifest, InstallMetadata } from '@/lib/market/types';

export interface AgentActionContext {
  caller: AgentCaller;
  admin: AgentAdmin;
}

/** What youeye-api's activity line says of the call: the app and what was done. */
export interface AgentActionActivity { app?: string; action?: string; detail?: string }

export type AgentActionAnswer =
  | { result: unknown; activity?: AgentActionActivity }
  | { waiting: ReturnType<typeof agentRequestView>; message: string; result?: unknown; activity?: AgentActionActivity };

/** A refusal the agent may show: its HTTP status, a code and one line. */
export class AgentActionRefusal extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'AgentActionRefusal';
  }
}

type Args = Record<string, unknown>;
type Action = (args: Args, context: AgentActionContext) => Promise<AgentActionAnswer>;

const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function appArg(args: Args, name = 'app'): string {
  const value = args[name];
  if (typeof value !== 'string' || !APP_ID.test(value)) throw new AgentActionRefusal(400, 'invalid_app', `${name} must be an app id`);
  return value;
}

function boolArg(args: Args, name: string): boolean {
  const value = args[name];
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') throw new AgentActionRefusal(400, 'invalid_argument', `${name} must be true or false`);
  return value;
}

function stringArg(args: Args, name: string, max: number): string | undefined {
  const value = args[name];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max) throw new AgentActionRefusal(400, 'invalid_argument', `${name} must be text of at most ${max} characters`);
  return value;
}

/** The answer of a route Settings calls, called here with the acting admin's session. */
async function callRoute(
  handler: (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>,
  method: string, path: string, body?: unknown, params: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = new NextRequest(new URL(path, 'http://youeye-control.internal'), {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }),
  });
  const response = await handler(request, { params: Promise.resolve(params) });
  const text = await response.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { error: text.slice(0, 300) }; }
  return { status: response.status, body: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {} };
}

/** A route's refusal as the agent's: its status, code and message. */
function routeRefusal(answer: { status: number; body: Record<string, unknown> }, fallback: string): AgentActionRefusal {
  const code = typeof answer.body.code === 'string' ? answer.body.code : 'refused';
  const message = typeof answer.body.error === 'string' ? answer.body.error
    : Array.isArray(answer.body.errors) && typeof answer.body.errors[0] === 'string' ? answer.body.errors[0] : fallback;
  return new AgentActionRefusal(answer.status >= 400 ? answer.status : 409, code, message.slice(0, 500));
}

async function appName(appId: string): Promise<string> {
  try {
    const { readInstalledAppManifest } = await import('@/lib/market/frozen-manifest');
    return (await readInstalledAppManifest(appId)).metadata.name || appId;
  } catch {
    return appId;
  }
}

function jobView(job: import('@/lib/market/app-queue').AppJobView) {
  return {
    job: job.id,
    kind: job.kind,
    app: job.appId,
    name: job.name,
    state: job.state,
    queued_at: job.queuedAt,
    ...(job.startedAt ? { started_at: job.startedAt } : {}),
    ...(job.endedAt ? { ended_at: job.endedAt } : {}),
    ...(job.position ? { position: job.position } : {}),
    ...(job.blockedBy ? { blocked_by: job.blockedBy } : {}),
    ...(job.progress ? { progress: job.progress } : {}),
    ...(job.reason ? { reason: job.reason } : {}),
  };
}

// ─── The catalog and the box's apps ─────────────────────────────────────────

const MARKET_RESULTS = 50;

const listMarketApps: Action = async (args) => {
  const query = stringArg(args, 'query', 100)?.toLowerCase();
  const [{ fetchAvailableApps }, { listDirectMarketAppViews }, { listFileMarketAppViews }, { getAllInstalledApps }] = await Promise.all([
    import('@/lib/market/catalog'), import('@/lib/market/direct-apps'), import('@/lib/market/file-apps'), import('@/lib/market/installed-apps'),
  ]);
  const [catalog, direct, files, installed] = await Promise.all([
    fetchAvailableApps(), listDirectMarketAppViews(), listFileMarketAppViews(), getAllInstalledApps(),
  ]);
  const installedIds = new Set(installed.map((app) => app.appId));
  const matches = [...files, ...direct, ...catalog].filter((app) => !query
    || [app.id, app.name, app.tagline, app.description, app.category, ...(app.tags ?? [])]
      .some((text) => typeof text === 'string' && text.toLowerCase().includes(query)));
  return {
    result: {
      count: matches.length,
      apps: matches.slice(0, MARKET_RESULTS).map((app) => ({
        id: app.id,
        name: app.name,
        ...(app.version ? { version: app.version } : {}),
        category: app.category,
        ...(app.tagline ? { tagline: app.tagline } : {}),
        description: (app.description ?? '').slice(0, 300),
        source: app.sourceName ?? null,
        source_id: app.sourceId ?? null,
        installed: installedIds.has(app.id),
        ...(app.installBlocked ? { install_blocked: app.installBlocked.message } : {}),
        ...(app.setups?.length ? { setups: app.setups.map((setup) => setup.name) } : {}),
      })),
      ...(matches.length > MARKET_RESULTS ? { note: `The first ${MARKET_RESULTS}; search with a query for the others` } : {}),
    },
    activity: { detail: query ? `searched "${query}"` : 'listed the catalog' },
  };
};

const listBoxApps: Action = async () => {
  const { getAllInstalledApps } = await import('@/lib/market/installed-apps');
  const apps = await getAllInstalledApps();
  return {
    result: {
      apps: await Promise.all(apps.map(async (app) => ({
        id: app.appId,
        name: await appName(app.appId),
        version: app.installedVersion,
        update_available: app.updateAvailable,
        ...(app.catalogVersion ? { market_version: app.catalogVersion } : {}),
        health: app.appHealthState ?? app.healthStatus,
        source: app.source,
        installed_at: app.installedAt,
      }))),
    },
    activity: { detail: 'listed the box\'s apps' },
  };
};

const appStatus: Action = async (args) => {
  const app = appArg(args);
  const { POST } = await import('@/app/api/apps/[name]/control/route');
  const answer = await callRoute(POST as never, 'POST', `/api/apps/${app}/control`, { action: 'status' }, { name: app });
  if (answer.status >= 400) throw routeRefusal(answer, 'The app\'s status could not be read');
  const body = answer.body;
  const { getInstalledApp } = await import('@/lib/market/installed-apps');
  const installed = await getInstalledApp(app);
  return {
    result: {
      app,
      name: await appName(app),
      status: body.status,
      desired_state: body.desiredState,
      ...(installed ? { version: installed.installedVersion, update_available: installed.updateAvailable,
        health: installed.appHealthState ?? installed.healthStatus, ...(installed.healthDetail ? { health_detail: installed.healthDetail } : {}) } : {}),
      containers: Array.isArray(body.containers) ? body.containers.map((container: Record<string, unknown>) => ({
        name: container.name, role: container.role, status: container.status, ...(container.error ? { error: container.error } : {}),
      })) : [],
    },
    activity: { app, detail: 'read its status' },
  };
};

const appLogs: Action = async (args) => {
  const app = appArg(args);
  const lines = args.lines === undefined ? 100 : Number(args.lines);
  if (!Number.isInteger(lines) || lines < 1 || lines > 500) throw new AgentActionRefusal(400, 'invalid_argument', 'lines is 1 to 500');
  const { getInstalledApp } = await import('@/lib/market/installed-apps');
  if (!(await getInstalledApp(app))) throw new AgentActionRefusal(404, 'not_installed', `${app} is not installed`);
  const { spineClient } = await import('@/lib/spine/client');
  const logs = await spineClient.getAppLogs(app, lines);
  return {
    result: { app, lines: logs.lines, redacted: true, containers: logs.containers },
    activity: { app, detail: `read ${lines} log lines` },
  };
};

// ─── Installing, updating, starting and stopping ────────────────────────────

/**
 * What the person allowed on the box for an install or update the Market would ask them about (request-runner.ts):
 * the Market's questions answered, the manifest they allowed (an app that changed since is refused), and the lines they
 * were shown (`cautions`): household folders that are not among them are not allowed.
 */
export interface AgentConsent { acceptUnverifiedPublisher: boolean; allowSetup: boolean; manifestDigest?: string; cautions?: AgentRequestCaution[] }

/** An installed app's record, as its update reads the app's household folders. */
type InstalledFolders = Pick<InstallMetadata, 'householdFolders' | 'storageVolumes'>;

/** The Market's consent refusals: an app nobody checked, or setup files that run inside its containers. */
/** The Market's questions before an install of an app not from a market (`directAppRefusal`). */
const CONSENT_CODES = new Set(['publisher-not-trusted', 'setup-not-allowed']);

function consentRefusal(body: Record<string, unknown>): boolean {
  return typeof body.code === 'string' && CONSENT_CODES.has(body.code);
}

function notFromAMarket(sourceId: string | undefined): boolean {
  return !!sourceId && (sourceId.startsWith('direct:') || sourceId.startsWith('file:'));
}

/**
 * What the Market's install dialog says an app runs and asks of the box, besides its source and setup files, and why
 * its household folders are refused (`refused`; empty: they are not). `installed`: it would update that app.
 */
async function manifestCautions(manifest: AppManifest, sourceId: string, installed?: InstalledFolders):
  Promise<{ cautions: AgentRequestCaution[]; refused: string[] }> {
  const [{ homeNetworkRefusal }, { declaredPorts }, { usbSlots }] = await Promise.all([
    import('@/lib/market/home-network'), import('@/lib/market/app-ports'), import('@/lib/market/usb-devices'),
  ]);
  const folders = await folderCautions(manifest, sourceId, installed);
  return { refused: folders.refused, cautions: [
    ...manifest.containers.filter((container) => container.type === 'oci').map((container) => ({ kind: 'image' as const, value: String(container.image) })),
    ...(manifest.lan ? [homeNetworkRefusal(manifest, sourceId) ? { kind: 'home_network_refused' as const }
      : { kind: 'home_network' as const, value: manifest.lan.reason }] : []),
    ...declaredPorts(manifest).map((port) => ({ kind: 'port' as const, value: `${port.host}/${port.protocol} (${port.name})` })),
    ...usbSlots(manifest).map((slot) => ({ kind: 'usb' as const, value: slot.label })),
    ...folders.cautions,
  ] };
}

/**
 * The household folders it would use (docs/market.md "Household folders"), or why the install or update would be
 * refused over them. An update is looked at with what the installed app has, as the updater does.
 */
async function folderCautions(manifest: AppManifest, sourceId: string, installed?: InstalledFolders):
  Promise<{ cautions: AgentRequestCaution[]; refused: string[] }> {
  const [{ previewHouseholdFolders }, { folderLines }] = await Promise.all([
    import('@/lib/market/household-folders'), import('@/lib/market/household-lines'),
  ]);
  const preview = await previewHouseholdFolders(manifest, sourceId || null, installed);
  if (!preview) return { cautions: [], refused: [] };
  if (preview.problems.length) return { cautions: [], refused: preview.problems };
  const internet = manifest.containers.some((container) => container.network === 'internet');
  const cautions: AgentRequestCaution[] = folderLines(preview.view, { internet }).map((line) => ({ kind: `folders_${line.kind}` as const, names: line.names }));
  // A shared folder no dictionary names (`shared: {papers: …}`) is of no kind and in no view, and other apps may keep
  // the household's files in it: said by its own name.
  const named = new Set(preview.view.whole.map((space) => space.space));
  const plain = new Map<string, boolean>();
  for (const volume of manifest.containers.flatMap((container) => container.volumes ?? [])) {
    if (!volume.storageGroup || volume.householdFolder || named.has(volume.storageGroup)) continue;
    plain.set(volume.storageGroup, (plain.get(volume.storageGroup) ?? true) && volume.read_only === true);
  }
  for (const [group, looks] of plain) {
    const kind = looks ? 'folders_sees' as const : 'folders_whole' as const;
    const names = { en: group, ru: group, es: group, de: group, fr: group };
    const line = cautions.find((caution) => caution.kind === kind);
    if (line) line.names = [...line.names ?? [], names];
    else cautions.push({ kind, names: [names] });
  }
  return { refused: [], cautions };
}

/** The lines for a request; one whose folders would be refused is not asked about: the agent reads why. */
async function askedCautions(manifest: AppManifest, sourceId: string, installed?: InstalledFolders): Promise<AgentRequestCaution[]> {
  const { cautions, refused } = await manifestCautions(manifest, sourceId, installed);
  if (refused.length) throw new AgentActionRefusal(409, 'folders-refused', refused.join('. '));
  return cautions;
}

/** Whether every household folder it would use now is on a line the person was shown when they allowed it. */
async function foldersWereShown(shown: AgentRequestCaution[] | undefined, manifest: AppManifest, sourceId: string,
  installed?: InstalledFolders): Promise<boolean> {
  const { cautions, refused } = await folderCautions(manifest, sourceId, installed);
  return refused.length === 0 && cautions.every((caution) => {
    const line = shown?.find((entry) => entry.kind === caution.kind);
    return (caution.names ?? []).every((names) => line?.names?.some((entry) => entry.en === names.en));
  });
}

const folderList = (caution: AgentRequestCaution): string => (caution.names ?? []).map((names) => names.en ?? '').join(', ');

/** The same, in the agent's words (try_app_manifest's warnings). */
function cautionText(caution: AgentRequestCaution): string {
  switch (caution.kind) {
    case 'image': return `Runs the image ${caution.value}`;
    case 'home_network': return `Asks to join the home network: ${caution.value}`;
    case 'home_network_refused': return 'Asks to join the home network, which is refused: only the YouEye sign-in protects it';
    case 'port': return `Opens port ${caution.value} on the box's address`;
    case 'usb': return `Takes a USB device: ${caution.value}`;
    case 'folders_sees': return `Sees the household folders ${folderList(caution)} (can't change them)`;
    case 'folders_changes': return `Can change the household folders ${folderList(caution)}`;
    case 'folders_whole': return `Can change everything in ${folderList(caution)}`;
    case 'folders_internet': return `Sees ${folderList(caution)} and can reach the internet`;
  }
}

const installApp: Action = (args, context) => queueAgentInstall({
  app: appArg(args), sourceId: stringArg(args, 'source', 200), subdomain: stringArg(args, 'subdomain', 63),
}, context, null);

/**
 * Queue an install as Settings does. Without `consent`, an app the Market would ask about first (not from a market,
 * or with setup files) is not installed: the person is asked on the box, and their Allow runs this again with it.
 */
export async function queueAgentInstall(input: { app: string; sourceId?: string; subdomain?: string },
  context: AgentActionContext, consent: AgentConsent | null): Promise<AgentActionAnswer> {
  const { app, sourceId, subdomain } = input;
  const base: Record<string, unknown> = { appId: app, ...(sourceId ? { sourceId } : {}), ...(subdomain ? { subdomain } : {}) };
  const session = agentAdminSession(context.admin);
  const jobs = await import('@/lib/market/install-jobs');
  const { activeAppJob } = await import('@/lib/market/app-queue');
  const read = await jobs.readInstallRequest({
    ...base, ...(consent?.acceptUnverifiedPublisher ? { acceptUnverifiedPublisher: true } : {}), ...(consent?.allowSetup ? { allowSetup: true } : {}),
  }, session);
  if ('refusal' in read) throw refusalOf(read.refusal);
  const { config } = read;
  const queued = activeAppJob(config.appId, ['install', 'bundle']);
  if (queued) throw new AgentActionRefusal(409, 'install-queued', `An install of ${app} is already ${queued.state === 'running' ? 'running' : 'waiting its turn'} (job ${queued.id})`);
  const aiUser = await jobs.installAIUser(session);
  const stored = structuredClone(config);
  const prepared = await jobs.prepareInstall(config, { aiUser });
  if ('refusal' in prepared) {
    if (!consent && consentRefusal(prepared.refusal.body)) return askToInstall(base, context, session, aiUser);
    throw refusalOf(prepared.refusal);
  }
  if (consent?.manifestDigest && config.manifestDigest !== consent.manifestDigest) {
    throw new AgentActionRefusal(409, 'app_changed', `${prepared.appName} changed since it was allowed; nothing was installed`);
  }
  if (consent && !await foldersWereShown(consent.cautions, prepared.manifest, sourceId ?? '')) {
    throw new AgentActionRefusal(409, 'app_changed', `What ${prepared.appName} may use of the household folders of this box changed since it was allowed; nothing was installed`);
  }
  const meanwhile = activeAppJob(config.appId, ['install', 'bundle']);
  if (meanwhile) throw new AgentActionRefusal(409, 'install-queued', `An install of ${app} is already queued (job ${meanwhile.id})`);
  // The manifest the person allowed is checked again at the job's turn: that one is installed, or nothing.
  const { job } = jobs.queueInstall(stored, prepared.appName, aiUser, undefined, consent?.manifestDigest);
  return {
    result: { ...jobView(job), message: `The install of ${prepared.appName} is queued; check_job tells how it goes` },
    activity: { app, action: 'install', detail: `queued the install of ${prepared.appName}` },
  };
}

/** The install as the person would see it in the Market's dialog, checked with their consent, then their tap. */
async function askToInstall(base: Record<string, unknown>, context: AgentActionContext,
  session: ReturnType<typeof agentAdminSession>, aiUser: Awaited<ReturnType<typeof import('@/lib/market/install-jobs')['installAIUser']>>,
): Promise<AgentActionAnswer> {
  const jobs = await import('@/lib/market/install-jobs');
  const read = await jobs.readInstallRequest({ ...base, acceptUnverifiedPublisher: true, allowSetup: true }, session);
  if ('refusal' in read) throw refusalOf(read.refusal);
  const prepared = await jobs.prepareInstall(read.config, { aiUser });
  if ('refusal' in prepared) throw refusalOf(prepared.refusal);
  const sourceId = typeof read.config.sourceId === 'string' ? read.config.sourceId : undefined;
  return waitForTap({
    action: 'install_app', app: String(base.appId), appName: prepared.appName,
    ...(sourceId ? { sourceId } : {}), ...(read.config.sourceName ? { sourceName: read.config.sourceName } : {}),
    ...(typeof base.subdomain === 'string' ? { subdomain: base.subdomain } : {}),
    unverified: notFromAMarket(sourceId),
    setups: prepared.manifest.setups.map((setup) => setup.name),
    cautions: await askedCautions(prepared.manifest, sourceId ?? ''),
    ...(read.config.manifestDigest ? { manifestDigest: read.config.manifestDigest } : {}),
  }, context);
}

function refusalOf(refusal: { body: Record<string, unknown>; status: number }): AgentActionRefusal {
  return routeRefusal({ status: refusal.status, body: refusal.body }, 'Refused');
}

const updateApp: Action = (args, context) => queueAgentUpdate(appArg(args), context, null);

/** What an update of an app added by address or from a file would install: the manifest its source gives now. */
/**
 * The source an installed app updates from, as the updater reads it (install metadata first, then its record): an
 * app's record may say "catalog" for an app added by address or from a file (a record rebuilt from its containers).
 */
async function recordedAppSource(app: string): Promise<{ installed: NonNullable<Awaited<ReturnType<typeof import('@/lib/market/installed-apps')['getInstalledApp']>>>; sourceId: string | undefined;
  /** Its install record's household and shared folders. */
  folders: InstalledFolders } | null> {
  const [{ getInstalledApp }, { readInstallMetadata }, { recordedCatalogSourceIds }] = await Promise.all([
    import('@/lib/market/installed-apps'), import('@/lib/market/metadata'), import('@/lib/market/update-routing'),
  ]);
  const installed = await getInstalledApp(app);
  if (!installed) return null;
  // A missing record is null; one that cannot be read refuses, so the app's own record never decides in its place.
  const meta = await readInstallMetadata(app).catch(() => {
    throw new AgentActionRefusal(503, 'unavailable', `Where ${app} was installed from cannot be read right now`);
  });
  return { installed, sourceId: recordedCatalogSourceIds(installed, meta ?? {})[0],
    folders: { householdFolders: meta?.householdFolders, storageVolumes: meta?.storageVolumes } };
}

async function uncheckedUpdateCandidate(sourceId: string, app: string, name: string):
  Promise<{ digest: string; manifest: AppManifest; sourceName: string }> {
  try {
    if (sourceId.startsWith('direct:')) {
      const { fetchDirectMarketAppUpdate } = await import('@/lib/market/direct-apps');
      const { manifest } = await fetchDirectMarketAppUpdate(sourceId);
      return { digest: manifest.frozen!.digest, manifest, sourceName: 'Added' };
    }
    if (sourceId.startsWith('file:')) {
      const files = await import('@/lib/market/file-apps');
      const entry = await files.getFileMarketApp(sourceId, app);
      if (entry) return { digest: entry.manifestDigest, manifest: entry.manifest, sourceName: files.fileAppSourceName(entry) };
      throw new AgentActionRefusal(409, 'not-in-market', `No file of ${name} is added; add a newer file of it to update it`);
    }
  } catch (error) {
    if (error instanceof AgentActionRefusal) throw error;
    throw new AgentActionRefusal(502, 'source-unavailable', error instanceof Error ? error.message : `${name}'s source could not be read`);
  }
  throw new AgentActionRefusal(409, 'not-in-market', `${name} has no source to update from`);
}

/**
 * Queue an app's update as Settings does. An app added by address or from a file (a draft too: code nobody checked)
 * always waits for the person's tap, for the manifest its source gives now (version, setup files, digest); their
 * Allow runs this again with `consent`, and the update job installs that manifest or nothing. A market app's update
 * is queued at once, as the Market's Update does.
 */
export async function queueAgentUpdate(app: string, context: AgentActionContext, consent: AgentConsent | null): Promise<AgentActionAnswer> {
  const recorded = await recordedAppSource(app);
  if (!recorded) throw new AgentActionRefusal(404, 'not_installed', `${app} is not installed`);
  const { sourceId } = recorded;
  const name = await appName(app);
  let pinned: { digest: string } | null = null;
  // Decided by the source the update reads, never by what the app's record says it is.
  if (sourceId && notFromAMarket(sourceId)) {
    const candidate = await uncheckedUpdateCandidate(sourceId, app, name);
    // The updater installs only a newer version: asking the person for the installed one would install nothing.
    const installedVersion = recorded.installed.installedVersion;
    if (candidate.manifest.version && installedVersion) {
      const { isNewer } = await import('@/lib/version');
      if (!isNewer(candidate.manifest.version, installedVersion)) {
        throw new AgentActionRefusal(409, 'not_newer', `${name} ${installedVersion} is installed and its source gives ${candidate.manifest.version}: `
          + `nothing to update${candidate.sourceName === 'Draft' ? '; save the draft with a newer version first' : ''}`);
      }
    }
    if (!consent) {
      return waitForTap({
        action: 'update_app', app, appName: name, sourceId,
        sourceName: candidate.sourceName, ...(candidate.manifest.version ? { version: candidate.manifest.version } : {}),
        unverified: true, setups: candidate.manifest.setups.map((setup) => setup.name),
        cautions: await askedCautions(candidate.manifest, sourceId, recorded.folders), manifestDigest: candidate.digest,
      }, context);
    }
    if (!consent.manifestDigest || candidate.digest !== consent.manifestDigest) {
      throw new AgentActionRefusal(409, 'app_changed', `${name} changed since its update was allowed; nothing was updated`);
    }
    // (The update stops by itself only at folders that widen what the app has, not at every new one.)
    if (!await foldersWereShown(consent.cautions, candidate.manifest, sourceId, recorded.folders)) {
      throw new AgentActionRefusal(409, 'app_changed', `What ${name} may use of the household folders of this box changed since its update was allowed; nothing was updated`);
    }
    pinned = { digest: candidate.digest };
  }
  const { handleMarketUpdate } = await import('@/lib/market/update-http');
  const answer = await callRoute(((request: NextRequest) => handleMarketUpdate(request, app, 'json')) as never, 'POST',
    `/api/apps/${app}/update`, {
      appId: app,
      // The person saw this manifest, its setup files (also when it drops some) and its household folders: the job
      // runs that one, or nothing.
      ...(pinned ? { expectManifestDigest: pinned.digest, allowSetup: true, allowFolders: true } : {}),
    });
  if (answer.status >= 400) throw routeRefusal(answer, 'The update could not be queued');
  const job = answer.body.job as Record<string, unknown> | undefined;
  return {
    result: { app, status: answer.body.status ?? 'queued', ...(job && typeof job.id === 'string' ? { job: job.id } : {}),
      message: `The update of ${name} is queued; check_job tells how it goes` },
    activity: { app, action: 'update', detail: `queued the update of ${name}` },
  };
}

function powerAction(action: 'start' | 'stop'): Action {
  return async (args) => {
    const app = appArg(args);
    const { POST } = await import('@/app/api/apps/[name]/control/route');
    const answer = await callRoute(POST as never, 'POST', `/api/apps/${app}/control`, { action }, { name: app });
    if (answer.status >= 400) throw routeRefusal(answer, `The app could not be ${action === 'stop' ? 'stopped' : 'started'}`);
    const name = await appName(app);
    return {
      result: { app, success: answer.body.success === true, status: answer.body.status,
        ...(typeof answer.body.error === 'string' ? { error: answer.body.error } : {}),
        ...(typeof answer.body.notice === 'string' ? { notice: answer.body.notice } : {}) },
      activity: { app, action, detail: `${action === 'stop' ? 'stopped' : 'started'} ${name}` },
    };
  };
}

const checkJob: Action = async (args) => {
  const id = stringArg(args, 'job', 100);
  if (!id) throw new AgentActionRefusal(400, 'invalid_argument', 'job is the id an install or update answered');
  const { getAppJob } = await import('@/lib/market/app-queue');
  const job = getAppJob(id);
  if (!job) throw new AgentActionRefusal(404, 'not_found', 'No such job (jobs are kept for a while after they end)');
  return { result: jobView(job), activity: { app: job.appId, detail: `checked the ${job.kind} job` } };
};

// ─── What waits for the person's tap ────────────────────────────────────────

const UPDATE_ACTION_TEXT: Record<AgentRequest['action'], string> = {
  uninstall_app: 'uninstall',
  start_youeye_update: 'update YouEye',
  install_app: 'install',
  update_app: 'update',
};

/** A waiting request and its notification on the dashboard (Settings → Keys and access opens it). */
async function waitForTap(input: Omit<AgentRequest, 'id' | 'state' | 'createdAt' | 'expiresAt' | 'grantId' | 'userId' | 'username' | 'clientName'>,
  { caller, admin }: AgentActionContext): Promise<AgentActionAnswer> {
  let request: AgentRequest;
  try {
    request = await createAgentRequest({ ...input, grantId: caller.grantId, userId: admin.userId, username: admin.username,
      clientName: caller.clientName || 'An AI agent' });
  } catch (error) {
    if (error instanceof AgentRequestRefusal) throw new AgentActionRefusal(429, error.code, error.message);
    throw error;
  }
  const what = agentRequestWhat(request);
  const { notifyAgentRequest } = await import('./request-runner');
  const notices = await notifyAgentRequest(request).catch((error) => {
    console.warn('[agent-door] The request\'s notification could not be sent:', error instanceof Error ? error.message : error);
    return [];
  });
  if (notices.length) await noteAgentRequestNotices(request.id, notices);
  return {
    waiting: agentRequestView(request),
    message: `Waiting for ${admin.username} to allow it on the box: ${request.clientName} wants to ${what}. `
      + `It expires at ${request.expiresAt}; check_request tells the outcome.`,
    activity: { app: input.app, action: UPDATE_ACTION_TEXT[input.action], detail: `asked to ${what} (waiting for approval)` },
  };
}

const uninstallApp: Action = async (args, context) => {
  const app = appArg(args);
  const deleteData = boolArg(args, 'delete_data');
  const { getInstalledApp } = await import('@/lib/market/installed-apps');
  if (!(await getInstalledApp(app))) throw new AgentActionRefusal(404, 'not_installed', `${app} is not installed`);
  return waitForTap({ action: 'uninstall_app', app, appName: await appName(app), deleteData }, context);
};

async function coreUpdateOffer() {
  const { spineClient } = await import('@/lib/spine/client');
  const [status, candidate] = await Promise.all([
    spineClient.getCoreUpdateStatus(),
    spineClient.checkCoreUpdate().catch((error) => { throw new AgentActionRefusal(502, 'unavailable', error instanceof Error ? error.message : 'The release could not be checked'); }),
  ]);
  const installed = status.installed?.manifest_sha256;
  const available = !candidate.behind && !candidate.reinstall_required && !!candidate.manifest_sha256 && candidate.manifest_sha256 !== installed;
  return { status, candidate, available };
}

const checkYouEyeUpdate: Action = async () => {
  const { displayRelease } = await import('@/lib/version');
  const { status, candidate, available } = await coreUpdateOffer();
  const transaction = status.transaction && !status.transaction.complete ? status.transaction : null;
  return {
    result: {
      installed: status.installed ? displayRelease(status.installed.release.version) : null,
      available: available ? displayRelease(candidate.release.version) : null,
      ...(available ? { restart_required: candidate.restart_required } : {}),
      ...(candidate.reinstall_required ? { reinstall_required: true } : {}),
      ...(candidate.behind && candidate.message ? { note: candidate.message } : {}),
      ...(transaction ? { running: { phase: transaction.phase, target: displayRelease(transaction.target_version),
        ...(transaction.error ? { error: transaction.error } : {}) } } : {}),
    },
    activity: { detail: 'checked for a YouEye update' },
  };
};

const startYouEyeUpdate: Action = async (_args, context) => {
  const { displayRelease } = await import('@/lib/version');
  const { status, candidate, available } = await coreUpdateOffer();
  if (status.transaction && !status.transaction.complete) {
    throw new AgentActionRefusal(409, 'update_running', `An update to ${displayRelease(status.transaction.target_version)} is already under way (${status.transaction.phase})`);
  }
  if (!available) throw new AgentActionRefusal(409, 'no_update', candidate.reinstall_required
    ? 'The new release cannot be installed as an update from this box (Settings → System → Updates says how)'
    : 'YouEye is up to date');
  return waitForTap({ action: 'start_youeye_update', manifestSha256: candidate.manifest_sha256, version: displayRelease(candidate.release.version) }, context);
};

const checkRequest: Action = async (args, { caller }) => {
  const id = stringArg(args, 'request', 64);
  if (!id || !UUID.test(id)) throw new AgentActionRefusal(400, 'invalid_argument', 'request is the id a waiting action answered');
  const request = await getAgentRequest(id);
  // Only the grant that asked reads it.
  if (!request || request.grantId !== caller.grantId) throw new AgentActionRefusal(404, 'not_found', 'No such request');
  return { result: agentRequestView(request), activity: { app: request.app, detail: `checked its request (${request.state})` } };
};

// ─── Backups and people ─────────────────────────────────────────────────────

const listBackups: Action = async () => {
  const { GET } = await import('@/app/api/backup/core/route');
  const answer = await callRoute(GET as never, 'GET', '/api/backup/core');
  if (answer.status >= 400) throw routeRefusal(answer, 'The backups could not be read');
  const config = (answer.body.config ?? {}) as Record<string, unknown>;
  const { spineClient } = await import('@/lib/spine/client');
  const running = await spineClient.getBackupStatus().catch(() => null);
  return {
    result: {
      scheduled: config.enabled === true,
      recovery_key_stored: config.recoveryKeyStored === true,
      ...(typeof config.lastError === 'string' ? { last_error: config.lastError } : {}),
      ...(running && running.status && running.status !== 'idle' ? { running: { status: running.status, ...(running.message ? { message: running.message } : {}) } } : {}),
      drives: Array.isArray(answer.body.media) ? answer.body.media.map((item: Record<string, unknown>) => ({
        id: item.id, name: item.label ?? item.name ?? null, state: item.state,
      })) : [],
      points: Array.isArray(answer.body.backups) ? answer.body.backups.slice(0, 50).map((point: Record<string, unknown>) => ({
        id: point.id, created_at: point.createdAt, apps: point.apps, size_bytes: point.sizeBytes ?? null, reason: point.reason ?? null,
        drive: point.mediaId,
      })) : [],
    },
    activity: { detail: 'listed the backups' },
  };
};

let backupRunning = false;

const runBackup: Action = async () => {
  const { spineClient } = await import('@/lib/spine/client');
  const config = await spineClient.getBackupConfig().catch(() => null);
  if (!config?.mediaId || !config.recoveryKeyStored) {
    throw new AgentActionRefusal(409, 'backups_not_set_up', 'Backups are not set up on this box with a saved recovery key; set them up in Settings → Backup');
  }
  const status = await spineClient.getBackupStatus().catch(() => null);
  if (backupRunning || (status?.status && status.status !== 'idle' && status.status !== 'completed' && status.status !== 'failed')) {
    throw new AgentActionRefusal(409, 'backup_running', 'A backup or restore is already running');
  }
  const { createPlatformBackup } = await import('@/lib/backup/platform-backup');
  backupRunning = true;
  // Like Settings' Back up now, with the key the box keeps (the agent never sees it); it runs on after this answer.
  void createPlatformBackup({ useStoredPassphrase: true, mediaId: config.mediaId, selectedAppIds: config.selectedApps ?? [], reason: 'manual' }, () => undefined)
    .catch((error) => console.warn('[agent-door] The backup failed:', error instanceof Error ? error.message : error))
    .finally(() => { backupRunning = false; });
  return {
    result: { started: true, apps: config.selectedApps ?? [], message: 'The backup started; list_backups shows it once it is done' },
    activity: { action: 'backup', detail: 'started a backup' },
  };
};

const listPeople: Action = async () => {
  const { GET } = await import('@/app/api/people/route');
  const answer = await callRoute(GET as never, 'GET', '/api/people');
  if (answer.status >= 400) throw routeRefusal(answer, 'The people could not be read');
  const users = Array.isArray(answer.body.users) ? answer.body.users as Record<string, unknown>[] : [];
  return {
    result: {
      people: users.map((user) => ({
        username: user.username,
        name: user.name || [user.firstName, user.lastName].filter(Boolean).join(' ') || null,
        admin: user.isAdmin === true,
        active: user.isActive === true,
        ...(user.removedAt ? { removed_at: user.removedAt } : {}),
        last_sign_in: user.lastLogin ?? null,
      })),
    },
    activity: { detail: 'listed the people' },
  };
};

// ─── App files ──────────────────────────────────────────────────────────────

function sourceArgs(args: Args): { manifest: string; setups?: Record<string, string> } {
  const manifest = args.manifest;
  if (typeof manifest !== 'string' || !manifest.trim()) throw new AgentActionRefusal(400, 'invalid_argument', 'manifest is the youeye-app.yaml text');
  const setups = args.setups;
  if (setups !== undefined && setups !== null && (typeof setups !== 'object' || Array.isArray(setups)
    || Object.values(setups).some((text) => typeof text !== 'string'))) {
    throw new AgentActionRefusal(400, 'invalid_argument', 'setups maps setup file names (setup/<name>.yaml) to their text');
  }
  return { manifest, ...(setups ? { setups: setups as Record<string, string> } : {}) };
}

const validateAppManifest: Action = async (args) => {
  const source = sourceArgs(args);
  const { validateManifest } = await import('@/lib/market/validator');
  const { marketFindings } = await import('@/lib/market/market-findings');
  const report = await validateManifest(source, { checkImages: boolArg(args, 'check_images') });
  const market = report.valid ? marketFindings(source) : [];
  return {
    result: { valid: report.valid, errors: report.errors, warnings: report.warnings, info: report.info,
      market_ready: report.valid && market.length === 0, market_findings: market },
    activity: { detail: report.valid ? `validated a manifest (${market.length} market findings)` : 'validated a manifest (invalid)' },
  };
};

/** The app id a draft names, as the strict parser reads it (null when it does not parse: saving it says why). */
async function draftAppId(source: { manifest: string; setups?: Record<string, string> }): Promise<string | null> {
  const { loadApp } = await import('@/lib/market/app-format/compile');
  try {
    return loadApp({ manifest: source.manifest, setups: { ...(source.setups ?? {}) } }, { market: true }).metadata.id;
  } catch {
    return null;
  }
}

const tryAppManifest: Action = async (args, context) => {
  const source = sourceArgs(args);
  const { validateManifest } = await import('@/lib/market/validator');
  const report = await validateManifest(source, { checkImages: true });
  if (!report.valid) {
    return { result: { saved: false, valid: false, errors: report.errors, warnings: report.warnings }, activity: { detail: 'tried a draft (invalid)' } };
  }
  const { saveDraftApp, DraftAppError } = await import('@/lib/market/file-apps');
  // Before anything is saved: a draft never replaces an app installed from elsewhere, nor one the person is being
  // asked about or that is being installed or updated now (the person allows what they were shown).
  const draftId = await draftAppId(source);
  const recorded = draftId ? await recordedAppSource(draftId) : null;
  const installed = recorded?.installed ?? null;
  if (draftId && recorded && !recorded.sourceId?.startsWith('file:')) {
    throw new AgentActionRefusal(409, 'installed_from_elsewhere',
      `${draftId} is installed from ${recorded.sourceId?.startsWith('direct:') ? 'an Added app' : 'a market'}; give the draft another app id, or remove that app first`);
  }
  if (draftId) {
    const { openAppAgentRequest } = await import('./requests');
    const { activeAppJob } = await import('@/lib/market/app-queue');
    const asked = await openAppAgentRequest(draftId);
    if (asked) throw new AgentActionRefusal(409, 'request_open', `A request to ${agentRequestWhat(asked)} is ${asked.state === 'waiting' ? 'waiting for the person' : 'running'}; save the draft again once it ends`);
    const busy = activeAppJob(draftId, ['install', 'bundle', 'update']);
    if (busy) throw new AgentActionRefusal(409, 'job_running', `${draftId} is being installed or updated now (job ${busy.id}); save the draft again once it ends`);
  }
  let entry: Awaited<ReturnType<typeof saveDraftApp>>;
  try {
    entry = await saveDraftApp({ ...source, by: context.caller.clientName || 'an AI agent' });
  } catch (error) {
    if (error instanceof DraftAppError) throw new AgentActionRefusal(400, 'invalid_draft', error.message);
    const { AppFormatError } = await import('@/lib/market/app-format/parse');
    if (error instanceof AppFormatError) throw new AgentActionRefusal(400, 'invalid_draft', `${error.message}: ${error.issues.join('; ')}`);
    throw error;
  }
  const app = entry.appId;
  const manifest = entry.manifest;
  // What an Added app's install dialog says before it runs: where it comes from and what it runs and asks of the box
  // (the person's request shows the same).
  const asks = await manifestCautions(manifest, entry.sourceId, recorded?.folders);
  const warnings = [
    'A draft is not from a market: nobody checked it. It runs as written.',
    ...(manifest.setups.length ? [`Runs setup files inside its containers: ${manifest.setups.map((setup) => setup.name).join(', ')}`] : []),
    ...asks.cautions.map(cautionText),
    ...asks.refused.map((reason) => `Is refused over its household folders: ${reason}`),
    ...(manifest.inputs ?? []).filter((input) => input.required).map((input) => `Asks for ${input.label} at install (give it in the Market)`),
  ];
  const { marketFindings } = await import('@/lib/market/market-findings');
  const answer = {
    saved: true, app, name: manifest.metadata.name, ...(manifest.version ? { version: manifest.version } : {}),
    source: entry.sourceId, warnings, validation_warnings: report.warnings, market_findings: marketFindings(source),
  };
  if (!boolArg(args, 'install')) {
    return {
      result: { ...answer, next: installed ? `${app} keeps its installed version: only update_app ${app}, allowed by the person on the box, installs this draft over it`
        : `install_app with source "${entry.sourceId}" asks the person to install it` },
      activity: { app, detail: `saved a draft of ${manifest.metadata.name}` },
    };
  }
  // A draft is nobody's checked app: installing it always waits for the person's tap.
  let done: AgentActionAnswer;
  try {
    done = installed ? await queueAgentUpdate(app, context, null)
      : await queueAgentInstall({ app, sourceId: entry.sourceId }, context, null);
  } catch (error) {
    // The draft stays saved: the agent reads that, and why its install was not asked for.
    if (error instanceof AgentActionRefusal) {
      throw new AgentActionRefusal(error.status, error.code, `The draft of ${manifest.metadata.name} was saved, but its ${installed ? 'update' : 'install'} was not asked for: ${error.message}`);
    }
    throw error;
  }
  const activity = { app, action: installed ? 'update' : 'install', detail: `tried a draft of ${manifest.metadata.name}` };
  if ('waiting' in done) return { ...done, result: answer, activity: { ...activity, detail: `${activity.detail} (waiting for approval)` } };
  return { result: { ...answer, ...(done.result && typeof done.result === 'object' ? done.result as object : {}) }, activity };
};

export const AGENT_ACTIONS: Readonly<Record<BoxManageTool, Action>> = Object.freeze({
  list_market_apps: listMarketApps,
  list_box_apps: listBoxApps,
  app_status: appStatus,
  app_logs: appLogs,
  install_app: installApp,
  update_app: updateApp,
  start_app: powerAction('start'),
  stop_app: powerAction('stop'),
  check_job: checkJob,
  uninstall_app: uninstallApp,
  check_youeye_update: checkYouEyeUpdate,
  start_youeye_update: startYouEyeUpdate,
  check_request: checkRequest,
  list_backups: listBackups,
  run_backup: runBackup,
  list_people: listPeople,
  validate_app_manifest: validateAppManifest,
  try_app_manifest: tryAppManifest,
});
