/** What the owner is shown of an app file before agreeing to it: the app, what it uses, and its setup files. */
import type { AppManifest } from './types';
import { signsOutWithAccount } from './signs-out';

export function appFilePreview(manifest: AppManifest) {
  return {
    app: {
      id: manifest.metadata.id,
      name: manifest.metadata.name,
      description: manifest.metadata.description,
      icon: manifest.metadata.icon,
      iconUrl: manifest.metadata.iconUrl,
      category: manifest.metadata.category,
      integration: manifest.integration,
      version: manifest.version,
      website: manifest.metadata.website,
      developer: manifest.metadata.developer,
      signsOutWithAccount: signsOutWithAccount(manifest),
      images: manifest.containers.filter((container) => container.type === 'oci').map((container) => container.image),
    },
    capabilities: {
      sso: !!manifest.sso,
      sharedPostgres: manifest.database?.mode === 'shared',
      containers: manifest.containers.length,
      notifications: manifest.capabilities?.notifications,
      smtp: manifest.capabilities?.smtp,
    },
    setups: manifest.setups.map((setup) => ({ name: setup.name, for: setup.for })),
  };
}
