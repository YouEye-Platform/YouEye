/**
 * The last step of applying a saved Name to a running box (POST /api/tls/youeye-names/apply, and the same change
 * finished by the box itself after it stopped half-way: lib/reconfigure/recovery.ts): once the server address change
 * has moved everything, the bundle's install identity becomes the box's and the Names state records the name, before
 * the Control Panel restarts.
 */
import { tlsStorage } from '@/lib/acme/storage';
import { applyBundleIdentity, type NamesBundle } from './bundle';
import { validateCertificateMaterial } from './certificate';
import { getCurrentCertificate } from './client';
import type { InstallIdentity } from './identity';
import { writeNamesLifecycleState } from './state';

export function namesBundleBeforeRestart(
  bundle: NamesBundle,
  identity: InstallIdentity,
  onInstalled: () => void = () => undefined,
): () => Promise<void> {
  return async () => {
    await applyBundleIdentity(bundle);
    const activeCertificate = await tlsStorage.getCert();
    if (!activeCertificate) throw new Error('Imported certificate state is missing after reconfigure.');
    const validatedCertificate = validateCertificateMaterial({
      certificateChain: activeCertificate.certPem,
      privateKeyPem: activeCertificate.keyPem,
      fqdn: bundle.fqdn,
    });
    const brokerCertificate = await getCurrentCertificate(bundle.name, identity);
    const activatedAt = new Date().toISOString();
    await writeNamesLifecycleState({
      schemaVersion: 1,
      service: bundle.service,
      name: bundle.name,
      fqdn: bundle.fqdn,
      status: 'healthy',
      provisioning: null,
      termsVersion: bundle.consent.termsVersion,
      certificateTransparencyAcceptedAt: bundle.consent.certificateTransparencyAcceptedAt,
      certificate: {
        fingerprint: validatedCertificate.fingerprint,
        provider:
          brokerCertificate?.fingerprint === validatedCertificate.brokerFingerprint
            ? brokerCertificate.provider
            : bundle.certificate.provider,
        issuedAt: validatedCertificate.issuedAt,
        expiresAt: validatedCertificate.expiresAt,
      },
      lastBrokerContactAt: activatedAt,
      lastHeartbeatAt: null,
      nextCheckAt: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
      lastError: null,
    });
    // A name got in Settings has moved in: its kept copy is now the box's own certificate.
    await tlsStorage.dropKeptNamesCert();
    try { onInstalled(); } catch { /* progress only: the requester may be gone */ }
  };
}
