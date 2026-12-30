# Recoverable app updates

A Market app update is a journaled transaction: either the new version commits, or the app is put back exactly as
it was. Code: `control-panel/src/lib/market/update-*.ts` (journal, inventory, admission, provider, PostgreSQL,
recovery) and `updater.ts`.

## Entry points

- `POST /api/market/update` (and the same update in Settings, the Market and embeds): admin session and CSRF token.
  Intermediate steps never report "updated"; pending recovery or cleanup is reported as pending. Provider output
  and exceptions are not returned.
- `GET /api/market/update/status?appId=…`: phase and bounded error codes, never credentials or checkpoint paths.
  Beside the `operation` record it gives `result`, what the app's last update said as it returned (`operationId`,
  `success`, `errorCode`, `message` in the stream's words, `at`; kept in memory, so none after a Control Panel
  restart), `results` (the app's last five such results, newest last, so a later update of the app does not hide an
  earlier one's), `running` (an update of the app is on its way to a result in this Control Panel) and `market`
  (false for a built-in app, which its own updater updates). The update stream's progress events carry
  `operationId` once the update's operation exists, so a client whose stream drops follows its own result.
- `POST /api/market/update/recovery` with `{ appId, id }` (the operation ID from status): runs recovery of that
  operation. Repeated requests are serialized; a finished operation is a no-op. Finished recovery also clears the
  app's retained health warning when no other operation is unfinished.
- On Control Panel start, unfinished operations are reconciled before watchdogs or install reconciliation start
  (`reconcileAppUpdateOperations` in `update-operations.ts`). The same pass clears finished operations' recovery
  labels and deletes finished receipts older than 30 days (with their `executors/<operation>.lock`), keeping each
  app's latest receipt and any whose labels could not be cleared.

## Operation kinds

The journal record's `operationKind` selects the recovery provider:

| Kind | What it changes | Provider |
|---|---|---|
| `payload` (or absent) | containers, volumes, database, metadata | `IncusAppUpdateProvider` |
| `release-metadata` | only the app's release registration, for a newer release that carries the installed payload (the same build under another name is no update since 0.6.17, [native-apps.md](native-apps.md)) | `ReleaseMetadataUpdateProvider` (`update-release-metadata.ts`) |
| `pointer-release-metadata` | the same for Pointer | `PointerReleaseMetadataProvider` (`lib/pointer/release-metadata.ts`) |

A metadata operation reserves the app and its containers, checkpoints only the registration and leaves the app
running. It may not declare runtime, volume or database resources. Product release documents are described in
[releases.md](releases.md).

A native app's release is adopted this way when the new release document names the identical build (byte-equal
build manifest, same artifacts) and its manifest equals the installed copy apart from the version labels (`version`
and `frozen.version`) and the listing files (`metadata.iconUrl`, `detail.screenshots`); the frozen source text, setup
files and digest must be equal. The record's `productReleaseSHA256` then names the adopted document, so the next
check says "already up to date". A stopped app takes the ordinary update instead (adoption needs the running runtime).
A rollback is verified against the stored (JSON) form of the registration. Installed copies are cached per app by
the record's `manifestDigest` and version: a native app's digest is its Market listing's and does not change with its
release.

Native app packages are downloaded from the app's product release (`youeye.product-release.v1`) and checked
against the SHA-256 and size it lists (`native-artifact.ts`).

Accepted product release sequence numbers can move forward during a payload update. They are not part of the
security check before reopening and are kept on rollback; a release that goes backwards is still refused.

## What must be recoverable

An update needs one recovery set for runtime code, durable storage, the app's database and its control metadata.
Rolling back a container alone does not undo volume changes or database migrations.

`planAppUpdateInventory` (`update-inventory.ts`) compares the frozen installed and target manifests, the install
metadata and what Incus and PostgreSQL report. The caller gathers those observations under the lifecycle lock and
checks them again before any effect. The inventory:

- includes every container and its root storage pool;
- counts each custom volume once (by pool and name); a writable subpath makes the whole volume mutable;
- checks declared attachments against the real Incus devices;
- keeps the platform's read-only CA trust mount out of the recovery set (its source, path and options must match
  exactly; any other host path fails);
- requires each container to have exactly one NIC on its own app network; further NICs must be connections
  (`net-<app>`) with an active network connection to that app, its network and its scoped ACL; and every active
  network connection must still have its NIC (`connection-interface-missing`);
- requires the old runtime to exist, a supported restore method, and free space on the pools of the app's root and
  own volumes: on ZFS and btrfs the root in full (a rebuild rewrites it) plus 10 % of its volumes plus 1 GiB, elsewhere
  twice root and volumes plus 10 %; a Postgres dump's staging always counts in full. Only the root device's usage is
  read from the instance state (Incus lists custom volumes there too); shared folders never count;
