/**
 * Which `connects` entry of a consumer runs for a peer, and the peer's values every connect file gets.
 *
 * A network connection (an approved bridge) runs the `app:` entry naming the peer when it has a file, else the first
 * network `type:` entry (manifest order) the peer provides that has one, as `connect-type:<type>`. A link (`link:
 * true`, `lib/bridges/links.ts`) runs the link entry it was made for. Pure: callers read the manifests.
 */

import type { AppManifest, InstallMetadata, ProvidesSpec, SetupFile, VariableContext, WantSpec } from './types';

export type ConnectPurpose = `connect:${string}` | `connect-type:${string}`;

/** A link record's entry: `type:<type>` or `app:<id>`. */
export type LinkEntry = `type:${string}` | `app:${string}`;

/** The file purpose of a `connects` entry for `peerId`. */
export function connectPurpose(want: Pick<WantSpec, 'appId' | 'type'>, peerId: string): ConnectPurpose {
  return want.appId ? `connect:${peerId}` : `connect-type:${want.type}`;
}

/** A want reaches a provider: it names the app, or a type the provider provides. */
export function wantReaches(want: Pick<WantSpec, 'appId' | 'type'>, peerId: string, peerProvides: readonly ProvidesSpec[] | undefined): boolean {
  if (want.appId) return want.appId === peerId;
  return Boolean(want.type && (peerProvides ?? []).some((provided) => provided.type === want.type));
}

/**
 * The network entry whose file runs for an approved connection to `peerId`: the `app:` entry naming it with a file,
 * else the first `type:` entry with a file that the peer provides. Links are never a network connection's. Null:
 * nothing runs.
 */
export function networkConnectEntry(
  wants: readonly WantSpec[], peerId: string, peerProvides: readonly ProvidesSpec[] | undefined,
): { want: WantSpec; purpose: ConnectPurpose } | null {
  const network = wants.filter((want) => !want.link && want.setup);
  const byApp = network.find((want) => want.appId === peerId);
  if (byApp) return { want: byApp, purpose: connectPurpose(byApp, peerId) };
  const byType = network.find((want) => !want.appId && wantReaches(want, peerId, peerProvides));
  return byType ? { want: byType, purpose: connectPurpose(byType, peerId) } : null;
}

/** The entry key a link record names (`type:page`, `app:zigbee2mqtt`). */
export function linkEntryKey(want: Pick<WantSpec, 'appId' | 'type'>): LinkEntry {
  return want.appId ? `app:${want.appId}` : `type:${want.type}`;
}

/** The link entry of `wants` a record's key names, if the consumer still declares it. */
export function linkEntryOf(wants: readonly WantSpec[], entry: string): WantSpec | undefined {
  return wants.find((want) => want.link && linkEntryKey(want) === entry);
}

/** The non-secret values of a peer every connect file gets; a link keeps them for its `remove:` steps. */
export interface PeerValues {
  id: string;
  name: string;
  /** `https://<subdomain>.<domain>`; absent for an app with no web page. */
  public_url?: string;
  /** `type: page` entries only. */
  page?: { title: string; icon: string; audience: 'admins' | 'everyone' };
}

/** The peer's web page address, from its install record: none for an app without a web page. */
export function peerPublicUrl(manifest: Pick<AppManifest, 'containers' | 'noWebAddress'>, meta: Pick<InstallMetadata, 'subdomain' | 'domain'>): string | undefined {
  if (manifest.noWebAddress) return undefined;
  const primary = manifest.containers.find((spec) => spec.primary) ?? manifest.containers[0];
  if (!primary?.port || !meta.subdomain || !meta.domain) return undefined;
  return `https://${meta.subdomain}.${meta.domain}`;
}

/** What a page provider's page is called and who sees it, with the defaults filled in. */
export function pageOf(manifest: Pick<AppManifest, 'provides' | 'metadata'>): PeerValues['page'] {
  const page = manifest.provides.find((provided) => provided.type === 'page')?.page;
  return {
    title: page?.title ?? manifest.metadata.name,
    icon: page?.icon ?? 'mdi:application',
    audience: page?.audience ?? 'admins',
  };
}

/** The peer's values for a file of `want` (page values for a `type: page` entry only). */
export function peerValues(
  peerId: string,
  want: Pick<WantSpec, 'appId' | 'type'>,
  manifest: Pick<AppManifest, 'containers' | 'noWebAddress' | 'provides' | 'metadata'>,
  meta: Pick<InstallMetadata, 'subdomain' | 'domain'>,
): PeerValues {
  const publicUrl = peerPublicUrl(manifest, meta);
  return {
    id: peerId,
    name: manifest.metadata.name || peerId,
    ...(publicUrl ? { public_url: publicUrl } : {}),
    ...(!want.appId && want.type === 'page' ? { page: pageOf(manifest) } : {}),
  };
}

/** A file's steps or remove: steps use `${peer.public_url}` (it runs again after a domain change). */
/**
 * The connect file a `connects` entry runs for its purpose: the one the entry names. Never another entry's file of the
 * same purpose (a link and a network entry for one app, or two entries of one type, may each have their own); an entry
 * that names none has none.
 */
export function connectFile(
  manifest: Pick<AppManifest, 'setups'>, want: Pick<WantSpec, 'setup'>, purpose: ConnectPurpose,
): SetupFile | undefined {
  if (!want.setup) return undefined;
  return manifest.setups.find((setup) => setup.name === want.setup && setup.for === purpose);
}

/** The entry's connect file uses `${peer.public_url}` (it runs again after a domain change). */
export function usesPublicUrl(manifest: Pick<AppManifest, 'setups'>, want: Pick<WantSpec, 'setup'>, purpose: ConnectPurpose): boolean {
  const file = connectFile(manifest, want, purpose);
  if (!file) return false;
  return /\$\{\s*peer\.public_url\s*\}/.test(JSON.stringify(file.steps));
}

/** The consumer's own values a connect file gets (`${app.*}`). */
export function consumerAppValues(
  appId: string, manifest: Pick<AppManifest, 'metadata'>, meta: Pick<InstallMetadata, 'subdomain' | 'domain'>,
): VariableContext['app'] {
  return {
    id: appId,
    name: manifest.metadata.name,
    subdomain: meta.subdomain,
    fqdn: `${meta.subdomain}.${meta.domain}`,
    url: `https://${meta.subdomain}.${meta.domain}`,
  } as VariableContext['app'];
}
