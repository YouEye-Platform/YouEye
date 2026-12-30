# Spine: seed, selection and updates

Spine is the host agent and the `youeye` CLI. An appliance has two kinds of Spine:

- **Seed** — the binary baked into the image at `/usr/local/bin/youeye`. Every boot starts with it.
- **Selected** — a Spine stored on State under `/var/lib/youeye-state/spine/<sha256>/youeye`, chosen per System slot
  in `/var/lib/youeye-state/spine/selection.json` (`youeye.spine-selection.v1`):

  ```json
  {"schema":"youeye.spine-selection.v1","slots":{
    "A":{"current":{"sha256":"…","version":"0.6.12-dev.4","line":"0.6.12","source_tree":"…","described_sha256":"…",
                    "helper_contract":1,"disk_layout":1},
         "previous":{…},"trial":{…, "trial_starts":1}}},
   "updated_at":"…"}
  ```

  An entry is identified by `sha256`: the payload is stored and checked under it, and nothing compares the other
  fields with a running binary. `version` is the name the release gave this Spine (a build name up to 0.6.12),
  else the line the binary reports, else the release's line; it is never empty, because a Spine up to 0.6.11 in
  the other slot drops an entry without it.
  `line` and `source_tree` (from 0.6.12) describe the binary for people; `described_sha256` says which binary they
  describe, because an older Spine that replaces an entry keeps keys it does not know, and they are dropped unless
  it equals the entry's `sha256`.

  Payloads the record no longer names are removed by the System update pruning (since 0.6.22;
  `spineselect.PruneUnselected`): it keeps every digest the record holds (entries it cannot read included), the
  Spines running now and a payload written within the last hour, so a box keeps two to four Spine binaries
  ([core-release-contract.md](core-release-contract.md#checkpoint-and-recovery), "Old checkpoints").

## Launching

`cmd/youeye/main.go` calls `spineselect.MaybeDelegate` before anything else. The seed runs these commands itself:
`appliance prepare`, `spine …`, `version`, `help` and `completion` (`SeedOnly` in
`spine/internal/spineselect/launch.go`). For every other command (the API service, `boot …`, `update …`) it execs
the booted slot's Spine: an unconfirmed **trial** while it
has start attempts left (three API starts), else **current**, else **previous**, else itself. A slot without a
record runs the seed — a fresh install, a factory reset, or the other slot after an A/B rollback finds its own
choice untouched.

A selected Spine is used only if its payload matches its digest, is not group- or world-writable, and declares the
same `disk_layout` and `helper_contract` as the running source supports; otherwise the launcher logs why and falls
back. Nothing else ties Spine to the image: a check that needs a trusted Spine accepts the seed or this slot's
selected Spine. The image itself is tied to the installed release through an image binding on State
(`core-update/image-bindings/<appliance sha256>.json`: the image's `image_version`, `build_id` and `source_tree`), not
through any name ([core-release-contract.md](core-release-contract.md#the-update-transaction)).

## Commands

| Command | Does |
|---|---|
| `youeye spine status` | seed, the Spine the booted slot runs, and both slots' selection |
| `youeye spine install <file> --sha256 <d> --version <v>` | run a binary as a trial; keep it when healthy (`--version` is the name in the selection record, shown and never compared) |
| `youeye spine adopt` | run the installed release's Spine (first deployment calls this) |
| `youeye spine rollback` | make the slot's previous Spine current |
| `youeye spine use-seed` | clear the slot's selection; the seed runs |
| `youeye boot first-deploy\|bless\|setup-gate\|network\|setup-page` | the boot steps (systemd units call these; `setup-page` is Go, the others embedded scripts) |
| `youeye mdns run` / `youeye mdns name` | run Avahi for the LAN adapter (`youeye-mdns.service`) / print the published name |

`youeye version` shows the installed release's version (the release document's `version`; on dev that is the dev
name) and, per part (System image, Spine, Control Panel, UI), the same version or `from <release>` when the part was
reused from an earlier release (the full name on dev, only another line elsewhere). It never shows a build name.
On beta and stable from 0.6.13 on, a part reused from an older line shows the release's version too, without
`from <line>`: their documents hold every file themselves and name no build, so nothing in them says which release
first carried the part (dev and alpha documents name the release that stores the file, `artifact.release`).
`--verbose` tells a reused part by its tree. Incus follows, then every other app and service with its version (each
part once: the list leaves out the parts named above).
`youeye version --verbose` adds the release's tree and each member's tree and sha256; it shows no image identity
(that is the image build's name, which no screen and no command's normal output shows: `youeye update system
status` and `youeye appliance commit-healthy-slot` name slots only). The Spine line says what runs: `0.6.13 (current on State, slot A)`, `(seed in the
image, …)`, or "not the installed release's" with its sha256. The Control Panel line names the installed release
when the container's `version.json` has the member's tree, else "not the installed release's: tree …". The
installed release is the committed receipt's, or before the first commit the installer's selection, shown as
`<version> (installing)`. `youeye status` and the console show the same release version. `youeye spine status`
prints the same `release` line and, for the seed and each selected Spine, its line (`0.6.12`) and sha256; the record
in `selection.json` keeps the stored names (build names up to 0.6.12), which a Spine up to 0.6.11 in the other slot
reads. Messages about a selected Spine (a missing payload, a digest mismatch, an abandoned trial) name it by line and
the start of its sha256. `youeye channel get` prints only the repository and channel. The Spine API has
`GET /api/spine/status` (the same view); `GET /api/version` answers the binary's own `version` (its line since
0.6.13, its build name before; a 0.6.11 Spine compares it during a Spine trial of 0.6.12), the installed `release`
(what callers show and compare) and the binary's `source_tree`. `GET /api/releases/channel` no longer has `installed_build`.

Other commands people use on a box: `youeye status`, `youeye doctor`, `youeye logs [control|id|ui|api|<app>]`,
`youeye support report` (the diagnostics report, [diagnostics.md](diagnostics.md)),
`youeye updates …` (automatic updates, [below](#automatic-updates)), `youeye network refresh|dns-check` (`dns-check`: does the home network's DNS answer the box's name,
[youeye-names.md](youeye-names.md#routers-that-block-private-answers)), `youeye network show [--json]|set dhcp|set
static --address <a.b.c.d/nn> --gateway <ip> --dns <ip> [--keep]|keep|undo` (the box's network setting, [Network
changes](#network-changes)), `youeye console screen [--off-after never|1|5|10|30|60] [--text on|off]` (when the box's own
screen turns off and whether it shows plain text, [install.md](install.md#the-boxs-screen-tty1)), `youeye tls status|fallback on|off` (the
certificate, and where a YouEye Names name stands; the box certificate for it,
[youeye-names.md](youeye-names.md#the-box-certificate)), `youeye channel get|set`, `youeye update core …` (see [core-release-contract.md](core-release-contract.md)),
`youeye appliance health|ssh-key`, `youeye app …` (for example `app install <id> [--source <id>]`,
`app update <id> [--allow-setup] [--allow-folders] [--set name=value]`, `app auto-update <id> [on|off]` (whether the nightly job updates the app,
[market.md](market.md#automatic-app-updates)), `app inputs <id> [--set name=value]` (the values an app asked
for at install; `name=-` types one without echo, [app-manifest.md](app-manifest.md#values-the-owner-types-inputs)),
`app install <id> --sign-in <entry id>.username=<name> --sign-in <entry id>.password=-` and `app sign-in <id> <entry
id> [--username <name>] [--password -]` (the sign-in the owner chooses for an app: at install, and changed later for
an entry the app takes again on a restart; a password is read only from standard input, hidden on a terminal, and
one given on the command line is refused; `market info <id>` names the entry ids,
[app-manifest.md](app-manifest.md#a-sign-in-the-owner-chooses-credentialschoose)),
`app secret generate <id> <name> --yes` (a secret an update stopped on, `installed-secret-missing`; it never replaces
one and never prints it, [market.md](market.md#updates)),
`app usb [<id>]`: the box's USB devices and whether it can put apps on the home
network, or what an app was given; see [market.md](market.md) and
[app-manifest.md](app-manifest.md#the-home-network-and-usb-devices); `youeye gpu` and `app gpu <id> [on|off]`: the
box's GPU and whether an app uses it, [market.md](market.md#the-gpu); `app ports <id> [--open <name>[=<port>]]
[--close <name>] [--add <container>:<tcp|udp|both>:<app port>=<box port>]` and `app install <id> --port
<name>=<number>|closed`: an app's ports on the box,
[app-manifest.md](app-manifest.md#ports-on-the-box-and-apps-with-no-web-page)), `youeye market list|add|remove|accept|refresh|search|info|official-lane`
(markets by address, [market.md](market.md#markets-and-consent); `youeye market source …` and `repo …` no longer
exist), `youeye shared-folders [delete <name> [--yes] | access <name> [--remove]]` (the household's shared
folders with their household access, deleting one no app uses, and giving household access again or taking it off;
[market.md](market.md#household-access)) and `youeye backup …`. `youeye --help` lists all of them;
[troubleshooting.md](troubleshooting.md) shows them in use.

The commands that talk to the Control Panel (`spine/internal/controlapi`) give an ordinary request 2 minutes. A
request the Control Panel answers only when its work is done gets 30 minutes: `youeye orphans clean`,
`shared-folders delete`, `shared-folders access`, `app remove`, `app start|stop|restart`, `app recover` and `app gpu <id> on|off`. Streamed operations (install, update, backup, restore)
bound only the wait for the first answer. When the bound passes, the command says the operation may still be
running, not that the Control Panel is unreachable.

## The API

`youeye.service` runs `youeye api serve`. It listens on the Unix socket `/var/run/youeye/youeye.sock`
(`spine/internal/config/defaults.go`), mode 0666 on the host; access is controlled by who gets the socket. Spine
passes it into `youeye-control` with an Incus proxy device, so the Control Panel is its main client
(`control-panel/src/lib/spine/client.ts`). The routes are registered in `spine/internal/api/server.go`; the main
groups are:

| Routes | For |
|---|---|
| `/api/health`, `/api/version`, `/api/status`, `/api/metrics`, `/api/spine/status` | status |
| `/api/config` | the platform config (`/var/lib/youeye/config/youeye.yaml`) |
| `/api/postgres/credentials`, `/api/pihole/credentials`, `/api/control/sso`, `/api/ui/sso` | credentials the Control Panel needs (`/api/ui/sso`: POST writes the dashboard's sign-in settings and starts it with its start at boot on; DELETE removes its YouEye ID client settings and restarts it on the rest: `youeye-ui` keeps running, because a System update checks, replaces and health-checks it) |
| `/api/releases/index`, `/api/releases/channel`, `/api/releases/notes` | the box's channel index (for native apps and Pointer), its release notes ([release-notes.md](release-notes.md)) and its channel (the official Market's lane is not taken from it: every box reads `main`, and `dev` only by the owner's choice, `youeye market official-lane dev`; [market.md](market.md)) |
| `/api/appliance/core-update/{status,check,stage,activate,resume,recover,cancel}` | System updates |
| `/api/appliance/remote-access/keys`, `/api/console…` (console access) | host access |
| `/api/appliance/network` (GET; PUT `{ipv4, keep?}`), `/api/appliance/network/keep`, `/api/appliance/network/undo` (POST) | the box's network setting and its changes ([Network changes](#network-changes)) |
| `/api/appliance/dns-check` (GET) | whether the home network's DNS servers answer the box's name, compared with a public answer ([youeye-names.md](youeye-names.md#routers-that-block-private-answers)) |
| `/api/appliance/incus/leftover-instance-path` (POST `{pool, name}`; sealed appliances only, elsewhere 409 `appliance_required`) | an app update's rollback clears what a failed rebuild left mounted at `/var/lib/incus/storage-pools/<pool>/containers/<name>` once Incus has no instance of that name: every mount there of a dataset of that pool's own ZFS pool is unmounted (plain unmounts), then the empty directory is removed (`{state: "absent" \| "removed", path, unmounted}`). Another file system or a mount inside is refused before anything is unmounted, and files left after the unmounts are left as they are: 409 `leftover_refused` with the reason (which says what was done) ([app-update-transactions.md](app-update-transactions.md#how-the-provider-runs-an-update)) |
| `/api/appliance/incus/stopped-instance-root` (POST `{pool, name}`; sealed appliances only, elsewhere 409 `appliance_required`) | before a container's rebuild: unmounts the root of a container Incus says is stopped, when Incus left it mounted at the same path (`{state: "clean" \| "released", path, unmounted}`; plain unmounts, and the directory stays). 409 `leftover_refused` with the reason for a container that is not stopped, a mount that is not a dataset of that pool, a mount inside, and a root something still reads; no such route (404) on a Spine older than it ([app-update-transactions.md](app-update-transactions.md#how-the-provider-runs-an-update)) |
| `/api/appliance/incus/rebase` (POST `{name}`; sealed appliances only, elsewhere 409 `appliance_required`) | an app update moves a stopped native app container onto the pinned base image (`youeye-debian`): its root is rebuilt from the image with the app's files carried over, and its devices and volumes stay (`{state: "current" \| "rebased", name, from, to, release}`; `current`: it already runs on it). Refused before any change with 409 `rebase_refused` and the reason: YouEye's own containers (`youeye-*`: the core ones run from OCI images and are never rebased) and an update's copies (`ye-*`), a running container, one not made from a Debian image or not on ZFS, too little space (running out of it before the swap included), a regular user the new root would lose. Any other failure is 500 after the old root was put back, or is put back by the next call ([native-apps.md](native-apps.md#on-the-box), [troubleshooting.md](troubleshooting.md#the-base-image-of-the-system-containers)) |
| `/api/appliance/images/load` (POST `{path, expect}`; sealed appliances only) | load an OCI image file below `/var/lib/youeye` into Incus ([Images from files](#images-from-files)): `{digest, fingerprint, reused}`; refusals `{code, error}`: 400 `invalid_request` (also a path outside `/var/lib/youeye`, links included), 409 `digest_mismatch`, 422 `invalid_archive`, 507 `no_space` |
| `/api/core/ui` (POST `{start, restart}`) | make `youeye-ui` from the installed release's dashboard image, or start or restart the one there (its folder changed: the bridge token, the env file the Control Panel or the sign-in settings wrote); `start: false` leaves a new one stopped (a fresh install's dashboard waits for its database) ([Core containers](#core-containers)) |
| `/api/core/identity/restart` (POST) | restart `youeye-id` and answer once YouEye ID serves its signing keys again (after the box's address changed) |
| `/api/appliance/lan-announce` (PUT) | Drive sends `{"smb":true,"time_machine":"Time Machine"}` after a keeper pass. Use `null` for no backup disk and `false` for no SMB. Spine saves the last choice in State and follows setup, LAN address and site name changes. Before the first call it advertises no shares. Older releases return 404. |
| `/api/appliance/usb`, `/api/appliance/lan` (GET) | the host's USB devices and serial ports; the wired interface apps join the home network on, with the box's address and its `prefix` (the home network's prefix length, from 0.10.0) and `without_link` (its wired ports that have no link now, from 0.12.0) |
| `/api/appliance/disk` (GET) | the pool's and the disks' health ([Disk care](#disk-care-api-service)); 503 `not_read_yet` before the first read, no such route (404) on a Spine older than it |
| `/api/appliance/space` (GET) | the room left on State, the running System image and Data ([Disk space](#disk-space)); no such route (404) on a Spine older than it |
| `/api/appliance/usage?range=` (GET) | what each container takes: live, or with `range=day\|month\|year` its history ([Usage](#usage)); 400 for another range, 503 when the box's own numbers can't be read, no such route (404) on a Spine older than it |
| `/api/appliance/free-space?path=` (GET) | `{path, free_bytes}`: the space staging may use at a path under `/var/lib/youeye`, without the system reserve ([The system reserve](#the-system-reserve)); 400 for any other path, 404 on a Spine older than it |
| `/api/appliance/shared-folders/access` (GET `?pool=&volume=`, POST `{pool, volume, remove}`) | household access of a shared folder (`ye-shared-<name>`, only a volume Incus marks `user.youeye.kind=shared`; its path is worked out by Spine, never taken from the caller): POST starts the pass that gives the household group (1000) read and write on every file (`remove`: the one that takes it off and puts back each file's own permissions) and answers at once with the status; GET is the status: `{state: none \| running \| done \| failed \| waiting, remove, files, changed, errors, error, volume_created_at, started_at, ended_at}`. One pass at a time on the box, at the lowest CPU and I/O priority; a folder not mounted (no app on it runs) is `waiting`, and a running pass stops as `waiting` when the last app on it stops. Kept in `/var/lib/youeye/shared-access/<pool>_<volume>.json`; a Spine that restarts starts a running pass over; a shared folder restore stops and forgets it. 400 for a name that is not a shared folder; no such route (404) on a Spine older than it ([market.md](market.md#household-access)) |
| `/api/appliance/drive-versions` (GET; PUT the wanted state), `/api/appliance/drive-versions/release` (POST `{pool, volume, snapshots?}`) | Drive's older versions: the Homes' and shared folders' Drive snapshots mounted read-only for `youeye-drive` ([Drive's older versions](#drives-older-versions)); no such route (404) on a Spine older than it |
| `/api/appliance/storage/snapshot-use` (GET) | how much room each custom volume's snapshots take ([Drive's older versions](#drives-older-versions)); no such route (404) on a Spine older than it |
| `/api/appliance/shared-folders/places` (POST `{pool, volume, places: ["media/movies", …]}`) | makes the places of household folders in a shared folder (only a volume Incus marks `user.youeye.kind=shared`; its path is worked out by Spine). Each part of each place is opened without following a link, or made 2775 with group 1000 and the household's default ACL; a folder with nothing but folders in it that Incus made because it was missing, or that an interrupted call left (root, 0711), is given the same, any other existing folder is left as it is. Answers `{made: [places it made or repaired]}`. A volume Incus has not mounted is mounted at a private path for the call. 409 naming a part that is a link or not a folder (nothing is made), 400 for a name that is not a shared folder; no such route (404) on a Spine older than it ([market.md](market.md#household-folders)) |
| `/api/backup/*` | backups and restore |
| `/api/apps/logs?app=&lines=` (GET) | an installed app's last lines (100 by default, 500 at most) per container, without the app's stored secrets (`app-<id>/secrets/*`, the `inputs/*` its installed manifest's frozen copy marks secret, its sign-in client's secret; 6 characters or more, removed by value in their usual encodings; a 500 that says so when YouEye ID does not give the client's secret), redacted as the support report is, then again for secrets an app prints in words ("password is …", `key=…`, credentials, `SECRET_KEY_BASE …`) (`{app, lines, redacted, containers: [{container, role, text, error}]}`; 404 for no such app): what an admin's AI agent reads with `app_logs` ([youeye-api.md](youeye-api.md#managing-the-box)) |
| `/api/containers/logs?name=&lines=` (GET) | the last lines (100 by default, 500 at most) of one container of the default project, redacted as `/api/apps/logs` is: `{name, source: console \| journal, lines, redacted, text, reason, detail}`. An app's Debian container gives its journal, every other container what it printed (`/var/log/incus/<name>/console.log`, at most the last 4 MB are read): no command ever runs inside a part of YouEye or a container no install record names. YouEye's parts' logs also lose the values of YouEye's own stored secrets. `reason` says why there is no text: `no-log`, `stopped` (an app's Debian container that is off), `unreadable` (`detail`). 400 for a name that can't be a container's, 404 with `no container <name>` for none; a Spine older than it has no such route (404 without that text) |
| `/api/support/report`, `/api/support/report/<id>` | the diagnostics report ([diagnostics.md](diagnostics.md)) |
| `/api/app-exec`, `/api/app-exec/<app>` (`GET`, `PUT`, `DELETE`) | the apps' Docker API stand-ins for manifest `exec:` ([architecture.md](architecture.md#app-doorways)) |

### PAM sign-in checks

`POST /api/auth/verify` (`{username, password}` → `{authenticated, username, groups}`) checks a password against
the host's PAM with `pamtester login`. Its only caller is the Control Panel's password sign-in (`/api/auth/login`,
`lib/auth/pam.ts`), which answers only on the local setup host before setup and on loopback `:3000`. No app
container gets the socket. The Control Panel's sign-in limits are the front door. Spine's gate
(`spine/internal/api/pam_gate.go`, since 0.6.19) is a backstop that slows and caps, and never locks a
username:
- **Bounds first (0.6.20).** The body is read up to 4 KiB, and the username must match
  `^[A-Za-z0-9_][A-Za-z0-9_-]{0,31}$` (at most 32 characters, never a leading `-`, the Control Panel's
  `PAM_USERNAME`). Past either the answer is `400` before the gate, so such a name keys nothing and reaches no
  command line; `id` gets `--` before the name.
- **Failures only.** Only wrong passwords count, per username, within `api.auth.window_minutes` (5). A success
  clears them, and the right password is always answered at once with `authenticated: true`.
- **Slow-down.** Past `api.auth.max_attempts` (5) failures, the answer to a wrong password is held 1 s per further
  failure, at most 5 s. The hold happens after the check has given back its slot.
- **Cap.** At most 4 checks start at once. A check gives its slot back after 750 ms even while pamtester still runs
  (a wrong password sits in PAM's own fail delay), so the owner waits at most about that long behind failures. At
  most 32 pamtester processes run in all.
- **Queue.** At most 64 requests wait, each at most 10 s. Past either, the answer is `503` with `Retry-After: 10`.
  The endpoint never answers `429`. The Control Panel shows both as "try again in N s".

Nothing is stored: the counts live in memory, and the config keys keep their names and defaults.

**Control Panel restarts** (`spine/internal/api/control_restart.go`). The Control Panel asks for one after setup, a
server restore, a URL change and new YouEye ID clients (`POST /api/control/restart?delay=<s>`; `POST
/api/control/sso` only writes the environment the next start reads). Spine answers `scheduled` at once and, after
the delay, restarts only when the platform is idle. Every Control Panel install, update, uninstall, restore and
setup, and every Spine backup and restore, holds the lifecycle lock in `/var/lib/youeye/state/app-updates` (shared)
while it runs. A request that starts such work takes it first, before it reads a market, a manifest or a release
(`holdPlatformLifecycle` in `control-panel/src/lib/market/update-admission.ts`: catalog, URL and bundle installs, the
source switch, system container rebuilds and a restore, which imports the backup set from the drive before it takes
the backup operation lock; since 0.6.15): an install still loading the catalog on a box whose DNS
was slow used to be restarted under, and the stopping Control Panel then held the CLI unanswered. The other user
operations need no such hold, because nothing slow runs before their lifecycle lock: an app update (Market app or
Pointer), an uninstall, start/stop/restart, an update recovery and a server URL change read only the request and
local state (journal, install record, settings) and then take the lock, and their network reads (market, release,
certificate, Names) happen under it. A platform backup takes that lock once per archive and lets go of it between archives (so a System
update can run between two archives instead of waiting for the whole set); for the whole set, and a restore for its
whole run, the Control Panel holds its backup operation lock `/var/lib/youeye/backups/.operation.flock`.

A restart asked for while app work runs is made when that work ends: the restart setup asks for lands about 1 s after
an app install that was started right after setup ("restarting the Control Panel after 1m12s of app or platform
work"), and an ordinary install asks for none. The restart closes the Control Panel's port for about 0.3 s; since
0.6.18 Caddy rides that out instead of answering 502 (`docs/architecture.md`, "Control Panel restarts behind
Caddy").

A Spine archive step (`/api/backup/run`, `/api/backup/restore`) arrives in the middle of such an operation. A System
update asked for meanwhile holds the admission gate exclusively for up to 60 s while it waits for the lifecycle lock
(which the restore holds), then gives up without a reservation; a restart attempt holds the gate for a moment too.
A step that found the gate busy used to be refused, which failed the restore or backup midway. Since 0.6.15 the step
waits instead: it tries again every second for up to 90 s (`AdmitOrdinaryWait`, `OrdinaryAdmissionWait` in
`spine/internal/systemupdate/core_lifecycle.go`), holding no lock between attempts, and stops when the Control
Panel's request ends. Only a busy lock is waited for: a System update, recovery or independent copy that owns the
platform (its reservation) still refuses the step as soon as the reservation is read (it is read once both locks
were got, so while its owner still holds one of them exclusively the step sees a busy lock and keeps trying). A backup set whose next archive is refused that way
(a System update got its reservation between two archives) ends cleanly: the set is marked failed and deleted, so
nothing is left `creating`, no half set lists as a recovery point and nothing goes to the drive; the backup operation
lock is released; a scheduled backup records the reason (`lastError`), no `last_run`, and is tried again 30 minutes
later, or 30 s after the Control Panel restarts (`lib/backup/scheduler.ts`;
`control-panel/tests/backup-set-refused-archive.spec.ts`). The Control Panel waits 150 s for the start of a backup
archive (`ARCHIVE_STEP_TIMEOUT_MS`; the archive is then made in the background and polled). Eight steps are
different: Spine does the whole work before it answers. They are the archive restore (`/api/backup/restore`:
verify, decrypt, extract), the volume restore (`/api/backup/apply-volumes`), the Incus prepare and instance import
(`/api/backup/incus/prepare`, `/api/backup/incus/import-instance`), a shared folder's restore
(`/api/backup/shared/restore`, see [control-panel.md](control-panel.md#backups); a swap a stopped Spine left
halfway is put right when `api serve` starts, tried again every 30 s while Incus is not answering), a Home's
restore (`/api/backup/home/restore`, the same swap for a person's Home, with its own record in
`/var/lib/youeye/backups/.home-restore/`; at start Spine also deletes any one-use `ye-restore-<16 hex>` volume marked
as a Home that an import cut off before its record left on any pool; a server restore's one-use imports are not
Homes and stay) and the drive
store and import
(`/api/backup/repository/store`, `/api/backup/repository/import`). Their time grows with the data, and the Control
Panel holds the lifecycle lock and the backup operation lock while it waits.

**Every such step ends** (since 0.6.15; `spine/internal/backup/step.go`). Its commands (`openssl`, `tar`, `cp -a`,
`incus …`, `restic …`) used to run without any limit, so a hung incusd or a drive that stalled under restic kept the
handler, and both locks, until Spine was restarted: no System update was admitted and no backup or restore could
start. Now they run under a context that ends when the Control Panel hangs up (the handler reads the request body
to its end, `stepRequestContext`, or Go's server would not notice) or after 6 hours (`StepCeiling`, one step, the
same length as the longest wait of a Control Panel restart below). The command then gets SIGTERM (restic removes
its repository lock), SIGKILL 30 s later, and if it still has not gone 30 s after that (stuck in the kernel on a
dead drive) the step answers without it. The step fails with "the step was stopped: it ran longer than its time
limit" or "… the request ended". The Control Panel waits 6 h 15 min for these calls (`BACKUP_STEP_TIMEOUT_MS`),
so it gets Spine's answer and always ends too. There is no progress watchdog: the commands print nothing while
they work. A drive command ends after 15 minutes (`lsblk`, `mount`, `sync`, `wipefs` …), and `mkfs` and `umount`,
whose time grows with the drive, after 60 (`mediaLimit`). The 6 hours of a drive store or import start before the
drive is mounted, so the mount counts inside them. What a step undoes after it was stopped has its own limits:
2 minutes per command and 5 minutes for all of one step together (`stepCleanup`), so a step answers at the latest
about 7 minutes after its 6 hours, inside the Control Panel's 15. A failed `mkfs` on a new backup drive
(`/api/backup/media/prepare`) used to leave a partition without a filesystem, which lists as "an existing
non-YouEye filesystem" and could not be prepared again; Spine now wipes the partition and the drive
(`wipefs --all`), so the drive reads as blank, and says so in the error when the wipe failed too. The archive steps
of a backup (`/api/backup/run`, made in the background) have no such limit yet.

What a stopped step leaves is never read as whole by a later run:

- archive restore: the half-decrypted tar is removed; a partly extracted staging directory is cleared by the next
  restore into it, and the caller got an error;
- volume restore: the copies are made beside the live paths and removed on any failure (also the one that was
  being copied, which a failed `cp` used to leave); the context is checked before the renames, and the renames
  (the commit) are then finished regardless;
- Incus prepare: stopping the `incus` client does not stop incusd, so an import may still end there. An image is
  known by the hash of its files and found by the next run; a volume is imported under a one-use name
  (`ye-restore-<16 hex>`) that no run reads and is deleted when incusd answers in time, and the volumes the step
  had already created are deleted the same way. An import that ended in incusd only after that delete leaves its
  one-use volume: the next prepare deletes every custom volume of that name form in the pools it restores into
  before it imports (one restore runs at a time, and nothing else uses the name). A stopped rename may have
  ended in incusd too: when incus had said the final name was free and it is there after the stop, that volume is
  deleted with the others;
- instance import: when incus had said the name was free and the instance is there right after the stop, it is
  deleted (`incus delete -f`). An import that ends in incusd later still leaves the instance; the restore got an
  error, and a later import of that name is refused while it exists ("target instance already exists"), so it is
  never taken for a restored one. "Was free" means incus answered "not found": an incus that merely failed to
  answer is never a reason to delete;
- drive store: a snapshot exists only when `restic backup` ended well, and the drive's catalog
  (`YOUEYE-RECOVERY.json`, below) lists the set only after `restic check` passed; a stopped removal of old
  automatic points (below) is finished by the next scheduled store. A restic that was killed outright (power cut,
  no answer to SIGTERM) leaves its repository lock, with which `check` and `prune` refuse to run: before a store
  or an import Spine runs `restic unlock`, which removes only the locks of processes that are gone;
- drive import: restic restores into `.importing-*`, removed on every way out; the set gets its name by one rename.
  A read (`restore`, `dump`, `snapshots`) waits up to 2 minutes for a restic that has the repository to itself
  (`--retry-lock`; old points are being removed); a point still locked then answers 409 and "try again in a few
  minutes".

If Spine stops, its socket closes and the wait ends with an error.

**Which automatic recovery points stay on the drive** (`spine/internal/backup/retention.go`). A store of a scheduled set
first removes the old scheduled points, so a full drive has room for the new one. The drive keeps the last 7 days, 4 ISO
weeks and 6 months that have a scheduled point, in the household's time zone (`youeye.yaml`; UTC without one). A
scheduled set holds only the apps that were due, so the newest one of a week may lack the app that is backed up weekly:
in each of these periods Spine keeps the point that holds the most (core, apps, shared folders and Homes, by the drive's
list; the newest of equals), then the one that holds the most of what is still missing, until everything backed up in the
period is in a point that stays. With every app daily that is about 15 points. Manual and pre-restore points always stay
and are never looked at, and so does a scheduled point whose contents are not known (`record_unread`, or no `source`). An
app that is no longer backed up keeps its points until they are older than the 6 months.

The order is: list the snapshots and bring the drive's list in line with them; when there is something to remove,
`restic check` (nothing is removed from a repository that fails it), `restic forget` with exactly the chosen snapshots,
the list without them, and `restic prune --max-repack-size 0`, which gives the room back (nothing is packed anew, which
would need room) and can take long: a box that stops then leaves a list that is right. Then `restic backup`, `restic
check` and the list with the new point. The empty file `.youeye-room-owed` on the drive is there from before the
`forget` until a prune ended well, and while `restic backup` runs: when either was cut off or failed, the next
scheduled store prunes even when no point is old. Through 0.12 the rule was restic's own (`--keep-daily 7 --keep-weekly
4 --keep-monthly 6`, after the backup); restic counts for each set of paths by itself, and every set has its own path,
so it never removed anything. The first automatic backup with the new rule removes what has gathered.

When old points can't be removed (the repository fails its check, say), the backup goes on and is stored; the answer of
`POST /api/backup/repository/store` then has `retention_error` beside `status`, a sentence for the owner, and the next
scheduled store tries again. A set is only begun when the drive has room for all of it, plus 1 % and 64 MB (after a
prune, when room is owed): restic 0.18 can wait for itself for ever when a drive fills up near the end of a set. When
it has not, or `restic backup` still finds no space (with under 256 MB free there; what it had written is pruned), the
store answers 507: "The backup drive is full. Older automatic backups were already removed; use a larger drive or back
up fewer apps." (for a manual backup, which removes nothing, "The backup drive is full. Use a larger drive or back up
fewer apps.").

**The drive's list of recovery points** (`YOUEYE-RECOVERY.json`, `spine/internal/backup/catalog.go`) is what Settings →
Backup lists and what a new box's setup restore offers. It is written to a temporary file that is fsynced, renamed
over the old list, and the drive's top folder fsynced; a store then syncs the whole drive (`syncfs`) before it answers,
so a power cut or a pulled drive right after a backup leaves the old list or the new one, and what the person was told
is on the drive is. A failed sync fails the store. Before 0.11.0 the list was renamed into place
unsynced, and a hard stop could leave it empty while the repository held every point.

A list that can't be read (empty, cut off, or not `youeye.recovery.catalog.v1`) is never written back as it is, and
never shortened to the newest point. A store with the recovery key lists the repository's `youeye-v1` snapshots and
brings the list in line with them: a point whose snapshot retention removed goes, and every snapshot the list lacks
(all of them after a lost list, or one whose store was cut off between the snapshot and the list) is read back from the
set record it holds (`restic dump <snapshot> /<backup-id>/backup-set.json`: apps, shared folders, Homes, size, created time,
source identity), with `rebuilt_at` set and the check's time as `verified_at`. A snapshot whose record can't be read
is still listed, with its snapshot time and reason and no apps; one the drive failed to read is marked
`record_unread` and read again by the next store or rebuild. A
snapshot whose own store stopped after `backup` (its check failed) is listed by the next store, whose
check covers the whole repository. The damaged file is kept beside the list as `YOUEYE-RECOVERY.json.damaged-<time>`.
When the repository can't be listed either, the store keeps the damaged file aside and fails with the reason (the new
snapshot stays in the repository; the next store or a rebuild lists it). Each aligned list records the repository's
snapshot IDs (`repository_snapshots`, the file names in `snapshots/`, read without the key before the snapshots are
listed). `GET /api/backup/repository/catalog` answers `catalog: "unreadable"` while the repository holds snapshots and
the list is lost or damaged, or when it holds a snapshot the list was not aligned with (a store that stopped after its
snapshot, also after retention removed others; a list without the IDs, written by an older Spine that shortened it to
its newest point, when there are more snapshots than points); the points the list has are answered with it. While a
store runs on the drive, its own new snapshot does not count. A drive with no snapshots answers `"ok"`, whatever its
list; one whose `snapshots/` folder can't be read answers `"ok"` only for a readable list. `POST /api/backup/repository/catalog/rebuild`
(`media_id`, `passphrase` or `use_stored_passphrase`) does the same read-back without a store, writes the list and
answers its points (no `restic check`: rebuilt points have no `verified_at` until the next store gives them one); with
no repository it keeps a damaged list aside and answers none. A key that does
not open the repository (restic's exit code 12) answers 422.

For a Control Panel restart, Spine takes
the lifecycle lock, the admission gate and the backup operation lock exclusively, and checks that no System update
or recovery reservation is present; an independent copy's does not count, as the copy waits for this restart. Until
it can, it tries again every second: an install started just before setup's end finishes first, a backup set is not
cut between two archives (which left it `creating`), and the Control Panel keeps answering meanwhile. While it
restarts it holds the three locks, so new work waits (a backup or restore asked for then finds its lock busy) and runs
in the new process. If the
stop still waits for open requests after 45 s, Spine ends them and starts the service. Requests made while a restart
waits share it. A waiting restart is recorded in `/var/lib/youeye/control/.restart-pending`, so after a Spine restart
the next `api serve` makes it. The record is removed only when the service has been started again (since 0.6.15;
it used to go before the restart, and a restart that failed was lost): a restart that fails (Incus busy, systemd
in the container not up yet, a start that fails after the kill) is tried again, six times with a growing pause (10 s
to 5 minutes), and after that the record stays for the next `api serve`. A restart is only tried while the
`youeye-control` container runs (`incus list`, every 5 s until it does, and again after a failed try): after a boot
the API service starts before the container, and the resumed restart used to spend its six tries, about 5 minutes,
on a container that was not there yet. Waiting for the container counts no failure and takes no lock.

The wait has an end: 6 hours (since 0.6.15). Locks say that something holds them, not that it moves, so a hung
install, a lifecycle directory that cannot be read or a lock file in an unexpected state kept the restart,
and the new address or YouEye ID clients it was asked for, waiting for ever. After 6 hours Spine restarts without
the locks and logs "restarting the Control Panel WITHOUT waiting any longer: …; work that still runs in it is cut
off" (`journalctl -u youeye | grep control-restart`). Six hours is longer than any install and any System update;
It never restarts under two things:

- a System update or recovery that owns the platform (a readable reservation): that restarts the Control Panel
  itself, the Control Panel is closed meanwhile, and it ends by itself;
- a platform backup or restore (the backup operation lock is held). A restore of a large box or a backup to a slow
  drive can run longer than 6 hours, and the first cut of the bound ended them half-way. The lock is a kernel lease
  of the Control Panel's process, so it is held exactly while that process is in a backup or restore. When the
  6 hours end under one, the log says "a platform backup or restore is still running; the Control Panel restart
  … does not cut it off" and the 6 hours start again, so whatever still holds a lock after the backup gets its
  full time and a lifecycle lock that is truly hung is still restarted over. A backup or restore that itself hangs
  (one Spine step cannot any more: it ends after 6 hours, above) keeps the restart waiting: restart the Control Panel (`incus restart youeye-control`) or the box, and the waiting restart is made. So that this does not go unseen, from then on
  Spine looks at the lock once an hour and logs "a platform backup or restore is still running; the Control Panel
  restart asked for … ago has waited for it past its longest wait since …" (the 6 hours start again at each such
  look), and `GET /api/control/restart` answers `{"waiting": true, "waiting_since": …, "backup_held_since": …}`.
  The Control Panel's health monitor reads that every 5 minutes and shows the owner the issue "A backup or restore
  has not finished" (a warning, `control-panel.restart.held-by-backup`, `lib/health/control-restart-held.ts`)
  until the restart is made or the lock is free.
  The same answer also carries `"restarting": true` while the restart is being made, and `"failed": "<reason>"` once
  a restart was given up after its tries (until the next request). A Spine command that needs the Control Panel
  restarted (`youeye deploy`, `youeye network refresh`) asks `api serve` for it through this endpoint and polls it, so
  the restart outlives the command; an ask that failed (a slow or refused answer) is sent again before any status is
  trusted. Only when Spine's service is not there (no socket, or nothing listens on it, for a minute while the
  command waits) does the command make it itself. A given-up restart, or one whose ask failed, counts as still owed
  for the host check: its next pass asks for it again, also when the env file already holds the right HOST_IP
  (since 0.10.0).

A restart of Spine starts the 6 hours again.

Each start of `api serve` also refreshes Pi-hole's port-53 address and starts Pi-hole
(`spine/internal/cmd/hostipcheck.go`). The same check keeps the Control Panel's raw proxy device (`port3000` on
`youeye-control`, `127.0.0.1:3000` on the host, which the CLI uses) localhost-only: it reads the device and changes
it only when it differs (`RepairControlPanelPortProxy`, `spine/internal/container/control.go`). Until 0.6.14 it
removed and added the device at every start and in every steady-state repair, which cut every connection through
it (the CLI's event streams ended with "unexpected EOF"). While a System update or recovery holds the platform the
check waits and logs "[host-ip-check] waiting: System update or recovery owns the platform lifecycle; checking
again in …" (it was logged as `ERROR`). On an appliance whose first platform deployment has not finished (no
`/var/lib/youeye-state/first-deploy/complete`), the check waits for it ("[host-ip-check] waiting: the first platform
deployment owns the core containers until it finishes"): the first deploy starts `api serve` itself, and the check
used to start the Pi-hole the Control Panel had just created stopped, before its address and update-check edit,
which failed the first deploy with "The instance is already running". The UI's egress block (network ACL `ye-ui-egress-block` on `youeye-ui`,
which keeps the UI from calling the Control Panel) is handled the same way: `EnforceUIEgressBlock`
(`spine/internal/container/ui.go`) verifies it and recreates it only when it differs. Until 0.6.14 every start
detached, deleted and recreated it, and the UI had no block in between.

**The channel index answer** (`spine/internal/api/releases.go`). `GET /api/releases/index` is answered from a copy
kept for 5 minutes plus 0–10 % jitter (`releasecache.NextChannelIndexCheck`). A refresh goes through
`releasecache.FetchChannelIndex`, which tries the index addresses in order and sends `If-None-Match` with the ETag
of that address's last good copy in this process; a `304` answers the copy and counts as a refresh. After a failure
the host is not asked again for 30 s, doubling up to 10 minutes, and meanwhile the last good index is answered;
only with no good copy yet is the answer the error (502 with `code`). Changing the channel starts over. The update
check (`youeye update core check`, `ChooseCoreRelease`) reads the index through the same conditional fetch, without
the 5-minute copy.

**The release notes answer** (`spine/internal/api/release_notes.go`). `GET /api/releases/notes` answers the
`notes.json` of the box's channel ([release-notes.md](release-notes.md)) as `{repository, channel, published_at,
fetched_at, lines}`, `lines` newest first as `releasecache.ParseReleaseNotes` read them. It is refreshed like the
index (5 minutes plus jitter, `If-None-Match` with the copy's ETag, back-off from 30 s up to 10 minutes, both counted
from when the fetch ended) and a `GET` never gets an error status. The fetch runs in the background, one at a time,
for up to a minute: a request answers at once from what Spine has, and only one with nothing yet (no copy, the host
not answered since the start or a channel change) waits up to 10 s for it, below the Control Panel's 15 s.
- the last good copy is kept on Data at `/var/lib/youeye/state/release-notes.json` (`youeye.release-notes-copy.v1`:
  repository, channel, fetched time, address, ETag and the file as published; readers ignore unknown keys), so it is
  answered after a restart and while the release host fails;
- when every address answers 404 the channel has no notes: the answer has no lines and the copy is deleted;
- any other failure (host down, a broken file, a file of another channel) answers the copy, or with none
  `{"lines": [], "unavailable": true}`; so does a release policy that cannot be read;
- a channel or repository change drops the copy (also one found on Data after a restart).

The update journal's `release_notes` field (`systemupdate`) is older, unused and not this.

## Images from files

YouEye's own container images come as release files, not from a registry ([architecture.md](architecture.md#the-pieces)).
`youeye image load <file> --expect sha256:<digest> [--json]` (root) and `POST /api/appliance/images/load` load one
into Incus (`spine/internal/ociimage`):

- **The file** is a standard OCI image archive: an OCI image layout in one tar, as `scripts/build-oci-image.py`,
  `skopeo copy … oci-archive:` and `docker save` write it, holding exactly one image (an image index is resolved to
  its linux/amd64 entry). Layers are plain or gzip tars; zstd and foreign layers are refused.
- **The digest comes first.** `--expect` is the image manifest's digest (what the build prints, `skopeo inspect`'s
  `Digest`), or the index entry's digest when the archive names an image index. The file is indexed and its index
  and manifest read and checked; a file that is another image is refused (`digest_mismatch`) before anything is
  written.
- **Reuse.** An Incus image whose property `youeye.oci.digest` is that digest is the answer (`reused: true`), and
  nothing is read further. Loading the same file twice on a box imports it once.
- **Checks.** The configuration must be linux/amd64 with one `diff_id` per layer; every layer is checked against its
  digest (as stored) and its `diff_id` (as a plain tar) while it is read, twice (once to list it, once to write it).
  Names that climb out of the root, device files, and hard links to a file the image does not keep before them are
  refused (`invalid_archive`), as is a file cut short.
- **Space.** Before the layers are merged and once their size is known, the data disk must keep 1 GiB free after the
  work folder, the copy Incus keeps in `/var/lib/incus/images` and the unpacked image (three times the root
  filesystem when both folders are on one file system): else `no_space`.
- **What Incus gets.** The layers are merged as an overlay mount would merge them (an upper entry replaces the same
  path; `.wh.NAME` removes NAME from the layers below; `.wh..wh..opq` hides what lower layers have in that folder)
  into one root filesystem tar, plus a metadata tar with `config.json` (the command, environment, working folder and
  the user as numbers, resolved in the image's own `/etc/passwd` and `/etc/group`; the mounts umoci writes for every
  image, `/dev/shm` and `/dev/mqueue` among them, then each `VOLUME` as an empty tmpfs) and `metadata.yaml` (properties
  `type: oci`, `description`, `youeye.oci.digest`, and the image's `org.opencontainers.image.*` labels as `oci.*`).
  That is the shape Incus itself makes for an image it pulls from a registry: an instance from it is an application
  container. Every property is in `metadata.yaml`: Incus 7.0.2's daemon crashes when properties come on the
  `incus image import` command line and `metadata.yaml` has none. Incus's fingerprint (the sha256 of the two tars)
  is computed first and must be what Incus answers; an image Incus does not then show as `type=oci` with the digest
  is deleted again. The same file gives the same fingerprint on every box.
- **Files.** The work folder is `/var/lib/youeye/cache/image-load/.load-*` on the data disk (never `/tmp`, which is
  memory), removed when the load ends, well or not; a folder left by a load that was cut off goes at the next load.
  Loads run one at a time (`/run/youeye/image-load.lock`).

## Core containers

The Control Panel (`youeye-control`), YouEye ID (`youeye-id`) and the dashboard (`youeye-ui`) are OCI containers
Spine makes from the installed release's `cp` and `ui` files (`spine/internal/corepart/`,
`spine/internal/container/core_oci.go`, `spine/internal/identityhost/`): the file is taken from the System update's
cache or downloaded, checked against the release, and loaded ([Images from files](#images-from-files)); Spine records
which image digest each release file holds (`<State>/core/images/`), and each container records the digest it was
made from (`user.youeye.core.image`). The System update and `youeye appliance health` compare the two.

- **No state inside.** The images have no shell. Each container's own files are in a host folder mounted read-only:
  `/var/lib/youeye-state/core/control/etc` at `/etc/youeye` (`control.env`, `sso.env`, the CLI and bridge tokens,
  the Incus client certificate, `core-component.json`) and `…/control/selection` at
  `/var/lib/youeye-state/core-selection`; `/var/lib/youeye-state/core/id/etc` at `/etc/youeye-id`;
  `/var/lib/youeye/core/ui/etc` at `/etc/youeye` in the dashboard. Spine writes them (whole files, renamed into
  place) and restarts a running container whose folder changed. The Control Panel also gets the data disk, the
  release cache (read-only), the host's `/proc/meminfo` and route table, a tmpfs at `/run/youeye` with Spine's socket
  in it, and the host's `/usr/bin/flock` (read-only, the same path: its locks on Data are the ones Spine takes on the
  host). YouEye ID gets only its folder and Spine's narrow door, behind its network rules.
- **Start command.** The part's own Node on `/opt/app/server.js`, with `--env-file-if-exists=` its env files. Node
  never lets an env file override a variable already set, so the images set only `NODE_ENV` and `HOSTNAME` (the same
  in every env file) and no `PORT`: each part's env file gives its own (YouEye ID 3001; `server.js` takes 3000 when
  none is set).
- **Logs.** The console output (`youeye logs control|id|ui|api`, the support report); there is no journald inside.
- **youeye-api** (AI agents' `/mcp`, [youeye-api.md](youeye-api.md)) is made from youeye-id's image, not from a
  release file: Spine's loop (`spine/internal/apihost/`, every minute under the lifecycle lock) makes, replaces,
  restarts or starts it to follow youeye-id, and a fresh install makes it right after YouEye ID. It is never part of
  a System update (the checkpoint owns it as optional), and a failure only warns (`GET /api/core/api`,
  `youeye doctor`). Its keys: YouEye ID's, the dashboard's and the Control Panel's agent door's (`control-token`, its
  copy `agent-door-token` in the Control Panel's folder); its ACL lets it out only to those three ports.
- **First deployment** makes `youeye-control` (`youeye deploy`), then `youeye-id` once the Control Panel has made its
  database; the dashboard when the Control Panel asks (`POST /api/core/ui`). First boot's resume check reads
  `user.youeye.core.image` of `youeye-control` and `youeye-id`.
- **Replacing** a part keeps the old container, stopped, as `<name>-previous`, with its `eth0` and autostart kept in
  `user.youeye.core.*` keys until the replacement is committed. Its `eth0` is masked (a `none` device) meanwhile, so
  Incus releases its DHCP lease: a lease left with the old MAC makes the bridge's DHCP give the new container a dynamic
  address instead of its static one. Restoring gives the old one back its name, `eth0`, address and devices and
  removes the new one ([core-release-contract.md](core-release-contract.md#core-parts-from-images)).
- **Trying a locally built image** (test boxes only; hidden from help): `youeye core try control|ui <image.tar>
  --expect sha256:<digest>` makes the part's containers (`control`: `youeye-control` and `youeye-id`, which run the
  same image; `ui`: `youeye-ui`) from that image with the same replacement (`spine/internal/coretry/`). Each must
  answer (the sign-in page, YouEye ID's keys, the dashboard's `/api/health`), and the image's schema step runs
  through the Control Panel (`core-component.json` gets a request of the try's own, `try-<digest>-<time>`; the
  release and file it names stay the installed ones). A failure gives the kept container back (the release's, or a
  try kept with `--keep`). A tried container carries `user.youeye.core.try` and keeps the marker from before the
  first try in `user.youeye.core.try.marker`. Another try replaces the tried container and keeps the release's.
  `--undo` gives the kept container back (with its marker); `--keep` removes it, and `--undo` then makes the part
  from the release's file (should that fail, the kept try runs again under the release's marker; `--undo` once more
  finishes it). Whatever makes a part from the release (a deploy, the dashboard's `POST /api/core/ui`) undoes a try
  first (`corepart.UndoTry`); the daily prune of finished updates leaves a try's kept container, and a tried
  container kept as `-previous` while a try runs (it holds `/run/youeye-core-try.lock`; the prune takes it for its
  loop). A System update commits a pending try and replaces the part only when it changes it; the tried container it
  keeps then is removed by the next prune or the next `core try`. Each command first mends what a try cut short: a
  part missing beside its `-previous` gets the kept container back under its name; a release's container left
  stopped or held is released and started; the marker comes back from `core-component.json.before-try` (kept only
  until the tried container holds it, and written back only over a try's own marker); the image the try loaded,
  named in `try-image` beside the parts' folders while a try runs, goes unless a container uses it. While it is named
  there, another part's commit (`youeye-api`'s keeper runs beside a try) leaves it alone. A try holds the platform's
  lifecycle lock shared, as ordinary work does, so no System update begins meanwhile; it is refused while a System
  update, a recovery or an independent copy is unfinished. See
  [development.md](development.md#the-quick-loop-on-a-test-box).

## Host maintenance (API service)

`youeye api serve` runs `internal/cmd/host_maintenance.go` at start and then daily, so it ships with Spine updates:

- **ZFS ARC ceiling:** `zfs_arc_max` = 10 % of RAM, at least 512 MiB, at most 16 GiB (Proxmox VE's rule plus a floor).
  Without it the ARC grows toward all RAM (about 6.9 GiB of 8 GB) and starves containers. Set only while the value
  is ZFS's default 0, so an administrator's own `zfs_arc_max` is kept.
- **Exec output sweep:** deletes `incus exec` output files older than a day under
  `/var/lib/incus/containers/*/exec-output/` (running containers; a stopped one's dataset is unmounted). Incus keeps
  them for ever. The Control Panel records no exec output any more (its commands run over websockets,
  [control-panel.md](control-panel.md#container)), so the sweep only clears files that older
  releases left.
- **Incus cached-image refresh and expiry off:** `images.auto_update_interval` and `images.remote_cache_expiry` are
  `0`. Every app and core image is pinned by digest, so Incus's periodic refresh of cached images (by default every 6
  hours) only costs registry requests. Incus would also delete a cached image (an app's image pulled at its install)
  once no new container used it for `images.remote_cache_expiry` days (by default 10), even while the app's running
  container was made from it, so a reinstall or a rollback downloaded it again; at `0` Incus never expires them, and
  the Control Panel's unused-image pruning removes the images nothing uses. New boxes get both from the Incus preseed
  (`spine/internal/incus/install.go`); host maintenance sets either one that is not `0` on existing boxes, retrying
  up to 10 times 30 s apart because Incus may still be starting (`✓ Incus cached-image refresh disabled …`, `✓ Incus
  cached-image expiry disabled …` in `journalctl -u youeye` when it changed one). The Debian base of the apps
  that run as system containers is the local image `youeye-debian`, which does not refresh by itself either: Spine
  imports it from the System image, checked against its pin, and moves the alias only when a new System image pins
  another build (`EnsureSystemBaseImage` in `spine/internal/incus/images.go`). An app update then moves such an app
  onto it ([architecture.md](architecture.md)). The core containers come from their own images.
- **Old checkpoints and update leftovers:** the same start, 15-minute and daily runs call the System update pruning
  (`youeye update core prune`): besides old checkpoints it removes the System update folders and boot backups that
  nothing reads again and the Spine binaries the selection does not name (since 0.6.22; "Old checkpoints" in
  [core-release-contract.md](core-release-contract.md#checkpoint-and-recovery)).

## Disk care (API service)

`youeye api serve` looks after the pool `default` every hour (`internal/cmd/disk_care.go`), only on an installed
appliance whose pool carries the YouEye marker:

- **Scrub, monthly:** ZFS reads back every block and finds what a checksum shows damaged; it repairs a block from a
  second copy where it keeps one (metadata always; file data only with redundancy, which a one-disk pool lacks).
  Due when the last finished scrub is 30 days old, there was none, or the last one was paused or cancelled (a
  paused one is resumed).
- **TRIM, weekly:** tells the disk which blocks are free, which keeps an SSD fast and spreads its wear. Due when the
  last completed TRIM is 7 days old or there was none; never on a pool where a disk does not support TRIM.
  `autotrim` stays off: no pool property is set, and nothing is stored besides what ZFS keeps in the pool.
- **When:** one at a time (a TRIM first: it is short), started only between 01:00 and 06:00 box time (the time zone
  of [Automatic updates](#automatic-updates), else UTC), never while a System update request is unfinished or a
  resilver runs. A scrub or TRIM that is still running at 06:00 goes on; ZFS resumes both after a reboot. A restart
  of the API service starts nothing that is not due.
- **Health:** the same tick reads the pool (`zpool status -j`) and each of its disks (`internal/diskhealth`): NVMe
  through the SMART / Health log page (02h), SATA through ATA SMART over SG_IO. A disk that does not answer (virtual
  disks, most USB enclosures) is "not readable", never a warning; so is an NVMe disk whose controller answers the
  read with an error status (`read-failed`: its readings are unknown, not zero). Levels:

| Level | Pool | Disk |
|---|---|---|
| critical | not ONLINE (DEGRADED, FAULTED, SUSPENDED, …) | NVMe spare below its threshold, reliability degraded, read-only; ATA SMART says failing or a pre-fail attribute is at its threshold |
| error | permanent data errors, read/write/checksum errors, the last scrub could not repair everything | NVMe 100 % of rated life used; ATA pending or offline-uncorrectable sectors |
| warning | the last scrub repaired data | NVMe 90 % of rated life used, media errors, temperature, power-loss protection failed; ATA reallocated sectors, reported uncorrectable errors |

The report is `GET /api/appliance/disk` (schema `youeye.disk-health.v1`, `contracts/spine-cp/disk-health.json`); a
report older than a minute is read again when asked for. The journal says when a scrub or TRIM starts and ends and
when the level changes (component `disk-care`). The Control Panel shows it on Settings → System → This machine and
raises Health issues from it ([control-panel.md](control-panel.md#disk-health)).

### The system reserve

Apps share the pool with YouEye's own data, so an app that fills the disk (a download, a camera recording) used to
stop the box itself: Incus could not write its database and stopped, `youeye status` and the Control Panel hung,
sign-in failed. Every minute the same service keeps a ZFS `reservation` on these datasets
(`internal/cmd/system_reserve.go`), on an installed appliance's marked pool only:

| Dataset | Holds | Reservation |
|---|---|---|
| `default/data` | PostgreSQL, the Control Panel's and Spine's files | its used space + min(2 GiB, 5 % of the pool) |
| `default/incus-state` | Incus's database and logs | its used space + min(512 MiB, 1 % of the pool) |
| `default/incus/containers/youeye-*` | each core container's root (Incus writes there each time it starts one) | its used space + min(64 MiB, 1 % of the pool) |

Without the last, a core container that stopped on a full pool (YouEye AI for a backup, the Control Panel for a
restart) could not start again: Incus failed with "Failed to create credentials directory". A core root a later
update replaced gets its reservation at the next tick; one Incus keeps under `default/incus/deleted` has Spine's
reservation taken off again. App containers get none. A reservation only holds space back for
the dataset; it limits no app beyond that and is never a quota. It follows the dataset's use up and down (a quarter
of the headroom's slack either way), is never set above what the pool can give (then it stays as it is, logged
once), and is a `reservation`, never a `refreservation` (a snapshot of `default/data` would need its whole size
free). Spine marks the reservations it set with the property `youeye:reserve` (the value it set); a reservation
without it was set by someone else and is left alone. On a full pool the box keeps running: apps get "no space
left", while Incus, PostgreSQL, YouEye ID and the Control Panel go on, so the owner can sign in and free space
([troubleshooting.md](troubleshooting.md#data-is-full)).

YouEye's own staging never uses the reserve. `statfs` of `default/data` counts its unused reservation as free, so
every check of room for staging asks `storage.OutsideReserve` instead: on the pool, never more than the root
dataset `default` has available, which leaves out every unused reservation. Spine uses it for a System update's
downloads, core cache and checkpoints, an image load's work files, a backup restore's unpacked archive and each
backup archive (`internal/backup/staging_room.go`, checked before anything is frozen or copied: each copy, its tar
and the encrypted archive as they land on the compressing pool, and 1 GiB. A folder copied as it is (an app's data)
counts twice its size on disk and once in full, as the encrypted archive does not compress; what the Control Panel
staged already (its database dumps) once on disk and once in full; an Incus volume or system container, exported as
gzip, three times its size on disk and a tenth; an OCI app's image three times as Incus stores it, once per image.
It syncs the pool first, so what was written seconds before counts. The Control Panel's own check for a shared folder
counts about the same from what Incus reports the volume uses); the Control Panel asks `GET
/api/appliance/free-space?path=/var/lib/youeye/…` (`lib/spine/free-space.ts`; `statfs` on a Spine without the
route, which keeps no reserve) for a backup's database dumps, a shared folder's backup and restore, an app update's
recovery copy, an uploaded app file and the PostgreSQL move. On a full pool these refuse cleanly ("not enough
space") and the reserve stays. A rollback's restore of the box's own files may use it: that is putting the box
right. While staging grows the reservation follows it; once the staging is deleted the next tick, within a minute,
lowers it, so the apps get the space back at once. Each of these checks first settles the reserve
(`storage.SettleReserve`): a reservation of Spine's above its dataset's use plus headroom comes down to exactly that,
so staging deleted seconds before (the last app's backup copies, a database dump that passed through PostgreSQL's
container) is not counted as taken and the next backup is not refused. `youeye storage care --json` lists each dataset's
`reserve` (`dataset`, `used`, `reservation`, `target`, `managed`, `note`); `zfs get -r reservation,youeye:reserve
default` shows the same.

| Command | Does |
|---|---|
| `youeye storage care [--json]` | whether the scrub and TRIM are due and why, the night window, what holds the next one; with `--json` also the system reserve |
| `youeye storage care --now [--json]` | starts what is due now, outside the night window, and waits until nothing is due (Ctrl-C stops the waiting, not the scrub) |
| `youeye storage health [--json]` | reads the pool and the disks now |
| `youeye doctor disk` | the same as doctor checks; the support report carries it as `storage/disk-health.json` |

## Disk space

`GET /api/appliance/space` (schema `youeye.host-space.v1`, `contracts/spine-cp/host-space.json`,
`internal/hostspace`) reads, when asked, three areas, always in this order:

| Area | `path` | Read from |
|---|---|---|
| `state` | `/var/lib/youeye-state` | statfs; only when it is a mounted file system (a plain folder there would show the root's numbers) |
| `system` | `/` | statfs of the running System image (read-only: as full as its build made it) |
| `data` | `default` | `zfs list -Hp -o used,available default`: the whole pool's use, as `zfs list` shows it |

Each area has `total_bytes`, `used_bytes`, `free_bytes` and `available_bytes`, df's Size, Used and Avail for State
and the System image (`free_bytes` also counts the 5% only root may use: Spine and the journal write State as root).
For Data, total is used plus available and free equals available. An area that can't be read has `error` and zeros;
the answer is still 200. `/api/metrics`' `disk` (the Disk card on Settings → System) is the Data area when Spine can
read it, else `df /` (whole GiB, rounded up as `df -BG`). `df /var/lib/youeye-state /` shows the same Size, Used and
Avail (Avail is about 5% below `free_bytes`, which counts root's reserve), and `zfs list default` the same Data.

## Usage

`internal/usage`, in the API service, measures what every container takes; `GET /api/appliance/usage` answers it
(`contracts/spine-cp/usage.json`, `usage-history.json`, schema `youeye.usage.v1`). Spine knows containers, volumes
and databases by project and name; whose they are is the Control Panel's to say. 100 % is the whole box, not one
core, and a number that can't be read is `null`, never 0.

| What | Read from |
|---|---|
| a container's processor and memory | its cgroup: `/sys/fs/cgroup/lxc.payload.<name>` in the default project, `lxc.payload.<project>_<name>` in another (`cpu.stat`; `memory.current` less the inactive file cache; `memory.swap.current`) |
| the box | `/proc/stat`, `/proc/meminfo`; ZFS' cache (`arcstats`) apart, for it gives way when programs need the room |
| the GPU | the kernel's own counters of each open render node (`/proc/<pid>/fdinfo`, drivers `i915`, `amdgpu` and `xe`), only for containers that were given a GPU; no GPU part on a box without a render node, `null` for a driver without counters. `amdgpu` leaves out what a program has not used, so there no counter is 0 |
| storage | `zfs list` once an hour: each container's root, each volume with its snapshots, the images, what is set aside ([The system reserve](#the-system-reserve)) and the rest; they add up to the pool's use. Each PostgreSQL database's size, scaled to what it takes on the pool. While PostgreSQL does not answer, the count is made again every minute, up to 10 times, before one without the databases goes into the history |

The live numbers are read while someone asks (the page asks every 5 seconds) and compare two readings; the first
answer takes about a second. Otherwise one reading a minute goes to the history.

**History** is `/var/lib/youeye/usage/`: one sample a minute for 2 days, one per 10 minutes for 31 days and one an
hour for 366 days, in small files by day and month, with each step's average and highest. What is too old goes once an hour, never at a start, when the clock may still be
wrong. New samples are written
every 5 minutes, so a power cut loses at most those. All files together stay under 64 MB: past that the finest go
first. They are neither on State nor in backups: a box restored elsewhere starts counting anew. `counting_since`
says when the counting began. `range=day` answers in steps of 5 minutes, `month` of 3 hours, `year` of a day, each
with the averages; a gap (the box was off, the container stopped) is `null`. An average is over the time the box was
on, so an app's containers add up to the app. Storage says what its snapshots take apart (`snapshot_bytes`), as the live
count does. A damaged file is left out and the rest still answers.

## Drive's older versions

Drive keeps older versions of the Homes and household spaces as Incus snapshots the Control Panel makes and deletes
(`drive-YYYYMMDD-HHMM`, described `youeye-drive-version`; [drive.md](drive.md#older-versions)). A volume's own `.zfs`
folder can't show them inside `youeye-drive` (ZFS does not mount a snapshot from inside a container, and its files
would show as nobody's), so Spine mounts them (`internal/driveversions`):

- Each wanted snapshot is mounted read-only at `/var/lib/youeye/drive-versions/<pool>/<volume>/<snapshot>`,
  idmapped with `youeye-drive`'s own id map (`volatile.idmap.current`), so files keep their real owners as on the
  volume's shifted mount. A plain mount of the snapshot is made under `/run/youeye/drive-versions-raw` for the moment
  the idmapped one is made, then let go, also when the request was cut off; one left there (a Spine stopped in
  between) is let go at the next `PUT`. A change runs to its end (up to 15 minutes) when the Control Panel stops
  waiting for it.
- `youeye-drive` has the folder as one disk device (`versions`, at `/drive/versions`, `propagation=rslave`,
  `recursive=true`), so a mount made or let go here reaches the running Drive at once, also after a reboot (the
  folder is on Data; the mounts are made again by the Control Panel's next pass).
- `PUT /api/appliance/drive-versions` takes the whole wanted state (`{schema: "youeye.drive-versions.v1", volumes:
  [{pool, volume, snapshots, keep?}]}`, at most 512 volumes of 256 snapshots; `keep: true` leaves a volume's mounts as
  they are, for one whose snapshots the Control Panel could not read) and answers what is mounted (`{schema, root,
  mounted: [{pool, volume, snapshots}], problems?}`, `contracts/spine-cp/drive-versions.json`). Only a volume Incus
  has as a Home (`user.youeye.kind=home` and its person) or a shared folder (`kind=shared` and its group) on a ZFS pool
  is mounted, and of it only the snapshots that carry Drive's description and don't expire within 15 minutes (so
  Incus's own expiry finds them free). Everything mounted that the request doesn't name is let go; a volume whose
  snapshots, volume or pool Incus can't answer about keeps its mounts. Mounts made with another id map are all made again. 400 for a request
  Spine refuses (schema, names); `problems` says what could not be done.
- A mounted snapshot can't be destroyed (ZFS: dataset is busy), so whatever deletes one lets go first: the Control
  Panel through `PUT` without it or `POST /api/appliance/drive-versions/release` (before it deletes a Home, a shared
  folder or a snapshot), a Home or shared folder restore by itself before the swap (it also keeps the volume from
  being mounted again until the swap is over). A mount in use is let go lazily: Drive no longer sees it, and the
  snapshot can be deleted once the last file in it is closed.

`GET /api/appliance/storage/snapshot-use` (schema `youeye.snapshot-use.v1`, `contracts/spine-cp/snapshot-use.json`)
reads, when asked, `zfs list -Hp -o name,usedbysnapshots -d 1 <pool>/custom` for each ZFS pool: `{schema, read_at,
volumes: [{pool, volume, snapshot_bytes}], problems?}`, the room deleting all of a custom volume's snapshots would
free. Settings → Drive shows it as the room older versions take, and the free-space guard goes by it
([drive.md](drive.md#older-versions)).

## Automatic updates

`youeye api serve` also runs the nightly System job (`internal/cmd/system_auto_update.go`): once a minute, inside
the box's update window in its time zone, it checks and installs what the channel offers through the same calls as
the owner's buttons. What it does, skips and records is in
[core-release-contract.md](core-release-contract.md#automatic-updates). It runs only on an installed appliance.

| Command | Does |
|---|---|
| `youeye updates` | the settings (System and apps on or off, the window, the box's time zone) and what the nightly job last did: its current request, the last update, the last check, why it waits, versions it will not try again |
| `youeye updates auto system\|apps on\|off` | turn automatic System or app updates on or off |
| `youeye updates window 03:00-05:00` | the nightly window, box time (it may cross midnight; two different times) |
| `youeye updates timezone Europe/Berlin` | the box's time zone (an IANA name): the window is read in it, and apps take it within a few minutes, each restarted once ([control-panel.md](control-panel.md#the-boxs-time-zone-in-apps)) |

The changes go through Spine's `PATCH /api/config` (the same as Settings → Updates) and keep the keys nobody changed;
an unknown zone or an unusable window is refused. Test boxes turn both switches off before a check that must not see
an update (`youeye updates auto system off`, `youeye updates auto apps off`).

## Spine-only update (no reboot)

1. The update downloads the release's Spine into the update cache and checks its SHA-256 against
   `core-release.json`.
2. It stages the binary into the store and records it as the slot's trial.
3. It restarts `youeye.service`. The trial is healthy when the service's main process runs exactly that binary (by
   SHA-256), the API socket answers `GET /api/version`, and Incus answers — within 60 seconds. What the binary calls
   itself is not compared.
4. Healthy: the trial becomes current (the old current becomes previous). Not healthy, or three crashed starts:
   the trial is dropped and the service restarts on the previous choice. Recovery of a failed System update also
   returns the slot to its previous Spine.

In a System update this is the `apply-spine` step. Once it succeeded, the process coordinating the update asks the
new Spine whether it can continue the request (`update core status --can-resume --request <id>`, 20 s at most)
and, only when it answers yes for the same journal state, hands it the rest (`update core resume`, same process);
otherwise the installed Spine finishes the request itself
([core-release-contract.md](core-release-contract.md#the-hand-over-after-the-spine-step)). The API service checks
when it starts and then once a minute for a service update whose coordinator was lost between two steps, or that
finished without releasing its holds, and starts its continuation again (same page, "A lost continuation"). The
hand-over decision is written to the system journal of the coordinator's unit.

The selection survives reboots. An image update selects the release's Spine for the slot it writes, so after the
reboot the new slot runs it. That is then the slot's whole record: what it held for the image that was there before
is dropped, the previous Spine included, because an older Spine may not read what the new release writes. If the
release's Spine cannot run, the slot runs the seed of its new image, and `youeye spine rollback` says the slot has
no previous Spine until a Spine update on that slot leaves one.

A Spine up to 0.6.11 kept the previous entry when it selected a Spine for an image update, so the slot holding the
0.6.12 image can still name a 0.6.11 Spine as previous. That Spine reads release documents up to reader 1. So before
an image update to a release that needs reader 2 is committed (`commit-host`), the slot the update was staged from
loses its previous and trial entries that no Spine from 0.6.12 on wrote: those without their own
`described_sha256` (`spineselect.DropUndescribedFallbacks`). Its current entry stays, and behind it the slot runs
the seed of its own image, which reads the release (the update was staged there by a release at or after the
target's `minimum_release`, on that release's image). A slot still holding an older image is never the one this
names: it is the slot the update wrote over.

## Compatibility

`spineselect.DiskLayout` (1) and `spineselect.HelperContract` (1) are compiled into each Spine. Raise
`HelperContract` when the interface between the seed (prepare, launcher, recovery, units) and Spine changes in a
way an older Spine can't follow; such a Spine then needs an image that implements the new contract.

When an image update writes the other slot, Spine selects the target release's Spine for that slot checking only
the disk layout; the helper contract is checked against the target image by that slot's launcher at boot (a
mismatch runs the slot's seed).

## Files on State and Data: readers ignore, writers keep

The seed Spine of every image reads State on every boot, and after a rollback the other slot's (older) Spine reads
what a newer one wrote. So every record on State and Data follows one rule (`internal/jsonkeep`):

- **Readers ignore unknown keys** (`appliance-state.json`, the Data marker `.youeye-data-schema.json`, the host
  journal, `bootstrap/release-policy.json`, `spine/selection.json`, `bootstrap/console-access.json`, the image
  marker and the system-update manifest).
- **Writers keep them:** a rewrite re-reads the file and carries over every key the writer's type doesn't declare,
  at every level the type describes (`jsonkeep.Marshal`). Declared fields always come from the writer, so clearing a
  field still clears it.
- An unknown `lifecycle` value is kept as it is but counts as "not configured" (no check matches it).
- One unreadable `selection.json` slot or entry is skipped (that slot runs its seed); the rest stays usable.
- `schema_version` (State 1, Data 1) is the only compatibility switch: a bump means the format changed
  incompatibly, and images declare the range they accept. Add fields instead of bumping when old readers can
  ignore them.

## The first start

`youeye boot first-deploy` (`internal/firstdeploy`) wraps the embedded `first-deploy.sh`: it waits for the network,
chooses the release, writes its image when that is newer, then runs the script. It holds `first-deploy/lock` for each
look at the network and from there on through the download, the writing and the script; between two looks the lock is
free, so **N** on the box's screen can change the network while the box waits, and is refused while it downloads or
sets up. A change that is not finished is waited for. `youeye-first-deploy.service` has no limit in time
(`TimeoutStartSec=infinity`); Spine gives one attempt 4 hours from the moment the network is ready. A shutdown or
restart at any point before the script runs counts as no attempt. What it waits for is in [install.md](install.md#waiting).

- **`youeye update core select`** (hidden; the first start runs the same code, `internal/systemupdate/first_choice.go`):
  does nothing when `bootstrap/release-policy.json` has a `core_manifest_sha256`. Else it resolves the channel's
  current release, checks that this image may install it, and writes the download base
  (`core-update/download-bases.json`), `bootstrap/core-release.json`, and last the digest in the policy, which makes the
  choice final. A choice cut off before the last write is finished from the document already there. A policy without a
  digest is valid only while `first-deploy/complete`, `bootstrap/core-release.json` and a receipt are all absent; every
  other reader then says that no release is chosen yet.
- **The release's image** (`first_image.go`), when the ISO's is older. From the running slot: the other slot, Recovery
  and their boot files, each read back; then one restart into the other slot, which only becomes the default once it
  runs; then, from there, the first slot, State's `installer/boot/*` and `installer/appliance-manifest.json`, and the
  slots in `appliance-state.json`. A power cut resumes at the step it interrupted, and a slot that starts exists at
  every moment. Three failed starts: the box is back on the ISO's image and needs attention. It refuses to run once
  a release is installed.
- **`first-deploy/image.json`** (`youeye.first-image.v1`) records it: `release`, `appliance_sha256`, `image_version`,
  `from_image`, `from_slot`, `target_slot`, `phase` (`writing`, `trial`, `confirmed`, `finished`, `failed`) and
  `trials`. The newer image finishes what the older one began, so fields and phases are only ever added.

## Network changes

An administrator can choose **Join Wi-Fi** under Settings → System → This machine → Host network.
The running System must have the wireless service and an adapter. An update alone leaves Ethernet selected.
The network status includes `wifi_supported`, the transport (`kind`), and the network name (`ssid`) on Wi-Fi.
`POST /api/appliance/network/scan` lists nearby Personal networks (`state`, `networks`). It runs one scan at a time:
while another runs, or a network change is unfinished, it answers `"state": "busy"` at once and the caller keeps the
list it has. A change ends a running scan. After 15 seconds the answer is what was found until then: a radio that is
connected looks more slowly. A Wi-Fi change sends `wifi` with
`ssid`, `password` and optional `security` alongside the DHCP setting to Spine. Passwords are write-only.
Changes involving Wi-Fi require Keep. The dashboard and proxied apps use the new address.
Direct LAN attachment for Market apps (macvlan) requires Ethernet.

Both System slots share the root-only `bootstrap/wifi.json` on State. Its presence selects Wi-Fi.
The early boot service restores any interrupted change before DHCP and finds the radio by permanent MAC.
It generates the supplicant configuration under `/run/youeye-wifi` and networkd policy under
`/run/systemd/network`. Only the selected transport supplies a default route. The existing
`youeye.network-profile.v1` and Ethernet networkd file remain usable by an older slot.
A change saves the confirmed transport privately in `bootstrap/wifi.json.rollback` until Keep or Undo.
An older System can mark a change undone without knowing about Wi-Fi. On the next supported boot,
only a matching Keep lets the new transport replace the saved one. Spine stages the new record in
`bootstrap/wifi-keep.pending` and writes the change ID to `bootstrap/wifi-keep`. Renaming the staged
record to `network-change.json` publishes Keep and removes the pending marker in one step. The ID then
prevents recovery from restoring retired credentials even if an older slot replaces the shared record. Keeping Ethernet removes it.
Use Ethernet DHCP before making an independent copy. Wi-Fi credentials stay out of backups and support reports.

The box's IPv4 setting (automatic DHCP, or a fixed address with its gateway and one DNS server) changes after the
install through `PUT /api/appliance/network` (Settings) or `youeye network set` (`internal/networkchange`):

1. **Refusals, before anything changes:** a bad field is 400 `{error, field}` (`mode`, `address`, `gateway`, `dns`:
   the address needs its prefix 8–30 and may not be the network's or its broadcast address; the gateway must be in
   that subnet and not the box's own address); 409 `{code, error}` with `not_ready` (setup not finished),
   `pending` (a change is unfinished), `busy` (a System update, a recovery or a copy holds the box right now),
   `update_pending` (a System update is staged and waits to be installed or cancelled; it never clears by itself),
   `app_work` (apps are being installed or updated, or a backup runs: the move restarts the Control Panel, which waits
   for that work), or `unchanged`.
2. **Apply:** the wired files a change replaces (the saved profile `bootstrap/network-profile.json`, the network file
   `/etc/systemd/network/20-youeye.network`, and the boot network step's two last-good files) are copied to
   `bootstrap/network-change/`, the new setting is saved, and the change runs in the transient unit
   `youeye-network-change` (`youeye network change-run <id>`): the Control Panel restarts while the box's services
   move. The answer is 202 `{change}`.
3. **Check:** `youeye boot network` applies it and checks link, address, gateway, DNS and the release source. A fixed
   address is written with `DuplicateAddressDetection=ipv4`, so an address another device uses is never taken
   (`address_unavailable`). The step runs as a change (`YOUEYE_NETWORK_RUN=change`): the offline installer's files
   excuse no internet only when the box does not reach the release source on the setting in use just before the
   change (one fetch of the channel index, [install.md](install.md#the-offline-installer)), so a box with internet is
   never moved to a setting without it, and an offline box can still change its address.
   A failed check puts the previous files back and applies them again: phase `failed`, with the
   step's `error_code` and a plain `detail`.
4. **Move:** the host-IP migration (`youeye network refresh`) moves Pi-hole's binding, the Control Panel's
   `HOST_IP`, the DNS rewrites and the YouEye Names address. A failed move undoes the change (`move_failed`). The
   move waits up to 20 minutes for a host-IP move that was already running (a repair, the boot pass), and the Control
   Panel's restart up to an hour for app work started after the refusal check; the unit's own limit is an hour above
   both, so a wait that runs out ends as `move_failed`, never as a killed unit. Spine's steady-state
   guard leaves the box's address alone while a change is unfinished.
5. **Keep:** the change waits 5 minutes (`keep_by`) for `POST /api/appliance/network/keep` or `youeye network keep`
   (`keep: true` in the request, or `--keep`, keeps it at once). No Keep (`not_kept`), `POST …/undo`
   (`undo_requested`) or a restart before Keep (`interrupted`: Spine checks at start and every 5 minutes for a
   change whose unit is gone) puts the four files back, applies them and moves the services back: phase `undone`.

Before the first admin exists, a change from the box's screen (**N**) takes `first-deploy/lock`. When the first start
is looking at the network it waits for that look to end (up to two minutes on a Wi-Fi); once the box downloads or sets
itself up it is refused.

### The network page of the box's screen

`youeye network screen` (hidden, root only) is what the box's screen talks to behind **N**: one JSON object per line on
its input and output, until the input closes. The first line it writes is `{"schema":"youeye.network-screen.v1",
"radio":…,"changing":…}` (`changing`: a change runs or waits already, and is reported next). It takes:

| `do` | with | What it does |
|---|---|---|
| `scan` | `name`, `security` of the marked network | one look for Wi-Fi networks; the marked one stays in the list |
| `wifi` | `name`, `security`, `password` | joins a Wi-Fi |
| `cable` | | the network cable, address by DHCP |
| `keep`, `undo` | | decides a change that waits |

and answers with `event`s: `networks` (the whole list, and the scan's `state`), `waiting` (the first start is looking at
the network), `change` (`phase` as above, `address`, `keep_by`, `old_slot_needs_cable`, and at the end a `code` with its
`message`) and `error` (`code`, `message`). There is no scan while a change runs. When the input closes before a change
has started, none starts; after that the change goes on by itself. After Keep the first setup is started again, as by the
text prompts. The Wi-Fi password is in no answer, no log and no argument.

After the claim the screen starts it through `su`, as `nobody`, with the root password on its input. A new field may be
added on either side and is skipped by the other; anything else needs a new schema, on which the screen opens the text
prompts.

### Whichever port has the cable

A box installed from the ISO's own screens without a chosen port has the marker `bootstrap/wired-any-port`. It counts
only while the saved profile is DHCP without `adapter_mac`; without it nothing in this section happens. No field in the
profile says it, because an older slot refuses fields it doesn't know.

- `network.sh` keeps the port in use while that has a link, else takes the first wired port with a link that gets an
  address, trying the next one when a port gives none. `/etc/systemd/network/20-youeye.network` then names that port, so
  two cables into one network still give one address.
- The other wired ports are only brought up, without an address, by `/run/systemd/network/30-youeye-spare.network`:
  a port that is down can't tell whether a cable is in.
- After setup Spine looks every 5 s (`internal/cmd/port_guard.go`): when the port in use has had no link for 30 s and
  another one has, the box moves there, and its services follow as after a network change. Never during a network
  change or a System update, and never on Wi-Fi.
- A fixed address set without naming a port (Settings, `youeye network set`) goes to the port in use while it has a
  cable, else to the first port with one (a cable moved while the box was on Wi-Fi, or moments ago), else to the port
  in use. `network.sh` chooses it in the change's check, once the wired ports are on (on Wi-Fi they are held down, and a
  port that is down can't tell), and saves its hardware address as `adapter_mac` before the check: a kept change is tied
  to that port, an undone one puts the open profile back.
- Keeping a fixed address or one port (`N`, Settings) removes the marker.

The record is `bootstrap/network-change.json` (`youeye.network-change.v1`: `id`, `phase` `applying|checking|moving|
waiting_keep|kept|undoing|undone|failed`, `requested`, `previous`, `previous_address`, `new_address`, `keep_by`,
`error_code`, `detail`, `requested_by`, `started_at`, `updated_at`); `GET /api/appliance/network` shows it as
`change`, with the live `ipv4_prefix`, `ipv4_gateway`, `ipv4_dns` and the `saved_ipv4` setting. While a change is
unfinished a System update is not staged: 409 `{code: "network_change_pending"}` (checked again under the change's
lock when the update's journal is written). The box's console shows the time left to keep it.

## Console access

Admins get host accounts so a dead Control Panel never locks the owner out (`internal/consoleaccess`):

- **Record:** `bootstrap/console-access.json` (`youeye.console-access.v1`): one account per YouEye ID admin
  (`user_id`, host `username`, `uid`, own yescrypt `password_hash`, `admin`, `locked`), an optional
  `root_password_hash` (advanced), `password_ssh`, `screen_off_after_minutes` (after how many minutes without a
  key the box's own screen turns off: 0 never, 1, 5, 10, 30 or 60; absent means 10) and `text_screen` (the box's own
  screen shows the text console; absent means no). An older Spine keeps both fields when it saves. Spine stores only
  hashes.
- **Host files:** `youeye console apply` (boot unit `youeye-console-access.service`, and after every change) builds
  `passwd`, `shadow`, `group` and `gshadow` from the image's pristine copies in `/usr/lib/youeye/etc-base` plus the
  admins, writes them to `/run/youeye/console/` and binds them over `/etc`. A newer image's system users therefore
  always arrive; nothing persists `/etc/shadow`. Admins are in `youeye-admins` (gid 2000, sudo), homes are
  `/var/lib/youeye-state/home/<user>`, root stays locked unless a root password is set. Password SSH (opt-in) is
  allowed from the local subnet only, for admins and (if set) root; SSH by key is unchanged.
- **Names:** an admin keeps the host name chosen when the account was created (a YouEye ID rename doesn't move
  it). A name that isn't a valid Linux name or clashes with the image's users becomes `ye-<name>` (`-2`, `-3`…).
- **The Control Panel keeps it current** over the socket: `POST /api/console/accounts/sync` with the full admin set
  after every identity change and at start (a new admin gets a locked account; an admin missing from the set is
  locked at once and its sessions end), `PUT /api/console/accounts/password` when an admin sets a password (sent
  once), `PUT /api/console/settings` (root password, password SSH, `screen_off_after_minutes`; any other number is
  400), `GET /api/console` (with `screen_off_after_minutes`, the value in force, and `text_screen`). On the box:
  `youeye console screen --off-after never|1|5|10|30|60` and `--text on|off`, which also starts the right unit.
- **Owner reset:** Recovery's "Reset owner password" queues a request; at the next boot `youeye console owner-reset`
  shows a one-time code on the console (valid 24 hours, once; after every 10 wrong tries it pauses 15 minutes; State keeps only its
  digest). The Control Panel's `/settings/reset-owner` page consumes it with `POST /api/console/owner-reset` and sets a new
  owner password.
- **tty2** always runs a login prompt (Ctrl+Alt+F2); **tty1** is the box's screen: `youeye-screen.service`, wanted by
  `sysinit.target` with nothing waiting for it, and `youeye-console-status.service`, the text console, which systemd
  starts in its place (`OnFailure=`) when it can't draw, fails three times in a minute, or ends with exit status 3
  (a framebuffer it can't paint on, or `text_screen`; without any framebuffer it waits for a monitor). The two units conflict, so starting one stops the other.
