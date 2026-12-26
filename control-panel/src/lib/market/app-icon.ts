/**
 * The dashboard icon of an installed app, inlined as a data URI at install time.
 *
 * Icons come only from the market the app is installed from: a picture (`h/files/<sha256>.<ext>`) that the market's
 * accepted index or the app's stored bundle names, read from the box's copy of the market (fetched from the market's
 * own address on first use and checked against the hash in its path). A manifest, catalog entry or install request
 * cannot make the Control Panel request any other address. Anything else falls back to the Lucide icon name.
 */

import { fileHashOf } from './market-format';

const LUCIDE_NAME = /^[a-z0-9-]{1,60}$/;
const DATA_URI = /^data:image\/(png|svg\+xml|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;
export const MAX_ICON_BYTES = 512 * 1024;
const MARKET_IMAGE_PREFIX = '/api/market/image?';

export function installedAppIconData(icon: unknown) {
  return typeof icon === 'string' && icon.length <= MAX_ICON_BYTES * 2 ? DATA_URI.exec(icon) : null;
}

export interface DashboardAppRegistration {
  icon: string | null; iconDark?: string | null; marketIcon: string | null; name: string; category?: string | null;
}

/** The apps' registrations on the dashboard by app id: every app's, or only `appId`'s. */
async function readRegistrations(appId?: string): Promise<Map<string, DashboardAppRegistration>> {
  const { execCommand } = await import('@/lib/incus/server');
  // `icon_dark` through to_jsonb: a dashboard still on an earlier image has no such column, and its row reads as before.
  const result = await execCommand('youeye-postgres', [
    'psql', '-U', 'youeye', '-d', 'youeye_ui', '-At', '-v', 'ON_ERROR_STOP=1', '-c',
    `SELECT json_build_object('id', id, 'icon', left(icon, ${MAX_ICON_BYTES * 2 + 1}),
       'iconDark', left(to_jsonb(apps)->>'icon_dark', ${MAX_ICON_BYTES * 2 + 1}), 'marketIcon', manifest->'metadata'->>'iconUrl', 'name', name,
       'category', manifest->'metadata'->>'category')
       FROM apps${appId ? ` WHERE id='${appId}'` : ''}`,
  ], { timeout: appId ? 10_000 : 30_000, wholeStdout: true });
  if (result.exitCode !== 0) throw new Error(`the dashboard database did not answer (${result.exitCode})`);
  // One row a line: json escapes a line break inside a name.
  return new Map(result.stdout.split('\n').filter((line) => line.trim()).map((line) => {
    const { id, ...registration } = JSON.parse(line) as DashboardAppRegistration & { id: string };
    return [id, registration];
  }));
}

/** The installed icon the dashboard registered, including pictures from apps added from a file. */
export async function readDashboardAppRegistration(appId: string): Promise<DashboardAppRegistration | null> {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId)) throw new Error('Invalid app id');
  return (await readRegistrations(appId)).get(appId) ?? null;
}

/**
 * `readDashboardAppRegistration` for one pass over many apps: every app is read at once when the first one is asked
 * for, so an app more on the box is no database command more. A read that failed fails for each app of the pass.
 */
export function dashboardAppRegistrationsOnce(read = readRegistrations): (appId: string) => Promise<DashboardAppRegistration | null> {
  let all: Promise<Map<string, DashboardAppRegistration>> | undefined;
  return async (appId) => (await (all ??= read())).get(appId) ?? null;
}

export interface AppIconInput {
  appId: string;
  /** `metadata.iconUrl` as resolved by the catalog: `/api/market/image?source=<id>&file=<h/files/…>`. */
  iconUrl?: string;
  /** Lucide fallback name from the listing. */
  lucide?: string;
  /** Owner's install-time choice: a Lucide name or an image data URI. */
  customIcon?: string;
  /** The Market source the app is installed from: the icon must be a picture of that source's market. */
  sourceId?: string;
}

/** The market picture an icon reference names, or null when the reference is anything else. */
export function marketIconPicture(input: Pick<AppIconInput, 'iconUrl' | 'sourceId'>): { sourceId: string; file: string; contentType: string } | null {
  const { iconUrl, sourceId } = input;
  if (!iconUrl?.startsWith(MARKET_IMAGE_PREFIX) || !sourceId || sourceId.startsWith('direct:')) return null;
  const query = new URLSearchParams(iconUrl.slice(MARKET_IMAGE_PREFIX.length));
  const file = query.get('file') ?? '';
  const picture = fileHashOf(file);
  if (!picture || query.get('source') !== sourceId) return null;
  return { sourceId, file, contentType: picture.contentType };
}

/** The icon the admin gave the app at install (a Lucide name or an image data URI), when it is one that can be drawn. */
export function chosenAppIcon(customIcon: string | undefined): string | null {
  const custom = customIcon?.trim();
  return custom && (LUCIDE_NAME.test(custom) || installedAppIconData(custom)) ? custom : null;
}

export async function resolveAppIcon(
  input: AppIconInput,
  readMarketPicture: (sourceId: string, file: string) => Promise<Buffer | null>,
): Promise<string | null> {
  const custom = chosenAppIcon(input.customIcon);
  if (custom) return custom;
  // An app from a file carries its picture: the file's, inlined when the file was added.
  const carried = input.iconUrl?.trim();
  if (input.sourceId?.startsWith('file:') && carried && installedAppIconData(carried)) return carried;
  const picture = marketIconPicture(input);
  if (picture) {
    try {
      const bytes = await readMarketPicture(picture.sourceId, picture.file);
      if (bytes && bytes.length > 0 && bytes.length <= MAX_ICON_BYTES) {
        return `data:${picture.contentType};base64,${bytes.toString('base64')}`;
      }
    } catch {
      console.warn(`[market] Icon picture of ${input.appId} is unavailable in its market`);
    }
  }
  return input.lucide && LUCIDE_NAME.test(input.lucide) ? input.lucide : null;
}
