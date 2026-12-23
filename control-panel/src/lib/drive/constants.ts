/**
 * Drive (youeye-drive): the household's files over SMB and WebDAV. The Control Panel makes and keeps its container
 * (its disks change with the people and the shared folders, as an app's do), writes its config and reaches its API.
 * The service itself is youeye-api's `drive` mode (api/internal/drive) from the Control Panel's own image, with
 * Samba's smbd.
 */

export const DRIVE_CONTAINER = 'youeye-drive';
/** Drive's folder on the box: its config, the Control Panel's token, its device store and Samba's state. Under
 * config/, so the box's own backups and an update's checkpoint keep it, and a restore brings it back. */
export const DRIVE_STATE_DIR = '/var/lib/youeye/config/drive';
/** Where Drive sees that folder. */
export const DRIVE_STATE_MOUNT = '/var/lib/youeye-drive';
/** The Control Panel's own Drive settings (who may use each shared folder, the limit new Homes get): never in the
 * folder Drive itself can write. */
export const DRIVE_SETTINGS_FILE = '/var/lib/youeye/config/drive-settings/settings.json';
export const DRIVE_CONFIG_FILE = 'config.json';
/** There while Drive has yet to read the config written last (never in the folder Drive itself can write). */
export const DRIVE_RELOAD_OWED_FILE = '/var/lib/youeye/config/drive-settings/reload-owed';
export const DRIVE_TOKEN_FILE = 'control-token';
/** Drive's key for the Control Panel's door (lib/drive/door.ts): its copy beside Drive's config, and the Control
 * Panel's own, which the door checks (never the copy in the folder Drive can write). */
export const DRIVE_DOOR_TOKEN_FILE = 'drive-door-token';
export const DRIVE_DOOR_TOKEN_PATH = '/var/lib/youeye/config/drive-settings/drive-door-token';
/** The Control Panel's port on its container address, where Drive's door is. */
export const DRIVE_DOOR_PORT = 3000;
/** The start command (Incus splits it on spaces): youeye-api, beside the image's Node.js. */
export const DRIVE_COMMAND = '/opt/app/.youeye-runtime/youeye-api drive';
export const DRIVE_DAV_PORT = 8090;
export const DRIVE_CONTROL_PORT = 8091;
/** Drive's own pages (the file manager in a browser), at `https://drive.<domain>` through Caddy. */
export const DRIVE_WEB_PORT = 8092;
/** Where office apps reach Drive (WOPI), each through its own doorway: DRIVE_WOPI_PORT at its network's gateway. */
export const DRIVE_WOPI_SERVICE_PORT = 8093;
export const DRIVE_SUBDOMAIN = 'drive';
/** Drive's pages sign people in with YouEye ID as this client; its secret is a file in Drive's folder. */
export const DRIVE_CLIENT_ID = 'youeye-drive';
export const DRIVE_CLIENT_SECRET_FILE = 'identity-client-secret';
/** The Control Panel's own copy of that secret. */
export const DRIVE_CLIENT_SECRET_PATH = '/var/lib/youeye/config/drive-settings/identity-client-secret';
/** The key Drive's server shows the dashboard to read a person's header (made once, kept here; the dashboard is told
 * only its SHA-256). */
export const DRIVE_HEADER_KEY_PATH = '/var/lib/youeye/config/drive-settings/header-key';
/** The dashboard's port on the box's network, which Drive's server reaches for the header. */
export const DASHBOARD_PORT = 3000;
export const DRIVE_SMB_PORT = 445;
/** The network rules of Drive's NIC: Caddy reaches WebDAV and the pages, the Control Panel Drive's API; out only to
 * YouEye ID (the pages' sign-in) and the dashboard (the header). */
export const DRIVE_ACL = 'ye-drive';
/** A person's Home: one custom volume each, on internal storage. */
export const HOME_POOL = 'default';
export const HOME_VOLUME_PREFIX = 'ye-home-';
/** Where Drive finds the volumes (api/internal/drive MountRoot). */
export const DRIVE_MOUNT_ROOT = '/drive';
/** A person's own uid (their Home's owner): kept on their Home, unique on the box (api/internal/drive). */
export const PERSON_UID_MIN = 20000;
export const PERSON_UID_MAX = 59999;
export const DRIVE_CONFIG_SCHEMA = 'youeye.drive.config.v1';
/** Memory Drive may use: Samba runs one process per connected computer. */
export const DRIVE_MEMORY = '512MiB';
