/**
 * A YouEye Name got after setup (Settings → Network → Get a YouEye Name) waits for the owner's Move.
 *
 * Until the box moves to the name, its certificate is kept apart (`tlsStorage.keepNamesCert`). The box's own
 * certificate (uploaded, Let's Encrypt, a DNS provider's), the TLS settings and Caddy stay as they are, and so do
 * renewals, bundle exports and an address change's rollback, which all read the box's own certificate. Maintenance
 * renews the kept certificate in place. The Move (a names-bundle address change) installs it as the box's
 * certificate and drops the kept copy (`namesBundleBeforeRestart`); releasing the name drops it too.
 *
 * The box's own certificate decides: when it is the name's (the Move happened), the kept copy no longer counts.
 */
import { tlsStorage, type StoredCert } from '@/lib/acme/storage';
import { settingsService } from '@/lib/settings';

/** Whether a certificate for this name goes to the kept slot: the box is set up and uses another address. */
export async function keepsNameApart(fqdn: string): Promise<boolean> {
  const settings = await settingsService.getRaw();
  return settings.setup_completed === true && settings.domain !== fqdn;
}

/** The certificate kept for a move to `fqdn`, while the box's own certificate is not that name's; else null. */
export async function keptForMove(fqdn: string): Promise<StoredCert | null> {
  const active = await tlsStorage.getCert();
  if (active?.domains.includes(fqdn)) return null;
  const kept = await tlsStorage.getKeptNamesCert();
  return kept?.domains.includes(fqdn) ? kept : null;
}

/** The name's certificate: the box's own when it is the name's, else the one kept for a move (or the box's own). */
export async function namesCertificateFor(fqdn: string): Promise<StoredCert | null> {
  return (await keptForMove(fqdn)) ?? tlsStorage.getCert();
}

/** Store a renewed Names certificate where the old one is: the kept slot while the name waits for its move. */
export async function storeNamesCertificate(cert: StoredCert): Promise<void> {
  const fqdn = cert.domains.find((domain) => !domain.startsWith('*.'));
  if (fqdn && await keptForMove(fqdn)) await tlsStorage.keepNamesCert(cert);
  else await tlsStorage.storeCert(cert);
}
