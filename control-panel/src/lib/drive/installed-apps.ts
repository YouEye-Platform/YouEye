/**
 * The installed apps as Drive's keeper needs them: the shared folders each uses, its own files (manifest `drive:`) and
 * what it opens (manifest `opens:`). An app's manifest and its name are in the dashboard's database, which may not
 * answer for a moment (PostgreSQL restarting, a busy box right after an update): the app then stays what Drive's config
 * says it was, so nobody loses its folder, an upload to it or a document open in it, and the next pass comes soon.
 */
import type { AppManifest, InstallMetadata } from '@/lib/market/types';
import type { DriveConfig } from './config';
import type { DriveAppTarget } from './container';
import type { DriveHandlerInput } from './handlers';
import type { DriveKeeperApp } from './keeper';
import { driveFilesSummary } from './app-files';

export interface InstalledAppsIO {
  installed(): Promise<InstallMetadata[]>;
  manifest(appId: string): Promise<AppManifest>;
  /** The app on the dashboard: the name and icon the owner gave it; null when it isn't there. */
  registration(appId: string): Promise<{ name: string; icon: string | null; iconDark?: string | null; category?: string | null } | null>;
  /** Its icon as Drive shows it. */
  icon(icon: string, app: { id: string; category?: string | null }): Promise<string | undefined>;
  whole(app: InstallMetadata): string[];
  /** Who each app admits now; it throws while YouEye ID can't say. */
  admitted(): Promise<Map<string, string[]>>;
  target(app: InstallMetadata, manifest: AppManifest): Promise<DriveAppTarget | undefined>;
  /** Where Drive's network rules let it reach the app until now. */
  lastTarget(appId: string): Promise<DriveAppTarget | undefined>;
  /** Where an office app and Drive reach each other; `known` is what Drive's config says of it. */
  wopi(appId: string, discovery: string, target: DriveAppTarget | undefined, known: DriveHandlerInput['wopi']): Promise<DriveHandlerInput['wopi']>;
  /** What Drive's config says of the apps now; null when there is none. */
  last(): Promise<Pick<DriveConfig, 'apps' | 'handlers'> | null>;
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/** An app's target from what its handler keeps (`http://<address>:<port>/…`). */
function targetOf(appId: string, discovery: string | undefined): DriveAppTarget | undefined {
  if (!discovery || !URL.canParse(discovery)) return undefined;
  const { hostname, port } = new URL(discovery);
  return { app: appId, address: hostname, port: Number(port || 80) };
}

/** `admittedBefore` is kept between passes: whom each app admitted when YouEye ID last said. */
export async function installedDriveApps(io: InstalledAppsIO, admittedBefore: Map<string, string[]>,
  problem: (text: string) => void): Promise<DriveKeeperApp[]> {
  let last: Promise<Pick<DriveConfig, 'apps' | 'handlers'> | null> | undefined;
  const before = async (appId: string) => {
    const config = await (last ??= io.last().catch(() => null));
    return { app: config?.apps?.find(app => app.id === appId), handler: config?.handlers?.find(handler => handler.app === appId) };
  };
  let admitted: Map<string, string[]> | null | undefined;
  /** While YouEye ID can't say, an app keeps the people it had (narrowed by Drive's own people). */
  const peopleOf = async (appId: string): Promise<string[]> => {
    if (admitted === undefined) {
      admitted = await io.admitted().catch((error: unknown) => {
        problem(`who may open each app could not be read: ${reason(error)}`);
        return null;
      });
    }
    if (admitted) {
      const people = admitted.get(appId) ?? [];
      admittedBefore.set(appId, people);
      return people;
    }
    const known = admittedBefore.get(appId);
    if (known) return known;
    const { app, handler } = await before(appId);
    return app?.files?.people ?? handler?.people ?? [];
  };

  const apps: DriveKeeperApp[] = [];
  for (const app of await io.installed()) {
    const { appId } = app;
    const folders = [...new Set((app.storageVolumes ?? []).map(volume => volume.sharedGroup).filter((group): group is string => !!group))];
    // Its own files and what it opens: only an installed, settled app (an install under way or a removal pending
    // shows none).
    const settled = (app.lifecycleState ?? 'active') === 'active' && !app.cleanupPending;
    let unread: unknown;
    const manifest = await io.manifest(appId).catch((error: unknown) => { unread = error ?? new Error('no answer'); return null; });
    const was = manifest ? null : await before(appId);
    const drive = settled ? manifest?.drive : undefined;
    const opens = settled ? manifest?.opens : undefined;
    const keptFiles = settled ? was?.app?.files : undefined;
    const keptOpens = settled ? was?.handler : undefined;
    // Asked again soon when the database didn't answer, or Drive has the app; an installed copy that can't be used stays so.
    const code = (unread as { code?: unknown } | undefined)?.code;
    if (!manifest && settled && (keptFiles || keptOpens || code === undefined || code === 'frozen-manifest-unread')) {
      problem(`${appId}: its manifest could not be read, so Drive keeps what it knows of it: ${reason(unread)}`);
    }
    if (!folders.length && !drive && !opens && !keptFiles && !keptOpens) continue;

    // Its name and icon as the dashboard shows them, and its own address.
    let named = true;
    const registered = await io.registration(appId).catch((error: unknown) => {
      named = false;
      problem(`${appId}: its name could not be read, so Drive keeps the one it has: ${reason(error)}`);
      return null;
    });
    const shown = named ? null : await before(appId);
    const name = registered?.name || shown?.app?.name || shown?.handler?.name || manifest?.metadata?.name || was?.app?.name || was?.handler?.name || appId;
    const icon = registered?.icon ? await io.icon(registered.icon, { id: app.appId, category: registered.category }) : shown?.app?.icon ?? shown?.handler?.icon;
    const iconDark = registered?.icon ? registered.iconDark : shown?.app?.icon_dark ?? shown?.handler?.icon_dark;
    const pictures = { ...(icon ? { icon } : {}), ...(icon && iconDark ? { icon_dark: iconDark } : {}) };
    const url = app.subdomain && app.domain ? `https://${app.subdomain}.${app.domain}/` : undefined;
    const entry: DriveKeeperApp = { id: appId, name, folders, ...pictures, ...(url ? { url } : {}),
      household: (app.householdFolders ?? []).map(({ kind, access }) => ({ kind, access })), whole: io.whole(app) };

    if (manifest && (drive || opens)) {
      const people = await peopleOf(appId);
      if (drive) {
        const files = driveFilesSummary(drive, name);
        // A folder that has the app's own name keeps it, exactly, while that can't be read.
        entry.files = { ...files, ...(!named && !drive.name && shown?.app?.files ? { name: shown.app.files.name } : {}), people };
      }
      if (drive || opens?.wopi) entry.target = await io.target(app, manifest).catch((error: unknown) => {
        console.warn(`[drive] ${appId}: its address could not be read: ${reason(error)}`);
        return undefined;
      });
      if (opens && url) {
        const wopi = opens.wopi ? await io.wopi(appId, opens.wopi.discovery, entry.target,
          entry.target ? undefined : (await before(appId)).handler?.wopi) : undefined;
        entry.opens = { app: appId, name, ...pictures,
          origin: new URL(url).origin, people, ...(wopi ? { wopi } : {}), ...(opens.files ? { files: opens.files } : {}) };
      }
    } else if (keptFiles || keptOpens) {
      const people = await peopleOf(appId);
      if (keptFiles) entry.files = { ...keptFiles, people };
      if (keptOpens) entry.opens = { ...keptOpens, name, ...(url ? { origin: new URL(url).origin } : {}), people } as DriveHandlerInput;
    }
    // Its rule in Drive's network rules stays too while its address can't be read.
    entry.target ??= targetOf(appId, entry.opens?.wopi?.discovery);
    if (!entry.target && (entry.files || entry.opens?.wopi)) {
      const target = await io.lastTarget(appId).catch(() => undefined);
      if (target) entry.target = target;
    }
    apps.push(entry);
  }
  return apps;
}
