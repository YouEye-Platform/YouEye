/**
 * Which version of an app an install uses, and the source its record names. A new install takes what its source offers
 * now. An install over kept data takes the version the data was kept with (kept-source.ts), under the source the app
 * had, whatever that source offers by now; the app is updated afterwards like any other.
 */
import { getDirectMarketApp } from './direct-apps';
import { MarketAppUnavailableError, manifestToMarketApp, resolveCatalogApp } from './catalog';
import { directAppRefusal, OFFICIAL_MARKET_SOURCE_ID, usableMarketSource } from './source';
import { isKeptDataRefusal, KeptDataSourceError, keptManifest, keptVersionRefusal } from './kept-source';
import type { AppManifest, InstallConfig, InstallMetadata, MarketApp } from './types';

type SourceFields = Pick<InstallConfig, 'sourceId' | 'catalogKey' | 'sourceName' | 'sourceRepoUrl' | 'manifestPath'
  | 'manifestRepo' | 'manifestBranch' | 'manifestDigest'>;
export interface InstallVersion {
  manifest: AppManifest;
  /** The source the install record names. */
  source: SourceFields;
}
type InstallRequest = Pick<InstallConfig, 'appId' | 'sourceId' | 'adoptRetainedData' | 'acceptUnverifiedPublisher' | 'allowSetup'>;

const isAdded = (sourceId: string) => sourceId.startsWith('direct:');
const isFromFile = (sourceId: string) => sourceId.startsWith('file:');

/** What a source offers now, without asking for the owner's consent to an Added app's setup files. */
async function offeredBy(appId: string, sourceId: string): Promise<InstallVersion> {
  if (isAdded(sourceId)) {
    const direct = await getDirectMarketApp(sourceId, appId);
    if (!direct) throw new Error('Direct Market entry no longer exists');
    return { manifest: direct.manifest, source: { sourceId, catalogKey: `${direct.sourceId}:app:${direct.manifest.metadata.id}`, sourceName: 'Added',
      sourceRepoUrl: direct.manifestUrl, manifestPath: direct.manifestUrl, manifestDigest: direct.manifestDigest } };
  }
  if (isFromFile(sourceId)) {
    // An app from a file: the same consent as an Added app; its image is the one loaded when the file was added.
    const { fileAppSourceName, getFileMarketApp } = await import('./file-apps');
    const fromFile = await getFileMarketApp(sourceId, appId);
    if (!fromFile) throw new Error('This app\'s file is no longer added; add the file again (Market → Install from a file)');
    return { manifest: fromFile.manifest, source: { sourceId, catalogKey: `${fromFile.sourceId}:app:${fromFile.appId}`,
      sourceName: fileAppSourceName(fromFile), manifestPath: `file:${fromFile.fileName}`, manifestDigest: fromFile.manifestDigest } };
  }
  const { source, manifest, reference } = await resolveCatalogApp(appId, sourceId);
  return { manifest, source: { sourceId: source.id, catalogKey: `${source.id}:app:${appId}`, sourceName: source.name,
    sourceRepoUrl: source.url || undefined, manifestPath: reference.path, manifestRepo: reference.repo,
    manifestBranch: reference.branch, manifestDigest: reference.digest } };
}

/** An app added by URL or from a file needs the owner's word for its publisher and its setup files. */
function consented(version: InstallVersion, consent: InstallRequest): InstallVersion {
  const sourceId = version.source.sourceId ?? '';
  const refusal = isAdded(sourceId) || isFromFile(sourceId) ? directAppRefusal(version.manifest.setups, consent) : null;
  if (refusal) throw refusal;
  return version;
}

/** The kept record of an app; null without one that can be read (the install's own check then answers). */
export async function readKeptRecord(appId: string): Promise<InstallMetadata | null> {
  const { readRetainedInstallMetadata } = await import('./metadata');
  const record = await readRetainedInstallMetadata(appId).catch(() => null);
  return record && record.retainedRoots?.state !== 'adopted' ? record : null;
}

const isKeptVersion = (record: InstallMetadata, version: InstallVersion) =>
  !keptVersionRefusal(record, { version: version.manifest.version, digest: version.source.manifestDigest });

/** The kept version as its source would install it: the source's pictures, and the image an app from a file carried. */
async function withSource(record: InstallMetadata, manifest: AppManifest, sourceId: string, offered: InstallVersion | null): Promise<InstallVersion> {
  if (!isAdded(sourceId)) {
    // A Market manifest names its pictures by file name; only the source gives them an address (or the picture itself).
    manifest.metadata.iconUrl = offered?.manifest.metadata.iconUrl;
    if (manifest.detail) manifest.detail.screenshots = offered?.manifest.detail?.screenshots ?? [];
  }
  if (isFromFile(sourceId)) {
    const { getFileMarketApp, markFileImages } = await import('./file-apps');
    const entry = await getFileMarketApp(sourceId, record.appId);
    markFileImages(manifest, record.appId, entry?.image, entry?.earlierImages);
  }
  return { manifest, source: { sourceId, catalogKey: record.catalogKey ?? `${sourceId}:app:${record.appId}`, sourceName: record.sourceName,
    sourceRepoUrl: record.sourceRepoUrl, manifestPath: record.manifestPath, manifestRepo: record.manifestRepo,
    manifestBranch: record.manifestBranch, manifestDigest: record.manifestDigest } };
}

