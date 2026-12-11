/**
 * The local Incus alias of the Debian image pinned in the System image. Spine imports it at setup and after each
 * System update; YouEye's own containers and native Market apps are made from it, and a System update (the core) or
 * an app's next update (a native app) moves a container made from an older one onto it.
 *
 * No imports: the app format's compiler, which also runs in the browser, reads it.
 */
export const SYSTEM_BASE_IMAGE_ALIAS = 'youeye-debian';

/** The alias's name before 0.7.0, deleted by the image prune once the new one exists. */
export const LEGACY_SYSTEM_BASE_IMAGE_ALIAS = 'youeye-debian-12';
