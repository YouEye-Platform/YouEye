/**
 * Spine API Client
 * 
 * Communicates with Spine via Unix socket for:
 * - PAM authentication
 * - System status
 * - Updates
 */

import http from 'http';
import type { BackupEncryption, BackupSourceIdentity, SpineBackupStatus } from '@/lib/backup/types';
import type { SpineUsage, UsageRange } from '@/lib/usage/types';

/** Spine's socket inside `youeye-control`: Spine's proxy device listens here (corepart.SpineSocket). */
export const SPINE_SOCKET = '/run/youeye/youeye.sock';
const UNREACHABLE_SOCKET_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK']);

/**
 * The request did not get Spine's answer: the socket is not there or refused (`ENOENT`, `ECONNREFUSED`, `ENOTSOCK`),
 * closed before Spine answered, or Spine did not answer within the request's limit (`ETIMEDOUT`). Spine did not
 * refuse anything; what it did with the request is not known.
 */
export class SpineTransportError extends Error {
  constructor(
    message: string,
    public readonly code: string | undefined,
    public readonly socketPath: string,
  ) {
    super(message);
    this.name = 'SpineTransportError';
  }
}

interface SpineAuthResponse {
  authenticated: boolean;
  username: string;
  groups: string[];
}

interface SpineVersionResponse {
  /** The binary's own baked value (a build name up to 0.6.12, the line from 0.6.13). Never shown. */
  version: string;
  service: string;
  /** The installed release's version (Spine from 0.6.12 on); what callers show and compare. */
  release?: string;
  /** The git tree this Spine binary was built from (from 0.6.12 builds on). */
  source_tree?: string;
}

export interface SpineRuntimeCapabilities {
  spine_update: boolean;
  system_update: boolean;
  incus_update: boolean;
  control_update: boolean;
  ui_update: boolean;
  app_update: boolean;
  image_update: boolean;
  recovery: boolean;
  health: boolean;
}

export interface SpineRuntimeStatus {
  kind: 'mutable-host' | 'appliance-image';
  manifest_valid: boolean;
  repair_required: boolean;
  error_code?: string;
  image_version?: string;
  build_id?: string;
  source_tree?: string;
  architecture?: string;
  firmware_mode?: string;
  disk_layout_version?: number;
  recovery_version?: string;
  artifact_kind?: 'production' | 'stable' | 'beta' | 'development' | 'test';
  capabilities: SpineRuntimeCapabilities;
}

export interface SpinePersistentStatus {
  available: boolean;
  lifecycle?: 'unconfigured' | 'configured' | 'repair-required' | 'factory';
  state_schema_version?: number;
  data_schema_version?: number;
  disk_layout_version?: number;
  compatibility: { state: string; data: string; compatible: boolean; repair_required: boolean };
  slots: {
    current: string;
    current_image_version: string;
    previous?: string;
    previous_image_version?: string;
    candidate?: string;
    candidate_image_version?: string;
  };
  transaction_stage?: string;
  target_image_version?: string;
  recovery_version?: string;
  error_code?: string;
}

export interface SpineRemoteAccessKey {
  id: string;
  fingerprint: string;
  type: string;
  bits?: number;
  comment?: string;
  source: string;
  added_at: string;
}

export interface SpineRemoteAccessKeysResponse {
  schema: 'youeye.appliance.ssh-keys.v1';
  keys: SpineRemoteAccessKey[];
  root_password_locked: boolean;
}

export interface SpineConsoleAccount {
  user_id: string;
  /** Host login name; chosen once by Spine, never follows a YouEye ID rename. */
  username: string;
  admin: boolean;
  locked: boolean;
  has_password: boolean;
}

/** Console access: the admins' host accounts (never a hash). */
export interface SpineConsoleStatus {
  accounts: SpineConsoleAccount[];
  root_password_set: boolean;
  password_ssh: boolean;
  ssh_scope?: string;
  owner_reset_pending: boolean;
  /**
   * After how many minutes without a key press the box's own screen turns off (the value in force: 10 when unset,
   * 0 = never). An older Spine has no such setting and leaves it out.
   */
  screen_off_after_minutes?: number;
}

/** An IPv4 setting of the box's wired adapter: `address` is `a.b.c.d/nn`. */
export interface SpineIpv4Setting {
  mode: 'dhcp' | 'static';
  address?: string;
  gateway?: string;
  dns?: string;
}

/** What `PUT /api/appliance/network` takes: DHCP, or a fixed address with its gateway and one DNS server. */
export type SpineIpv4Request = { mode: 'dhcp' } | { mode: 'static'; address: string; gateway: string; dns: string };

/**
 * A change of the box's network setting. It is applied, checked and the box's services moved, then it waits for Keep
 * (until `keep_by`); `kept`, `undone` and `failed` are final (`failed`: the new setting failed its checks and the
 * previous one is back; `undone`: not kept in time, Undo pressed, the move failed or the box restarted before Keep).
 */
export type WiFiNetwork = { ssid: string; security: string; signal: number };
export type WiFiJoin = { ssid: string; security: string; password: string };
/** `busy`: nothing was looked for, as another scan or a network change has the radio. */
export type WiFiScan = { state: "ready" | "busy" | "blocked" | "scan-failed" | "no-networks" | "no-radio"; networks?: WiFiNetwork[] };

export interface SpineNetworkChange {
  wifi?: boolean;
  wifi_both_slots?: boolean;
  schema: 'youeye.network-change.v1';
  id: string;
  phase: 'applying' | 'checking' | 'moving' | 'waiting_keep' | 'kept' | 'undoing' | 'undone' | 'failed';
  requested: SpineIpv4Setting;
  previous: SpineIpv4Setting;
  /** The box's IPv4 before the change. */
  previous_address?: string;
  /** The box's IPv4 once the new setting is applied (with DHCP known only after it is applied). */
  new_address?: string;
  /** RFC 3339, set while it waits for Keep. */
  keep_by?: string;
  error_code?: string;
  /** Spine's plain English reason, shown when the Control Panel has no words of its own for `error_code`. */
  detail?: string;
  requested_by?: string;
  started_at: string;
  updated_at: string;
}

export interface SpineHostNetworkStatus {
  schema: 'youeye.host-network-status.v1';
  phase: 'starting' | 'checking' | 'ready' | 'needs_attention';
  adapter?: string;
  kind: 'ethernet' | 'wifi';
  ssid?: string;
  ipv4_mode: 'dhcp' | 'static';
  ipv4_address?: string;
  error_code?: string;
  detail?: string;
  updated_at?: string;
  wifi_supported: boolean;
  can_configure_locally: boolean;
  /** Live prefix length of the box's address (24). The fields below are left out by a Spine that can't change it. */
  ipv4_prefix?: number;
  /** Live default gateway. */
  ipv4_gateway?: string;
  /** The live DNS server the box uses. */
  ipv4_dns?: string;
  /** The saved setting: present on a Spine that can change the box's address. */
  saved_ipv4?: SpineIpv4Setting;
  /** The last change (absent when none was ever made). */
  change?: SpineNetworkChange;
}

/** A USB device plugged into the box (Spine `hostdevices.USBDevice`). */
export interface SpineUsbDevice {
  /** The kernel's name for the port it is plugged into (`1-1.4`): changes when it moves to another port. */
  id: string;
  vendor_id: string;
  product_id: string;
  manufacturer?: string;
  product?: string;
  serial?: string;
  bus: number;
  device: number;
  /** Its serial ports, by their stable name under /dev/serial/by-id. */
  serial_ports: string[];
}

