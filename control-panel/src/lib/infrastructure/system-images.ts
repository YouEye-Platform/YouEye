/**
 * The images of the three core containers (Caddy, PostgreSQL, Pi-hole), pinned by digest.
 *
 * They ship with the Control Panel and change only with a System release: no Market source
 * can supply or replace them, and first deploy needs no Market.
 */

import { incusRequest } from '@/lib/incus/server';

export type SystemImageId = 'postgresql' | 'caddy' | 'pihole';

export interface SystemImage {
  version: string;
  /** Full image reference with its digest. */
  image: string;
  containerName: string;
}

/** One PostgreSQL major the system database can run on, pinned by digest (Alpine, multi-arch). */
export interface PostgresPin {
  major: number;
  version: string;
  image: string;
}

/**
 * The system database's images, one per major, oldest first. A box runs the pin of the major its files were made by
 * (`PG_VERSION`); only the System update's `move-postgres` step moves the files to a newer major. The newest is the
 * image for empty data: a fresh install starts on it.
 */
export const POSTGRES_PINS: readonly PostgresPin[] = [
  {
    major: 17,
    version: '17.10',
    image: 'docker.io/library/postgres@sha256:742f40ea20b9ff2ff31db5458d127452988a2164df9e17441e191f3b72252193',
  },
  {
    major: 18,
    version: '18.7',
    image: 'docker.io/library/postgres@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71',
  },
];

export const NEWEST_POSTGRES: PostgresPin = POSTGRES_PINS[POSTGRES_PINS.length - 1];

/** The pin of one major, if this release has one. */
export function postgresPinOfMajor(major: number): PostgresPin | undefined {
  return POSTGRES_PINS.find(pin => pin.major === major);
}

export const SYSTEM_IMAGES: Record<SystemImageId, SystemImage> = {
  caddy: {
    version: '2.11.4',
    image: 'docker.io/library/caddy@sha256:0c994536bddb66445885237f1a5dcc1916bccea922661c76b4e9fc24061f9b52',
    containerName: 'youeye-caddy',
  },
  pihole: {
    version: '2026.05.0',
    image: 'docker.io/pihole/pihole@sha256:70a9c11171ded2eee735d88c127996da209284a329d50f5ae59c06b861d401b3',
    containerName: 'youeye-pihole',
  },
  // The newest major: what a fresh install gets. A box with data runs the pin of its data's major
  // (postgres-major.ts, postgresPinForData).
  postgresql: {
    version: NEWEST_POSTGRES.version,
    image: NEWEST_POSTGRES.image,
    containerName: 'youeye-postgres',
  },
};

export const SYSTEM_IMAGE_IDS = Object.keys(SYSTEM_IMAGES) as SystemImageId[];

/**
 * Recorded on each container: the pinned image it was built from. The key names predate the
 * pins (the Market used to supply these images); they are kept so that containers deployed
 * before stay tracked.
 */
export const RECORDED_IMAGE_KEY = 'user.youeye.market.image';
export const RECORDED_VERSION_KEY = 'user.youeye.market.version';

/** Record the image a container was built from: its pin, or for PostgreSQL the pin of the major it runs. */
export async function recordSystemContainerImage(id: SystemImageId, pin?: { image: string; version: string }): Promise<void> {
  const { containerName } = SYSTEM_IMAGES[id];
  const { image, version } = pin ?? SYSTEM_IMAGES[id];
  const result = await incusRequest<Record<string, unknown>>(
    'PATCH',
    `/1.0/instances/${containerName}`,
    {
      config: { [RECORDED_IMAGE_KEY]: image, [RECORDED_VERSION_KEY]: version },
    },
    { timeout: 30_000 },
  );
  if (result.error) {
    throw new Error(`Failed to record the image of ${containerName}: ${result.error}`);
  }
}
