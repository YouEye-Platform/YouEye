/**
 * The description of an app whose data is kept (`keptSource` in its record): the `youeye-app.yaml` text and setup files
 * it ran with. The Market may have a newer version by the time the app is installed again, and kept data can only be
 * taken back by the version it was removed with (retained-data.ts `validateRetainedManifest`), so the kept record holds
 * that version. The dashboard's registration has it while the app is installed; a removal deletes that row, so the text
 * is put into the install record before anything goes, and from there into the kept record.
 */
import { parseFrozenAppManifest, readFrozenUpdateManifest } from './frozen-manifest';
import type { AppManifest, FrozenAppSource, InstallMetadata } from './types';

/** A record is read up to 4 MB (metadata.ts); what a removal still adds to it (its roots) has to fit too. */
const RECORD_LIMIT = 4 * 1024 * 1024 - 256 * 1024;

type KeptRecord = Pick<InstallMetadata, 'appId' | 'installedVersion' | 'manifestDigest'> & Partial<Pick<InstallMetadata, 'keptSource'>>;

/** The kept version's manifest, checked against its record's version and digest; undefined when the record has none that fits. */
export function keptManifest(record: KeptRecord): AppManifest | undefined {
  if (!record.keptSource || !record.manifestDigest) return undefined;
  try {
    return parseFrozenAppManifest(JSON.stringify({ frozen: record.keptSource }), record.appId, record.installedVersion, record.manifestDigest);
  } catch {
    return undefined;
  }
}

/**
 * Put the app's description into its record, before the dashboard's row goes. Never stops a removal: a description that
 * cannot be read is left out, and the log says why. Returns whether the record changed.
 */
export async function noteKeptSource(record: InstallMetadata,
  read: (appId: string, version?: string) => Promise<AppManifest> = readFrozenUpdateManifest): Promise<boolean> {
  if (keptManifest(record)) return false;
  const had = record.keptSource !== undefined;
  delete record.keptSource;
  const leftOut = (why: string) => {
    console.warn(`[Market] Removal of ${record.appId}: its record keeps no description of version ${record.installedVersion ?? 'unknown'}: ${why}`);
    return had;
  };
  let source: FrozenAppSource | undefined;
  try {
    source = (await read(record.appId, record.installedVersion)).frozen;
  } catch (error) {
    return leftOut(error instanceof Error ? error.message : String(error));
  }
  record.keptSource = source;
  if (!keptManifest(record)) {
    delete record.keptSource;
    return leftOut('the installed copy does not match the install record');
  }
  if (Buffer.byteLength(JSON.stringify(record, null, 2)) > RECORD_LIMIT) {
    delete record.keptSource;
    return leftOut('it is too large');
  }
  return true;
}

/** The records as a backup's inventory holds them: the largest descriptions stay out when all together would not fit `limit` bytes. */
export function fitKeptSources(records: InstallMetadata[], limit: number): InstallMetadata[] {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  const fitted = [...records];
  let total = size(fitted);
  const bySize = fitted.map((record, index) => ({ index, bytes: record.keptSource ? size(record.keptSource) : 0 }))
    .filter((entry) => entry.bytes > 0).sort((a, b) => b.bytes - a.bytes);
  for (const { index } of bySize) {
    if (total <= limit) break;
    const { keptSource: _left, ...record } = fitted[index];
    fitted[index] = record;
    total = size(fitted);
    console.warn(`[backup] The kept data of ${record.appId} is backed up without the app's description: the inventory would be too large`);
  }
  return fitted;
}

/** Kept data only the version it was kept with can take back, and this is another one. The message is safe to show. */
export class KeptDataVersionError extends Error {
  readonly code = 'kept-data-version';
  constructor(readonly version: string, readonly offered: string) {
    super((version === offered
      ? `This app's data was kept with version ${version}, and that version has been changed since. Only the version as it was can take the data back.`
      : `This app's data was kept with version ${version}, and the version offered now is ${offered}. Only version ${version} can take the data back.`)
      + ' The data is safe. The Market documentation says how to take it back ("Kept data").');
    this.name = 'KeptDataVersionError';
  }
}

/** Why `offered` cannot take back the kept data of `record`; null when it is the version the data was kept with. */
export function keptVersionRefusal(record: Pick<InstallMetadata, 'installedVersion' | 'manifestDigest'>,
  offered: { version?: string; digest?: string }): KeptDataVersionError | null {
  return (record.installedVersion ?? '') === (offered.version ?? '')
    && (!record.manifestDigest || record.manifestDigest === offered.digest)
    ? null : new KeptDataVersionError(record.installedVersion ?? '', offered.version ?? '');
}

/** The kept data's own source is gone, turned off or not accepted, and no other one offers its version. The message is safe to show. */
export class KeptDataSourceError extends Error {
  readonly code = 'kept-data-source';
  /** The app was installed from a file: `source` names no place then. */
  readonly fromFile: boolean;
  constructor(readonly source: string, options: { cause?: unknown; fromFile?: boolean } = {}) {
    super(options.fromFile
      ? 'This app was installed from a file that is not in the Market now. Add the file again, then take the data back. The data is safe.'
      : `This app came from ${source}, which is not there or not accepted now. Add it again or turn it on, then take the data back. The data is safe.`,
    { cause: options.cause });
    this.name = 'KeptDataSourceError';
    this.fromFile = options.fromFile === true;
  }
}

/** Kept data that can't be taken back by this install, for either reason above. */
export function isKeptDataRefusal(error: unknown): error is KeptDataVersionError | KeptDataSourceError {
  return error instanceof Error && (error.name === 'KeptDataVersionError' || error.name === 'KeptDataSourceError');
}