export interface SpineLeftoverInstancePath {
  /** `absent`: nothing was at the path. `removed`: what was there is gone (after `unmounted` unmounts). */
  state: 'absent' | 'removed';
  path?: string;
  unmounted?: number;
}

/** What `POST /api/appliance/incus/stopped-instance-root` did: `clean`, or `released` after `unmounted` unmounts. */
export interface SpineStoppedInstanceRoot {
  state: 'clean' | 'released';
  path?: string;
  unmounted?: number;
}

/**
 * What `POST /api/appliance/incus/rebase` did: `current` when the container already ran on the base image the System
 * image pins, `rebased` when its root was moved onto it (`from` and `to` are image fingerprints, `release` the
 * Debian release it runs now).
 */
export interface SpineContainerRebase {
  state: 'current' | 'rebased';
  name: string;
  from?: string;
  to: string;
  release?: string;
}

export interface SpineUsbDevices {
  schema: 'youeye.usb-devices.v1';
  devices: SpineUsbDevice[];
}

/** What `GET /api/appliance/dns-check` found (an older Spine has no such route and answers 404). */
export type SpineDnsCheckResult = 'ok' | 'private-answer-dropped' | 'no-answer' | 'wrong-address' | 'unavailable';

export interface SpineDnsAnswer {
  rcode?: string;
  addresses: string[];
  /** `timeout`, `unreachable`, `malformed`, `http-<status>`: the server gave no answer. */
  error?: string;
}

export interface SpineDnsCheck {
  schema: 'youeye.dns-check.v1';
  result: SpineDnsCheckResult;
  /** With `unavailable`: `no-domain`, `domain-not-checkable`, `no-resolver`, `resolver-unreachable`. */
  reason?: string;
  domain?: string;
  expected_address?: string;
  /** The DNS servers the host got from its network (DHCP or the static profile). */
  resolvers: string[];
  names: Array<{
    name: string;
    result: SpineDnsCheckResult;
    public: SpineDnsAnswer & { source?: string };
    resolvers: Array<SpineDnsAnswer & { resolver: string; result: SpineDnsCheckResult }>;
  }>;
  checked_at: string;
}

/** The pool's and the disks' health (Spine `GET /api/appliance/disk`, contracts/spine-cp/disk-health.json). */
export type SpineDiskLevel = 'ok' | 'warning' | 'error' | 'critical';

export interface SpineDiskReason {
  /** Stable (worded by the Control Panel); `text` is Spine's English line. */
  code: string;
  level: SpineDiskLevel;
  value?: number;
  state?: string;
  text: string;
}

/** One file system's room (Spine `GET /api/appliance/space`, contracts/spine-cp/host-space.json); df's numbers. */
export interface SpineHostSpaceArea {
  name: 'state' | 'system' | 'data' | string;
  /** The mount point, or the pool's name for Data. */
  path: string;
  total_bytes: number;
  used_bytes: number;
  /** Every free block, root's reserve included (Spine writes State as root). */
  free_bytes: number;
  /** What an ordinary process may still write (df's Avail). */
  available_bytes: number;
  /** Set when the area could not be read; its numbers are zero then. */
  error?: string;
}

export interface SpineHostSpace {
  schema: 'youeye.host-space.v1';
  read_at: string;
  areas: SpineHostSpaceArea[];
}

/** Drive's older versions mounted for youeye-drive (Spine `/api/appliance/drive-versions`, contracts/spine-cp/drive-versions.json). */
export interface SpineDriveVersionsVolume {
  pool: string;
  volume: string;
  snapshots: string[];
  /** In a request: the volume's mounts stay as they are (its snapshots could not be read just now). */
  keep?: true;
}

export interface SpineDriveVersions {
  schema: 'youeye.drive-versions.v1';
  /** The host folder youeye-drive has as its `versions` device. */
  root: string;
  mounted: SpineDriveVersionsVolume[];
  problems?: string[];
}

/** How much room each custom volume's snapshots take (Spine `GET /api/appliance/storage/snapshot-use`). */
export interface SpineSnapshotUse {
  schema: 'youeye.snapshot-use.v1';
  read_at: string;
  volumes: Array<{ pool: string; volume: string; snapshot_bytes: number }>;
  problems?: string[];
}

export interface SpineDiskHealth {
  schema: 'youeye.disk-health.v1';
  read_at: string;
  level: SpineDiskLevel;
  /** Set when the pool could not be read (the rest says nothing then). */
  error?: string;
  pool: {
    name: string;
    state: string;
    level: SpineDiskLevel;
    reasons: SpineDiskReason[];
    read_errors: number;
    write_errors: number;
    checksum_errors: number;
    data_errors: number;
    size_bytes: number;
    alloc_bytes: number;
    scrub: {
      state: 'never' | 'running' | 'paused' | 'finished' | 'cancelled';
      started_at?: string;
      finished_at?: string;
      progress?: number;
      repaired_bytes: number;
      errors: number;
      next_due?: string;
    };
    trim: {
      state: 'never' | 'running' | 'paused' | 'cancelled' | 'complete' | 'unsupported';
      completed_at?: string;
      next_due?: string;
    };
  };
  disks: Array<{
    device: string;
    name: string;
    kind: 'nvme' | 'ata' | 'other';
    model?: string;
    serial?: string;
    firmware?: string;
    size_bytes?: number;
    readable: boolean;
    /** Why the health can't be read: virtual, pass-through-refused, unsupported, not-found, open-failed, read-failed (the disk answered with an error). */
    not_readable?: string;
    not_readable_detail?: string;
    level: SpineDiskLevel;
    reasons: SpineDiskReason[];
    temperature_c?: number;
    percent_used?: number;
    available_spare?: number;
    available_spare_threshold?: number;
    power_on_hours?: number;
    unsafe_shutdowns?: number;
    media_errors?: number;
    data_written_bytes?: number;
    critical_warning?: number;
    smart_status?: 'passed' | 'failing';
    reallocated_sectors?: number;
    pending_sectors?: number;
    offline_uncorrectable?: number;
    reported_uncorrectable?: number;
  }>;
}

/** The interface apps on the home network join (Spine `hostdevices.LANParent`). */
export interface SpineLanParent {
  schema: 'youeye.lan-parent.v1';
  /** `unknown`: Spine could not read the routes (try again); before 0.6.21, `none` then. */
  kind: 'wired' | 'wireless' | 'none' | 'unknown';
  interface?: string;
  address?: string;
  gateway?: string;
  /**
   * The prefix length of `address` (24 for a /24 home network), from 0.10.0; absent from an older Spine or when the
   * address list could not be read: the home network is unknown then.
   */
  prefix?: number;
  detail?: string;
  /** The wired network cards that have no link now, from 0.12.0; absent when there is none or from an older Spine. */
  without_link?: string[];
}

/** One file of a diagnostics report, as its preview shows it (Spine `supportreport.PreviewFile`). */
export interface SpineSupportReportFile {
  path: string;
  title: string;
  bytes: number;
  original_bytes: number;
  truncated: boolean;
  error?: string;
  duration_ms: number;
  preview: string;
  preview_truncated: boolean;
}

/** A built diagnostics report (`POST /api/support/report`, schema `youeye.support-report.v1`). */
export interface SpineSupportReportBuilt {
  id: string;
  size_bytes: number;
  file_name: string;
  expires_at: string;
  preview: {
    manifest: { schema: string; generated_at: string; total_bytes: number; total_cap_bytes: number; truncated: boolean; duration_ms: number };
    redaction: { schema: string; replaced: Record<string, number>; known_terms: Record<string, number>; rules: string[] };
    files: SpineSupportReportFile[];
  };
}