- includes the app's dedicated database in the shared PostgreSQL (never platform or maintenance databases);
- treats a database the app runs itself (`database: { sidecar: … }`) as what it is: one of the app's containers and
  its volumes. The engine's database files must be in declared volumes, at least one writable, that no other
  container mounts (`own-database-storage-undeclared`, `unsupported-shared-resource`). There is no database
  resource for it (see [Databases](#databases));
- leaves **shared folders** (`shared:` groups such as `media`) out of the recovery set: they are never checkpointed,
  restored, reserved or counted, whoever writes them; the result names them;
- compares every container's storage with the installed version's: each volume it had, shared folders included, must
  stay exactly as it was (`unsupported-storage-topology-change`). The one change allowed is a **shared folder added**
  (since 0.9.0): a `shared:` group the container did not mount, on main or on a sidecar, at a path that is neither
  inside nor above any other mount of that container (`shared-folder-path-in-use`). The folder's household volume
  must be one YouEye made for that group (`foreign-volume`); see [Shared folders an update adds](#shared-folders-an-update-adds);
- refuses app storage and database writers outside the app (`unsupported-shared-resource`);
- refuses container or database topology changes; the only resource it may create is an added shared folder's
  volume.

A database in the shared PostgreSQL must prove its ownership: the actual owner, scoped logical recovery and every
permitted writer. An empty session list does not prove that no one else can write. Client addresses are matched
with `host(client_addr)` against the app's verified IPs. Another role that can execute a `SECURITY DEFINER` routine
there, or a routine in an untrusted language (C, internal), counts as a possible foreign writer. Ordinary
(`SECURITY INVOKER`) triggers, and invoker routines in a trusted language (`sql`, `plpgsql`), run with the caller's
own privileges, which the table checks already cover: apps' migrations create such routines, executable by everyone by
default, and they make no one a writer.

Extensions the app's own role created in its database (its migrations' `CREATE EXTENSION pg_trgm`, `citext`,
`unaccent`…) are accepted when PostgreSQL marks their installed version trusted
(`pg_available_extension_versions.trusted`): that is exactly what the rollback, restoring as the app's role, can
create again. Their members belong to the superuser that ran the extension's script, so they are left out of the
owner check, and their functions (C ones included) out of the writer check unless one is `SECURITY DEFINER`; member
tables keep their privilege check. Any other extension, such as `dblink` or `pageinspect`, still refuses the update with
`dedicated-ownership-unproven`. A rollback leaves members' privileges as the extension's script sets them when the
restore creates it again (they are neither cleared nor taken from the failed version's database, which may no longer
have the extension).

### Shared folders an update adds

A release may start using a household shared folder (`shared: { media: /data }` on main or a sidecar; the owner's
rule: at once, and the update says so). The update:

1. reads, in preflight, where each added group's `ye-shared-<group>` volume is (any storage location) and checks it is
   that group's shared volume (`foreign-volume`); nothing is made yet. When no connected location holds it while a
   location set up for apps can't be read (an external drive unplugged), the update does not start
   (`shared-folder-unavailable`; the night job tries again): the folder may be on that drive, and an empty one made
   elsewhere would hide it. An install that names a shared folder refuses the same way;
2. in a journaled step (`ensure-shared-folders`) makes a group no app has made yet, empty, as an install makes it,
   on the storage location of the app's own media (else data, else configuration; else internal storage). A volume
   made there stays when the update is undone: it is household storage, deleted only in Settings → Apps → Shared
   folders;
3. mounts each container's added folders as disk devices `shared-<group>` in a journaled step per container
   (`change-folder-mounts-<i>`, one write to Incus together with the container's household folder changes below): an OCI container once it has stopped and before its rebuild, so image volumes are
   laid out around them; a native container before it moves onto the current Debian base and takes its new package
   (it may still run: Incus adds a disk to a running container); an app's own database container, which the update
   does not rebuild, as it is;
4. records them in the journaled install metadata step: a `storageVolumes` entry per mount and the group in
   `sharedFolders`; after the commit the admission share is bound as at install.

A rollback puts every container's devices back as they were (so the folder is unmounted) and restores `storageVolumes`
and `sharedFolders` with them, so no record names a mount that is gone and the next update passes. The result says
"Update complete; the app's data was kept. <App> now uses the shared folder <group>."; an automatic update's history entry names the folder;
the app's page in Settings → Apps lists its shared folders.

A box before 0.9.0 refuses such a release with `unsupported-storage-topology-change`, so a release that adds a shared
folder requires YouEye 0.9.0 ([app-manifest.md](app-manifest.md#the-manifest), "Shared folders").

### Household folders an update changes

A release may also change which household folders each container mounts ([market.md](market.md#updates-and-household-folders)).
Whether it may is decided before the restore point: a release that widens access without `allowFolders` ends as
`folders-widened`, and one whose folders this box can't give as `folders-refused`, with nothing changed. Then, where the
steps above make and mount added shared folders, the update records the new folders and makes their places (Spine's places route), and changes each
container's disk devices to what the release declares: a folder added or dropped, read-only or not, a whole mount
replaced by folders of the same space, a folder replaced by its whole space. All of a container's changes are one
write: Incus refuses two disks at one container path, so the old mount goes and the new one comes together (`/data` as
Movies becoming `/data` as all of Media). A folder whose place would move is refused
(`unsupported-storage-topology-change`). The install metadata step records the mounts and `householdFolders`; a rollback
puts the devices and the install record back as they were, and takes the folders only this update recorded out of
`household-folders.json`.

## The journal

`AppUpdateJournalStore` keeps `youeye.app-update.v1` records in `/var/lib/youeye/state/app-updates`:

- private directories, files mode `0600`, atomic replace with fsync; symlinks, special files, bad modes, invalid
  states and records over 1 MiB are refused;
- a record holds digests of the manifests and artifacts, resource identities, the containers' original running
  states, metadata digests, checkpoint references, completed steps, the recovery policy and the commit or rollback
  receipt;
- records are `operations/<appId>_<operationId>.json` (receipts written before 0.6.9 keep `<operationId>.json`). A
  record that can't be read blocks only the app its file name names: that app's admission, recovery and status
  refuse, other apps go on, and the Control Panel raises a critical issue naming the file. A damaged record with no app
  in its name blocks every app, and box-wide readers (copy, Spine's System-update barrier) refuse on any damage;
- it never holds credentials, SQL, manifest or metadata bodies or exception text; errors are short public codes;
- sensitive recovery data goes to an operation-scoped workspace encrypted with AES-256-GCM, with a persistent
  private key. A missing key for retained data is an error; a new key is never generated in its place.

Checkpoint methods:

| Resource | Checkpoint |
|---|---|
| container | stopped runtime copy (`ye-rollback-…`, its NIC and proxy devices masked) |
| custom volume | volume snapshot (`update-<operation>`) |
| database in the shared PostgreSQL | logical recovery point |
| app metadata | scoped metadata recovery point |

A database the app runs itself has no row of its own: its restore point is its engine's runtime copy and its
volumes' snapshots, taken with the whole app cleanly stopped.

Providers verify that a checkpoint exists, is complete, is the right one and can be restored before recording it.
Raw PostgreSQL directories are never moved between database versions. Volume snapshots are tagged so an
interrupted snapshot can be reconciled; foreign metadata edits are refused.

## Phases

`preflight` → `quiescing` → `checkpointing` → `prepared` → `applying` → `verifying` → `committed` → `cleanup`.
Failure goes to `recovering`, then `rolled_back` or `recovery_required`.

- Each external operation is recorded as a step intent first and acknowledged only after its outcome is observed.
  A step ID is never reused to replay a migration. After an interruption, the actual state is reconciled and the
  checkpoint restored rather than retried.
- `prepared` needs verified checkpoints for every mutable resource. Commit and verified rollback need every earlier
  step reconciled.
- The commit receipt survives cleanup errors; committed data is never rolled back because a temporary checkpoint
  could not be deleted.
- Reservations are released one by one, each with its own intent; cleanup is complete only when all are released.
- **Unused images** (since 0.6.22): once cleanup is complete (committed or rolled back), the image one side of the
  update used may have no container left; about a minute later the Control Panel deletes every app image that
  nothing uses (`control-panel/src/lib/incus/image-prune.ts`). An image stays while it has an alias (the system base
  `youeye-debian`; once it exists, the image prune deletes the alias `youeye-debian-12` it had before 0.7.0), while
  any instance or instance snapshot in any project names it in `volatile.base_image`
  (stopped apps, kept-data copies `ye-retained-*` and rollback copies `ye-rollback-*` included, so two apps that share
  an image keep it until both are gone), while an installed app's record names it as a job's image (`jobImages`,
  YouEye 0.6.24+: a job's container exists only while it runs, and the next update would download it again), while
  the app records cannot be read, while it was uploaded or last used less than an hour ago (a restore imports
  before it creates; an install downloads before it creates), and while any app operation runs (an app lifecycle
  held, an app update record not cleaned up, a container maintenance, a tracked install), while an app update or a
  System container update (Caddy, Pi-hole, PostgreSQL) holds the image store (`image-store-use.ts`: from its image
  lookup through its rebuild and its way back, so the image a container ran before its rebuild stays while it may
  be rebuilt back onto it) or a System update owns the platform. Each deletion runs alone: an update that starts
  meanwhile waits until Incus has finished it before it looks up its images, and a deletion Incus has not finished
  within about ten minutes is reported as left, never as done. A busy run is tried again every 5 minutes, up to 6 times; it also runs 15 minutes after the Control
  Panel starts and daily. It logs one line, `[image-prune] deleted N unused app image(s), X GB: <fingerprint>
  (<image>) …`. Best effort: an error never fails the update.

## Locks

- The journal reserves the app's own app, container, volume, database and metadata identities in a fixed order. An
  unfinished record blocks other updates of the same resources even if a lock is missing. Reservations never expire
  because a PID died or time passed. Nothing is reserved that another app's update also needs (no shared capacity or
  shared-folder reservations, since 0.6.9), so one stuck update never blocks other apps' updates. Instead the CP runs
  one app update at a time (an in-process queue in `updater.ts`); free space is re-checked when the recovery plan is
  initialized. The maintenance fence's Caddy write is serialized with the CP's other Caddy writers and retried on a
  revision conflict.
- `withAppLifecycle(appId, work)` holds an OS lock for the whole asynchronous mutation and checks unfinished
  reservations. Update, uninstall, restore, backup, storage changes and credential or admission changes all use
  it. Nested calls share the outer admission. While it runs, the app is marked held in this process (probes read
  that instead of taking the lock), and its begin and end are announced to the app's reconcile queue, with who took
it: `user` inside `withUserOperationLockWait`, else `background`
  ([control-panel.md](control-panel.md#app-health-and-automatic-restarts)).
- `AppUpdateJournalStore.withExecutor(id, work)` holds a Linux `flock` for the executor. Process death releases it
  but keeps the reservations.
- Core backup, full restore, install, uninstall and app restore take a shared installation-inventory lock
  (`withAppInventory`) before per-app locks, so no app appears or disappears between inventory and checkpoint.
- Recovery passes the exact `recoveryOperationId`; that grants nothing outside that operation.

## Stops and starts

Containers are stopped cleanly (`stopContainer` in `lib/incus/snapshot.ts`): Incus asks the container to shut down
(`force: false`) and waits. A container still running after the timeout raises `ContainerStopTimeoutError`; nothing
is killed. The timeout (`stopTimeoutSec`) is 120 s for a container with role `database` and 60 s for every other.
Only the timeout is a timeout: a stop that Incus refuses or fails early (another operation on the instance, a dropped
connection) leaves the container its whole time, its state is read every second until then, and it counts as stopped
if it stops meanwhile. Such a stop may never have reached the container, so the clean stop is asked again every 5 s
while it still runs, with the time that is left: a container is never killed at the deadline without having been
asked to shut down. A stop that Incus took is not asked twice. A stop that ends in any other state (the container is gone) throws the real error.

**An OCI app's own stop.** Incus runs an OCI image's entry point under LXC's own init (unless the entry point is an
init itself: `/init`, `/sbin/init`, `/s6-init`, `/usr/bin/init`). Incus ignores the image's `STOPSIGNAL`, and that
init answers Incus's stop by sending SIGTERM to every process and SIGKILL one second after; the stop's timeout does
not lengthen that second. PostgreSQL was killed in its shutdown checkpoint and started with "database system was not
properly shut down; automatic recovery in progress". So before Incus's stop, `stopContainer` lets the app finish as
Docker does (`letAppFinish`): an exec sends the image's stop signal (`STOPSIGNAL` from the image's metadata, SIGTERM
without one) to the process LXC's init started, and waits up to the stop's timeout for it to exit. A PostgreSQL
postmaster gets a `CHECKPOINT` first (when `psql` is in the image) and SIGINT, its fast shutdown, whatever the image
says: SIGTERM is a smart shutdown that waits for every client. When the app exits, LXC's init ends and the container
stops by itself; nothing more is asked of Incus, but the stop waits (up to 10 s) until Incus has finished that stop:
its state reads Stopped at once, then cannot be read ("Invalid PID -1") while Incus handles the stop, and a start
or stop asked then fails. The end is Incus's `instance-shutdown` (or `instance-stopped`) lifecycle event, watched
from before the app's stop; without the event stream, the container must read Stopped for 3 s. Incus's stop follows as before when the container still runs (other
processes left, an image without a shell, an app that did not exit in time, logged as "[incus] `<container>`'s app did
not exit within N s of SIG`<signal>`; stopping the container"). A system container and an image with its own init get
Incus's stop only. The stop signal is read once per image (`stopFactsFromImageMetadata` in
`lib/incus/oci-image-volumes.ts`). The copy kept of a running app at a removal that keeps its data (`retainRuntime`)
stops the same way, within its 30 s.

Outside updates, a stop or restart that must succeed (`stopContainerOrForce`, `restartContainer`) is the same clean
stop with the container's role timeout, forced only after it, with the logged warning "[incus] `<container>` did not
stop cleanly within N s; forcing it to stop". That covers the owner's stop and restart, uninstall, app restore,
credential quiescence, the restarts after a URL, AI, site-name or SMTP change, a setup file's `restart` step, and the
stops of an app whose network could not be verified or is gone. A restart restarts only a running container. Incus is
asked for a forced stop directly only for a container that is deleted right after (a test checks every source file).

The order comes from each container's role (`orderContainers` in `lib/apps/container-order.ts`):

- **stop:** app, worker, sidecar, cache, database, so a database loses its clients first;
- **start:** database, cache, sidecar, worker, app.

Within one role the declared order holds (reversed for a stop). The role is the install record's (`database` for
the container named by `database: { sidecar: … }`). The primary (main) container is always `app`. Any other
container's role is read from its own name in the manifest (the part after `app-<id>-`, never the app id): a name
containing `postgres`, `mysql`, `mariadb`, `mongo` or `database`, or the word `db`, gives `database`; `redis`,
`valkey`, `keydb`, `memcached` or `cache` give `cache`; `worker`, `queue`, `cron`, `scheduler` or `job` give
`worker`; anything else is `sidecar`.

- **Quiesce** stops every container in stop order. A timeout ends the update before its first checkpoint:
  `writer-stop-timeout`, "Update not started: `<container>` did not stop in time. Nothing was changed." Recovery
  restores nothing (nothing changed), starts what was stopped and reopens the app.
  A stop that ran out of time can still end later. So for an update that changed nothing, recovery waits for that stop
  to end (as long as the stop's own timeout, never cancelling or killing it), starts the app, starts it once more when
  the late stop took it down meanwhile, and its fence stops no container (unless the update
  had already fenced the app's database). When that try fails too, the app is tried
  again in the background, five times over about 15 minutes, whatever failed; only the last failure raises the app's
  recovery alarm.
- **Recovery** (restore and the recovery fence) tries a clean stop twice. It forces the stop only when a kill can
  cost nothing: every restore point the plan needs for that container exists (its runtime copy and the snapshot of
  each mutable volume it mounts), and the update had reached its apply phase (an `applying` or `verifying` step on
  the record), which is when `restore()` puts the restore points back. It then logs "[app-update] `<app>`
  `<operation>`: `<container>` did not stop cleanly during recovery; forcing it (its restore point exists and is
  restored next)". Before the apply phase nothing is restored, so nothing is killed: the stop stays clean and
  recovery is retried. A restore point is never taken from a killed container.
- **Reopen** after a commit uses clean stops only: the data is live, so a container that does not stop leaves the
  reopen pending (retried by recovery) instead of being killed. The update then waits until the app answers
  ([below](#after-the-commit-the-app-answers)).
- **The migration runner's** idle init (`trap : 1 2 3 15 28 30 37; sleep 86400 & wait`) ends on the signals a
  clean stop sends; a bare `sleep` as PID 1 would ignore them and wait out the timeout.

Starts (`startRuntime`, `verifyRestored`) follow start order, and a `database` or `cache` container must be ready
before the next one starts: the app's own PostgreSQL engine, or any container with a `postgres` health check,
answers `pg_isready -U <app user>` inside the container; any other one passes its declared HTTP health check, if it
has one. Logs are never parsed. The app's own health checks run once every container is up. The rule is
`readinessCheck` in `lib/apps/container-readiness.ts`; the reconcile queue and installs start containers in the same
order, and the queue waits for the same readiness. The check comes from the manifest of the version that runs: the
new one for the first start and for a reopen after a commit (the installed frozen copy; if it cannot be read the
plan's is used and that is logged), the plan's (old) one after a rollback.

## How the provider runs an update

Before the operation starts, while the app still runs, `updater.ts` downloads every new OCI image (pinned to its
digest by `freezeUpdateOCIImage`) into Incus's image store with `fetchImage` (`lib/incus/snapshot.ts`): `POST
/1.0/images` with an OCI `pull` source, its operation followed for its progress text, brief network failures
retried (`retryImageFetch`), at most 60 minutes. An image the store already has (matched by the identity Incus gives
every OCI image: its alias and `<registry>/<repository> (OCI)`; a digest only, never a tag) is not downloaded again.
The storage pools of the rebuilt containers' roots need four times the image's compressed size free beside the
recovery set's own reserve (`assertImageDownloadRoom`, `insufficient-recovery-capacity`). A failed download throws
`image-download-failed` with no journal operation and nothing stopped. Each rebuild, and a database move's `check`
stage, then takes the local image by its fingerprint (`source: {type: image, fingerprint}`): no registry is read
while the app is down. An image found in the store that Incus had cached for an earlier container can expire before
the rebuild; Incus would not refuse that rebuild up front but fail its operation ("Image not provided for instance
rebuild"), so the rebuild first asks the store for the fingerprint and downloads a missing image again, and a rebuild
whose operation fails that way with the image gone is downloaded and run once more. The downloaded images are not marked `cached`, so Incus never expires
them; the box's image pruning removes them once no container uses them. System containers (Caddy, Pi-hole,
PostgreSQL) download the same way before their stop (`system-updater.ts`). Both hold the image store from the lookup
until the update ends, so the pruning never deletes an image between the lookup and the rebuild, or the previous
image before a way back has run.

Right before the rebuild (an app's, a System container's or a database move's) the Control Panel has Spine unmount the
container's root if it is still mounted (`POST /api/appliance/incus/stopped-instance-root`). Incus counts who uses that
mount and lowers the count in a stop hook that the container's own monitor process runs. When that process died (killed,
or the box ran out of memory), the count stays too high until Incus restarts: the root stays mounted while the container
is stopped, and Incus fails the rebuild with "Error deleting storage volume: Failed to remove '`<path>`': device or
resource busy". Spine unmounts only while Incus says the container is stopped, only that pool's own datasets, and never
by force. When it can't (an older Spine, or something still reads the root), the rebuild runs as before; if it fails this
way the update is rolled back with the code `runtime-busy`, by hand and at night with the advice to restart the box
([troubleshooting.md](troubleshooting.md#an-app-update-says-a-part-of-the-app-was-still-in-use)).

1. Persist the frozen recovery plan and add an ingress denial owned by the operation.
2. Stop every container cleanly in stop order, the database last, then turn off their autostart. Fence a database in the
   shared PostgreSQL and prove no one else writes to it. (Before 0.14.0 autostart went off first. A clean stop that runs
   out keeps Incus's hold on the instance until the container is really down, and every change to it is refused: an app
   that ignored its stop stayed closed, because its autostart could not be put back.)
3. Checkpoint: stopped runtime copies (their NIC and proxy devices masked as `none`), volume snapshots, a validated
   logical archive of a shared-PostgreSQL database, and the scoped metadata.
4. Run hooks and migrations under a temporary idle init with services stopped. A native runtime made from another
   Debian base first moves onto the box's own (`native-rebase-<i>`, before `native-replace-<i>`; Spine rebuilds its
   root, its volumes stay; [native-apps.md](native-apps.md#on-the-box)). All code is replaced before any new code
   starts; the app's own database engine is not rebuilt and keeps its image, environment and configuration,
   unless the new version moves it to a new engine image (`database.engine_upgrade: dump-restore`, see
   [Moving to a newer PostgreSQL](#moving-an-apps-own-postgresql-to-a-newer-major)): then the move runs here, after
   the other containers are replaced and before the generated configuration is written.
   Generated config, env and commands are applied under the checkpoint; existing credentials and settings are
   kept, not regenerated. A credential or setting the new version needs that the box never installed (an empty
   `${sso.*}`, `${database.*}`, `${identity.*}` or `${youeye.*}`) stops the update and rolls it back; an empty
   `${ai.*}` does only while AI Settings are on: with them off (no `${ai.*}` value installed) every one is empty
   by design, so a variable a new version adds from them starts empty, as an install renders it (since 0.9.0;
   before, Open WebUI's update to 0.14.0 stopped wherever AI Settings were off for it). A rebuilt OCI container
   takes its new image's own variables (its `Env`, read from the registry with the image's configuration before
   anything changes): Incus copies them into the instance at create and keeps the old image's on a rebuild (since
   0.6.22; before, a `PATH` or `PG_MAJOR` of the old image stayed). A variable the manifest declares, a platform
   variable and the trust bundle's keep their values; one only the old image had stays. An image `VOLUME` above a data path gets an empty tmpfs device
   ([app-manifest.md](app-manifest.md#image-volumes-above-a-data-path)). A secret new in the release (never declared by the installed version) is generated first, one journal step
   each (`generate-secret-<name>`, since 0.6.20), and so is one the installed version declared that no YouEye ever
   wrote and nothing a running install ran used (since 0.9.0, [market.md](market.md#updates)); any other
   declared secret without a value stopped the update in preflight (`installed-secret-missing`: restore the app from a
   backup, or `youeye app secret generate <app> <name> --yes` when nothing used it). Config in custom volumes is written through the volume API while
   stopped.
5. Start the new version in start order with ingress still fenced. The release's jobs (`jobs:` with `update` in
   `when`, since 0.6.24) run after every container but main is started and healthy and before main starts, one
   journal step each (`job-<name>`): a job's container is created, runs its command and is deleted whatever the result;
   a failed job fails the update, whose restore points undo what it wrote. A job container a Control Panel restart
   left behind is deleted by the recovery fence. Re-point the app's connection ACLs and check every connection NIC is
   still there (`verify-connections`). Run first-start migrations and health checks. The app's other web addresses
   (`routes:`) follow the release: a dropped one's route goes (`remove-route-<name>`), a new one's is written with the
   app's gate and its address held for the app (`add-route-<name>`), and the ingress denial is raised again over it.
   A new address another app already holds is skipped (the update goes on) and raised as a health issue. The whole
   recovery set is kept until the installed version and migrations commit.
6. Verify code identity, installed version, declared health and the original desired state.
7. Reopen: give a shared-PostgreSQL database its original grants back while the app's containers are stopped, then
   restore the original running states in start order, autostart and ingress. The shared platform engine is never
   started by recovery.
8. Clean up only what the operation owns (copies, snapshots, staging). A cleanup failure cannot undo committed
   data.

### After the commit: the app answers

The reopen starts the app's containers once more, and some apps need half a minute or longer before they serve a page.
So "Update complete" comes once the app answers (`lib/market/app-answers.ts`, called by `updateMarketApp`): each
container that ran before the update and declares a health check is waited for in start order, as long as its check
allows and all of them together at most two minutes.

- The wait is outside the transaction and after everything the update records: the app's lock and the platform
  lifecycle are free, so the app can be stopped or removed and a System update can start. An app stopped or removed
  meanwhile ends the wait.
- It never changes how the update ended. An app that does not answer in time is updated all the same; its message adds
  that it is still starting (`UpdateResult.stillStarting`).
- A Control Panel restart during the wait leaves the update done: its queue job recorded that end, with the
  operation's id, before the wait.
- An automatic update's caller gets the result before the wait (nobody watches it), so the night's history does not
  depend on the app answering. It may ask for the next app's update at once: that one runs when this wait ends.
- A stopped app, a rollback and an update that changed nothing (already up to date, a move to the Market) do not wait.

### An interruption before the commit

On an uncommitted interruption, recovery restores the whole set instead of re-running hooks or SQL:

- every container is stopped (recovery stops above);
- each runtime copy is copied again and swapped in under the container's name with the original devices and
  profiles. Between the delete of the failed container and the rename, Spine clears what the failed rebuild may have
  left at its path (`POST /api/appliance/incus/leftover-instance-path`): a rebuild that fails can leave the old root
  dataset mounted at `/var/lib/incus/storage-pools/<pool>/containers/<name>`, and no rename succeeds onto it. Spine
  unmounts only datasets of the pool's own ZFS pool and removes the then empty directory; anything else there stops
  the rollback with "`<path>` blocks the restore: `<reason>`" (`recovery_required`; see
  [troubleshooting.md](troubleshooting.md#an-app-update-rollback-says-blocks-the-restore)). A Spine without the
  route (404), or a box that is not a sealed appliance (409 `appliance_required`), leaves the path as before. `youeye app recover` runs the same restore;
- the restored container gets the original MAC addresses (`volatile.<nic>.hwaddr`) in a write of their own:
  putting a masked NIC back makes Incus clear that NIC's volatile keys, a MAC set in the same request included. The
  container keeps its address on the app network, so Caddy routes, doorways and connections keep working. A MAC
  write that Incus refuses ("the MAC addresses of restored `<container>` could not be written") or a MAC that does
  not hold is logged ("did not keep its MAC addresses") and the rollback goes on;
- volumes go back to their snapshots, a shared-PostgreSQL database to its logical archive, and the update-owned
  metadata to its checkpoint (the shown `credentials` included, since 0.6.20);
- the secrets the journal's `generate-secret-<name>` steps name are deleted (intended or completed: an absent one is
  fine); no other secret is touched;
- the routes the journal's `add-route-<name>` steps name are removed and the app lets go of an address its restored
  release never had; before the ingress denial lifts, the restored release's routes that a `remove-route-` or
  `add-route-` step touched are written again (one that cannot be written yet is left to the app reconciler, which
  writes every missing route of the record);
- the containers that ran before start again in start order.

A failure before the apply phase restores nothing: what still runs keeps running, and the rest is started. A failed
verification stops writers and fences the database again; `recovery_required` keeps reservations and checkpoints
(`recovery-fence-unverified` when the fence itself could not be set). Only update-owned metadata fields are
restored; newer credentials, grants, admission and deletion markers stay as they are.

**Security state** (`securityParts` in `update-provider.ts`): the app's own security fields of install.json (owner,
installation, sign-in, domain, database identity, shared folders, storage, AI connection, credential state; never
fields the update writes, such as the shown `credentials`, nor `updatedAt`), every file under its app directory (`secrets/` included,
bounded; links and devices refused), its credential projection, its admission policy (revision and state, no
timestamps; no box-wide user list: the policy revision moves whenever this app's admission changes) and its
non-private admission resources. It is compared only in `restore()`, after the generated secrets are deleted,
and only to log: a rollback never restores
security state (the credential and install record can't change meanwhile: their writers need the app lock the update
holds), and an unreadable state never blocks recovery. Reopening after a commit compares nothing, and the PostgreSQL fence checks only the
operation and database identity. Operations stuck on builds before 0.6.9 therefore finish at the next Control Panel
start.

**An uncommitted update whose rollback is not verified** (`recovery_required`, or recovery still unfinished when the
update returns) returns `errorCode: 'recovery_required'`, whatever failed first: "The update failed and the app could
not be brought back: it stays in maintenance and its recovery points are kept. Retry recovery (youeye app recover
<app>)…". A first failure's own message ("Nothing was changed." after a stop timeout) is shown only once its rollback
is verified. Such an operation is still pending when the update returns, so the update API (`update-http.ts`,
`pendingUpdateReport`) answers it as pending with that message and `code: 'recovery_required'`: JSON `409` with
`status: 'pending'`, the stream a `pending` event. Other pending operations keep `code: 'operation_pending'`: a
committed one says what did not finish (below), and one that was rolled back with only its cleanup left says "Update
pending. Check its status or retry recovery."

**A committed update whose reopen did not finish** returns `success: false` with `errorCode:
'committed-reopen-pending'` (never "success" while the app is in maintenance); after a reopen, a later failure
(cleanup, access reconciliation) is `committed-post-update-failed`. The status's `reopened` tells the two apart. Every
failure, including recovery at Control Panel start, logs its cause.

**When the box is not ready for the recovery at a start.** After a power loss on a box with many apps, Incus can take
minutes to answer and to start every container, the web server's and the platform database's too. Before each try the
Control Panel takes one quick look at the box (`lib/market/box-ready.ts`, 5 seconds at most): Incus answers and has no
container left to start, Caddy's admin address answers, and `youeye-postgres`, where it exists, runs and takes
connections. A try that fails after a look that said no raises no issue, whatever failed. After a look that said yes only
Incus being too busy counts: it refused, dropped or never answered a request (`incusNotAnswering` in
`lib/incus/unanswered.ts`), or an operation did not end in its time. The app stays blocked by its operation, the rest of
the start goes on, and the same recovery runs again in the background once Incus answers and has started its
containers: after 30 seconds, then 1, 2, 4 and 8 minutes (`RECOVERY_RETRY_DELAYS_MS` in
`lib/market/update-operations.ts`). While another operation holds the app or a System update the platform, it asks
again every 30 seconds, for up to an hour, without using up a try. The issue is raised when the last try fails, or at
once when a try fails for another reason. A recovery or a removal the owner asks for meanwhile wins. The issue names
the retry first ("Press Retry recovery in Settings → Apps, or run youeye app recover <app>."), and removing the app
while keeping its data only for when that fails again.

## Databases

### A database the app runs itself

An app update's restore point for a database the app runs itself (`database: { sidecar: … }` in the manifest,
`database.mode: own` in the compiled model) is a snapshot of its volumes taken with the whole app cleanly stopped,
together with a copy of its old containers. No login, dump or engine knowledge is involved, so any engine, login
setup and extension set works (Immich: PostgreSQL 14, one `immich` superuser, vector extensions).

- The engine's files must be in declared volumes (its `data:`), at least one writable, that no other container
  mounts (`own-database-storage-undeclared`, `unsupported-shared-resource`).
- The engine's image never changes inside an app update unless the new version declares how its data moves
  (`postgres-runtime-change-excluded`): its files open only with the same engine version and extensions. Without
  `database.engine_upgrade` the engine container is not rebuilt and keeps its environment and configuration. With
  `engine_upgrade: dump-restore` (since 0.6.22) the update moves the data to the new image, as below.
- SQL migrations run in the shared PostgreSQL only; with the app's own database they are refused
  (`sql-migration-own-database-unsupported`).
- Any other sidecar with volumes (MariaDB, Valkey, SQLite in a volume) needs nothing more: it is a container with
  volumes like the rest of the app, stopped cleanly, snapshotted and restored with it.

App backups are different: they dump an app-owned PostgreSQL logically with the app's own login
(`backup.ownPostgres`, compiled from `database: { sidecar: … }`; `lib/backup/app-backup.ts`), because a backup must
survive a version change and a snapshot does not.

- A backup of a stopped engine starts it briefly, dumps it and stops it again.
- Restoring an app's own database creates the app owner only from the frozen manifest's `PGUSER` and private
  `PGPASSWORD` secret; the container's `POSTGRES_USER` (default `postgres`) replaces the database. The app role
  gets no superuser or create-database rights. Missing or ambiguous owners are refused.

### Moving an app's own PostgreSQL to a newer major

A new version whose database sidecar runs a newer PostgreSQL (Immich's 14 → 18) declares
`database: { sidecar: …, engine_upgrade: dump-restore }`. The update then accepts the new sidecar image when the
container keeps its name and type (OCI) and the database stays the app's own; anything else is still
`postgres-runtime-change-excluded`. The move runs inside the app update, after its restore point (the runtime copies
and the volume snapshots of the stopped app), with every other container stopped. Each stage is one journal step
(`database-move-<stage>`) and the update's progress says "Moving the database to PostgreSQL <n>":

| Stage | What it does |
|---|---|
| `inspect` | Mounts the update's staging volume, starts the old engine alone and reads its version, its databases, their extensions and the exact row count of every table (tables that belong to an extension are left out). The engine's `POSTGRES_USER` must be a superuser. |
| `dump` | `pg_dumpall` of the whole engine (roles and every database) into the staging volume, its size and sha256 recorded; the old engine stops. |
| `check` | Rebuilds the container on the new image (with the new image's variables, its `PATH` among them, the manifest's `PGDATA` kept, and an empty tmpfs at an image `VOLUME` above the data volume, as PostgreSQL 18's `/var/lib/postgresql`: [app-manifest.md](app-manifest.md#image-volumes-above-a-data-path)) and starts it idle, its entrypoint replaced, on the old files: its PostgreSQL major and the extensions it carries. An older major (`database-engine-downgrade`) or an extension a database uses that the image lacks (`database-extension-missing`) is refused here, before anything is emptied. |
| `empty` | Empties the data volume (PGDATA), still idle. |
| `initialize` | Writes the new version's environment for the database container and starts it: its own entrypoint initialises the empty PGDATA (`initdb`, `POSTGRES_INITDB_ARGS`). It must answer on TCP, keep its files in the data volume (`data_directory` is the old PGDATA or a folder in it, as Immich's image makes `$PGDATA/18`: an image that moved its default, as PostgreSQL 18's official image did, needs `PGDATA` set in the manifest) and run the major the image said, with every extension the databases use. |
| `restore` | Drops the empty databases the fresh engine made (`POSTGRES_DB`), checks the dump's sha256 and loads it with `psql -v ON_ERROR_STOP=1`. The fresh engine already has its bootstrap superuser, so the dump's `CREATE ROLE <it>;` line, and only that one, is left out; its `ALTER ROLE` (password, attributes) still applies. |
| `verify` | `vacuumdb --all --analyze-in-stages`, then every database, extension and table row count must match what `inspect` read. The engine stops and the staging volume is unmounted. |

- **Space.** The dump goes to a custom volume of the update's own in the data volume's pool
  (`<data volume>-move-<update id>`, labelled `user.youeye.kind: app-update-staging` and the update's id), never
  through the Control Panel. The preflight reserves 1.2 × what the data volume holds + 64 MB for the dump and as much
  again for the restored files (the snapshot keeps the old ones) in that pool, on top of the update's checkpoints;
  an update the pool can't hold is refused before anything stops (`insufficient-recovery-capacity`). The data
  volume's usage is an upper bound of `pg_database_size`, and it is known with the engine stopped.
- **Failure and restarts.** Any failure, at any stage, rolls the whole update back: the runtime copy brings back
  the old image, environment and devices without the staging mount. The snapshot restores the old files. A
  Control Panel restart during a move is a failure too: recovery rolls back, it never resumes a move. The cleanup of
  the update, committed or rolled back, deletes the staging volume after verifying its labels and attachments.
- **Removal after failed recovery.** A committed update or verified rollback keeps its established outcome.
  Otherwise, keeping data restores the checkpointed volumes and pairs them with the pre-update roots.
  With app writers stopped, a temporary copy of the old engine checks the files without a network. The running
  PostgreSQL directory, major and system identifier must match a cluster found before the entrypoint ran.
  The engine must read the databases and match the saved version, extensions and table counts when available.
  The probe stops before the journal records success. Until then an error leaves the snapshot and dump in
  place for a retry. The app stays offline.
- **Changing a delete to a keep.** The Control Panel checks the staging disk against Incus expanded devices
  and the volume's `used_by` list before detaching it from the stopped database container. Detaching preserves
  the dump. After staging the old roots, the Control Panel checks for a newer keep request before deleting
  the database volume with its snapshots. A restart reconciles the journal's delete intent with a fresh
  storage read. If the volume survived, a keep still runs the database checks. Confirmed deletion allows
  cleanup of the dump and leaves a later keep with an incomplete inventory. An unavailable pool or an
  unknown attachment stops removal until the owner can retry.
- **What the preflight checks** (`database-move-unsupported`): PGDATA (the container's `environment.PGDATA`, default
  `/var/lib/postgresql/data`) is the mount point of the database container's own writable volume with backups
  enabled. The new version keeps the same `POSTGRES_USER` and, when it sets `PGDATA`, the same path.
- The app's backups record the engine's major (`ownPostgresMajor` in `backup-meta.json`, since 0.6.22). A backup
  made with a newer major than the app's database runs is refused on restore: "This backup was made with PostgreSQL
  <n>; the app's database runs PostgreSQL <m>. Update the app first, then restore the backup." Older backups, and
  ones without the field, restore as before (a dump loads into a newer engine).

### The shared PostgreSQL

A database in the shared platform PostgreSQL keeps its logical checkpoint: one database inside a shared server
can't be snapshotted alone.

- Logical restore targets one dedicated database and keeps the current roles, passwords and grants (grants are
  captured before the drop, saved encrypted, and reused on retry).
- Migration SQL runs as the app's own non-privileged owner, never as an admin with `SET ROLE`. The session must
  already suppress statement, error and duration logging; preload and logging settings are checked first. Unsafe
  settings refuse the migration.
- Captured `psql` output from an earlier format may start with one known command tag; recovery strips only that
  exact prefix and refuses anything else.

## Refusals

Refusals for databases, storage and stops, with their messages from `lib/market/update-http.ts`:

| Code | When | Message |
|---|---|---|
| `writer-stop-timeout` | a container did not stop within its timeout while the update quiesced the app, and the app was brought back | "Update not started: `<container>` did not stop in time. Nothing was changed." (the provider's message, naming the container) |
| `recovery_required` | an update failed (for any reason, a stop timeout included) and its rollback could not be verified | "The update failed and the app could not be brought back: it stays in maintenance and its recovery points are kept. Retry recovery (youeye app recover <app>); the cause is in the Control Panel log." |
| `database-command-timeout` | a command on the app's database in the platform's PostgreSQL got no answer in time (120 seconds for the commands that only handle files): the box was too busy | "The box was too busy: `<command>` on the app's database did not finish within `<N>` seconds. The update was rolled back: the app runs its previous version. Try again later." ("The update was not started." when nothing had begun) |
| `postgres-runtime-change-excluded` | the new version changes the image of the app's own database container without `database.engine_upgrade`, or renames or retypes it | "Update not possible in place: the new version changes the app's own database engine without declaring how to move its data. Nothing was changed." |
| `database-move-unsupported` | the new version moves the app's own database (`engine_upgrade: dump-restore`), and PGDATA is not on a writable data volume of the database container's own, or the new version changes `POSTGRES_USER` or `PGDATA` | "Update not possible in place: the new version moves the app's own database to a new engine, and this installation's database can't be moved automatically (see the Control Panel log). Nothing was changed." |
| `database-engine-downgrade`, `database-extension-missing` | the new image's PostgreSQL is an older major, or lacks an extension a database uses; found in the move's `check` (or `initialize`) stage, before anything is emptied, and rolled back | the refusal itself (it names the majors or the extensions), then "The update was rolled back: the app runs its previous version, its database unchanged." |
| `sql-migration-own-database-unsupported` | an SQL migration for an app with its own database (no manifest field declares SQL migrations today) | "Update not possible in place: it runs an SQL migration, which an app with its own database can't use. Nothing was changed." |
| `own-database-storage-undeclared` | the app's own database engine has no writable declared volume of its own | "Update not possible in place: this app's own database does not keep its files in a declared volume of its own, so no restore point can be taken. Nothing was changed." |
| `unsupported-storage-topology-change` | the new version changes, removes or moves a volume a container had, or adds one that is not a shared folder | "Update not possible in place: the new version changes where this app keeps its files (an update may only add a shared folder). Nothing was changed." |
| `shared-folder-unavailable` | no connected storage location holds a shared folder the new version adds, and a location set up for apps can't be read (it may be there) | "Update not started: a shared folder the new version uses may be on a storage location that is not connected. Connect it and try again. Nothing was changed." |
| `shared-folder-path-in-use` | the new version mounts an added shared folder at a path inside or above another mount of that container | "Update not possible in place: the new version mounts a shared folder where the app already keeps other files. Nothing was changed." |

Boxes before 0.6.14 refused every app with its own PostgreSQL that had extensions or a single superuser login
(`own-postgres-update-unsupported`), and one without `backup.ownPostgres` (`own-postgres-recovery-undeclared`);
neither code exists now.

## Integration contract for security and policy writers

Code that changes an app's credentials or access policy uses the same lock. Check the caller's authorization
first, then hold the lock through the whole change:

```ts
import { withAppLifecycle } from '@/lib/market/update-admission';

await withAppLifecycle(appId, async () => {
  // read the current state and persist the change here; await everything
  await mutateAppSecurity(appId);
});
```

(`mutateAppSecurity` stands for your own code.) Re-read generations and policy inside the callback. Detached work
loses the lock when the callback returns.

| Interface | Contract |
|---|---|
| `withAppLifecycle(appId, work, options?)` | serializes changes to one app across processes; an unfinished update refuses with `AppLifecycleAdmissionError` (`recovery_required`) |
| `options.resources` | also checks these resource identities against unfinished updates |
| `withContainerLifecycle(name, work, options?)` | container actions: resolves the owning app from records (never by splitting the name) and checks recovery-copy markers |
| `withAppLifecycles(appIds, work)` | several apps, locked in sorted order |
| `options.automatic` | the reconcile queue's own hold: the app is marked held, but no begin or end is announced |
| `isAppUpdateReserved(appId)` | advisory only, for status; not a lock |
| `isAppHeld(appId)` | an operation of this process holds the app; for probes, not a lock |
| `updateNeedsRecovery(record)` | true until `cleanupComplete` |
| `updateResourceKey(resource)` | SHA-256 of `[kind, scope, name]` |

Resource kinds: `app`, `container`, `volume` (scope: pool), `database` (scope: engine), `metadata`; `capacity` is
still read in records written before 0.6.9 and no longer created. Do
not add credentials, policy bodies or other fields to the journal record.

The service credential store holds the same lock for its reads and writes
([app-service-credentials.md](app-service-credentials.md)). Core backup and full restore hold every affected app's
lock plus the shared identity and Pointer locks; user creation and deletion hold the identity lock. Pointer backup
stops its writers for the dump and file capture, then restores its running state.

## Restore and setup

- Setup restore rebuilds a pending installation only after the archive's and the box's ownership, installation
  and owner UUIDs match; it never changes grants or makes a policy ready. Archived stopped/disabled intent
  survives; running apps must pass health after restore. Setup restore then schedules the normal Control Panel
  restart to load the SSO environment ([setup-readiness.md](setup-readiness.md)).
- A paired core and app restore keeps the managed Pointer installation, routing owner, group and acknowledged app
  credential. Every identity and credential preview must match the archive; a mismatch fails the restore instead
  of creating a duplicate or rotating the key.

## Automatic updates

The nightly automatic app updates ([market.md](market.md#automatic-app-updates)) run this same transaction,
unchanged, through `updateMarketApp` as a background caller (it waits its turn in the one-update-at-a-time queue,
with no user time budget). It asks for exactly the version it decided on (`expectVersion`): when the market offers
another one by the time the update starts, nothing is changed (`version-changed`) and the job takes the new version
on its next tick or night. Before it starts, the job reads that version's manifest for `manual_update`; when the
manifest can't be read, or is another version, it does not start the update that night (`manifest-unavailable`,
skipped). Only an operation made after the update took the app counts as its own: an owner's update that ran while
it waited is not. How an update ended decides what happens next (`auto-update/classify.ts`):

| Ended | How it is told | Next |
|---|---|---|
| committed (also `committed-reopen-pending`) | **installed**: an update-history entry with the release notes | — |
| the catalog's `manual_update` applies; `input-required`, `input-invalid`, `setup-changed`, `folders-widened`, `folders-refused`, `source-changed`, `source-not-accepted`, `source-unavailable`, `web-page-changed` (nothing changed) | **held**, one notice | waits for the owner or another version |
| no operation, or an operation rolled back before its apply phase (no `applying`/`verifying` step), `insufficient-recovery-capacity`, `image-download-failed`, `version-changed` and `manifest-unavailable` among them | **skipped** | the next night; held with a notice after three (`skipped-nights-space` when the restore point was the reason, else `skipped-nights`) |
| rolled back after its apply phase (`rolled_back` with an apply step) | **failed**, one notice, a `rolled-back` history entry | that version is not tried again automatically |
| `recovery_required`, or still pending | **failed**, one notice; the existing recovery issue stays | the owner recovers the app |
| `operation_in_progress`, the app's lifecycle busy | not counted; the apps after it go on | the next tick |

A failure before the apply phase restores nothing and starts what was running ([How the provider runs an
update](#how-the-provider-runs-an-update)), so a skipped night leaves the app as it was. The job never starts an
update while a backup set or a restore holds the backup operation lock, or while an earlier update of the app is
unfinished. Each version on offer is tried at most once a night; a newer version that becomes due later in the same night is still taken. An app whose install record can't be read is passed over (logged), not the apps after it. The job's
state (`app-auto-updates.json`) that is damaged starts over; one that can't be read stops the job until it can, so
a held or failed update is never forgotten and retried. Notices waiting to be sent go out in the same turn as the
updates, so the two never write the state over each other.

## URL changes and automatic starts

URL reconfiguration holds each app's lock across its env, config, restart, metadata and SSO work, re-reads the
metadata after locking, and resumes an interrupted change only for the same requested URL. Automatic starts of app
containers go through the app's reconcile queue (`lib/apps/app-reconciler.ts`): it takes the same lock, re-checks
Incus state, autostart, intent, maintenance and storage under it, and holds it until the Incus operation ends. An
app reserved by an update is never touched; a user operation waiting for the lock goes first
(`isUserOperationWaiting`), for at most two minutes, also while the queue waits for a database under the lock. The
queue runs outside the context of the operation whose end asked (`outsideOperation`), and a reconfigure restarts an
app for the platform keys only when a value changed, once. Dashboard manifest sync and AI status writes are serialized
with these too. How the queue works: [control-panel.md](control-panel.md#app-health-and-automatic-restarts).

## Tests

The update suite uses fake providers; it proves driver behaviour, not the real thing. Real hook, SQL, runtime and
config failures, process death and reboot, both PostgreSQL ownership kinds, catalog app behaviour and encrypted
backup and restore must be tried on a test VM.
