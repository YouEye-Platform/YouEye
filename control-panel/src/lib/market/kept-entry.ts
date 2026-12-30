import type { MarketApp } from './types';

/**
 * What the install dialog asks for when kept data is taken back: `kept`, the version it comes back in
 * (`GET /api/market/app/<id>/retained`), with the pictures the Market shows for the app. `offered` itself when that is
 * the same version from the same place, or when the answer named none.
 */
export function keptEntry(offered: MarketApp, kept: MarketApp | undefined): MarketApp {
  if (!kept || (kept.version === offered.version && kept.manifestDigest === offered.manifestDigest && kept.sourceId === offered.sourceId)) return offered;
  return { ...kept, icon: offered.icon, iconUrl: offered.iconUrl, iconDarkUrl: offered.iconDarkUrl };
}

/** Added by address or from a file: the owner's word is needed for its publisher. */
export function needsPublisherConsent(app: Pick<MarketApp, 'sourceId'>): boolean {
  return app.sourceId?.startsWith('direct:') === true || app.sourceId?.startsWith('file:') === true;
}