export interface SpineStatusResponse {
  spine: {
    version: string;
  };
  incus: {
    version: string;
  };
  control_panel: {
    status: string;
    version?: string;
  };
  ui?: {
    status: string;
    installed: boolean;
    enabled: boolean;
    version?: string;
    ip?: string;
    sso_configured?: boolean;
  };
  host: {
    os: string;
  };
  runtime: SpineRuntimeStatus;
  persistent_state?: SpinePersistentStatus;
  runtime_warning?: string;
}

export interface SpineMetricsResponse {
  hostname: string;
  primary_ip: string;
  os: string;
  kernel: string;
  uptime: string;
  load_average?: string;
  cpu: {
    cores: number;
    model: string;
    usage_percent?: string;
  };
  memory: {
    total_mb: number;
    used_mb: number;
    free_mb: number;
  };
  disk: {
    total_gb: number;
    used_gb: number;
    free_gb: number;
  };
}

interface SpineUpdateStatus {
  attempt_id?: string;
  authority?: 'spine';
  component: string;
  status: string;
  progress: number;
  message: string;
  version_before?: string;
  version_after?: string;
  error?: string;
  started_at?: string;
  updated_at: string;
}

export interface CoreUpdateStatus {
  schema: 'youeye.core-status.v1';
  managed: boolean;
  /** The box's repository and channel from the host-owned release policy. */
  selection?: { repository: string; channel: string };
  installed?: {
    manifest_sha256: string;
    /** `version` is what the box shows; releases are ordered by line and `sequence`. */
    release: { version: string; tag: string; sequence: number; source_tree: string };
    members?: { role: string; source_tree: string; sha256: string }[];
    accepted_at: string;
    machine_bound: boolean;
    payload_observation: 'not-observed';
  };
  transaction?: { request_id: string; manifest_sha256: string; phase: string; restart_required: boolean; activation_requested: boolean; target_version: string;
    /** The release the request started from (Spine 0.6.22 and later). */
    from_version?: string; complete: boolean; steps: { name: string; state: string; action_state?: string; stage?: string; code?: string; effect_state?: string;
    /** Why the step failed, as one short line from Spine. Present only for a `failed` step, or for a `started` step
     * whose outcome is uncertain (phase `needs-recovery`) when its action recorded an error, and for a finished
     * `move-postgres` (what became of the system database: "moved …" or "kept PostgreSQL n: why"). */
    evidence?: string;
    /** With `code` `app_unsettled`: the id of the app whose last start or stop had not finished, so nothing was
     * installed. `app_name` is added by the Control Panel's own status route. */
    app?: string; app_name?: string }[]; error?: string;
    /** Once recovery owns the request, `steps` is the recovery graph; this is the apply step that stopped the update
     * (`failed`, or `started` with an uncertain outcome) and its reason, if Spine has one. `code` is
     * `no_host_address` (with `minutes`, a whole number as text) when the box had no network address after the
     * update's restart. */
    stopped_step?: { name: string; state: string; evidence?: string; code?: string; minutes?: string } };
}

export interface SpineAppLogs {
  app: string;
  lines: number;
  redacted: true;
  containers: { container: string; role: string; text: string; error?: string }[];
}

export interface CoreUpdateCandidate {
  release: { version: string; tag: string; sequence: number; source_tree?: string };
  manifest_sha256: string;
  restart_required: boolean;
  /** The channel head is older than the installed version; the box waits for it to catch up. */
  behind?: boolean;
  message?: string;
  /** A request for this release moves the system database when that is due (it installs something). */
  postgres_move?: boolean;
  /** The channel's release can't be installed as an update from this box: back up, install it from its installer, restore. */
  reinstall_required?: boolean;
}
export interface CoreUpdateRequest { request_id: string; command_id: string; manifest_sha256: string }
export type CoreUpdateAction = 'stage' | 'activate' | 'resume' | 'recover' | 'cancel';
export interface CoreUpdateActionResult {
  request_id: string; manifest_sha256: string; phase: string;
  control: { request_id: string; command_id: string; state: string };
}

/** An app's Docker API stand-in, as the Control Panel registers it with Spine. */
export interface SpineAppExecRegistration {
  appId: string;
  installationId?: string;
  /** The app's Incus bridge; Spine listens on its gateway address. */
  network: string;
  /** The instance allowed to call the stand-in. */
  main: string;
  /** The manifest's `exec:` names → Incus instances. */
  sidecars: Record<string, string>;
}

export interface SpineAppExecStatus extends SpineAppExecRegistration {
  gateway: string;
  address: string;
  listening: boolean;
  error?: string;
}

export interface SpineReleaseChannel {
  repository: string;
  channel: string;
  installed_version?: string;
  /** After a repository switch: the YouEye version the new channel offers. */
  head_version?: string;
}

export interface SpineReleaseIndex {
  repository: string;
  channel: string;
  index: unknown;
  index_sha256: string;
}

/**
 * Spine's release notes answer: the lines of the channel's notes.json (newest first), or none; `unavailable` when
 * Spine has no copy and the release host failed. Read with lib/releases/release-notes.ts.
 */
export interface SpineReleaseNotes {
  repository?: string;
  channel?: string;
  published_at?: string;
  fetched_at?: string;
  lines: unknown[];
  unavailable?: boolean;
}

/** Console access calls run inside identity requests; never hold one for long. */
const CONSOLE_TIMEOUT_MS = 15_000;
/** Spine answers a network change, Keep or Undo at once and does the work in the background. */
const NETWORK_CHANGE_TIMEOUT_MS = 30_000;
const DNS_CHECK_TIMEOUT_MS = 25_000;

/** Spine's household access pass over one shared folder. */
export interface SharedFolderAccessStatus {
  pool: string;
  volume: string;
  remove: boolean;
  state: 'running' | 'done' | 'failed' | 'waiting' | 'none';
  files: number;
  changed: number;
  errors: number;
  error?: string;
  /** When Incus made the volume the pass was asked for. */
  volume_created_at?: string;
  started_at?: string;
  ended_at?: string;
}

export interface SpineContainerLogs {
  name: string;
  /** `console`: what an image's program writes; `journal`: a Debian container's system log. */
  source: 'console' | 'journal';
  lines: number;
  redacted: boolean;
  text: string;
  /** Why there is no text. */
  reason?: 'no-log' | 'stopped' | 'unreadable';
  detail?: string;
}

export class SpineAPIError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code?: string,
    public readonly response?: Record<string, unknown>,
    /** The answer's headers (Spine's rate limits put their reset time there). */
    public readonly headers?: Record<string, string | string[] | undefined>,
  ) {
    super(message);
    this.name = 'SpineAPIError';
  }
}

interface SpinePostgresCredentials {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
}

interface SpinePiholeCredentials {
  password: string;
}

/**
 * How long a System update action (stage, activate, resume, recover, cancel) waits for Spine's answer. Spine itself
 * waits up to 90 s for a gap in the pruning of finished updates before it stages or cancels
 * (spine/internal/api/core_update_actions.go, coreActionPruneWait); with the default 60 s the Control Panel gave up
 * first and showed an error for a request that Spine staged a moment later.
 */
export const CORE_UPDATE_ACTION_TIMEOUT_MS = 150_000;