/**
 * The version kept data comes back in, before the owner's consent. `requested` is what the install was asked for: a
 * source's id, or a version read from an address already. The app's own source has to be there and accepted, as for any
 * install; when it is not, the requested one does if it offers this very version (else `KeptDataSourceError`). Throws
 * `KeptDataVersionError` for a record without the app's description when the offered version is another one.
 */
export async function keptInstallVersion(record: InstallMetadata, requested: string | InstallVersion): Promise<InstallVersion> {
  const requestedId = typeof requested === 'string' ? requested : requested.source.sourceId ?? '';
  const requestedVersion = () => typeof requested === 'string' ? offeredBy(record.appId, requested) : Promise.resolve(requested);
  const manifest = keptManifest(record);
  if (!manifest) {
    const offered = await requestedVersion();
    const refusal = keptVersionRefusal(record, { version: offered.manifest.version, digest: offered.source.manifestDigest });
    if (refusal) throw refusal;
    return offered;
  }
  const sourceId = record.sourceId?.trim() || OFFICIAL_MARKET_SOURCE_ID;
  let offered: InstallVersion | null = null;
  try {
    if (typeof requested !== 'string' && requestedId === sourceId) {
      offered = requested;
    } else if (isAdded(sourceId) || isFromFile(sourceId)) {
      offered = await offeredBy(record.appId, sourceId);
    } else {
      await usableMarketSource(sourceId);
      // The source is there; the app may have left it, or need a newer YouEye by now.
      offered = await offeredBy(record.appId, sourceId).catch(() => null);
    }
  } catch (error) {
    const other = requestedId !== sourceId ? await requestedVersion().catch(() => null) : null;
    if (other && isKeptVersion(record, other)) return other;
    throw new KeptDataSourceError((isAdded(sourceId) ? record.sourceRepoUrl : record.sourceName) || sourceId, { cause: error, fromFile: isFromFile(sourceId) });
  }
  if (offered && isKeptVersion(record, offered)) return offered;
  return withSource(record, manifest, sourceId, offered);
}

/**
 * An install that doesn't say what to do with the kept data (the CLI can't) is refused by the engine, which sends the
 * owner to the Market's choice. Data that choice couldn't take back either: refused here, before the install starts,
 * with the reason. Anything else is left to the install.
 */
export async function assertKeptDataCanComeBack(record: InstallMetadata | null, requested: string | InstallVersion): Promise<void> {
  if (!record || record.missingData) return;
  await keptInstallVersion(record, requested).catch((error) => { if (isKeptDataRefusal(error)) throw error; });
}

/** The version as the Market lists an app: what the install dialog asks for when kept data comes back in it. */
export async function installVersionView({ manifest, source }: InstallVersion): Promise<MarketApp> {
  const sourceId = source.sourceId ?? OFFICIAL_MARKET_SOURCE_ID;
  const manifestDigest = source.manifestDigest ?? '';
  if (isAdded(sourceId)) {
    const { directMarketAppToMarketApp } = await import('./direct-apps');
    const entry = await getDirectMarketApp(sourceId, manifest.metadata.id);
    if (!entry) throw new Error('Direct Market entry no longer exists');
    return directMarketAppToMarketApp({ ...entry, manifest, manifestDigest });
  }
  if (isFromFile(sourceId)) {
    const { fileMarketAppToMarketApp, getFileMarketApp } = await import('./file-apps');
    const entry = await getFileMarketApp(sourceId, manifest.metadata.id);
    if (!entry) throw new Error('This app\'s file is no longer added');
    return fileMarketAppToMarketApp({ ...entry, manifest, manifestDigest });
  }
  return manifestToMarketApp(manifest, await usableMarketSource(sourceId), { path: source.manifestPath ?? '',
    repo: source.manifestRepo ?? '', branch: source.manifestBranch ?? '', digest: manifestDigest });
}

/** The version an install uses, with every consent it needs. `requested`: a version its route has read from an address. */
export async function resolveInstallVersion(config: InstallRequest, requested?: InstallVersion): Promise<InstallVersion> {
  const sourceId = config.sourceId ?? OFFICIAL_MARKET_SOURCE_ID;
  const kept = await readKeptRecord(config.appId);
  const record = config.adoptRetainedData === true ? kept : null;
  if (!record) {
    await assertKeptDataCanComeBack(kept, requested ?? sourceId);
    return consented(requested ?? await offeredBy(config.appId, sourceId), config);
  }
  const version = consented(await keptInstallVersion(record, requested ?? sourceId), config);
  const { assertYouEyeRequirement } = await import('./platform-env');
  await assertYouEyeRequirement(version.manifest).catch((error) => {
    throw new MarketAppUnavailableError(error instanceof Error ? error.message : String(error));
  });
  return version;
}

