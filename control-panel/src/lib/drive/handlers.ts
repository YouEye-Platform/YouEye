/**
 * The apps that open files (manifest `opens:`, docs/app-manifest.md "Open with"), as Drive's config lists them. Drive
 * refuses a whole config over one entry it can't take, and with it every change of people and folders on the box: so
 * what it would refuse is left out here (api/internal/drive/handlers.go has the same limits).
 */
import { isIPv4 } from 'net';
import type { AppManifest } from '@/lib/market/types';
import { driveIcons, printableName } from './config';

type ManifestFileHandler = NonNullable<NonNullable<AppManifest['opens']>['files']>[number];

export interface DriveFileHandler {
  types: string[];
  /** Its own name under Open with; the app's when none. */
  name?: string;
  /** A path and query on the app's address, with `${open.read}`, `${open.save}`, `${open.name}` and `${open.type}`. */
  url: string;
  write?: true;
  by?: 'message';
  /** The messages Drive's page exchanges with the app's frame (`by: message`). */
  message?: ManifestFileHandler['message'];
}

export interface DriveHandler {
  app: string;
  name: string;
  icon?: string;
  /** Its picture for dark mode, or `tile`: the light one on a light tile. */
  icon_dark?: string;
  /** The app's own address (`https://office.example.com`). */
  origin: string;
  /** The people who may open the app now, among those in the config. */
  people: string[];
  /** An office app: where it says what it opens, its network's gateway (where it reaches Drive) and its own addresses. */
  wopi?: { discovery: string; gateway: string; clients: string };
  files?: DriveFileHandler[];
}

/** A handler as the keeper reads it from an installed app. */
export type DriveHandlerInput = Omit<DriveHandler, 'files'> & { files?: readonly ManifestFileHandler[] };

const APP = /^[a-z0-9][a-z0-9-]{0,52}$/;
const TYPE = /^[a-z0-9][a-z0-9_+-]{0,31}$/;
const ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/;
const VARIABLE = /\$\{open\.(read|save|name|type)\}/g;
const MESSAGE_MAX = 32 * 1024;
/** A `%` that escapes nothing: the browser's URL takes it, Drive's does not. */
const BAD_ESCAPE = /%(?![0-9a-f]{2})/i;

function wopiOf(wopi: DriveHandlerInput['wopi']): DriveHandler['wopi'] {
  if (!wopi) return undefined;
  const { discovery, gateway, clients } = wopi;
  const address = /^http:\/\/([0-9.]+):([0-9]{1,5})\/[^?#\s\u0000-\u001f\u007f]*$/.exec(discovery);
  const [network, bits, more] = clients.split('/');
  if (!address || !isIPv4(address[1]) || Number(address[2]) < 1 || Number(address[2]) > 65535 || !URL.canParse(discovery) || BAD_ESCAPE.test(discovery)
    || !isIPv4(gateway) || !isIPv4(network) || more !== undefined || !/^(1[6-9]|2\d|3[0-2])$/.test(bits ?? '')) return undefined;
  return { discovery, gateway, clients };
}

function filesOf(files: DriveHandlerInput['files']): DriveFileHandler[] {
  const out: DriveFileHandler[] = [];
  for (const file of files ?? []) {
    const types = [...new Set(file.types)].filter(type => TYPE.test(type)).slice(0, 32);
    const name = printableName(file.name, 64);
    const messages = file.by === 'message';
    if (!types.length || out.length >= 8) continue;
    if (!file.url.startsWith('/') || file.url.startsWith('//') || Buffer.byteLength(file.url) > 2048
      || /[\\#\u0000-\u001f\u007f\ufffd]/.test(file.url) || !file.url.isWellFormed()
      || file.url.replace(VARIABLE, '').includes('${')) continue;
    if (messages !== Boolean(file.message) || (file.message && Buffer.byteLength(JSON.stringify(file.message)) > MESSAGE_MAX)) continue;
    out.push({ types, ...(name ? { name } : {}), url: file.url, ...(file.write ? { write: true as const } : {}),
      ...(messages ? { by: 'message' as const, message: file.message } : {}) });
  }
  return out;
}

/** The handlers Drive takes, in a steady order; `people` are the ones in its config. */
export function sanitizeDriveHandlers(handlers: readonly DriveHandlerInput[], people: ReadonlySet<string>): DriveHandler[] {
  const out: DriveHandler[] = [];
  for (const handler of [...handlers].sort((a, b) => a.app.localeCompare(b.app))) {
    const wopi = wopiOf(handler.wopi);
    const files = filesOf(handler.files);
    if (!APP.test(handler.app) || !ORIGIN.test(handler.origin) || (!wopi && !files.length)
      || out.some(other => other.app === handler.app)) continue;
    out.push({
      app: handler.app, name: printableName(handler.name, 64) || handler.app,
      ...driveIcons(handler), origin: handler.origin,
      people: [...new Set(handler.people)].filter(id => people.has(id)).sort(),
      ...(wopi ? { wopi } : {}), ...(files.length ? { files } : {}),
    });
  }
  return out;
}

type OfficePlace = NonNullable<DriveHandlerInput['wopi']>;

/**
 * Where the office apps were when their addresses could last be read. An app's address can't be read while it is being
 * recreated, for example; a place kept here is used only while the app still has the same network.
 */
export class OfficePlaces {
  private last = new Map<string, OfficePlace>();

  /** `network` is the app's network, null when it has none, undefined when that could not be read; `known` is where
   * Drive's config has the app, for the first time after a start. */
  place(app: string, discovery: string, network: { gateway: string; cidr: string } | null | undefined,
    target: { address: string; port: number } | undefined, known?: OfficePlace): OfficePlace | undefined {
    if (network && target) {
      this.last.set(app, { discovery: `http://${target.address}:${target.port}${discovery}`, gateway: network.gateway, clients: network.cidr });
    }
    if (known && !this.last.has(app)) this.last.set(app, known);
    const last = this.last.get(app);
    if (last && (network === null || (network && (network.gateway !== last.gateway || network.cidr !== last.clients)))) this.last.delete(app);
    return this.last.get(app);
  }

  /** Forgets the apps that are not installed any more. */
  keep(apps: ReadonlySet<string>): void {
    for (const app of this.last.keys()) if (!apps.has(app)) this.last.delete(app);
  }
}