/**
 * How long the start of a backup archive step (`/api/backup/run`) waits for Spine's answer. Spine waits up to 90 s
 * to admit the step when a System update or a Control Panel restart holds the admission gate at that moment
 * (spine/internal/systemupdate/core_lifecycle.go, OrdinaryAdmissionWait), so the wait here is that plus the default
 * 60 s for the start itself (the archive is then made in the background and polled).
 */
export const ARCHIVE_STEP_TIMEOUT_MS = 150_000;

/**
 * How long a backup or restore step waits in which Spine does the whole work before it answers: the archive
 * restore, the restore's volume, Incus prepare and import steps, and the drive store and import, whose time grows
 * with the data. Spine ends such a step itself after 6 hours (spine/internal/backup/step.go, StepCeiling) and
 * answers with an error, so this is that plus 15 minutes for its commands to stop and its cleanup: the Control
 * Panel, which holds the lifecycle lock and the backup operation lock meanwhile, always ends too, also when Spine
 * hangs. Spine stops the step's commands when the Control Panel hangs up.
 */
export const BACKUP_STEP_TIMEOUT_MS = 6 * 60 * 60_000 + 15 * 60_000;
/** An image load (Spine checks every layer, writes the root filesystem and imports it): a 1 GiB image takes minutes. */
export const IMAGE_LOAD_TIMEOUT_MS = 30 * 60_000;

export class SpineClient {
  private readonly socketPath: string;

  constructor(socketPath: string | undefined = process.env.SPINE_SOCKET) {
    this.socketPath = socketPath?.trim() || SPINE_SOCKET;
  }

  private async request<T>(
    path: string,
    method: string = 'GET',
    body?: Record<string, unknown>,
    timeoutMs: number = 60000,
  ): Promise<T> {
    try {
      return await this.requestOnSocket<T>(this.socketPath, path, method, body, timeoutMs);
    } catch (error) {
      if (error instanceof SpineTransportError && UNREACHABLE_SOCKET_CODES.has(error.code || '')) {
        // The same message as ever, and still a transport error for a caller that asks (the backup's drive store).
        throw new SpineTransportError(
          `Control Panel could not reach the Spine API through its socket (${this.socketPath}): ${error.message}`,
          error.code,
          this.socketPath,
        );
      }
      throw error;
    }
  }

