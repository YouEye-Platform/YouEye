/**
 * Shared constants for the market/engine subsystem.
 */

/**
 * DNS domain suffix for Incus container names.
 * Containers are reachable as `<name>.<CONTAINER_DOMAIN>` on the bridge network.
 * Defaults to "youeye" — set by Spine during `incus network create` via dns.domain.
 */
export const CONTAINER_DOMAIN = process.env.CONTAINER_DNS_DOMAIN || 'youeye';

/**
 * The port of an app's Docker API stand-in: Spine listens on `<app gateway>:2375` for apps whose record has
 * `exec:`, and answers the app's main container only. `${exec.docker_host}` is `tcp://<gateway>:2375`.
 */
export const APP_EXEC_PORT = 2375;
