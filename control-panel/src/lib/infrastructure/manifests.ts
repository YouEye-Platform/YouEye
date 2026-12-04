/**
 * Infrastructure app manifests — ported from Spine's Go manifest.go
 * Defines all OCI and LXD apps deployed during `spine deploy`.
 */

import { OCIManifest, LXDContainerSpec } from './types';
import { SYSTEM_IMAGES } from './system-images';

/** `adminAddress` is Caddy's static incusbr0 address (`caddyAdminAddress`), never 0.0.0.0. */
export function caddyManifest(adminAddress: string): OCIManifest {
  return {
    name: 'caddy',
    displayName: 'Caddy',
    image: SYSTEM_IMAGES.caddy.image,
    containerName: SYSTEM_IMAGES.caddy.containerName,
    // --resume: auto-loads last config pushed via Admin API (saved to /config/caddy/autosave.json).
    // Falls back to default Caddyfile on first boot.
    // Both /data (TLS certs) and /config (autosave) are persisted on the host
    // so configuration survives container recreation (incus rebuild / redeploy).
    command: 'caddy run --config /etc/caddy/Caddyfile --adapter caddyfile --resume',
    ports: [
      { host: 80, container: 80, protocol: 'tcp' },
      { host: 443, container: 443, protocol: 'tcp' },
      // Admin API (2019) NOT exposed to host — CP accesses via container network
    ],
    environment: {
      // Bind the admin API to Caddy's static incusbr0 address only: the CP reaches
      // it there, and Caddy's NICs on app bridges never serve it.
      CADDY_ADMIN: adminAddress,
    },
    volumes: [
      // /data persists TLS certificates across container recreation
      { kind: 'bind', host: '/var/lib/youeye/caddy/data', container: '/data' },
      // /config persists autosave.json (Caddy's --resume config) across container recreation.
      // Without this, container recreation loses the API-pushed config and Caddy falls back
      // to the default Caddyfile (:80 file_server), breaking HTTPS.
      { kind: 'bind', host: '/var/lib/youeye/caddy/config', container: '/config' },
    ],
  };
}

export function piholeManifest(hostIP: string): OCIManifest {
  return {
    name: 'pihole',
    displayName: 'Pi-Hole',
    image: SYSTEM_IMAGES.pihole.image,
    containerName: SYSTEM_IMAGES.pihole.containerName,
    ports: [
      { host: 53, container: 53, protocol: 'tcp' },
      { host: 53, container: 53, protocol: 'udp' },
      // Web UI (port 80) NOT exposed — access via Caddy subdomain route
    ],
    environment: {
      TZ: 'America/New_York',
      // Do NOT set FTLCONF_webserver_api_password here. When that env var
      // is present, FTL v6 treats it as the permanent password override and
      // locks out `pihole setpassword` entirely (exits with code 5:
      // "set by environment variable"). This makes password changes through
      // CP impossible and breaks the resync recovery path. Instead, the
      // deployer calls `pihole setpassword` after the container is healthy
      // (see deployer.ts step 7).
      FTLCONF_dns_listeningMode: 'all',
      FTLCONF_webserver_port: '80',
    },
    volumes: [
      { kind: 'bind', host: '/var/lib/youeye/pihole/etc', container: '/etc/pihole' },
      { kind: 'bind', host: '/var/lib/youeye/pihole/dnsmasq', container: '/etc/dnsmasq.d' },
    ],
    // CRITICAL: pihole's port-53 proxy device is bound to the host's primary
    // LAN IP (see oci-deployer.ts:125-127). If the host's IP changes between
    // boots and Incus tries to autostart this container with the stale listen
    // address, the proxy device fails to bind and the container ends up in a
    // wedged state where every subsequent Incus operation against it hangs
    // forever — only a host reboot recovers it. So we explicitly disable
    // autostart for pihole and let Spine's host-IP-check goroutine start
    // it after verifying/fixing the proxy device on a stopped container.
    autostart: false,
  };
}

/**
 * `image` is the pin of the major the data's files belong to (postgres-major.ts, postgresPinForData): PostgreSQL never
 * starts on another major's files. The default, the newest pin, is only right for empty data.
 */
export function postgresManifest(password: string, image: string = SYSTEM_IMAGES.postgresql.image): OCIManifest {
  return {
    name: 'postgres',
    displayName: 'PostgreSQL',
    image,
    containerName: SYSTEM_IMAGES.postgresql.containerName,
    ports: [], // Internal only — no host exposure
    environment: {
      POSTGRES_USER: 'youeye',
      POSTGRES_DB: 'youeye',
      POSTGRES_PASSWORD: password,
      PGDATA: '/var/lib/postgresql/data',
    },
    volumes: [
      { kind: 'bind', host: '/var/lib/youeye/postgres/data', container: '/var/lib/postgresql/data' },
    ],
  };
}

/**
 * The local Incus alias of the Debian 12 image pinned in the System image
 * (Spine imports it at setup and after each System update).
 */
export const SYSTEM_BASE_IMAGE_ALIAS = 'youeye-debian-12';

export function uiContainerSpec(): LXDContainerSpec {
  return {
    name: 'ui',
    displayName: 'YouEye UI',
    containerName: 'youeye-ui',
    image: SYSTEM_BASE_IMAGE_ALIAS,
    bundledNode: true,
    appDir: '/opt/youeye-ui',
    port: 3000,
    volumes: [{ kind: 'bind', host: '/var/lib/youeye/ui-data', container: '/var/lib/youeye/ui-data' }],
  };
}

export function pointerContainerSpec(): LXDContainerSpec {
  return {
    name: 'pointer',
    displayName: 'YouEye AI service',
    containerName: 'youeye-pointer',
    image: SYSTEM_BASE_IMAGE_ALIAS,
    appDir: '/opt/pointer',
    port: 4001,
    entryFile: 'server.js',
    runtime: 'bun',
    deferStart: true,
    volumes: [{ kind: 'bind', host: '/var/lib/youeye/pointer/runtime', container: '/var/lib/pointer' }],
  };
}