  private async requestOnSocket<T>(
    socketPath: string,
    path: string,
    method: string,
    body: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const options: http.RequestOptions = {
        socketPath,
        path: path,
        method: method,
        headers: {
          'Content-Type': 'application/json',
        },
      };

      const req = http.request(options, (res) => {
        let data = '';
        
        res.on('data', (chunk) => {
          data += chunk;
        });

        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (res.statusCode && res.statusCode >= 400) {
              reject(new SpineAPIError(
                parsed.message || parsed.error || `Request failed with status ${res.statusCode}`,
                res.statusCode,
                parsed.code,
                parsed as Record<string, unknown>,
                res.headers,
              ));
            } else {
              resolve(parsed as T);
            }
          } catch {
            // An answer that is not JSON: Go's own 404 for a route this Spine does not have, among others.
            if (res.statusCode && res.statusCode >= 400) {
              reject(new SpineAPIError(`Request failed with status ${res.statusCode}: ${data.trim().slice(0, 200)}`, res.statusCode));
            } else {
              reject(new Error(`Failed to parse response: ${data}`));
            }
          }
        });
      });

      req.on('error', (err: NodeJS.ErrnoException) => {
        reject(new SpineTransportError(`Spine API transport error: ${err.message}`, err.code, socketPath));
      });

      // Set timeout — 60s for longer operations like UI SSO setup.
      if (timeoutMs > 0) {
        req.setTimeout(timeoutMs, () => {
          req.destroy();
          reject(new SpineTransportError('Request timeout', 'ETIMEDOUT', socketPath));
        });
      }

      if (body) {
        req.write(JSON.stringify(body));
      }

      req.end();
    });
  }

  /**
   * Build a diagnostics report. Spine collects, redacts and caps it, keeps the file in /run for 15 minutes
   * and answers its preview; `supportReportFile` downloads it. A build takes seconds; the limit is generous.
   */
  async buildSupportReport(): Promise<SpineSupportReportBuilt> {
    return this.request('/api/support/report', 'POST', undefined, 200_000);
  }

  /** The .tar.gz a `buildSupportReport` made (at most 20 MB), or a SpineAPIError 404 once it has expired. */
  async supportReportFile(id: string): Promise<{ data: Buffer; fileName: string }> {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new SpineAPIError('unknown diagnostics report', 404);
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.socketPath, path: `/api/support/report/${id}`, method: 'GET' }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 24 * 1024 * 1024) { req.destroy(); reject(new Error('diagnostics report is larger than its cap')); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const data = Buffer.concat(chunks);
          if ((res.statusCode ?? 500) >= 400) {
            let message = `Request failed with status ${res.statusCode}`;
            try { message = (JSON.parse(data.toString('utf8')) as { error?: string }).error || message; } catch { /* not JSON */ }
            reject(new SpineAPIError(message, res.statusCode ?? 500));
            return;
          }
          const disposition = String(res.headers['content-disposition'] ?? '');
          const fileName = /filename="(youeye-report-[0-9-]+\.tar\.gz)"/.exec(disposition)?.[1] ?? 'youeye-report.tar.gz';
          resolve({ data, fileName });
        });
      });
      req.on('error', (err: NodeJS.ErrnoException) => reject(new SpineTransportError(`Spine API transport error: ${err.message}`, err.code, this.socketPath)));
      req.setTimeout(60_000, () => { req.destroy(); reject(new SpineTransportError('Request timeout', 'ETIMEDOUT', this.socketPath)); });
      req.end();
    });
  }

  /**
   * Health check
   */
  async health(timeoutMs?: number): Promise<{ status: string }> {
    return this.request('/api/health', 'GET', undefined, timeoutMs);
  }

  /**
   * Get Spine version
   */
  async version(): Promise<SpineVersionResponse> {
    return this.request('/api/version');
  }

  /**
   * Get system status
   */
  async status(): Promise<SpineStatusResponse> {
    return this.request('/api/status');
  }

  /**
   * Get host metrics
   */
  async getMetrics(): Promise<SpineMetricsResponse> {
    return this.request('/api/metrics');
  }

  /**
   * Verify PAM authentication
   */
  async verifyAuth(username: string, password: string): Promise<SpineAuthResponse> {
    return this.request('/api/auth/verify', 'POST', { username, password });
  }

  /**
   * Get current update status from Spine's status file
   */
  async getUpdateStatus(): Promise<SpineUpdateStatus> {
    return this.request('/api/update/status');
  }

  /** The box's release channel (host-owned policy; the repository never changes). */
  async getReleaseChannel(): Promise<SpineReleaseChannel> {
    return this.request('/api/releases/channel');
  }

  /**
   * Ask Spine to follow another channel and, with repository, another
   * repository (Spine reads its channel index first and may refuse).
   */
  async setReleaseChannel(channel: string, repository?: string): Promise<SpineReleaseChannel> {
    return this.request('/api/releases/channel', 'PUT', repository === undefined ? { channel } : { channel, repository });
  }

  /** The channel index of the box's channel, fetched and cached by Spine. */
  async getReleaseIndex(): Promise<SpineReleaseIndex> {
    return this.request('/api/releases/index');
  }

  /** The release notes of the box's channel, fetched and kept by Spine (docs/release-notes.md). */
  async getReleaseNotes(): Promise<SpineReleaseNotes> {
    return this.request('/api/releases/notes', 'GET', undefined, 15_000);
  }

  async getRemoteAccessKeys(): Promise<SpineRemoteAccessKeysResponse> {
    return this.request('/api/appliance/remote-access/keys');
  }

  async consoleStatus(): Promise<SpineConsoleStatus> {
    return this.request('/api/console', 'GET', undefined, CONSOLE_TIMEOUT_MS);
  }

  /** Exactly these YouEye ID users are admins now; Spine locks every other account at once. */
  async syncConsoleAdmins(admins: Array<{ user_id: string; username: string }>): Promise<SpineConsoleStatus> {
    return this.request('/api/console/accounts/sync', 'POST', { admins }, CONSOLE_TIMEOUT_MS);
  }

  /** Sends an admin's console password once; Spine keeps only a yescrypt hash. */
  async setConsolePassword(userId: string, password: string): Promise<SpineConsoleStatus> {
    return this.request('/api/console/accounts/password', 'PUT', { user_id: userId, password }, CONSOLE_TIMEOUT_MS);
  }

  /**
   * root_password: "" removes it. password_ssh: password SSH from the local subnet. screen_off_after_minutes: one of
   * 0, 1, 5, 10, 30, 60 (lib/screen-off.ts; 0 = never; Spine answers 400 for any other number).
   */
  async updateConsoleSettings(settings: { root_password?: string; password_ssh?: boolean; screen_off_after_minutes?: number }): Promise<SpineConsoleStatus> {
    return this.request('/api/console/settings', 'PUT', { ...settings }, CONSOLE_TIMEOUT_MS);
  }

  /** Consumes the owner reset code shown on the box's console; a wrong, used or expired code is a 403. */
  async useOwnerResetCode(code: string): Promise<{ valid: true }> {
    return this.request('/api/console/owner-reset', 'POST', { code }, CONSOLE_TIMEOUT_MS);
  }

  async scanHostWiFi(): Promise<WiFiScan> {
    return this.request('/api/appliance/network/scan', 'POST', {}, 20_000);
  }

  async joinHostWiFi(wifi: WiFiJoin): Promise<{ change: SpineNetworkChange }> {
    return this.request('/api/appliance/network', 'PUT', { ipv4: { mode: 'dhcp' }, wifi }, NETWORK_CHANGE_TIMEOUT_MS);
  }

  async getHostNetworkStatus(): Promise<SpineHostNetworkStatus> {
    return this.request('/api/appliance/network');
  }

  /**
   * Start a change of the box's IPv4 setting (202 with the change). 400 `{error, field}` for a bad field
   * (mode, address, gateway, dns); 409 `{code: busy|update_pending|pending|unchanged|not_ready}`. An older Spine answers 404 or 405.
   */
  async changeHostNetwork(ipv4: SpineIpv4Request): Promise<{ change: SpineNetworkChange }> {
    return this.request('/api/appliance/network', 'PUT', { ipv4 }, NETWORK_CHANGE_TIMEOUT_MS);
  }

  /** Keep the change that waits for it; 409 `nothing_pending` when none waits. */
  async keepHostNetworkChange(): Promise<{ change: SpineNetworkChange }> {
    return this.request('/api/appliance/network/keep', 'POST', {}, NETWORK_CHANGE_TIMEOUT_MS);
  }

  /** Go back to the previous setting now (202); 409 `nothing_pending` when nothing waits. */
  async undoHostNetworkChange(): Promise<{ change: SpineNetworkChange }> {
    return this.request('/api/appliance/network/undo', 'POST', {}, NETWORK_CHANGE_TIMEOUT_MS);
  }

  /**
   * Clear what a deleted instance left at its path in an Incus storage pool (`/var/lib/incus/storage-pools/<pool>/
   * containers/<name>`): a mount of that pool's own datasets is unmounted and the empty directory removed. Refused
   * (409) while Incus has an instance of that name, for a mount of anything else and for a directory that is not
   * empty. A Spine before this call answers 404.
   */
  async clearLeftoverInstancePath(pool: string, name: string): Promise<SpineLeftoverInstancePath> {
    return this.request('/api/appliance/incus/leftover-instance-path', 'POST', { pool, name }, 60_000);
  }

  /**
   * Unmount the root of a stopped container that Incus left mounted in a storage pool, so its rebuild can replace it.
   * Refused (409) unless Incus says the container is stopped, for a mount that is not that pool's own and for one
   * still in use. A Spine before this call answers 404.
   */
  async releaseStoppedInstanceRoot(pool: string, name: string): Promise<SpineStoppedInstanceRoot> {
    return this.request('/api/appliance/incus/stopped-instance-root', 'POST', { pool, name }, 60_000);
  }

  /**
   * Move a stopped app container onto the base image the System image pins: its root is rebuilt from that image with
   * the app's files carried over, and its volumes are not touched. Refused (409 `rebase_refused`) for a running
   * container, YouEye's own containers, one not made from a Debian image and one on another storage driver: the
   * container is unchanged then. A Spine before this call answers 404. Spine bounds one move at 25 minutes and
   * finishes it even when this call is cut short; the wait here is longer.
   */
  async rebaseContainer(name: string): Promise<SpineContainerRebase> {
    return this.request('/api/appliance/incus/rebase', 'POST', { name }, 1_800_000);
  }

  /**
   * The pool's and the disks' health as Spine read it last (at its start, then hourly). An older Spine has no such
   * route (404): the disk's health is not available then, and nothing is warned.
   */
  async diskHealth(): Promise<SpineDiskHealth> {
    return this.request('/api/appliance/disk');
  }

  /**
   * Room left on State, the running System image and Data, read when asked. An older Spine has no such route (404):
   * the Control Panel then measures Data from inside its own container, and State not at all.
   */
  async hostSpace(): Promise<SpineHostSpace> {
    return this.request('/api/appliance/space');
  }

  /**
   * Mount exactly these Drive snapshots for youeye-drive (and let go of every other one). A Spine before it answers 404.
   */
  async syncDriveVersions(volumes: SpineDriveVersionsVolume[]): Promise<SpineDriveVersions> {
    return this.request('/api/appliance/drive-versions', 'PUT', { schema: 'youeye.drive-versions.v1', volumes }, 120_000);
  }

  /** Let go of a volume's Drive version mounts (or only the snapshots named) before they or it are deleted. */
  async releaseDriveVersions(pool: string, volume: string, snapshots?: string[]): Promise<SpineDriveVersions> {
    return this.request('/api/appliance/drive-versions/release', 'POST',
      { pool, volume, ...(snapshots ? { snapshots } : {}) }, 60_000);
  }

  async snapshotUse(): Promise<SpineSnapshotUse> {
    return this.request('/api/appliance/storage/snapshot-use', 'GET', undefined, 30_000);
  }

  /**
   * The space YouEye's own staging may use at a path under /var/lib/youeye: free space without the system reserve,
   * which the Control Panel's statfs counts as free. A Spine before it answers 404 (it keeps no reserve then).
   */
  async freeSpace(path: string): Promise<{ path: string; free_bytes: number }> {
    return this.request(`/api/appliance/free-space?path=${encodeURIComponent(path)}`, 'GET', undefined, 15_000);
  }

  async getUsbDevices(): Promise<SpineUsbDevices> {
    return this.request('/api/appliance/usb');
  }

  async announceDrive(smb: boolean, backup: boolean): Promise<void> {
    try {
      await this.request('/api/appliance/lan-announce', 'PUT', { smb, time_machine: smb && backup ? 'Time Machine' : null }, 5000);
    } catch (error) {
      if (!(error instanceof SpineAPIError && error.statusCode === 404)) throw error;
    }
  }

  async getLanParent(): Promise<SpineLanParent> {
    return this.request('/api/appliance/lan');
  }

  /**
   * Whether the box's name resolves through the home network's DNS servers (a few seconds; Spine reuses a result for
   * 15 s, with `fresh`, the owner's "check again", only one a few seconds old).
   */
  async getDnsCheck(fresh = false): Promise<SpineDnsCheck> {
    return this.request(`/api/appliance/dns-check${fresh ? '?fresh=1' : ''}`, 'GET', undefined, DNS_CHECK_TIMEOUT_MS);
  }

  /**
   * What every container takes: now, or over a range with its history (contracts/spine-cp/usage.json,
   * usage-history.json). A Spine before it answers 404: this box doesn't measure yet.
   */
  async usage(range?: UsageRange): Promise<SpineUsage> {
    return this.request(`/api/appliance/usage${range ? `?range=${range}` : ''}`, 'GET', undefined, 20_000);
  }

  /** One container's newest log lines, redacted by Spine. 404: no such container, or a Spine that has no such route. */
  async containerLogs(name: string, lines: number): Promise<SpineContainerLogs> {
    return this.request(`/api/containers/logs?name=${encodeURIComponent(name)}&lines=${lines}`, 'GET', undefined, 20_000);
  }

  /** An app's newest log lines per container, redacted by Spine as the diagnostics report is (an admin's agent reads them). */
  async getAppLogs(appId: string, lines: number): Promise<SpineAppLogs> {
    return this.request(`/api/apps/logs?app=${encodeURIComponent(appId)}&lines=${encodeURIComponent(String(lines))}`);
  }

  async getCoreUpdateStatus(): Promise<CoreUpdateStatus> {
    return this.request('/api/appliance/core-update/status');
  }

  async checkCoreUpdate(): Promise<CoreUpdateCandidate> {
    return this.request('/api/appliance/core-update/check');
  }

  async submitCoreUpdate(action: CoreUpdateAction, request: CoreUpdateRequest): Promise<CoreUpdateActionResult> {
    return this.request(`/api/appliance/core-update/${action}`, 'POST', { ...request }, CORE_UPDATE_ACTION_TIMEOUT_MS);
  }

  async addRemoteAccessKey(publicKey: string): Promise<SpineRemoteAccessKey> {
    return this.request('/api/appliance/remote-access/keys', 'POST', { public_key: publicKey });
  }

  async deleteRemoteAccessKey(id: string, confirmLastKey: boolean): Promise<SpineRemoteAccessKey> {
    return this.request(`/api/appliance/remote-access/keys/${encodeURIComponent(id)}`, 'DELETE', {
      confirm_last_key: confirmLastKey,
    });
  }

  /** Register (or update) an app's Docker API stand-in; Spine checks every instance and the network are the app's. */
  async putAppExec(registration: SpineAppExecRegistration): Promise<SpineAppExecStatus> {
    return this.request(`/api/app-exec/${encodeURIComponent(registration.appId)}`, 'PUT', { ...registration });
  }

  /** Every registered stand-in. */
  async listAppExec(): Promise<{ apps: SpineAppExecStatus[] }> {
    return this.request('/api/app-exec', 'GET');
  }

  /** Stop an app's stand-in (its listener and running commands). */
  async deleteAppExec(appId: string): Promise<{ removed: boolean }> {
    return this.request(`/api/app-exec/${encodeURIComponent(appId)}`, 'DELETE');
  }

  /**
   * Check if Spine is available
   */
  async isAvailable(): Promise<boolean> {
    try {
      await this.health();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * YouEye ID's narrow door (identity in its own container; Spine's identity_door.go): Caddy's addresses and the
   * host's bridge addresses, for per-address sign-in limits.
   */
  async identityPeers(): Promise<{ caddy: string[]; shared: string[]; partial?: boolean }> {
    return this.request('/api/identity/peers', 'GET', undefined, 10_000);
  }

  /** The door: the apps behind forward-auth, which a sign-in may return to. */
  async identityApps(): Promise<{ apps: Array<{ appId: string; subdomain: string; domain: string; forwardAuthEnabled: boolean }>; damaged: string[] }> {
    return this.request('/api/identity/apps', 'GET', undefined, 10_000);
  }

  /** The door: whether the System update is moving the platform database. */
  async identityDatabasePause(): Promise<{ paused: boolean }> {
    return this.request('/api/identity/database-pause', 'GET', undefined, 10_000);
  }

  /** An app's launch permissions for the consent page, and the person's choice (YouEye ID's door to the dashboard). */
  async identityAppLaunchPermissions(question: {
    appId: string; identityUserId: string; username: string; email?: string | null;
    grantPermissions: string[]; denyUnselected: boolean;
  }): Promise<{ permissions?: unknown; display?: unknown }> {
    return this.request('/api/identity/app-launch-permissions', 'POST', question, 12_000);
  }

  /** The dashboard's name and name style for the sign-in page (YouEye ID's door). */
  async identityBranding(): Promise<{ site_name?: unknown; site_name_style?: unknown }> {
    return this.request('/api/identity/branding', 'GET', undefined, 8_000);
  }

  /**
   * Get PostgreSQL connection credentials
   */
  async getPostgresCredentials(): Promise<SpinePostgresCredentials> {
    return this.request('/api/postgres/credentials');
  }

  /**
   * Get Pi-Hole web interface credentials
   */
  async getPiholeCredentials(): Promise<SpinePiholeCredentials> {
    return this.request('/api/pihole/credentials');
  }

  /**
   * Update Pi-Hole password stored on host
   */
  async updatePiholePassword(password: string): Promise<{ status: string }> {
    return this.request('/api/pihole/credentials', 'POST', { password });
  }

  /**
   * Get SSO configuration status from Spine
   */
  async getControlSSO(): Promise<{ configured: boolean; identity_url?: string; client_id?: string; identity_internal_url?: string }> {
    return this.request('/api/control/sso');
  }

  /**
   * Set SSO environment variables for Control Panel. They take effect at its next start: call restartControl.
   */
  async setControlSSO(params: {
    identity_url: string;
    client_id: string;
    client_secret: string;
    internal_url: string;
    identity_internal_url?: string;
    control_url: string;
  }): Promise<{ status: string; message: string }> {
    return this.request('/api/control/sso', 'POST', params);
  }

  /**
   * Get UI SSO configuration status
   */
  async getUISSO(): Promise<{
    configured: boolean;
    service_active: boolean;
    client_id?: string;
    domain?: string;
  }> {
    return this.request('/api/ui/sso');
  }

  /**
   * Configure UI SSO and start service
   */
  async setUISSO(params: {
    identity_url: string;
    identity_internal_url: string;
    client_id: string;
    client_secret: string;
    jwt_secret: string;
    database_url: string;
    domain: string;
    base_url: string;
  }): Promise<{ status: string; message: string }> {
    return this.request('/api/ui/sso', 'POST', params);
  }

  /**
   * Make youeye-ui from the installed release's dashboard image, or start or restart the one there (its folder
   * changed). start false leaves a new one stopped: a fresh install's dashboard waits for its database.
   */
  async ensureCoreUI(options: { start: boolean; restart: boolean }): Promise<{ status: string }> {
    return this.request('/api/core/ui', 'POST', options, 11 * 60_000);
  }

  /**
   * youeye-api (AI agents' /mcp): whether Spine has it running, or is retrying to make it (and why). An older Spine
   * has no such endpoint: the caller treats that as unknown.
   */
  async agentServerStatus(): Promise<SpineAgentServerStatus> {
    return this.request('/api/core/api', 'GET', undefined, 10_000);
  }

  /** Restart YouEye ID's container; answers once it serves its signing keys again. */
  async restartIdentity(): Promise<{ status: string }> {
    return this.request('/api/core/identity/restart', 'POST', undefined, 5 * 60_000);
  }

  /**
   * Disable UI SSO and stop service
   */
  async deleteUISSO(): Promise<{ status: string; message: string }> {
    return this.request('/api/ui/sso', 'DELETE');
  }

  /**
   * Get site-level YouEye configuration from youeye.yaml
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async getConfig(): Promise<Record<string, any>> {
    const raw = await this.request('/api/config') as Record<string, unknown>;
    // Spine stores unrecognized keys in an "extra" map. Merge them into
    // the top level so callers can read e.g. raw.tls_acme_account_key
    // without knowing about the extra indirection. Keep the original extra
    // object too so settingsService's typed cache can later reconstruct raw
    // extras instead of dropping provider/TLS metadata.
    if (raw.extra && typeof raw.extra === 'object') {
      const { extra, ...rest } = raw;
      return { ...rest, ...extra as Record<string, unknown>, extra };
    }
    return raw;
  }

  /**
   * Replace site-level YouEye configuration
   */
  async setConfig(config: { site_name?: string; domain?: string; subdomains?: Record<string, string>; setup_completed?: boolean }): Promise<{ status: string; config: { site_name: string; domain: string; subdomains: Record<string, string>; setup_completed: boolean } }> {
    return this.request('/api/config', 'PUT', config as Record<string, unknown>);
  }

  /**
   * Partially update site-level YouEye configuration
   */
  async patchConfig(patch: Record<string, unknown>): Promise<{ status: string; config: { site_name: string; domain: string; subdomains: Record<string, string>; setup_completed: boolean } }> {
    return this.request('/api/config', 'PATCH', patch);
  }

  /**
   * Schedule a Control Panel restart: after the delay (seconds), once no app or platform lifecycle work runs (Spine
   * waits for it, so an install started meanwhile finishes first). Answers at once with status 'scheduled'.
   */
  async restartControl(delaySeconds: number = 5): Promise<{ status: string; message: string }> {
    return this.request(`/api/control/restart?delay=${delaySeconds}`, 'POST');
  }

  /**
   * Whether a Control Panel restart waits, since when, and since when it is known to wait past its longest wait
   * under a platform backup or restore (lib/health/control-restart-held.ts); whether it is being made now, and why the
   * last one was given up. `timeoutMs` for a caller that goes on without the answer (60 s by default).
   */
  async controlRestartStatus(timeoutMs?: number): Promise<{ waiting?: boolean; waiting_since?: string; backup_held_since?: string; restarting?: boolean; failed?: string }> {
    return this.request('/api/control/restart', 'GET', undefined, timeoutMs);
  }

  /**
   * Start a backup operation on Spine.
   * Spine handles host-level operations: stop containers, copy volumes, archive, encrypt.
   */
  async startBackup(params: {
    target_path: string;
    passphrase?: string;
    use_stored_passphrase?: boolean;
    containers: string[];
    volume_mappings?: Array<{ source: string; archive_path: string }>;
    incus_runtimes?: Array<{ name: string; type: 'oci' | 'lxd' }>;
    incus_volumes?: Array<{ pool: string; name: string }>;
    staging_dir: string;
    hostname: string;
    backup_type: 'core' | 'app' | 'shared' | 'home';
    app_id?: string;
    /** The group of a `shared` backup (`ye-shared-<group>`). */
    shared_group?: string;
    /** The person of a `home` backup (`ye-home-<person>`). */
    home_person?: string;
  }): Promise<{ status: string; backup_id: string }> {
    return this.request('/api/backup/run', 'POST', params, ARCHIVE_STEP_TIMEOUT_MS);
  }

  /**
   * Get current backup status from Spine's status file.
   */
  async getBackupStatus(): Promise<SpineBackupStatus> {
    return this.request('/api/backup/status');
  }

  /**
   * Get the storage driver used by Incus (dir, zfs, btrfs, etc.)
   */
  async getStorageDriver(): Promise<{ driver: string }> {
    return this.request('/api/backup/storage-driver');
  }

  /**
   * Decrypt and extract a backup archive to a staging directory.
   * Used during restore operations.
   *
   * Spine verifies, decrypts and extracts before it answers, so the wait is the long one (BACKUP_STEP_TIMEOUT_MS):
   * a large archive takes its time. Spine stops when the caller hangs up, so a wait that ends here never leaves
   * Spine writing the staging directory. A Spine that stops closes the socket, which ends the wait.
   */
  async restoreArchive(params: {
    archive_path: string;
    passphrase: string;
    staging_dir: string;
    /** The set's recorded encryption; left out for a set made before it was recorded. */
    encryption?: BackupEncryption;
  }): Promise<{ staging_dir: string; message: string }> {
    return this.request('/api/backup/restore', 'POST', params, BACKUP_STEP_TIMEOUT_MS);
  }

  /**
   * Puts a shared folder's decrypted copy in place of the live folder, with the box's share identity; the apps on
   * it are stopped by the caller. A failure leaves the live folder as it was.
   */
  async restoreSharedFolder(params: {
    staging_dir: string;
    pool: string;
    group: string;
    share_id?: string;
    data_owner_id?: string;
  }): Promise<{ status: 'restored'; volume: string; replaced: boolean; instances: string[]; leftover?: string }> {
    return this.request('/api/backup/shared/restore', 'POST', params, BACKUP_STEP_TIMEOUT_MS);
  }

  /**
   * Puts a person's Home's decrypted copy in place of their live Home; Drive is stopped by the caller. The copy keeps
   * its own settings except its owner uid, which is `drive_uid` (Drive gives the files to it at its next start). A
   * failure leaves the live Home as it was.
   */
  async restoreHomeFolder(params: {
    staging_dir: string;
    pool: string;
    person: string;
    drive_uid: string;
  }): Promise<{ status: 'restored'; volume: string; replaced: boolean; instances: string[]; leftover?: string }> {
    return this.request('/api/backup/home/restore', 'POST', params, BACKUP_STEP_TIMEOUT_MS);
  }

  /** The household access pass of a shared folder (state none: never asked). A Spine before it answers 404. */
  async sharedFolderAccess(pool: string, volume: string): Promise<SharedFolderAccessStatus> {
    return this.request(`/api/appliance/shared-folders/access?pool=${encodeURIComponent(pool)}&volume=${encodeURIComponent(volume)}`,
      'GET', undefined, 15_000);
  }

  /**
   * Starts the pass that gives the household group access to a shared folder's files (remove: the one that takes it
   * off); one already running goes on. Answers at once: running, or waiting while no app that uses the folder runs.
   */
  async startSharedFolderAccess(pool: string, volume: string, remove = false): Promise<SharedFolderAccessStatus> {
    return this.request('/api/appliance/shared-folders/access', 'POST', { pool, volume, remove }, 30_000);
  }

  /**
   * Makes household folder places in a shared folder's volume (`media/movies`): each part opened, or made 2775 with
   * the household group and its default ACL, never through a link (409 names a part that is a link or not a
   * folder). A Spine before it answers 404.
   */
  async makeSharedFolderPlaces(pool: string, volume: string, places: string[]): Promise<{ made: string[] }> {
    const response = await this.request<{ made?: string[] | null }>('/api/appliance/shared-folders/places', 'POST',
      { pool, volume, places }, 60_000);
    return { made: Array.isArray(response?.made) ? response.made : [] };
  }

  async applyBackupVolumes(stagingDir: string): Promise<{ status: string; restored: number }> {
    return this.request('/api/backup/apply-volumes', 'POST', { staging_dir: stagingDir }, BACKUP_STEP_TIMEOUT_MS);
  }

  async prepareIncusRecovery(
    stagingDir: string,
    poolMap: Record<string, string> = {},
    /** Volumes of the archive not to import (shared folders). Sent only when there are some: an older Spine
     * refuses the field, so a restore without shared folders works with any Spine. */
    excludeVolumes: Array<{ pool: string; name: string }> = [],
  ): Promise<{
    status: 'prepared' | 'not-present';
    runtimes: Array<{ name: string; type: 'oci' | 'lxd'; fingerprint?: string; archive_path?: string }>;
    volumes: Array<{ pool: string; name: string; created?: boolean }>;
  }> {
    const response = await this.request<{
      status: 'prepared' | 'not-present';
      runtimes: Array<{ name: string; type: 'oci' | 'lxd'; fingerprint?: string; archive_path?: string }> | null;
      volumes: Array<{ pool: string; name: string; created?: boolean }> | null;
    }>('/api/backup/incus/prepare', 'POST', {
      staging_dir: stagingDir,
      pool_map: poolMap,
      ...(excludeVolumes.length ? { exclude_volumes: excludeVolumes } : {}),
    }, BACKUP_STEP_TIMEOUT_MS);
    return {
      ...response,
      runtimes: Array.isArray(response.runtimes) ? response.runtimes : [],
      volumes: Array.isArray(response.volumes) ? response.volumes : [],
    };
  }

  /**
   * Load an OCI image archive (a file below /var/lib/youeye) into Incus when it is the image `expect` names
   * (`sha256:<manifest digest>`); an image Incus already has is reused. Refusals are SpineAPIError with `code`
   * `invalid_request` (400), `digest_mismatch` (409), `invalid_archive` (422) or `no_space` (507).
   */
  async loadImage(path: string, expect: string): Promise<{ digest: string; fingerprint: string; reused?: boolean }> {
    return this.request('/api/appliance/images/load', 'POST', { path, expect }, IMAGE_LOAD_TIMEOUT_MS);
  }

  async importIncusInstance(params: {
    archivePath: string;
    name: string;
    pool: string;
    network?: string;
    offline?: boolean;
  }): Promise<{ status: string; name: string }> {
    return this.request('/api/backup/incus/import-instance', 'POST', {
      archive_path: params.archivePath,
      name: params.name,
      pool: params.pool,
      network: params.network,
      ...(params.offline ? { offline: true } : {}),
    }, BACKUP_STEP_TIMEOUT_MS);
  }

  /**
   * Get backup schedule configuration.
   */
  async getBackupConfig(): Promise<import('@/lib/backup/types').BackupScheduleConfig> {
    return this.request('/api/backup/config');
  }

  /**
   * Set backup schedule configuration.
   */
  async setBackupConfig(config: import('@/lib/backup/types').BackupScheduleConfig): Promise<{ status: string }> {
    return this.request('/api/backup/config', 'POST', config as unknown as Record<string, unknown>);
  }

  async getBackupMedia(): Promise<{ media: import('@/lib/backup/types').BackupMedia[] }> {
    return this.request('/api/backup/media');
  }

  async prepareBackupMedia(mediaId: string): Promise<import('@/lib/backup/types').BackupMedia> {
    return this.request('/api/backup/media/prepare', 'POST', {
      media_id: mediaId,
      confirmation: `ERASE ${mediaId}`,
    });
  }

  async ejectBackupMedia(mediaId: string): Promise<{ status: string }> {
    return this.request('/api/backup/media/eject', 'POST', { media_id: mediaId });
  }

  async storeBackupRecoveryKey(passphrase: string): Promise<{ status: string }> {
    return this.request('/api/backup/recovery-key', 'POST', { passphrase });
  }

  async storeBackupSet(params: {
    media_id: string;
    backup_id: string;
    passphrase?: string;
    use_stored_passphrase?: boolean;
    apps: string[];
    created_at: string;
    size_bytes: number;
    reason: 'manual' | 'scheduled' | 'pre-restore';
    source: BackupSourceIdentity;
  }): Promise<{ status: string; backup_id: string; retention_error?: string }> {
    return this.request('/api/backup/repository/store', 'POST', params, BACKUP_STEP_TIMEOUT_MS);
  }

  async importBackupSet(params: {
    media_id: string;
    backup_id: string;
    passphrase?: string;
    use_stored_passphrase?: boolean;
  }): Promise<{ status: string; backup_path: string }> {
    return this.request('/api/backup/repository/import', 'POST', params, BACKUP_STEP_TIMEOUT_MS);
  }

  /**
   * A drive's recovery points. `catalog` is 'unreadable' when the drive's list was lost or damaged: the points are
   * then read back from the drive with the recovery key (`rebuildRecoveryCatalog`), and the empty list is not the
   * drive's answer. An older Spine does not say; its list counts as readable.
   */
  async getExternalRecoveryPoints(mediaId: string): Promise<{ recovery_points: import('@/lib/backup/types').ExternalRecoveryPoint[]; catalog: 'ok' | 'unreadable' }> {
    const catalog = await this.request<{ recovery_points: import('@/lib/backup/types').ExternalRecoveryPoint[] | null; catalog?: string }>(`/api/backup/repository/catalog?media_id=${encodeURIComponent(mediaId)}`);
    // A recovery point without apps may list them as null (written by an older Spine).
    return {
      recovery_points: (catalog.recovery_points ?? []).map(point => ({ ...point, apps: point.apps ?? [] })),
      catalog: catalog.catalog === 'unreadable' ? 'unreadable' : 'ok',
    };
  }

  /**
   * Reads a drive's recovery points back from its repository with the recovery key and writes the drive's list
   * again. A key that does not open the drive answers 422.
   */
  async rebuildRecoveryCatalog(params: { media_id: string; passphrase?: string; use_stored_passphrase?: boolean }): Promise<{ recovery_points: import('@/lib/backup/types').ExternalRecoveryPoint[] }> {
    const catalog = await this.request<{ recovery_points: import('@/lib/backup/types').ExternalRecoveryPoint[] | null }>('/api/backup/repository/catalog/rebuild', 'POST', params, BACKUP_STEP_TIMEOUT_MS);
    return { recovery_points: (catalog.recovery_points ?? []).map(point => ({ ...point, apps: point.apps ?? [] })) };
  }
}

// Export singleton instance
export const spineClient = new SpineClient();

/** Spine's youeye-api ensure (spine/internal/apihost): running, being made, or failing and retried. */
export interface SpineAgentServerStatus {
  state: 'running' | 'starting' | 'retrying' | 'absent';
  /** The last failure, while retrying. */
  error?: string;
  /** When the state began (RFC 3339). */
  since?: string;
}
