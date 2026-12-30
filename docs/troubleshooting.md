# Troubleshooting

Commands here run as root on the box (console or SSH). Each fix below is backed by the code path named next to it.
Paths: State is `/var/lib/youeye-state`, Data is `/var/lib/youeye` ([architecture.md](architecture.md)).

## First look

```sh
youeye status                                          # versions, components, update state
youeye doctor                                          # read-only checks, one line each
youeye appliance health --profile=operational --json   # the health gate used by first deployment
youeye update core status                              # installed System release and any update in progress
youeye spine status                                    # seed and selected Spine per slot
```

`youeye doctor [section] [--json] [-v] [--fix]` (`spine/internal/cmd/doctor.go`) works when the Control Panel is
down. Sections:

| Section | Checks |
|---|---|
| `host` | root disk use, memory, swap, ZFS module, kernel headers, IPv4 preference in `gai.conf`, time sync |
| `incus` | Incus answers, `incus-startup.service`, pool `default` healthy, the `incusbr0` bridge, no instance in ERROR |
| `platform` | the five core containers run; `youeye-control`, `youeye-id` (in its own container) and `youeye-ui` services; the saved host IP matches the live one; Caddy admin API; PostgreSQL credentials; bridge token in CP and UI; CP API reachable |
| `apps` | each installed app's readiness (from the CP, or an Incus scan when the CP is down) |
| `network` | the site domain resolves to the host IP on the host and in Pi-hole; Pi-hole resolves upstream names |
| `disk` | the pool `default` is ONLINE without errors; each disk's own health readings ([spine.md](spine.md#disk-care-api-service)) |

`storage`, `backup` and `hardware` report "not implemented". `--fix` only prints a repair plan; it changes nothing.

## Logs

To send someone the state and the recent warnings of a box in one file, with personal data taken out: Settings →
General → **Diagnostics report**, or `youeye support report` ([diagnostics.md](diagnostics.md)).

| What | Command |
|---|---|
| Spine | `youeye logs` (= `journalctl -u youeye -n 100 --no-pager`) |
| Control Panel | `youeye logs control [-n N]`: its console output since the container last started (`/var/log/incus/youeye-control/console.log`; the core containers have no journal) |
| YouEye ID | `youeye logs id [-n N]` |
| Dashboard UI | `youeye logs ui [-n N]` |
| An app | `youeye logs <app-id> [-n N]`: the container `<app-id>`, else the app's main container (`app-<app-id>`, or `app-<app-id>-main` for an app with sidecars, which names its sidecars on stderr); `--sidecar <name>` one sidecar (an unknown name lists the app's containers), `--all` each. A native app's journal, an OCI app's console output (`/var/log/incus/<container>/console.log`). `youeye container logs <name>` shows a container, or each of an app's. Not `incus console --show-log`: on a running container it empties the console buffer it reads |
| First deployment | `journalctl -u youeye-first-deploy --no-pager`; progress in `first-deploy/progress.json` on State |
| System update after reboot | `journalctl -u youeye-core-update --no-pager` |
| Earlier boots | add `-b -1`; the journal is on State, so it survives reboots and image updates |

## The setup page does not load

Until first deployment finishes, ports 80 and 443 show the Preparing page (nftables table
`inet youeye_setup_gate` redirects them to `youeye-setup-page.service` on 47080/47443). If nothing answers at all:
`systemctl status youeye-setup-page youeye-setup-gate`, then `cat /var/lib/youeye-state/first-deploy/progress.json`.
Setup opens only after `first-deploy/complete` exists.

- **`youeye.local` is not found:** use the IP from the console. mDNS doesn't cross guest Wi-Fi, VPNs or routed
  networks, and Windows doesn't answer `.local` on a network marked "Public". On the box: `youeye mdns name` and
  `systemctl status youeye-mdns`.
- **Firefox searches instead of opening it:** type `http://youeye.local` with the `http://`.
- **Certificate warning on HTTPS:** expected until the box CA is trusted. Download it from
  `http://<box IP>/api/setup/ca-cert` (the setup pages link it under "Use a secure connection") and add it to the
  device's trusted roots; Firefox has its own store (Settings → Certificates → Import). The same applies later while
  the box certificate serves a YouEye Names name (`youeye tls fallback`,
  [The YouEye Names certificate isn't renewing](#the-youeye-names-certificate-isnt-renewing)).

## Setup stopped halfway

Nothing is lost: open the setup address again, on any device. The box's screen shows it with a QR code until setup is
finished ("Setup is not finished"). Sign in with the account made at the start; setup goes on where it stands. The
page does not say which user name that is.

- **"The check did not reach your server. Run it again."** The robot check passed, but the phone lost the connection
  before it could tell the box, or the box's Control Panel restarted while it was getting the address. Press the button
  and do the check once more.
- **"Your server does not answer right now."** The page goes on by itself once the box answers. If it stays, check that
  the phone is still on the same Wi-Fi.
- **"YouEye Names could not be reached."** The box asked three times. Check its internet connection and DNS, then press
  **Try again**; the reason is in `youeye logs control`.

## The installer screen stays black or garbled

Choose **Install YouEye (text mode)** in the GRUB menu (or add `youeye.text=1` to the kernel line). The graphical
installer also falls back to the text installer by itself when its browser fails within 20 s.

## The box's screen is black or garbled

- Black is normal once setup is finished: the screen turns off after 10 minutes. Press a key.
- A laptop's screen is black while its lid is shut, and keys do nothing then: open the lid. If it stays black with the lid
  open, its lid switch may be stuck: plug in a monitor, and the box ignores the lid.
- Press **Ctrl+Alt+F2**, sign in, and run `sudo youeye console screen --text on`: the screen shows plain text from now
  on, also after a restart (`--text off` goes back). `systemctl --failed` and the support report then list
  `youeye-screen.service` and the system reads `degraded`: that is expected, it is how the text console takes over.
- `journalctl -b -u youeye-screen` says when the eye, the dashboard's first answer and the main page came, and why the
  text console took over. `sudo youeye-installer screen --save picture.png` saves what is on it.
- The eye stays and nothing else comes: the dashboard does not answer. Press any key for the main page; after 10
  minutes the screen says so itself. See [The Control Panel does not answer](#the-control-panel-does-not-answer).

## An older installer ISO stops

An ISO that is **older** than its channel installs normally: the first start downloads the release's System image
(about 1.3 GB more) and restarts once ([install.md](install.md#old-isos)). Two kinds of ISO can't go on. Online, the
installer's review page says so before anything is erased and Install stays off; offline, the box says so at its first
start and waits:

- **newer than its channel**, most often a Dev ISO with the default Stable channel: "This installer holds YouEye
  0.12.0-dev.3, but the Stable channel offers 0.11.2 …". In the installer, press **Use Beta** (or the channel it
  names) when the review offers one. For a Dev or Alpha ISO of another repository, enter that repository first, under
  Advanced options → Software. Otherwise install again and choose the channel the ISO came from, or download the
  channel's own ISO. Or leave the box on: it goes on by itself when the channel has caught up. YouEye never writes an
  older image over a newer one;
- **too old to read the channel's release**: "This installer is too old for YouEye …. Download the current
  installer and install again."

Installs from an answer file, on Proxmox and by ISOs of 0.11 and older take only the exact release the ISO holds
(`bindCoreInstallBundle`) and stop before anything is written with "This ISO holds YouEye 0.6.19-dev.3; the Stable
channel offers YouEye 0.6.18, another build. Nothing on the drive was changed. …" (`coreMediaMismatchError` in
`installer/internal/installer/core_install_input.go`), "release needs a newer reader: core release needs reader 2", or,
up to 0.6.18, "selected System does not contain this appliance media". Download the ISO of the channel's current
release ([install.md](install.md#install-from-the-iso)), or install on Proxmox with `install.sh`, which always runs the
installer of the release it installs.

## The first start waits

The box's screen and the Preparing page name what is missing, for example "Waiting for the network. Plug in a network
cable." This is no failure: nothing needs a restart or **Try again**, and it goes on by itself within seconds.

- **No cable, no address, no Wi-Fi:** check the cable and the router, or press **N** on the box's screen to choose a
  Wi-Fi or a fixed address. Any wired port will do, unless one was chosen in the installer.
- **No internet:** the box has an address but can't reach the release server. Check the router's internet connection
  and its filters (DNS, firewall).
- **The clock is wrong:** set the date in the computer's firmware settings; an empty clock battery is the usual reason.
- `/var/lib/youeye-state/first-deploy/progress.json` has the `reason` ([install.md](install.md#waiting)), and
  `/var/lib/youeye-state/bootstrap/network-status.json` the network's code: `link_down`, `no_adapter`,
  `address_unavailable`, `route_unavailable`, `dns_unavailable`, `clock_unusable` or `source_unavailable`
  (`spine/internal/boot/scripts/network.sh`).

## First deployment stopped

The console shows "Needs attention" and `progress.json` has `"stage": "needs_attention"`. (A box that
[waits](#the-first-start-waits) has not stopped.)

- systemd retries `youeye boot first-deploy` every 30 s; after 8 failed attempts the script stops
  (`spine/internal/boot/scripts/first-deploy.sh`). `detail` names the stage that failed.
- Only failures on the box itself count as attempts; a missing network or release server is waited for. The network
  stage stops only for a saved network or source it can't read (`invalid_profile`, `invalid_source` in
  `/var/lib/youeye-state/bootstrap/network-status.json`).
- "The new version did not start": the release's image was written but did not come up three times, and the box runs the
  ISO's own again. `first-deploy/image.json` has the slots; **Try again** writes it anew.
- Other stages: read `journalctl -u youeye-first-deploy` and `youeye appliance health --profile=operational`.
- To retry after fixing the cause: press **Try again** on the Preparing page, or remove `progress.json` and run
  `systemctl restart youeye-first-deploy`; both start again at attempt 1. Each attempt resumes an interrupted deployment
  rather than starting over.

## The base image of the system containers

Apps that run as system containers (the native apps) are created from the local Incus image
`youeye-debian` (Debian 13), which Spine imports from the System image (`/usr/share/youeye/container-base/`) after
checking it against its pin there. `incus image list youeye-debian` shows it; its fingerprint must equal
`fingerprint` in `container-base.json` in that folder, and `incus image show youeye-debian` says `cached: false`:
Incus deletes cached images (with their aliases) once they go unused for `images.remote_cache_expiry`, so Spine keeps
only an imported copy under the alias. Spine also keeps `images.remote_cache_expiry` at `0` (expiry off;
`incus config get images.remote_cache_expiry` prints `0`), so the cached images of installed apps stay too; the
Control Panel's unused-image pruning removes the ones nothing uses. Spine imports it at first deployment and, on a
set-up box, in the background after `youeye.service` starts (a few tries while Incus starts, then again at the next
start). Its log lines in `journalctl -u youeye`:

- `✓ Base image youeye-debian already pinned (…)`: nothing to do.
- `Base image youeye-debian is <old>; moving it to the pinned …` then `✓ Base image youeye-debian ready`: a System
  update brought a new build. The old image stays, unaliased, until no container names it.
- `Image <fingerprint> is a cached download, which Incus expires; importing it again from the System image`: a
  container created from the image server on a day the pinned build was the newest left that build as a cached
  image under the same fingerprint. Spine deletes the cached copy (containers made from it keep their own) and
  imports the System image's copy.
- `Base image: the System image carries no pinned container base in …`: the folder is missing (a host that is not
  the appliance). There is no network fallback; the alias keeps what it had, and the containers that exist keep
  running. A System image before 0.7.0 carries it in `container-base/debian-12/`, which Spine reads when the new
  folder holds no pin.
- `Base image: … has sha256 …, the pin says …`: a file in the System image differs from its pin. Nothing is
  imported. Reinstall the System image (update or Recovery).
- `Base image: read local image alias …` or `import the pinned base image …`: Incus refused; the next start tries
  again.

A box set up before 0.7.0 also has the alias `youeye-debian-12`, which older Control Panels create containers from:
Spine points it at the same image, and the Control Panel's image prune deletes it once `youeye-debian` exists.

**Which base a container runs on.** `incus config get <container> volatile.base_image` is the fingerprint of the
image its root came from, and `incus exec <container> -- grep VERSION_ID /etc/os-release` its Debian release
(`"13"` on the current base). An app update moves a native app's `app-<id>` onto the pinned base. YouEye's own
containers (the Control Panel, YouEye ID, the dashboard, YouEye AI) come from their own images and have no base to
move. The lines in `journalctl -u youeye`:

- `Container <name> rebased from <old> onto <new> (trixie)`, and in the update's log `<name> now runs on the pinned
  base image (trixie)`: moved.
- `<name> keeps its base image: <why>`: refused before any change, and the update went on. The reasons: the
  container is running, not a Debian container, or not on ZFS (`the root of … is not on ZFS`); the pool is short of
  space; the container's files are shifted to another uid range (`volatile.last_state.idmap` is not `[]`); or it holds a regular user (`the user … would be lost`). The space needed is
  four times the image's root, plus what is carried over, plus 1 GiB left free; running out of it while the new
  root is made is a refusal too (`ran out of space`). The container keeps working on its old base; the next update
  tries again.
- NodeSource's Node.js package is not carried: a native app's update that moves its container switches the app to
  the Node.js of its own package ([native-apps.md](native-apps.md#on-the-box)). An app update that logs `NodeSource's
  Node.js stays in the container` ran the app on its own runtime anyway; the next update tries the removal again.
- `Container <name> not rebased onto <new>: <error>`: the old root was put back (or is, by the next try) and the app
  update fails as any other ([app-update-transactions.md](app-update-transactions.md)).
- `Container <name>: the old root of a finished rebase was removed` or `the rootfs of an unfinished rebase was put
  back`: a move cut short (a power loss) was finished or undone at the next try.

## SSH: Permission denied (publickey)

SSH is key-only unless password SSH was turned on (Settings → Console access, or at install with a root password);
even then a password works only from the directly connected IPv4 subnet, for admins and (if set) root. On the
console (Ctrl+Alt+F2, sign in as an admin with your YouEye ID password, then `sudo -i`):

```sh
youeye console status                                                  # admins' accounts, root password, password SSH
systemctl status youeye-console-access.service --no-pager
youeye appliance ssh-key list
youeye appliance ssh-key add --key-file /path/to/key.pub              # or --key-file - to read stdin
```

Keys added this way are kept on State and survive reboots and image updates. Do not share
`bootstrap/console-access.json`; it holds password hashes.

## Locked out: the Control Panel is down, or the owner password is lost

- **Control Panel down:** every admin can sign in on the box's screen (Ctrl+Alt+F2) with their YouEye ID password
  and use `sudo`. An admin who signs in with a passkey only sets a separate console password in Settings → Console
  access. A demoted or deleted admin is locked at once.
- **Owner password lost:** boot [Recovery](#recovery), choose "Reset owner password", reboot. The box's screen shows a
  one-time code (valid 24 hours). Open `https://<box IP address>/settings/reset-owner` (it answers only on the address, not on the name), enter the code and a new password.

## YouEye ID is not answering

Health shows "YouEye ID is not answering" (`service.id.down`, also in `youeye doctor`), the sign-in page says so, and
the Control Panel's pages answer "YouEye ID is not answering. Try again in a moment." Sign-in with YouEye ID, to the
Control Panel and to apps, waits for it; apps people are already signed in to keep working until their own sessions
need YouEye ID again.

- **Reach the Control Panel now:** the box-password sign-in works on the box itself. From your computer:
  `ssh -L 3000:127.0.0.1:3000 <you>@<box IP address>`, then open `http://localhost:3000` and sign in with your
  console password (an admin's YouEye ID password, or the separate console password set in Settings → Console
  access).
- **Look at it:**

  ```sh
  incus list youeye-id                                                  # running?
  youeye logs id -n 200
  incus restart youeye-id
  ```

- **Its database:** YouEye ID uses its own database `youeye_id` with the login `youeye_id_app`, allowed only from
  youeye-id's address. To look at it by hand, as the superuser inside the database container:
  `incus exec youeye-postgres -- psql -U youeye -d youeye_id` (read only, please: the Control Panel's schema step
  owns its structure). The `identity_*` and `admission_*` tables still in database `youeye` are the frozen copy from
  before the move; YouEye ID no longer reads them. "no pg_hba.conf entry" for `youeye_id_app` in its log: the
  block at the top of `pg_hba.conf` (`# youeye-id begin` … `# youeye-id end`) is missing or was changed by hand;
  the schema step of the next System update puts it back.

## Spine is broken

A selected Spine runs as a **trial** first (`youeye spine install`, or a Spine-only System update). It must become
healthy within 60 s (the API service runs that exact binary, its socket reports the version, Incus answers). If
not, or if the API service starts three times without the trial being confirmed, the slot goes back to its
previous Spine on its own ([spine.md](spine.md)).

If a committed Spine misbehaves:

```sh
youeye spine status     # what each slot runs
youeye spine rollback   # make the slot's previous Spine current
youeye spine use-seed   # clear the slot's selection; the image's own Spine runs
systemctl restart youeye
```

`spine …` commands always run in the seed, so they work even when the selected Spine does not.

## A System update is stuck or failed

The update journal is `core-update/journal.json` on State. `youeye update core status` prints it with the
installed release. Each update has a request ID (`--request`), shown in the journal as `request_id`.

| Situation | Command |
|---|---|
| Interrupted (lost connection, reboot) | `youeye update core resume --request <id>` |
| Failed after the checkpoint (`needs-recovery`) | since 0.6.15 the coordinator restores the previous release by itself; if that recovery stopped too (or on an older Spine), `youeye update core recover --request <id>` restores the checkpoint and the previous release |
| Staged but not wanted, nothing changed yet | `youeye update core cancel --request <id>` |

A state file the update writes into the Control Panel or dashboard container (the recorded selection
`core-release.json`, a component marker `core-component.json`, a service file) goes through a temp file next to it
first. Since 0.6.18 a write that fails removes its temp, and a temp an earlier attempt left (power loss in the middle
of the write) is written again by `resume` or `recover`. Before 0.6.18 such a temp stopped the step with "interrupted
core state differs; paired recovery required" or "interrupted marker differs; paired recovery required" and needed a
person.

- Cancel works only before any service was touched: while only `verify-members` and `stage-host` ran, when the
  checkpoint preflight refused, or when the checkpoint's first admission timed out ("Waiting to retry": the
  lifecycle lock was busy for 60 s; since 0.6.15 the panel offers Cancel beside "Retry update"). After that, use
  `recover` (`spine/internal/systemupdate/core_journal.go`).
- **The power failed during an update** (since 0.6.15 the box finishes by itself; nothing to do on the console):
  - before the checkpoint: the boot unit continues the update;
  - while the checkpoint waited for the lifecycle locks: the boot unit admits the request again;
  - between the checkpoint and the commit: the boot unit finds a step without a result, records `needs-recovery`
    and restores the previous release (`journalctl -u youeye-core-update.service` shows "core update: the update of
    request … cannot continue (…); restoring the previous release"); the box comes back on the release it had;
  - between the commit and the release of the holds: the boot unit starts the containers and finishes the release;
    the box comes back on the new release.
  If the boot unit could not finish (`systemctl status youeye-core-update.service`), the API service's watchdog
  starts `resume` again after 5 minutes, up to three times (`journalctl -u youeye | grep
  "System update watchdog"`); for a finished update that still holds the box closed it goes on every 30 minutes
  (as one unit and one receipt that are replaced each time).
  `youeye update core resume --request <id>` does the same by hand.
- **An image update asked for the restart and the box did not restart** (since 0.6.15 the box handles it). After
  5 minutes the watchdog starts `resume`, which asks for the restart again ("the restart that activate-host of
  request … asked for did not happen; asked for it again" in `journalctl -u 'youeye-core-control-*'`), twice; the
  third time, or at once when the activation itself failed, it restores the previous release and the box opens on
  the release it had. A restart owed by a recovery (`recovery-host`) is asked for again without a count. The
  watchdog goes on starting `resume` for as long as the restart is owed: three times 5 minutes apart, then every
  30 minutes.
- **"core update cannot start yet: old checkpoints of finished System updates are being removed"** when staging
  or cancelling on the CLI: the pruning holds the coordinator lock for one old request at a time, and the refused
  command has asked it to stop after that one. Try again in a minute. The panel's Update and Cancel wait for it by
  themselves (up to 90 s).
- **The panel's update action "needs reconciliation"** (HTTP 409 from `POST /api/appliance/core-update/<action>`):
  the answer names no cause; Spine's journal does: `journalctl -u youeye | grep '\[core-update\]'` ("stage of
  request … was refused: …"). The same request and delivery IDs can be sent again.
- **The update's processes were killed** (out of memory, a person) without a reboot. When no `update core`
  process runs and the step's unit has no process either (none in its cgroup; processes that outlive the unit's
  main process are waited for 30 minutes), the watchdog starts `resume` after 5 minutes: it reads
  the step's result and continues, or restores the previous release. The same holds for a request left in
  `needs-recovery` and for a recovery that stopped half-way (not for a recovery step that failed).
- **Disk use after updates.** Old checkpoints are pruned after every finished update, 15 minutes after the API
  service starts and daily; only the last good checkpoint stays. `youeye update core prune` runs it by hand and
  prints what was removed and kept; `incus snapshot list youeye-control`, `zfs list -t snapshot | grep youeye-core`
  and `ls /var/lib/youeye/state/core-checkpoints/` show what is left
  ([core-release-contract.md](core-release-contract.md#checkpoint-and-recovery)).
- `youeye update core check` says `"behind": true` when the channel's release is older than the installed one. A box
  never downgrades; it waits for the channel to catch up ([below](#waiting-for-the-channel-to-catch-up)).
- **An update started right after a boot** (a box running 0.6.13 or later) waits for the box to finish starting:
  - Before `verify-members` is launched, the coordinator waits up to 5 minutes for `youeye-control` and `youeye-ui`
    to run. Meanwhile the status API shows the step with `action_state: running`, `stage: admission`,
    `effect_state: not-started`.
  - If they still do not run, the command ends and the request stays `applying` with "The Control Panel and
    dashboard containers (youeye-control, youeye-ui) were not running, so the update has changed nothing; resume
    this request once they run" (`action_state: retryable`). Nothing was launched. `resume` (the panel's "Retry
    update") waits again and continues; `cancel` ends the request. The same holds when the waiting command was
    killed or the box rebooted during the wait.
  - A promotion of the installed build and a no-op request repeat their one health check
    (`authenticated-health`) for up to 3 minutes, because Pi-hole and the Control Panel's server come up after the
    containers. If the box is still not healthy then, the step is left uncertain (`needs-recovery`) as before, and
    `resume` runs the check again.

  Older Spines failed at once with "core container is not running" in `verify-members` and left the request in
  `needs-recovery`: `resume` repeated the error and `recover` answered "no activation checkpoint exists; use staged
  cancellation". Nothing was changed. On such a box, cancel and run the update again once `incus list` shows
  `youeye-control` and `youeye-ui` as `RUNNING`:
  ```sh
  youeye update core cancel --request <id>
  youeye update core check    # then stage and activate with a new request ID, or Update in Settings → System
  ```
- "release host refused or rate-limited the request" means HTTP 403 or 429 from the release host. Clients retry
  with backoff. GitHub allows 60 anonymous API requests per hour per IP, which is why boxes read only the channel
  index and release assets.
- After a reboot, `youeye-core-update.service` continues a retained request by itself (`resume --boot`), once the
  Incus daemon has started every app with autostart (its journal says "waiting for the Incus daemon to finish starting
  its instances" when that takes more than 30 s).
- **Ready to restart** (`awaiting-restart`): the update is staged and nothing runs until the owner restarts.
  Settings → System shows the button "Restart and install" with the version (for example "Restart and install
  0.6.19") and, while only preparation ran, Cancel. No step is shown as in progress, and "Resume checks" is not
  offered: resuming stops at the same place, because the recovery point is saved only after the restart is requested.
- **A step failed.** Settings → System shows "This step failed: …", the reason (the step's `evidence` from the
  status API) and, while only preparation ran, Cancel. "Resume checks" is not offered for a failed step: a failed
  step is never run again, so resuming only records the same failure. Cancel, then check for updates again; after
  the checkpoint, "Restore previous release" (`recover`). A refused checkpoint preflight is cancelled by Spine
  itself; if that cancellation did not finish (the request stays `cancelling`), Cancel is still offered and finishes
  it.
- **The update stopped at the checkpoint because the box was busy** (a box running 0.6.11 or later; "checkpoint preflight refused
  before any writer was stopped: other app or platform work kept the lifecycle lock busy …"). The checkpoint waits
  up to 60 s for running app, backup or Names work to let go of the lifecycle locks; when it does not, nothing has
  been stopped or captured, and Spine cancels the request by itself: Settings → System shows "The last update was
  cancelled. The installed release is unchanged." with the checkpoint step and this reason. Start the update again
  after a long app operation or Names maintenance has finished. Older Spines failed at once and left the request
  in `needs-recovery`, which only `recover` ended.
- **The update stopped at the checkpoint because Incus was busy, or the box changed under it** (since 0.9.0;
  "checkpoint preflight refused before any writer was stopped: native provider operation remains unsettled …" or
  "… the checkpoint stopped before it changed anything: …"). Incus was still working 2 minutes after the checkpoint
  began (an app's containers still starting, the image refresh after a boot), or a container or the apps changed
  between the checkpoint's inventory and its first stop. Nothing was stopped; Spine cancels the request by itself as
  above. Start the update again; the nightly job tries again the next night.
- **The checkpoint stopped at a command** (since 0.9.0; "checkpoint stopped while closing writers: native command
  \"incus stop\" failed (exit status 1); recovery closes the rest and reopens the installed release"). A container
  of YouEye did not stop, or Incus refused a change. The recovery starts at once and restores the installed release by
  itself. What Incus said is in the journal: `journalctl -u 'youeye-core-*' | grep "native command failed"`. The
  recovery's fence tries up to three times and its last try stops such a container by force ("… did not stop (…);
  stopping it by force, the recovery's last try"). When even that fails, the update had changed nothing yet, so the
  box opens again on the installed release with that container left as it is ("the recovery fence could not stop
  <name> …" in the journal) and the update ends rolled back. Check the container with `incus info <container>` and
  `journalctl -u incus`; restart it from Settings → Apps or with `incus restart <container>` once Incus answers.
  An app that does not stop no longer ends the update since 0.13.0: it is stopped by force and the update goes on.
  On an older box the update ends here every time for an app that ignores its stop, and for one that was connected
  to another app while both ran and not restarted since: restart that app (Settings → Apps, or `youeye app restart
  <app>`; one that still does not stop: `incus stop --force app-<app>`, then `youeye app start <app>`) and start the update at once.
  If the recovery stops at its fence anyway ("recovery fence gave up after 3 tries: …"), see
  [The recovery stopped at its fence](#the-recovery-stopped-at-its-fence).
- **A step's outcome is uncertain** (`needs-recovery` with a step left `started`, for example after a crash). When
  the step's action recorded an error, the panel shows it next to the step as "Reason: …"; when the action left no
  result (a killed child), nothing is shown. Since 0.6.15 the coordinator recovers such a request by itself when it
  is past its checkpoint; recover it by hand only when that did not happen (an older Spine, or a recovery that
  stopped). The action's own error is also in the journal: `journalctl -u 'youeye-core-*'`.
- **After the update ended.** A rolled-back update shows "The last update was rolled back. The installed release is
  unchanged."; a cancelled one with a failed step shows "The last update was cancelled. The installed release is
  unchanged." Below it come "This step failed: …" and "Reason: …" for the apply step that stopped it
  (`transaction.stopped_step` in the status API). Paths in a reason are shown as "…".
- **`installed cp differs: …` / `installed ui differs: …`** in the evidence of `verify-members` or
  `authenticated-health` (since 0.6.10) is information, not an error: the installed tree held files that were not
  shipped, or a shipped file was changed or missing, and the update went on. `youeye update core observe` lists up
  to 20 of the paths. A tree the update wrote itself is checked strictly; see
  [core-release-contract.md](core-release-contract.md#installed-file-checks).
- **`apply-cp` fails with "CP selection differs from retained transition", and `recover` stops in
  `recovery-health` with "restored CP selection is not the exact previous release"** (a Spine before 0.6.11; the
  phase stays `needs-recovery`, and only `youeye-control` and `youeye-postgres` run). The box once took a build on
  one channel and then the promotion of the same build on another channel as an update (a metadata-only request).
  The older Spine left the build's first document in the Control Panel and refuses it later
  ([core-release-contract.md](core-release-contract.md#the-recorded-selection)). `resume`, `stage` and `activate`
  only print "complete verified service stage required" then: the coordinator's observation of the unfinished
  `apply-cp`. Run `recover` once if it has not run yet (it restores the databases, the files and both services and
  stops in `recovery-health`), write the installed release's document into the Control Panel, and run `recover`
  again:
  ```sh
  youeye update core recover --request <id>
  d=$(youeye update core status | jq -r .installed.manifest_sha256)
  incus file push --uid 0 --gid 0 --mode 0600 /var/lib/youeye-state/core-update/targets/$d.json \
    youeye-control/var/lib/youeye-state/core-selection/core-release.json
  youeye update core recover --request <id>
  ```
  The second `recover` ends with phase `rolled-back`: every container runs again and the box is on the previous
  release, unchanged. Write the file only after the first `recover`: its restore brings the old file back.
  - **Is a box affected?** `incus exec youeye-control -- sha256sum
    /var/lib/youeye-state/core-selection/core-release.json` prints another digest than
    `youeye update core status | jq -r .installed.manifest_sha256`. A box that always followed one channel is not.
  - **Updating an affected box.** The update from 0.6.10 to 0.6.11 or later goes through as it is: `apply-cp` runs
    in the new Spine, which accepts an earlier document of the installed build and replaces it. A box that is on
    0.6.11 or later updates and recovers normally. Only a recovery that runs in a Spine before 0.6.11 from its
    first step (the update failed in `checkpoint` or `apply-spine`, or it was a host update) stops as above; the
    commands above finish it.
- **Failed `youeye-core-*` units** in `systemctl --failed` belong to an update request. Since 0.6.10 they are reset
  when the request is committed, cancelled or rolled back; a request in `needs-recovery` keeps them until then.
  Units left failed by 0.6.9 or older go away at the next reboot.
- **0.6.8 and 0.6.9 only: `verify-members: cp manifest-response-cache: unrecorded-path`** (UI: "Needs attention ·
  Verifying the complete release", "Recorded lifecycle action failed; retain paired checkpoint and prior
  release"). Once a browser has fetched the Control Panel's `/favicon.ico`, Next.js caches that response inside the
  installed payload (`/opt/app/.next/server/route-cache/APP_ROUTE/adb2ea08…/`, the SHA-256 of `/favicon.ico/route`),
  and the payload check of these versions allows only the `manifest.webmanifest` cache entry. The check runs in the
  installed (old) Spine, so no release can lift it; 0.6.10 and later neither write nor refuse such files. Nothing
  was changed; cancel, delete the entry, and start the update again:
  ```sh
  youeye update core cancel --request <id>
  incus exec youeye-control -- rm -rf /opt/app/.next/server/route-cache/APP_ROUTE/adb2ea089a587cf57dd95fa5b11714bc555600b8777692e029801fce568a54ac
  ```
  Start the update at once (`youeye update core check`, then `stage` and `activate`, or Update in a tab that is
  already open): loading a Control Panel page in a browser can write the entry again (a tab that already shows
  the favicon usually doesn't), and the old Spine then refuses once more at `verify-members` or the checkpoint
  preflight. From `apply-cp` on, the steps run in the new Spine, which no longer refuses it.

### The recovery stopped at its fence

The recovery's first step, `recovery-fence`, stops what still writes before anything is restored. When a container does
not stop there, the request stays in `needs-recovery` with `recovery-fence` left `started` (on 0.8: "native checkpoint
observation failed"; since 0.9.0: "recovery fence gave up after 3 tries: …"). The Control Panel, YouEye ID and YouEye AI
can stay stopped.

Since 0.13.0 the box runs the fence again by itself, about 5 minutes after it stopped moving: three times, and every
30 minutes without end when the update had not begun to change the box. To run it at once: `youeye update core recover --request <id>`
(`youeye update core status` shows the ID). If it stops again, remove the cause (step 2 below) and run `recover` once more;
steps 1 and 3 are not needed.

**A box on 0.12.0 or older** (`youeye version`; what counts is the Spine that runs the update, the one installed before it)
needs the steps below: there a step's action runs once, `recover` only answers "native action acknowledgement
uncertain; reconcile the same request", and a second `recover` never starts it again, even after the cause is gone.
Since 0.9.0 a fence that cannot stop a container before the update changed anything opens the box again by itself
(see "The checkpoint stopped at a command" above), except when Incus is still busy stopping that container ("Instance is
busy running a "stop" operation").

1. See where it stands. Go on only when the phase is `needs-recovery` or `recovering`, `recovery-fence` is the step
   left `started`, and no `youeye-core-*` unit is active:
   ```sh
   jq '{request_id, phase, error, recovery: [.recovery_steps[] | {name, state, evidence}]}' \
     /var/lib/youeye-state/core-update/journal.json
   systemctl list-units --no-legend --state=active,activating 'youeye-core-*'
   ```
2. Remove the cause first. `journalctl -u 'youeye-core-*' | grep "native command failed"` names the command; `incus
   list` shows the containers that did not stop. Stop each with `incus stop <container>` (`--force` if it hangs) or
   fix what keeps it running, until `incus list` shows it `STOPPED`. Then `incus operation list` must show no
   operation still `RUNNING`: the fence and `recovery-health` wait up to 10 minutes for Incus to settle, and a stop that
   never ended stops it again ("native provider operation remains unsettled"). Wait for it to end, or cancel it with
   `incus operation delete <id>`.
3. Run the fence again: set its action receipt and its runner folder aside (each kept with a `.stuck-<time>` suffix,
   when it is there), mark the step not started, and recover:
   ```sh
   R=/var/lib/youeye-state/core-update
   id=$(jq -r .request_id $R/journal.json); manifest=$(jq -r .manifest_sha256 $R/journal.json)
   unit=youeye-core-$(printf '%s/recovery-fence\0%s' "$id" "$manifest" | sha256sum | cut -c1-64).service
   action=$(printf '%s/recovery-fence' "$id" | sha256sum | cut -c1-64).json
   flock $R/lock sh -c "
     set -e; t=\$(date +%s)
     if [ -e $R/actions/$action ]; then mv $R/actions/$action $R/actions/$action.stuck-\$t; fi
     if [ -e $R/runners/$unit ]; then mv $R/runners/$unit $R/runners/$unit.stuck-\$t; fi
     jq -c '(.recovery_steps[] | select(.name == \"recovery-fence\")) |= (.state = \"pending\" | del(.evidence)) | .phase = \"needs-recovery\"' $R/journal.json > $R/journal.json.new
     chmod 600 $R/journal.json.new; mv $R/journal.json.new $R/journal.json"
   systemctl reset-failed "$unit"
   youeye update core recover --request "$id"
   ```
   The recovery then runs to its end: `recovery-fence`, `recovery-paired-restore` (when the update had not begun to
   change the box: "activation never started; current data preserved and incomplete checkpoint aborted") and
   `recovery-health` succeed, the phase is `rolled-back`, every container runs again and Settings → System shows "The
   last update was rolled back. The installed release is unchanged." Start the update again afterwards.

If the fence stops again, the cause is still there: step 2 again, then step 3. Moving only the journal step back is
not enough: the action receipt in `actions/` still says the fence ran, and `recover` would only observe it.

## An automatic update did not install, or waits

`youeye updates` shows the settings and what the nightly job last did; Settings → Updates shows the same in words.
The job's record is `/var/lib/youeye/state/updates/system-auto.json` and its lines in `youeye logs` (`journalctl -u youeye`)
contain "automatic System update"

| It says | Meaning and what to do |
|---|---|
| nothing happens at night | the switch is off, setup is not finished, or the window is read in another zone than you think: check `youeye updates` (window and time zone) and `date` on the box |
| `owner-request`, `owner-request-awaiting-restart` | an update someone started is unfinished: finish or cancel it in Settings → System (`youeye update core status`); the job goes on the next night |
| `busy`, `backup` | an app update (the night's own app updates included), an update of Caddy, Pi-hole, the database or YouEye AI, container maintenance, or a backup or restore was running; it tries again in the same window once that ends, and the line goes away then. Since 0.9.0 the reason says what it waits for: "the box started less than 10 minutes ago", "an update of `<app>` finished less than 5 minutes ago", "app or platform work holds the lifecycle lock …" or "Incus is still working …" |
| `window-short` | the release restarts the box and less than 30 minutes of the window were left; it installs the next night (or widen the window) |
| `waiting-restart` | staged; it restarts the box in the next window while 30 minutes are left. Settings → System restarts it now |
| `admission` | the apps could not be paused for the checkpoint, or the core containers were not up for the member check; nothing ran, and it tries again the next night |
| "failed" with not enough space | the checkpoint found too little free space for the recovery point; nothing ran. It tries again the next night and says so once: free space (old app backups, unused apps) |
| "failed", "tries again the next night" | the release could not be downloaded or checked (no connection, a bad download, the update stopped while staging); nothing changed. The job cancels it and tries again the next night, and says so once |
| `check-failed`, `start-failed` | the channel could not be read or the update could not start; it tries again later. See [Waiting for the channel to catch up](#waiting-for-the-channel-to-catch-up) |
| "the box had no network address for N minutes after its restart; it will try again" | the update restarted the box and the box got no IPv4 address (DHCP) within 5 minutes, so the update was undone (see [An update was undone because the box had no network address](#an-update-was-undone-because-the-box-had-no-network-address)); the release is tried again the next night |
| `failed-before`, "not tried again" | that release failed or rolled back here before, by itself or when someone installed it by hand (or someone cancelled it); the job waits for a newer one. Install it by hand in Settings → System if you want to try again |

A failed or rolled-back automatic update also sends one notice to admins and opens a Health issue, which closes once
a later update installs. The notice says whether the release is tried again the next night (nothing changed) or not. The update itself is the same as by hand, so [A System update is stuck or
failed](#a-system-update-is-stuck-or-failed) applies to it; its request ID starts with `auto-`.

## Waiting for the channel to catch up

`youeye update core check` answers `"behind": true` with a message such as `channel stable offers 0.6.13; this box
has 0.6.13-dev.7; waiting for it to catch up`, and Settings → System shows that message instead of an update.
Pointer says "The channel offers pointer <version>; this box has <version>; waiting for the channel to catch up".
(Native apps come from their market since 0.6.20 and never wait for a channel: an older version there is simply not
offered.)

It means the box already runs a newer release than its channel offers. Releases are ordered by line, then by the
build's sequence, never by name ([releases.md](releases.md#ordering-line-then-sequence)), and a box never installs
older files. This happens after a channel switch: a dev box on `0.6.13-dev.7` that switches to stable, where 0.6.13
is the earlier `dev.5` promoted, keeps `0.6.13-dev.7`.

Nothing is wrong and nothing needs doing. The box takes the next release of its channel that is newer than what it
runs (here the next stable line, 0.6.14). Switching back to the channel it came from (`youeye channel set dev`)
offers that channel's later builds again. To get onto the channel's exact release now, reinstall.

## Following another repository

A box updates from the repository it was installed from (`youeye channel get` names it). To follow another YouEye
repository, for example a development forge or back to the official one:

```
youeye channel set alpha --repository https://forge.example.org/owner/YouEye
youeye channel set stable --repository https://github.com/YouEye-Platform/YouEye
```

or, as an admin, Settings → Updates → Change… → Repository. Both read the target's channel index first, and leave
everything as it was when they refuse ([releases.md](releases.md#the-boxs-channel)):

| Message | Meaning |
|---|---|
| `the repository can change only after the first deploy finished` | the box is still in setup; finish it first |
| `repository must be an HTTPS URL …` / `… identify an owner and repository` | the address is not `https://host/owner/repository` |
| `could not read the <channel> channel index of …` | the host did not answer (network, DNS, rate limit); try again |
| `… has no <channel> channel index` / `… is not valid` | that repository publishes no (readable) index for the channel |
| `… has no YouEye release` / `… names another repository` | the index is not a YouEye index for this address |

After a switch:

- The box never downgrades. If the new channel is behind the installed version, `core-update/check` says it waits
  ([above](#waiting-for-the-channel-to-catch-up)); pick a channel that is ahead, or wait.
- Updates and the console's network repair need the new host; booting does not. The network check
  (`spine/internal/boot/scripts/network.sh`) runs at the first deploy (`youeye-first-deploy.service`, before a
  switch is allowed) and when network settings are changed from the console (`sudo youeye-installer network`,
  [install.md](install.md)). It reads the repository the box follows, so after a switch to a host that cannot be
  reached that repair fails and keeps the previous network profile until the host answers or the repository is
  switched back.
- The installed release's files (a Control Panel redeploy, a Spine repair) and those of an update already under
  way still come from the repository they were published in: the switch records that address for their tags in
  `/var/lib/youeye-state/core-update/download-bases.json`. Everything newer comes from the new repository.
- Pointer follows the new repository too: the Control Panel reads it from the box's channel index. Native apps do
  not: they come from their market (since 0.6.20).

Before 0.6.16 there is no command. Edit `/var/lib/youeye-state/bootstrap/release-policy.json` as root with an
atomic write (write a copy, `mv` it over; keep every other field), set `repository` to the canonical URL, then
`youeye channel set <channel>`, which validates the file. A typo stops updates and the console's network repair
until it is fixed.

## The box does not boot the new image

An image update writes the inactive slot and arms it as a counted trial: three boot attempts
(`BootAttempts` in `spine/internal/systemupdate/manifest.go`). If the new slot does not come up healthy, systemd-boot
returns to the known-good slot. The journal is `system-update/journal.json` on State;
`youeye update system status` shows it.

## Recovery

Recovery is a separate system on its own partition. **Hold Space while the box starts**, until the start menu
shows, and choose YouEye Recovery. The menu is hidden once the box has started well for the first time (before that it
shows for 3 seconds, unless an earlier installation on this machine has hidden it); `sudo bootctl set-timeout 3` brings it back for every start. Recovery's own menu
(`appliance/scripts/youeye-recovery`):

1. Offline diagnostics (`youeye appliance health --profile=recovery`)
2. Disks and boot entries (without the entries' `version` key: for the two System entries it is the image's
   internal identity, which only orders them)
3. / 4. Boot System A or B once (`bootctl set-oneshot`)
5. Repair the systemd-boot files from verified assets
6. Export support evidence to a USB drive labelled `YOUEYE-SUP` or `YOUEYE-SUPPORT`
7. Show a pending reset
8. Reset platform, keep data
9. Factory reset
10. / 11. Reboot or power off
12. Reset owner password (a one-time code on the console at the next boot)
13. and later: extra items an update lists in `recovery/menu.json` on State

The menu of a box installed with 0.6.13 or later has `Installed: YouEye <release version>` under its title: the
committed receipt's version, else the release selected at install with `(installing)`, else no line (Recovery must
work when State is damaged). It never shows an image's build name.

Recovery is never updated, so it reads only slots, file ownership and digests (no schema or format checks), repairs
systemd-boot with `bootctl update` when one is installed (never downgrading it), and queues any well-formed request
kind. Requests are applied on the next boot by `youeye-recovery-apply` (part of the System image, so updates can
add kinds) before normal services start; a kind it doesn't know is recorded as `unsupported` in
`recovery/last-result.json`.

- **Factory reset** removes all containers and platform data (`youeye cleanup --yes`), removes every console
  account, the root password and password SSH, and clears first deployment, so the box deploys again and opens setup
  as new.
- **Reset platform, keep data** (option 8) does not rebuild anything yet. It runs `youeye cleanup --yes --keep-data`
  early in boot, before Incus starts, so the cleanup finds no containers to remove; it then clears first
  deployment, which finds the platform already in place. The request completes and nothing is lost, but the
  containers are not recreated (`appliance/scripts/youeye-recovery-apply`, `spine/internal/cmd/appliance_cleanup.go`).
  A real rebuild that keeps app data is open work.

## An update was undone because the box had no network address

Settings → System and `youeye update system status` say "The update was undone because the box had no network address for N
minutes after its restart". After the restart a System update needs, its health checks wait up to 5 minutes after the
boot for the box's IPv4 address (a router that answers DHCP late, or gives a new address, is fine: the update goes on
with the address it got). When none comes, the update is undone and the previous release comes back; it does not
mean the release is broken. The nightly job tries it again the next night (Settings → Updates); with automatic
System updates off, install it again in Settings → System.

What to check: the box's network cable and the router's DHCP (a full address pool, a router that restarts at night).
A box with a fixed address (`youeye network show`) does not wait for DHCP. The journal has the step's line (`journalctl
-u 'youeye-core-*'`), and `youeye update core status` shows `no network address` in the stopped step's evidence.

## Wi-Fi is unavailable

Check the wireless switch, router and password. A missing adapter may need a driver or firmware the image
does not include. Try Ethernet. The box automatically rejoins a saved access point when it returns.
If the router gives it another address, check the box screen and open the new address on the same LAN.

The installer and Settings look for networks by themselves about every 10 seconds, so a network that is missing at
first shows up once it is in range; there is nothing to press. They pause while a password is typed. In Settings the
search also stops after five minutes: a click in the sheet starts it again. A network that hides its name never shows
in the list: choose **Another network** (in Settings **Hidden network**) and enter its name.

On a box that is already on Wi-Fi the search is slower and stops after 15 seconds, so a network on one of the last
channels (high 5 GHz or 6 GHz) can be missing from the list however long you wait. Join it by name the same way: with
**Hidden network** in Settings, or **Hidden network…** after **N** on the box's screen.

Press **N** on the box's own screen; after setup it asks for the root password, and without one the key is not
offered. Choose the network and enter its password, or connect the cable and choose **Network cable, automatic**.
**Hidden network…** is for a network that is not in the list, **More in the terminal** for a fixed address or one
particular port. Passwords count as typed on an English (US) keyboard: **Tab** shows what was typed. Choose **Keep**
within five minutes. An administrator can also sign in on **Ctrl+Alt+F2** and run `sudo youeye-installer network`. If first deployment stopped after repeated failures, keeping a
working connection retries it. A failed check, timeout or restart before Keep restores the previous setting.

An older fallback System slot uses the saved Ethernet settings. Leave Ethernet connected until both slots
support Wi-Fi. If you start the older slot without a cable, reconnect it to reach the box.

## The box went back to its old network setting

A change of the network setting (Settings → System → This machine → Host network → **Change**, or `youeye network set`) is kept
only when someone presses **Keep** (or runs `youeye network keep`) within 5 minutes. `youeye network show` says what
happened to the last change:

| It says | Meaning and what to do |
|---|---|
| undone: Nobody pressed Keep within 5 minutes | the new address may not be reachable from where you were: open Settings at the new address (the change shows it) and press Keep there, or use `youeye network keep` on the box |
| failed: … gateway / DNS / internet | the new setting failed a check (a wrong gateway, a DNS server that doesn't answer); the previous setting is back. Check the values and try again |
| failed: … already used by another device | the fixed address is taken (the box checks for an address conflict before it uses it): pick a free address outside the router's DHCP range |
| undone: The box restarted (or the change stopped) before the change was kept | a power cut or restart during the change: the previous setting came back at the next start |
| undone: The box's services could not move to the new address | the move of Pi-hole, the Control Panel and the names failed; the previous setting is back. `youeye logs` shows why ("network change") |

The record is `/var/lib/youeye-state/bootstrap/network-change.json`; the previous files are kept beside it in
`network-change/` until the next change. While a change waits, a System update is refused with "A network change is
waiting to be kept or undone"; keep or undo it first (`youeye network keep` / `youeye network undo`).

## Pi-hole or DNS after an IP change

Pi-hole's port-53 listener is bound to the host's LAN IP, and Pi-hole has autostart off. Each start of the Spine
API refreshes that address and then starts Pi-hole (`spine/internal/cmd/hostipcheck.go`). If the host's address
changed and DNS is down, `youeye doctor platform` shows a `.host_ip` mismatch; `systemctl restart youeye` runs the
check again.

## The box's name works on the box but not on devices at home

`youeye network dns-check` asks the DNS servers the box got from the network for its name and compares with a public
answer. `private-answer-dropped` means the router drops answers that point at private addresses (DNS rebinding
protection); the command prints what to change on the router, or make the box the network's DNS server
([youeye-names.md](youeye-names.md#routers-that-block-private-answers)). `ok` while one device still fails: that
device uses another DNS server (a VPN, private DNS, a setting of its own).

Away from home through an away-from-home app (Tailscale, NetBird, Pangolin), the network the phone is on may drop the
private answer the same way: let the VPN answer the box's names from the box
([away-from-home.md](away-from-home.md#names-on-networks-that-drop-private-answers)).

## Away from home: the app is connected but the box doesn't answer

Settings → Apps → the app → Away from home says what is missing: a sign-in, a route to approve (Tailscale), or a
network or private resource to add in the service's dashboard (NetBird, Pangolin), with the values to enter. Then
check the device: signed in to the same account, routes accepted (Linux: `tailscale set --accept-routes`), and names
resolving ([away-from-home.md](away-from-home.md#names-on-networks-that-drop-private-answers)). After "Your whole
home network" was turned on or off, approve or change the route to match.

## The YouEye Names certificate isn't renewing

The box renews its YouEye Names certificate from 30 days before it expires. When the YouEye Names service can't be
reached, the name still resolves and the certificate is served until it expires; the box retries every hour.

1. `youeye tls status`: the certificate's expiry and days left, the last contact with the service, the next check,
   the last error with its reference, and whether the box certificate is in use.
2. In the last 24 hours before expiry the box serves its own certificate for the name by itself, and goes back to
   the Names certificate after the next renewal. To switch earlier: `youeye tls fallback on`; back with
   `youeye tls fallback off` (Settings → Network has the same button). The stored Names certificate is kept.
3. While the box certificate is in use, devices that don't trust the box CA show a warning: trust it as in
   "Certificate warning on HTTPS" ([The setup page does not load](#the-setup-page-does-not-load)), from
   `http://<box IP>/api/setup/ca-cert`.

Details: [youeye-names.md](youeye-names.md#the-box-certificate).

## The Control Panel does not answer

`youeye doctor platform` shows which part is down. Restart its container (each runs only its service):

```sh
incus restart youeye-control   # Control Panel
incus restart youeye-id        # YouEye ID
incus restart youeye-ui        # dashboard
```

`youeye services restart <name>` goes through the Control Panel API, so it does not help when the Control Panel
itself is down.

Until 0.6.18 `control.` answered 502 for a moment (about 0.3 s) whenever the Control Panel restarted, for example the
restart setup asks for, which Spine makes after an app install started right after setup (`journalctl -u youeye |
grep control-restart`: "restarting the Control Panel after … of app or platform work"). Since 0.6.18 Caddy holds the
request until the new process answers, for up to 10 s. A 502 that comes after a 10 s wait means the Control Panel
is really down (above); apps with sign-in then also answer after 10 s, because their sign-in check goes to YouEye
ID in the same container. A box whose Caddy routes to the Control Panel lack `"try_duration": "10s"` (`curl -s
http://10.x.x.13:2019/config/ | grep -c try_duration`, Caddy's admin address in `docs/architecture.md`) gets them
at the next Control Panel start.

## A system container restarted by itself

Caddy, Pi-hole, YouEye AI, PostgreSQL, the dashboard and YouEye ID carry `boot.autorestart`: when one of them exits
by itself, Incus starts it again a few seconds later (up to 10 times a minute) and the Control Panel's watchdog only
counts it ("`<name>` was restarted automatically", a timeline entry; three in 5 minutes raise "`<name>` keeps
crashing"). To see Incus's restarts: `incus info --show-log youeye-caddy` (the container's last start and why it
stopped), and `incus monitor --type=lifecycle` while it happens: an `instance-restarted` with no `requestor` is
Incus's own restart; one someone asked for names its client. `incus config get youeye-caddy boot.autorestart` shows
the key (`true`). A container Incus gave up on stays Stopped; the watchdog starts it at its second tick that finds
it Stopped (about two minutes), except Pi-hole, which Spine starts, and PostgreSQL, which the watchdog's own
checks need: start it with `incus start youeye-postgres`. A stop through Incus's API (`incus stop`, an
update) is never undone by Incus.

## An app install right after a reboot says "The box is still starting"

An install waits up to 90 s for Pi-hole, which Spine starts a little after boot (after its host-address check). It
waits only while the box is starting Pi-hole: the container not started yet since the boot (Incus's
`volatile.last_state.power` still `RUNNING` on a stopped container), or started less than 2 minutes ago and not
answering yet. The wait comes before the install takes the app inventory, so a System update is not held up by it
(an app restore, which holds it from its start, waits inside it). If Pi-hole has not answered by then, the install stops before it changes anything with "The box
is still starting; try again in a minute". Try again; if it repeats, `youeye doctor platform` and `incus info
youeye-pihole` show whether Pi-hole runs.

A Pi-hole stopped while the box runs (for 5 s, longer than a restart of its container; the queue and the install each look, so about 10 s in all) fails an install with "The network shield (Pi-hole) is stopped, and an
install needs it …": start it in Settings → System → Services, or wait for Spine's check (every 5 minutes) to start
it. One that has run for over 2 minutes and still does not answer after 15 s of asking fails with "… does not
answer …": restart it there.

Pi-hole's web also restarts for a moment after each change of the box's own names (an install or removal writes one),
and closes the connections the Control Panel kept. A question it cut off or refused then is asked again for up to 15 s
(`lib/apps/pihole-api.ts`), so an install right after another goes on; only a Pi-hole still away after that gives
"… does not answer …". Until 0.12.0 such an install failed at once with "Installation failed" (`fetch failed … other
side closed` in the Control Panel log); trying again a minute later works there.

### "app-update journals could not be inspected" in the Control Panel log

`youeye logs control | grep 'could not be inspected'`. The Control Panel then skips its maintenance loops, the app
reconciler and the health monitor until it restarts; the error it caught follows the message (since 0.6.18). A fresh
box before 0.6.18 logged it once or twice during its first deploy, because the Control Panel starts before
PostgreSQL exists and closing an old alarm needed the database. Since 0.6.18 that only logs "the health registry
can't be read yet" and the start goes on. After the first deploy, look at the error named: a damaged update receipt
is described under [One app's record is damaged](#one-apps-record-is-damaged).

## The dashboard answers 500 after a reboot

Before 0.6.11, on a box that was installed fresh and has not yet taken an update that replaces the dashboard, the
dashboard's start-up asked the database once. After a reboot its container can start a few seconds before
Postgres answers; the question then failed, and the dashboard answered every request with HTTP 500 until it was
restarted, while `youeye appliance health` and `youeye app list` still showed it running (the Control Panel logs
"UI projection pending" every 20 s). Restart it:

```sh
incus restart youeye-ui
```

From 0.6.11 a start-up that already finished its database work asks nothing; a first start waits up to two
minutes for the database and, if it still does not answer, ends the process so that systemd starts it again
(`journalctl` in the container shows "[startup] the database did not answer in time").

## Repair stopped at the dashboard: "Persistent UI configuration is invalid"

Before this release, Settings → Repair (and `youeye deploy --resume`) stopped at its dashboard step on a box whose
dashboard was turned off: it took the missing sign-in for a lost one, tried to write it back from the saved file
(which turning the dashboard off leaves without its YouEye ID client), and stopped there, before YouEye AI and the
later steps. Now a dashboard turned off stays off: the step says "YouEye UI turned off; service and HTTP health
verified" and Repair goes on. Turning it on again (`POST /settings/api/ui` with `{"domain": "<its name>"}`, as an
admin) gives it its sign-in back.

The same error now means the saved file (`/var/lib/youeye/ui/.env` on the host) really is incomplete: a line missing,
or only one of `IDENTITY_CLIENT_ID` and `IDENTITY_CLIENT_SECRET`. Turning the dashboard on (as above) writes it anew.

## A System update is refused because of an app's last start or stop

Settings → System says "Nothing was installed: the last start or stop of <app> has not finished", with the step's
reason "the last start or stop of <app> has not finished". Until 0.13.0 the text was "application lifecycle must settle before core checkpoint" and
named no app. The update stops before it touches anything; the box stays on its release.

It happened on boxes with many apps: Incus needs up to a minute after the box starts to start them all, the Control
Panel's own start of an app with a household folder (such as Navidrome) gave up after 30 s, and the record stayed that
way although the app ran. Since 0.13.0:

- a start waits for Incus, and only a start or stop that is still going on refuses the update. One that ended with
  an error does not: the app is left as it is and comes back as it was;
- the Control Panel finishes such records by itself, within about a minute: a start whose app runs (`runs; its
  unfinished start is completed` in its log), and a stop that was cut off, which it tries up to three times;
- the nightly update tries again the next night, and "Try again" in Settings → System starts it again at once.

If the refusal stays for more than a few minutes, or on an older box, restart the app that has the unfinished record,
then start the update again:

```
grep -lE '"state": *"(partial|applying)"' /var/lib/youeye/app-*/install.json
youeye app restart navidrome
```

The list also shows an app whose turning off did not finish; a restart refuses that one ("is turned off"). Turn it off
once more instead: `youeye app stop <app>`.

## Apps are off after a System update, or Health says "Apps wait for …"

"App network isolation could not be verified for <app>" (critical) stops the app: its network rules could not be read or
written, and the message says what failed. Repair in Health checks it again; then start the app in Settings → Apps.

Until 0.13.0 the same happened to healthy apps in the minute after a System update, when the check met YouEye ID (or the
dashboard, the database, YouEye AI) while it was being replaced. The message then names that container ("youeye-id",
"Instance not found", "Instance is busy running …"). Start those apps again in Settings → Apps; nothing else is wrong with them.

Since 0.13.0 the apps keep running and are connected once the container is back. "Apps wait for …" (a warning) appears
when it has not been ready for more than 5 minutes: `incus list youeye-` shows its state, `youeye logs id` (or `ui`)
why it does not start, and [The Control Panel does not answer](#the-control-panel-does-not-answer) how to restart it.
The warning closes by itself.

"YouEye is starting" at an app's address is the same minute seen from a browser: the page opens the app by itself
([app-admission.md](app-admission.md#an-app-that-is-not-ready-yet)). If it stays, look at Health.

## A Market app update is stuck and the System update waits for it

Before 0.6.9, every Market app update stuck after its commit ("Update committed; cleanup requires attention", the app
behind "503 Application maintenance"), and the System update to the fix refused to start while that record was
unfinished (`lifecycle admission rejected before native action launch`). Since 0.6.9 a committed app update no longer
blocks a System update, and the new Control Panel finishes it at its first start. A box still on 0.6.8 or older needs
the new Spine first, then the normal update:

```
youeye spine install /path/to/spine-linux-amd64     # from the target release's assets; trial, rolls back if unhealthy
youeye update core check
```

then `stage` and `activate` as usual. After the update, `youeye app recover <app>` reports the operation complete.

## `youeye app update` said "Error: unexpected EOF" but the update went on

Up to 0.6.14-dev.4 the CLI reported a dropped progress stream (the connection to the Control Panel at
`localhost:3000` broke off) as a failed update, while the update kept running and finished in the Control Panel; a
second call meanwhile got 409 "An update is pending". Now the CLI says "Lost the live progress; following the
update…" and reads the update's status until the update returns, then prints its outcome as the stream would have
([market.md](market.md#updates)); a built-in app's update (Pointer, Caddy, Pi-hole, Postgres) is not followed. On
an older CLI, or if the follow says the final result was not recorded, wait a few minutes, then check the app with
`youeye app info <app>`; an update left pending is finished with `youeye app recover <app>`.

## An install or update that waited failed after a restart

Since 0.9.0 installs and updates wait their turn in one queue ([market.md](market.md#installs-and-updates-wait-in-one-queue)),
and the queue is kept across a Control Panel restart (a System update, `youeye restart`, a reboot). After the restart:

| What you see | Meaning and what to do |
|---|---|
| "The Control Panel restarted during the update; …" | the update was running. Its own recovery finished it or rolled it back, as before the queue: `youeye app info <app>` shows the version it runs; an update left pending is finished with `youeye app recover <app>` |
| "The Control Panel restarted during the install; …" | the install was running; what it had made is removed. Install the app again |
| A waiting install or update failed with a reason, such as the app is not installed, its market is not accepted, "setup steps changed" or a port is taken | the job waited, and at its turn it was checked again against the box as it is now; something changed meanwhile and it was refused, with nothing changed. Do what the reason says, then ask again |
| "The install could not be checked at its turn; the cause is in the Control Panel log." | the check itself failed (a market that does not answer, YouEye ID not answering). The log line starts with "Checking the install of `<app>` at its turn"; try again once that is answered |
| An automatic update is gone from the queue | the night's waiting updates (and a GPU change made by the GPU watch) are cancelled by a restart; the next night's pass asks again |

`GET /api/market/queue` (admins) lists how each job ended, with its reason, for an hour after it ended.
A job that waits for a backup or the System update says so ("Waiting for a backup or restore to finish"); that is
not a failure, it starts once that ends.

## An install right after a boot failed, or the CLI said "Control Panel is unreachable"

Before 0.10.0, on a box that had just started (or just finished setup), an install asked in its first minute often
failed ("control panel operation failed", "Control Panel restarted before the operation reached a terminal state"),
and `youeye app install` run while the Control Panel restarted itself, about 30 s after an earlier install, failed
with "Control Panel is unreachable". Running it again once the Control Panel answered worked. Since 0.10.0 an install
waits instead:

- **For a Control Panel restart.** The restarts Spine makes (the one setup asks for, a host address change, a
  deploy that writes the Control Panel's folder) wait until no app install, update or other app work runs, so they
  never cut one off (`journalctl -u youeye | grep control-restart`); a System update or recovery still restarts it
  at once, as it holds the platform. `youeye deploy` prints "Restarting the Control Panel to read its folder (after
  app work that runs now)..." and waits up to an hour; it asks Spine's service for the restart, so the restart is
  still made when the work ends if the command stops waiting first. A new host address found by the boot or
  5-minute check asks for the restart and goes on keeping Pi-hole and the containers in order meanwhile.
- **For Pi-hole**, which holds the apps' DNS records and starts about 20 s after a boot, later than the Control
  Panel. An install waits up to 90 s for it before it holds the platform, once per install; meanwhile the queue
  shows "Waiting for the box to finish starting" (the CLI: "Waiting: the box is still starting (Pi-hole does not
  answer yet)"), and the installs and updates asked after it wait behind it. The Control Panel log (`youeye logs
  control`) says "Pi-hole does not answer yet; the install waits for it (up to 90 s)", then "Pi-hole answers now; the
  install goes on".
- **In the CLI.** Every command that talks to the Control Panel waits up to 3 minutes for one that is restarting or
  still starting, and prints "The Control Panel is restarting; waiting up to 3 minutes..." once. A read, an install
  and any request the Control Panel never received (the connection was refused or closed before it went out) are
  then sent again (twice at most). A request that changes something and whose connection broke off may have been
  done before the restart, so it is not sent twice: the command says "the connection to the Control Panel broke off
  while it took this request (it may have restarted), so it may or may not have been done" and you check and run it
  again if needed. An install sent again that had reached the queue is answered that it is already queued, and the
  command follows that install (an install already queued from elsewhere is refused as before). The CLI waits only while the Control
  Panel's container runs or starts, a restart is asked and not given up, or the box started less than 10 minutes
  ago; otherwise "Control Panel is unreachable" comes at once, as before. An install whose progress stream breaks
  off follows its job in the queue (`GET /api/market/queue`) and prints how it ended.

If an install still fails right after a boot, its reason is in the Control Panel log; the queue keeps how it ended
for an hour ([above](#an-install-or-update-that-waited-failed-after-a-restart)).

## An app install failed: what the message means

`youeye app install` and the Market show the part that failed. Incus's or the registry's own text is only in the
Control Panel log (`youeye logs control`). A failed install is undone; its message says when something was left.

- **"Failed to deploy `<container>`: `<part>` (`<reason>`)"**, for one container of the app:
  - "its image could not be downloaded or unpacked": "network/DNS timeout; try again" (the box did not reach the
    registry), "its registry does not have it" or "does not have it or refuses it" (the market's to fix), "the box has
    no free space left";
  - "the container could not be created", "could not be set up", "did not start", or "the box did not confirm the
    container": "it took too long" (try again when the box has less to do), "the box has no free space left", "something it
    needs was not found", "an earlier operation on it is still running; try again once it ended", "the box refused it".
    Without a reason the log has it.
- **"The job `<name>` failed: …"**: the text after the colon is the app's own
  ([app-manifest.md](app-manifest.md#jobs-jobs)). Without one, the log has the job's exit code.
- **"Downloading the app failed (network/DNS timeout); try again"**: a release's file did not arrive. The box already
  tried five times.
- **"Another administrator kept the data of this app when it was removed. Only they can install it again and take the
  data back"**: that administrator installs it. An app removed with its data can be installed by any administrator.
- **"You kept the data of this app when you removed it. Install it in the Market and choose there to use the kept
  data"**: `youeye app install` cannot ask, so it installs nothing.
- **"Data somebody had in this app is set aside, …"**: see
  [app-admission.md](app-admission.md#after-a-removal). Within 7 days of a person's removal `youeye user restore
  <user>` hands it back.
- **"Parts of an earlier `<id>` installation are still on this box, so nothing was installed. Remove them first: youeye
  app remove `<id>` --force --delete-data (deletes its data too)"** and **"Files of an earlier `<id>` installation are
  still on this box. …"**: an earlier removal or install did not finish. Run the command, then install again.
- **"The network shield (Pi-hole) is busy. …"**: all its sessions are taken. They end by themselves; try again after a
  few minutes.

## An app update fails at once with "fetch failed"

`[Market] Update of <app> (operation not admitted) failed: TypeError: fetch failed` in the Control Panel's log, before
anything changed: the update first reads the new image's digest from its registry (Docker Hub, quay.io, ghcr.io…), and
that read never connected. Before 0.6.20 the Control Panel gave each address of a registry 250 ms to connect (Node's
default) and then dropped it, so on a network where the registry is farther away than that (Docker Hub connects take
~300 ms from some places) every update of its apps failed, though curl from the same box connects; a fresh install still
worked, its image comes through Incus. The Control Panel now waits 2 s per address, as the dashboard does. If an update
still fails this way, check that the box reaches the registry:

```
curl -sS -o /dev/null -w '%{http_code} connect %{time_connect}s\n' https://registry-1.docker.io/v2/
```

`401` is the answer of a reachable registry; a connect time above 2 s, or no answer, is the network's.

## An app update says "could not be downloaded"

"Update not started: the new version could not be downloaded. Nothing was changed; the app kept running." The Control
Panel log has the reason: "The new version of `<app>` could not be downloaded: …" (`image-download-failed`). A lookup,
connection or gateway failure is tried again four times (after 2, 5, 15 and 30 seconds) first; a missing file, a
refusal, a wrong certificate or a wrong checksum is not. The update downloads each new image before it stops the app,
and this download failed, after its retries, or did not finish within 60 minutes. The app runs its old version and no
restore point was made; a nightly update tries again the next night. The reason after the colon is Incus's: "manifest
unknown" (the market names an image its registry no longer has: the market's to fix), a name or connect failure (the
box does not reach the registry; see above), or no space left. Update again once that is fixed. A System container
(Caddy, Pi-hole, PostgreSQL) says "The new image of `<container>` could not be downloaded" in the same case and keeps
running too.

## An app update was cut off by a power loss

The box finishes it or takes it back by itself at the next start. On a box with many apps Incus can be busy for some
minutes then: the Control Panel tries again for about a quarter of an hour, and longer while something else holds the
app. Its log says "Incus did not answer the recovery of the `<app>` update; trying again in 30 seconds." and at the end
"the interrupted `<app>` update is recovered." Until then the app is not available and can't be updated.

Only when that did not work does the issue "`<app>` update recovery requires attention" appear, with the reason. Press
**Retry recovery** in Settings → Apps, or run `youeye app recover <app>`; it uses the same restore points. Remove the app
and keep its data (`youeye app remove <app> --keep-data`) only if the retry fails again.

## An app update says "The box was too busy"

"The box was too busy: `<command>` on the app's database did not finish within `<N>` seconds." The update was rolled
back, or had not started, and the app runs its previous version. Nothing is wrong with the app or its data: update it
again when the box has less to do.

## An app update says "A part of the app was still in use"

"The update failed and was rolled back: the app runs its previous version. A part of the app was still in use on the
box. Restart the box, then update the app again." Incus could not replace the stopped app's files because the box still
had them open or mounted ("device or resource busy" in the Control Panel log). YouEye clears a mount that Incus forgot
by itself, so this is rare: something on the box still reads the app's files, such as a shell or a copy running in
`/var/lib/incus/storage-pools/`. The app and its data are fine. A restart of the box ends it.

## An app update rollback says "blocks the restore"

"`/var/lib/incus/storage-pools/<pool>/containers/<container>` blocks the restore: `<reason>`", and the app waits
for recovery (`recovery_required`): an update failed, and its rollback could not put the container back at that
path. A rebuild that fails can leave the old root file system mounted there; the rollback has Spine unmount it
(only datasets of the pool's own ZFS pool) and remove the empty directory. Here Spine refused because something else
is there, or it could not be asked. The reason says what it found and what it did: another file system or a mount
inside the path is never unmounted, and files are never deleted (a directory that still holds files after the
pool's own datasets were unmounted is left as it is). Look at what is there (`findmnt -R <path>`, `ls -A <path>`)
and move away anything you need; a restart of the box clears mounts left behind. Then run
`youeye app recover <app>`: the rollback runs again from its restore points.

## An app shows times in UTC, or in an old time zone

Apps take the box's time zone (Settings → Updates, or `youeye updates`). An app sees it through the values its
manifest maps from `${platform.timezone}` (often `TZ`) and through `YOUEYE_TIMEZONE`; what it does with them is the
app's own (some apps also have a time zone of their own in their settings, or per person).

- See what the app's container holds: `incus config get <container> environment.TZ` (or the key its manifest maps)
  and `incus config get <container> environment.YOUEYE_TIMEZONE`. `incus config get <container>
  user.youeye.env-restart-pending` says `1` when the values are written but the app has not restarted since.
- After a change in Settings → Updates the apps move at once, one at a time; after `youeye updates timezone` within a
  minute or two. A box that updated from a release before the box had a time zone moves its apps in the next update
  window (03:00–05:00 box time by default). The Control Panel log says each move: `youeye logs control -n 5000 | grep
  '\[timezone\]'`.
- A move that failed (the app could not be stopped, its record could not be read) is tried again in the next window;
  restarting the app yourself also gives it the written values. An app the owner stopped reads them at its next start.
- Native apps (Notes, Wiki and the other YouEye apps) don't see the zone through these values yet, and are not
  restarted when it changes.
- A box with no zone of its own gives apps the Control Panel's `/etc/timezone` (UTC).
- An app that asks the dashboard (`GET $YOUEYE_GATEWAY/platform`, `timezone`) gets the box's zone too, from the
  dashboard's own copy: at once after a change in Settings (within a minute when apps are still moving to an earlier
  change), within a minute after `youeye updates timezone` or a Control Panel start. Before this release it answered the dashboard container's own zone (UTC). When it still answers
  another zone, the log says why: `youeye logs control -n 5000 | grep 'dashboard was not given'`; Settings → Repair
  gives it the zone again.

## An app stays stopped after a reboot

Up to 0.6.13 an app container that did not come back (after a reboot or a crash) could stay stopped for good: the
app prober held the app's lock at every watchdog tick, and the watchdog's start failed with "App update executor
lock is busy" every minute. Now the prober takes no lock and the watchdog asks the app's reconcile queue, which
retries a busy app within seconds ([control-panel.md](control-panel.md#app-health-and-automatic-restarts)). A
container that should run is started within about a minute of being seen Stopped; the first check comes 60–90 s
after the Control Panel starts. If one stays stopped:

```
incus list app-<id>                       # which container is Stopped
youeye logs control -n 5000 | grep '\[app-reconciler\] <id>'
```

- **"started `<container>` (…)"** and it stops again: the app itself fails. Read its log: `youeye logs <id>`
  (an OCI app's console output, a native app's journal).
- **"`<container>` keeps crashing; automatic starts paused, one more try in 10 minutes"**, and the issue
  "`<container>` keeps crashing" in System Health ("Automatic starts are paused; one more try 10 minutes after the
  last start."): three automatic starts within 5 minutes did not hold. A restart after failed health checks counts
  as a start, so an app that runs but never gets healthy ends here too. Automatic starts and restarts wait 10
  minutes, then try one more round. Fix the cause, then `youeye app start <id>`: the owner's start also clears the
  count. Uninstalling the app closes the issue within a minute.
- **No line at all:** the app is meant to be off. The owner's stop (`youeye app stop`, or Turn off) holds across
  reboots: `"desiredState": "stopped"` in `/var/lib/youeye/app-<id>/install.json`, `boot.autostart` `false` on its
  containers. Nothing starts it automatically; `youeye app start <id>` does.
- **"busy, retrying in N s"**: something else holds the app's lock; it normally clears at the next retry. Lines
  that repeat for minutes mean an operation on the app is still running: look for it earlier in the same log.
- **"automatic recovery failed: …"**: the error follows. A storage location that is not reachable also raises
  "`<id>` storage is disconnected"; reconnect it first.

## "Update not started: … did not stop in time"

"Update not started: `<container>` did not stop in time. Nothing was changed." (`writer-stop-timeout`): the update
asks every container of the app to shut down, the app first and its database last, and gives each 60 s (a database
120 s). This one was still running, so no restore point was taken and nothing changed; the app was started again.
If it could not be started again at once, the message says "The app is not back yet: YouEye starts it again by itself
within a few minutes." and the Apps page says the same while it goes on; there is nothing to do.
If it still does not start after that the message is another one: "The update failed and the app could not be brought
back: it stays in maintenance…" (`recovery_required`, shown as a pending update); then run `youeye app recover <id>`.
A clean stop takes seconds for most apps. To see how long this one takes:

```
time incus stop --timeout 60 <container>  # seconds is normal; 60 s and an error means it ignores the stop
incus start <container>
incus exec <container> -- cat /proc/1/cmdline | tr '\0' ' '   # what runs as PID 1
```

- **It took long once** (a busy app flushing its data): update again.
- **It always times out:** the image's PID 1 ignores the stop signal, typically a shell script that starts the app
  without `exec`, or a bare `sleep`. The app's manifest must be fixed (its `command:`); report it to the market that
  ships it.

## An app update that moves its database to a newer PostgreSQL failed

A new version of an app that runs its own PostgreSQL may move its database to a newer major (the manifest's
`database.engine_upgrade: dump-restore`); the update's progress then says "Moving the database to PostgreSQL <n>".
The move dumps the database, starts the new engine on emptied files and loads the dump. Any failure rolls the whole
update back: the old image and the old files come back from the update's restore point, and the app runs its
previous version.

- **"Update not possible in place: … changes the app's own database engine without declaring how to move its
  data"** (`postgres-runtime-change-excluded`): the new version changes the database container's image but does not
  say how its data moves. Nothing was changed; report it to the market that ships it.
- **"… can't be moved automatically"** (`database-move-unsupported`): this installation's database does not keep
  its files (PGDATA) on a data volume of its own, or the new version changes the database's superuser or its PGDATA.
  The Control Panel's log names which. Nothing was changed.
- **"… uses the extension …, which the new version's PostgreSQL <n> does not have"** or **"… older than the
  PostgreSQL <n> the app's database runs"**, then "The update was rolled back: … its database unchanged": the new
  image was checked before anything was emptied. The market's new version is wrong; report it.
- **"App storage lacks a verified checkpoint and cleanup reserve"**: the dump and the new database files need about
  2.2 times what the database volume holds now, plus 64 MB, free in its storage pool, on top of the update's restore
  points. Free space, then update again.
- **Anything else** (a row count that differs, a dump that would not load, the new engine keeping its files outside
  the volume) is in the log: `youeye logs control | grep -e 'app-update' -e 'database'`. The update was rolled back
  unless the message says the app stays in maintenance; then run `youeye app recover <id>`.
- **"Failed to open target mountpoint …/var/lib/postgresql/data for detached idmapped mount"** in the container's
  log: the new image declares a `VOLUME` above the data volume and the container has no `image-volume-*` device
  there (a Control Panel older than 0.6.22 rebuilt it). `incus config device show <container>` shows it; update the
  Control Panel, then the app ([app-manifest.md](app-manifest.md#image-volumes-above-a-data-path)).
- **"The image volumes of <container> could not be read"** when restoring an app backup: neither the backup's copy
  of the image (its Incus metadata) nor the image's registry said which `VOLUME`s it declares, so the container was
  not made. Check the box reaches the registry (`youeye logs control | grep oci-deployer` names both reasons), then
  restore again.
- **"Reading the new database image failed (exit 127): … postgres: not found"**: the rebuilt container still had
  the old image's `PATH` (a Control Panel older than 0.6.22). Update the Control Panel, then the app.
- **"This backup was made with PostgreSQL <n>; the app's database runs PostgreSQL <m>"** when restoring an app
  backup: the backup was taken after such a move, and the app now runs an older version. Update the app first, then
  restore the backup.

## The system database did not move to the newer PostgreSQL

From this release the System update moves the system database (`youeye-postgres`) to the newest PostgreSQL major
when its files are on an older one; the update screen says "Moving the system database to a newer PostgreSQL".
The first update **to** this release does not move it (the Spine already on the box planned that update); the next
System update does. Settings → System → Services shows the major on the PostgreSQL row.

- **"The last move did not happen: <reason>"**: the move checked first and changed nothing, or it failed and put
  the old files back; the update itself went on, and the next System update tries again. The reasons that need
  you: **"it needs … free on the data disk"** (free space on Data: twice the databases plus 512 MB), **"a program
  still uses the database"** (it names the program; something outside YouEye kept a connection open), **"the
  PostgreSQL images could not be downloaded"** (the box could not reach the registry). **"the files of an earlier
  move (data-<n>) are still on the disk"**: a move was undone by hand or interrupted; check
  `ls /var/lib/youeye/postgres/` and `cat /var/lib/youeye/postgres/upgrade/*/move.json`, and remove the old folder
  only when `data/PG_VERSION` holds the major PostgreSQL runs and the box runs well. The full story is in
  `youeye logs control | grep postgres`.
- **"the database (…) is too large to move within a System update"** or **"the move was not done 100 minutes after
  it began"**: a System update gives the move about 100 minutes (its steps may not run longer than 2 hours). A
  database the move expects to need more than 80 minutes for (5 minutes plus 4 MB a second; about 18 GB) is not
  moved at all, and a move that is still running at 100 minutes puts the old files back. Both keep PostgreSQL as it
  is and the update goes on; every System update tries again and says the same until the databases are smaller.
- **The update rolled back in `move-postgres`** ("interrupted at <stage>", "did not end within 110 minutes", or
  "putting PostgreSQL <n> back failed too"): the Control Panel stopped in the middle of the move, ran out of time or
  could not undo it. The update's recovery (`recovery-postgres`) put the old files and image back, then restored
  the databases as for any failed update.
- **`recovery-postgres` failed itself** (the update stays in `needs-recovery` and the panel shows "This step
  failed: Putting the system database back" with its reason, which names the stage): a recovery step that ended
  failed or unknown is never run a second time; `youeye update core recover --request <id>` only reads its result
  again. The update keeps its hold: the apps that use the system database stay stopped and no other System update
  starts. Put PostgreSQL back by hand as below while `data-<old major>` exists, check that it answers, then send a
  diagnostics report (`youeye support report`): ending that update needs a person who can repair its journal.
- **"Previous PostgreSQL <n> files kept until <date>"**: the move worked; the old files (`data-<n>`) and the dumps
  stay 14 days as a way back and are then removed by themselves.
- **An older System on the box after the move** (a release from before the move was put back by hand, or by an
  older Recovery) that rebuilds `youeye-postgres` builds it on PostgreSQL 17. PostgreSQL 17 cannot start on files made
  by 18 and does not change them: the system database, and with it
  the Control Panel and the apps that use it, stay down until the current System runs again, which rebuilds it on
  the major of its files. No data is lost.
- **"This backup was made with PostgreSQL <n>; this box runs <m>"** when restoring a backup: the backup comes from
  a box (or a time) after the move, and this box has not moved yet. Run a System update, then restore it.

### Going back to the previous PostgreSQL by hand

Only while `/var/lib/youeye/postgres/data-<old major>` exists (14 days after the move) and only when no System
update runs (`youeye update core status`), or when `recovery-postgres` failed. Everything written to the database
since the move is lost: `data-<old major>` holds the files as they were when the move stopped PostgreSQL. The
previous image is not on the box any more (unused images are removed within a day), so it is downloaded again; its
reference is `from.image` in the move's record. As root on the box (PostgreSQL 17 shown):

```sh
# The record of the move that changed something (one record per System update; the others say "kept").
rec=$(for f in /var/lib/youeye/postgres/upgrade/*/move.json; do
  jq -e '.from and .state != "kept" and .state != "rolled-back"' "$f" >/dev/null && echo "$f"; done)
jq '{state, stage, from}' "$rec"
incus stop youeye-postgres
cd /var/lib/youeye/postgres && mv data data-18 && mv data-17 data
incus image copy "docker:$(jq -r '.from.image | sub("^docker.io/"; "")' "$rec")" local: --alias youeye-postgres-old
incus rebuild youeye-postgres-old youeye-postgres --force
incus image alias delete youeye-postgres-old
# The config and devices from before the move (its environment, its version label); the move's extra devices go.
jq -r '.instance.config | to_entries[] | "\(.key)=\(.value)"' "$rec" | xargs -d '\n' incus config set youeye-postgres
for d in $(incus config device list youeye-postgres); do
  jq -e --arg d "$d" '.instance.devices | has($d)' "$rec" >/dev/null || incus config device remove youeye-postgres "$d"
done
incus start youeye-postgres
incus exec youeye-postgres -- cat /var/lib/postgresql/data/PG_VERSION   # 17
youeye status                                                           # PostgreSQL running (v17.12)
# Close the move's record as the update's recovery does: its dumps then go at the next cleanup pass.
now=$(date -u +%FT%TZ)
jq --arg now "$now" '.state = "rolled-back" | .stage = "done" | .reason = "PostgreSQL 17 was put back by hand"
  | .updated_at = $now | .finished_at = $now' "$rec" > "$rec.new" && mv "$rec.new" "$rec"
```

`data-18` (the moved files) stays on Data until you remove it: nothing removes it by itself. While any `data-<n>`
folder is there, every System update keeps PostgreSQL 17 and Settings says "The last move did not happen: the files
of an earlier move (data-18) are still on the disk". When the box runs well on 17, remove it
(`rm -rf /var/lib/youeye/postgres/data-18`); the next System update then moves the database again, and keeps the
new `data-17` for its own 14 days.

## "did not stop cleanly … forcing it" in the log

`[incus] <container> did not stop cleanly within N s; forcing it to stop` in the Control Panel's log: a stop or
restart that must succeed (the owner's stop or restart, an uninstall, an app restore, a credential revocation, a
restart after a URL, AI, site-name or SMTP change or a setup file's `restart` step, an app stopped because its network
could not be verified) asked the container to shut down, waited (60 s, 120 s for a database) and then killed it. The
stop worked. A line before it, "`<container>` is still running N s after a stop that failed: …", means Incus refused
or lost the stop request; the container still got its whole time before it was killed. A
database in that container recovers at its next start (PostgreSQL logs "database system was not properly shut down;
automatic recovery in progress"). The cause is the same as for "did not stop in time" above, and the same container
will refuse updates until it is fixed: check it the same way.

## The Market is empty or stale

The Market lists what the box last accepted from each market (`/var/lib/youeye/markets/<id>/`); it asks each market
at most every 5 minutes, and at once on "Check for updates" or Refresh ([market.md](market.md#the-store-on-the-box)).
To see when each market was last read and why the last attempt failed:

```
youeye market list          # LAST REFRESH per market; failed refreshes follow with their reason
youeye market refresh       # ask every market now; prints commit and date, or the error; exits 1 on a failure
```

Market → Sources shows the same ("Last refreshed …", the error, Refresh now). Common reasons:

- **The box cannot reach the market** (DNS, no internet, the host is down). The Market keeps showing the last
  accepted state; a box that never read a market has nothing to show for it and asks again when the Market is
  opened, at the earliest 30 s after the last failed attempt. Check from the box:
  `curl -sI https://market.youeye.me/market.json` (or the market's address).
- **"The market is still being read; this box keeps reading it in the background"** or **"The market did not
  finish answering within 180 seconds"**: the market answers slowly. A page waits 20 s at most, and one refresh
  may take 3 minutes before it is given up; open the page or Refresh again later.
- **"market.json is dated …, more than a day ahead of this YouEye's clock …"**: either the market published a
  `sequence` from the future, or this box's clock is behind. Check `date` on the box; once the clock is right, the
  next refresh accepts the market. The box keeps its copy meanwhile.
- **"… a market must not redirect"** or **"must point to a public server"**: the address answers with a redirect or
  resolves to a private address. Use the address the files are really served at. A market on a server in your home
  or on your VPN (one added while its name still pointed at a public address, say): an address already in the list
  cannot be added again, so remove it first (Market → Sources, or `youeye market remove <id>`), then add it with
  "This is on my home network" ticked (`youeye market add <address> --i-trust-this-market --home-network`). Its
  installed apps keep running meanwhile but get no updates; the market comes back with a new id, so point each app
  at it with **Change** on the app's page in Settings → Apps (Updates), or `youeye app source <app> <new id>`.
- **"… one of this box's own addresses"** or **"must not point to this box itself"**: even on the home network, a
  market or an app cannot be read from the box itself or from the networks of its own apps. Serve the files from
  another machine.
- **"… has sequence N, lower than the M this box accepted from …"**: the market published an older state than the
  box already has; the box keeps its copy. The publisher fixes it with a new commit.
- **"… is not the file its hash names"**: the market's files do not match each other (an interrupted upload, a
  cache serving an old file). The box keeps its copy; the next refresh tries again.
- **The official Market shows the wrong lane:** since 0.6.20 the lane is the box's own setting, `main` (`/`) unless
  the owner chose `dev` (`/dev/`), whatever the release channel. `youeye market official-lane` shows it,
  `youeye market official-lane main|dev` sets it (or Change… on the sources page). A box that read `/dev/` because
  of its alpha or dev channel reads `/` after the update to 0.6.20 until its owner sets `dev`. Before 0.6.20 the lane
  followed the channel (`youeye channel get`): dev and alpha read `/dev/`, beta and stable `/`. Boxes up to 0.6.10 do not read `market.youeye.me` at all, and since 0.6.13
  no channel index carries their old Market entry: they have no Market until they update YouEye.

## An app says it has no update source

"No update source: the market this app came from is no longer on this box" (`updateBlocked` `source-unavailable`):
the app was installed from a market that was removed or turned off, or from a git source, which 0.6.11 removes
(the sources page and `youeye market list` name the removed ones). The app keeps running; it just gets no updates.
To take updates again: turn the market back on, or add a market that has the app (`youeye market add <address>
--i-trust-this-market`) and choose **Change** on the app's page in Settings → Apps (Updates, "Updates from"), or run
`youeye app source <app> <market id>`. Either records the new market; the installed version stays until the next
update. A market that was removed and added again has a new id, so its apps must be pointed at it this way.
`youeye app check-updates` names every app in this state.

"No update source: <id> is not in the YouEye Market" (`updateBlocked` `not-in-market`): a native app installed from
the release channel before 0.6.20 whose market does not list it. The app keeps running, with its data. It
takes updates again once its market lists it; the next update check then moves it to the market by itself (a record
change only, no download or restart) when the market pins the very package it runs.

## A native app still shows its channel release after the update to 0.6.20

Up to 0.6.19 native apps came from the channel index; on 0.6.20 the update check (45 s after the Control Panel
starts, then every 6 hours, or `youeye app check-updates` / `youeye app update <id>`) moves each to its market:
`youeye app info <id>` then names the market, the version is the market's, and `installed-apps.json` has
`installedTag: null`. An app that has not moved says why in the Control Panel log (`stays on its channel record for
now: …`): it is stopped (it moves once it runs), its market offers another package (then it is an ordinary update by
version), or the market's manifest configures it differently. None of these stop the app or its data.

## On 0.6.15 to 0.6.19: native apps say they need a newer YouEye

Once the Market carries native apps as Market apps (`kind: native`), a box before 0.6.20 lists them, installed ones
included, as "Needs YouEye 0.6.20 or newer", and offers no update for them. They keep running. Update YouEye; the
update itself is unchanged.

## An app says it needs a newer YouEye

"Needs YouEye X.Y.Z or newer" instead of Install, or "the new version of this app needs a newer YouEye" on an
update (`requires-newer-youeye`): the market's version of the app declares `requires.youeye` above this box, or is
of a kind this YouEye does not know. Nothing is wrong with the box; update YouEye (Settings → System), and the app
installs or the update is offered. An installed app keeps running at its current version meanwhile.

## An app says its market is not accepted, or "setup steps changed"

Apps from a custom market are installed and updated only after the owner accepted it (see
[market.md](market.md#markets-and-consent)). A market whose address was changed must be accepted again; until then
its apps are listed with "Not accepted", and an install or update answers `source-not-accepted`. If you trust it:

```
youeye market list              # the ACCEPTED column says "no"
youeye market accept <id>
```

`source-unavailable` on an install means the market is turned off or gone: turn it on again (Market → Sources), or
name another market or none (the official Market).

"Setup steps changed" (`setup-changed`) on an update of an app added by URL: its new version runs different setup
files inside its containers, and nothing was changed. Read them (the update panel lists them), then update with
`youeye app update <app> --allow-setup` or "Allow and update", only if you trust the publisher.

"wants more of the household folders" (`folders-widened`) on an update: the new version would see a personal folder, change
one it only read, or change a whole space such as Media. Nothing was changed. The message says which folders; if you agree, update
with `youeye app update <app> --allow-folders` or "Allow and update".
(`youeye app install-file` takes `--allow-folders` too.)

`source-changed` on an update: the app's source id now points at another market address than the app was installed
from, for example after the market's address was edited or a removed market's id was taken again. The message names
both. Nothing was changed, and the update check offers this app nothing. If you want its updates from the new
address, choose Change in Settings → Apps → the app → Updates.

## A box with stopped apps still works hard

Before 0.6.9 the Control Panel read every installed app's manifest from Postgres (`incus exec psql`) twice per
30-second pass, read every app network once per connection, inspected storage and took locks for stopped apps, wrote
the 46 KB `installed-apps.json` for every app on every pass, and never deleted `incus exec` output (about 1.2 GB and
430,000 files a day on a 36-app box). Since 0.6.9: manifests are cached by digest, stopped apps are skipped by the
prober and the watchdog, health is written only on change, exec output is deleted after reading and swept daily by
Spine (files older than a day), the ZFS ARC has a ceiling (when no one set one), a stopped app's network is audited
every 10 minutes instead of every pass, and connections with a stopped side are not refreshed (starting an app
refreshes its connections). To measure: `timeout 60 incus monitor --type=logging | grep -c "Matched trusted
cert"` (Control Panel API requests per minute), `ls /var/lib/incus/containers/youeye-postgres/exec-output | wc -l`.

Since 0.6.16 the app prober reads a container's status from its instance record instead of `/state` (each `/state`
call makes Incus run `zfs get` for the disk usage) and execs `systemctl is-active` into a native app only when its
HTTP check fails or it has none. To count: `timeout 60 incus monitor --type=logging --pretty --loglevel=debug | grep -c
GetInstanceUsage`. Incus's `Failed to unmount instance … In use` warnings came from every `incus exec` that recorded
its output; the Control Panel no longer records any (its commands run over websockets), and its health checks and
minute pass run none at rest. A box at rest with a few apps sees a lifecycle event or two a minute: `timeout 60 incus
monitor --type=lifecycle | grep -c '^location'`, and `journalctl -u incus --since -1h | grep -c "Failed to unmount
instance"` is 0.

Since 0.11 the background checks cost per running app, not per installed app. The app prober lists every instance
once per round (nothing at all while every app is stopped on purpose) and keeps a running container's lease for its
start; the network pass reads a stopped app's bridge only for its 10-minute audit (each bridge read makes Incus work
out which instances use it); and the admission loop renews every unchanged app's lease in one batched call instead of
sending every app's projection every 20 seconds. The reconcile pass's audit of each app's connection list takes the
addresses it shows from one instance list per pass, not one read per app and provider; the Control Panel's and YouEye
ID's database connections run without PostgreSQL's JIT, which cost more to compile the admission snapshot than to run
it. The pass's check of the platform containers' IPv6 setting looks at the networks with no IPv6 once in 10 minutes (and
at each install), not every 30 seconds. Nothing in the Control Panel or Spine's door for YouEye ID asks for `GET
/1.0/networks?recursion=1` any more: it makes Incus work out every network's users, about a second of its CPU with
fifty apps installed. They list the network names (`GET /1.0/networks`, cheap) and read each network on its own once,
keeping it 10 minutes (`lib/incus/kept-networks.ts`; longer while events are watched, below); a network the Control Panel creates, changes or deletes is read
again at once.

The network pass compares every running app's bridge and ACL with what they should be every 30 seconds, and reading one
of either costs Incus more the more containers there are. So while the Control Panel follows Incus's events (its log
says "watching Incus lifecycle events") it keeps each answer until an event names that bridge or ACL, it changes it
itself, or 20 to 40 minutes have passed (`lib/incus/kept-reads.ts`); without the event stream it reads them on every pass.
A repair always reads what it changes from Incus. The containers of a pass come from one list. A Drive pass lists the
volumes of each storage location once, and Spine takes the bridge's address from the host's own interface.
The 30-second round checks the apps' health first and their networks and records two seconds later, so that the two
bursts never fall together.

To find one container's address, read its state (`incus query /1.0/instances/<name>/state`, about 20 ms), as Spine does
(`InstanceIPv4` in `spine/internal/incus/instance_address.go`). `incus list` with an address column, or as JSON, gathers
every container's state and snapshots first, also for one name: 8 seconds with 60 apps.

A pass that looks at many apps (the agents' tool list, app folders in Drive, the connection audit, the admission pass
at start) takes their containers from one list (`lib/incus/instance-round.ts`), and a stopped app's address is its kept
lease. The app prober and the watchdog look at each storage pool once per round and take its volumes from one list,
however many apps use it. `GET /api/apps/unified`, behind Settings → Apps and `youeye app list`, makes one list request
for all apps; `?app=<id>` (`youeye app info`) answers for that app alone.

Sign-in's peer roles (which address is Caddy, which is the host's own) answer from what they keep and
are refreshed behind the request. A sign-in waits for them only for the first load after a start (made at start, and tried again
for up to two minutes until Incus or Spine's door answers),
after a network or Caddy change (an app install or removal), when they are over 5 minutes old, or for a peer no role
knows (at most every 5 seconds); each of those reads Caddy, the list of names and any network not read before, the
last for at most 3 seconds (the rest go on being read, once each, and count from the next refresh). To count the Control Panel's Incus requests by kind: `timeout 60
incus monitor --type=logging --pretty --loglevel=debug | grep 'Handling API request' | grep -o 'url=[^ ]*' | sed -E
's#(instances|networks)/[^/? ]+#\1/X#' | sort | uniq -c | sort -rn`.

## Health: "YouEye's own storage is filling up" or "Disk space is running low"

`host.disk.state` is State, the 4 GiB partition at `/var/lib/youeye-state` (logs, the selected Spine binaries,
boot backups, System update records); `host.disk.root` is Data, the pool with the apps
([control-panel.md](control-panel.md#disk-space) has the levels).

```sh
curl -s --unix-socket /var/run/youeye/youeye.sock http://localhost/api/appliance/space   # what Health reads
df -h /var/lib/youeye-state /     # State and the System image (Avail leaves out root's 5%, Health's free counts it)
zfs list default                  # Data
du -xh -d 2 /var/lib/youeye-state | sort -h | tail -15
journalctl --disk-usage           # the journal is capped at 256 MB
```

State normally stays well below half full: the journal is capped and old Spine binaries and boot backups are
pruned daily (below). If it fills anyway, `youeye update core prune` removes what no update can read again; what
else grows there is a fault worth a diagnostics report. Below 5% free a System update may fail to write its records
or keep its backups. What takes the room on Data is in Settings → System → Usage, sorted by Storage
([control-panel.md](control-panel.md#usage)); `host.disk.growth` names what grew most. For Data, remove apps or files you don't need or move the box to a larger disk (backup and
restore onto a fresh install).

## The build says the System image no longer fits

The image build prints `System image: <used> GiB of 6 GiB (<n>%)` and `Recovery image: … of 4 GiB` after making
them, and refuses an image over 90% (`Refusing appliance image: System image is 93% full, over the 90% limit …`, or
`… no longer fits: its files take …` before `mkfs.ext4` runs). A System slot never grows by an update, so the fix
is a smaller image: drop a package, firmware or file it does not need. The numbers of every build are in its
`system-update-manifest.json` (`image_fill`). When extracting the live-build ISO fails, the build prints xorriso's
last 30 lines and the free space where it writes.

The installer ISO is a release file, and release files must stay under 2 GiB. The build prints `Installer ISO: <n>
bytes, limit <n>.` and refuses an ISO of 2 GiB less 32 MiB or more (`Refusing appliance image: the installer ISO is
<n> bytes, over the <n>-byte limit …`). The ISO holds the System and Recovery images (both made from the same
files) and its own live system, so a package added to the System counts twice, and three times when the live system
has it too: leave out what no box can use (as with the router and ARM board firmware in
`appliance/build/build-appliance.sh`) before raising anything.

## Disk use after updates

Every update used to leave files behind for ever: a System update folder on Data (about 590 MB each, under
`/var/lib/youeye/system-update/`), a boot backup (about 70 MB, `/var/lib/youeye-state/system-update/boot/`) and a
Spine binary (about 15 MB, `/var/lib/youeye-state/spine/`) on the 4 GB State partition, and the old app image in
Incus after every app update or removal (a few hundred MB each). Since 0.6.22 they are removed once nothing can read
them again: the System update pruning removes the update folders other than the current one, the boot backups
Recovery does not read and the Spine binaries the selection does not name (after every System update, 15 minutes
after Spine starts and daily); the Control Panel deletes app images no container, kept-data copy or snapshot uses (a
minute after an app update or removal, 15 minutes after it starts and daily). Rules:
[core-release-contract.md](core-release-contract.md#checkpoint-and-recovery) ("Old checkpoints") and
[app-update-transactions.md](app-update-transactions.md#phases) ("Unused images").

To look and to run it now:

```sh
df -h /var/lib/youeye /var/lib/youeye-state
ls /var/lib/youeye/system-update /var/lib/youeye-state/spine
find /var/lib/youeye-state/system-update/boot -maxdepth 2
youeye update core prune        # JSON: system_update_folders, boot_backups, spine_binaries, left
incus image list -f csv -c lfu  # alias, fingerprint, uploaded; an image with no alias that no container uses goes
```

Nothing is removed while a System update or an app operation runs; `left` (or a later run) says what waits.

## File Browser can't delete a downloaded file

Each app writes its files as its own user, so before household access (an update brings it) File Browser (user
1000) could not rename or delete a file qBittorrent (root) had downloaded: "Permission denied" or a delete that
does nothing. Every shared folder now gets household access: group 1000 may read and write every file in it
([market.md](market.md#household-access)). Settings → Drive → Library says it beside a folder whose apps don't have it, with
the reason. On the box:

```sh
youeye shared-folders            # HOUSEHOLD ACCESS: ready, being set up (n files so far), waiting for an app …, failed: why
youeye shared-folders access media   # give it again now (prints the new state)
```

- **being set up:** the pass runs; a large folder takes a minute at most. **set up within the hour:** no pass has
  run on the folder yet (right after an update or a restore); the Control Panel asks for one a minute after it starts
  and every hour. **waiting:** no app that uses the folder
  runs; start one and it is set up within the hour, or at once with `youeye shared-folders access <name>`.
- **failed:** the reason names the first file it could not change (a file system without ACLs, a file that
  vanished is not one); it is tried again every hour.
- **ready, and one file still refuses:** an app set that file's permissions itself after writing it (the *arr apps'
  "Set Permissions" option, or a start script's `chmod`). Turn that option off in the app, then run `youeye
  shared-folders access <name>`.
- **off:** someone ran `youeye shared-folders access <name> --remove`; run it without `--remove` to give it back.
  **being taken off:** that pass runs; while no app on the folder runs it shows **waiting** and runs once one does.

## Data is full

An app filled the disk (a download, a recording). Since the system reserve ([spine.md](spine.md#the-system-reserve))
the box keeps running: apps report "no space left on device", while the Control Panel, sign-in, Incus and
`youeye status` keep working, and YouEye's own containers start again after a backup or a restart (an app's
container that stopped may not start until there is space). Free space, then the apps go on by themselves:

```sh
zfs list -o name,used,avail,reservation default default/data default/incus-state
zfs get -r -s local youeye:reserve default   # every dataset the system reserve covers, core containers' roots too
youeye shared-folders            # the shared folders and their size
youeye storage care --json       # "reserve": what the system keeps back
```

Delete what filled it (in File Browser, or the app's own downloads), or delete an unused shared folder
(`youeye shared-folders delete <name>`). The reserve is not space to free: it is a few GB the system keeps for
itself. A System update, a shared folder's backup or restore, an app update or an uploaded app file started on a
full disk refuses with "not enough free space" and leaves the reserve as it is: free space first, then start it
again. On a box from before the reserve, the same full disk can stop Incus ("Failed to chmod dir /var/lib/incus: no
space left on device"); free space from the host (`zfs list` shows the largest datasets): Incus comes back by
itself, else `systemctl restart incus`, then `youeye status`.

## A connection says "Connected, but setup failed"

Two apps are connected, but the connect file that sets them up for each other failed (for example Radarr → Prowlarr
after Radarr's API key was reset, or Nextcloud → Collabora Online while Nextcloud's `occ` could not reach its
Redis). The connection stays in place; what failed is the setup inside the apps.

1. Read the reason: Settings → Apps → the app → Connections shows it under "Connected, but setup failed". From the
   box: `GET /api/bridges?appId=<app>` (`lastWiring.step` and `lastWiring.reason`), or the Control Panel log's
   `[wire] Failed to wire <from> → <to>: …` and `[setup] …` lines (the step's full output, redacted). "Last tried"
   under it says when the setup last ran.
2. Fix what it names: an app that is still starting, an API key changed by hand, a service the app needs.
3. Select **Try again** in the same row, or run `youeye app connect <from> <to>` again. The row shows the new
   result; the command exits 0 once the setup worked. `PATCH /api/bridges/<from>-to-<to>` with
   `{"action":"activate"}` does the same and answers `wiring.state`.

A connection whose app is stopped is not a failed setup: it says "Waiting for <app> to start" and is set up when
that app starts.

## System Health: "App state is out of sync" for the app a connection points to

Before 0.6.16, on a box with a `proxy:` connection (for example Search connected to SearXNG), the Control Panel log
showed `[reconcile] ui-drawer:<provider> failed: Current UI connection projection could not be verified` every 30
seconds, and System Health kept "App state is out of sync" and "Startup reconciliation needs repair", whose Repair
failed too. The reconcile projected the connection onto the provider's dashboard row as well and compared the
connection's address with the wrong app. Nothing was broken (the consumer's row was right); the update to 0.6.16
clears both issues on its first pass. Since 0.6.16 a real failure there is logged with its cause (`… <cause> …`),
for example `[reconcile] ui-drawer:<app> failed: Current UI connection projection could not be verified <cause>
Scoped proxy hostname of connection <from>-to-<to> differs from the installed target <to>` when an app's address
changed under an existing connection. A connection whose stored row only differs (drift) is repaired quietly.


## A disk or storage warning in Settings → System

Settings → System → This machine shows the disk's health; the Health issues `host.disk.health.<disk>` and
`host.pool.state` say the same ([spine.md](spine.md#disk-care-api-service) has the levels).

```sh
youeye storage health          # the pool, its last scrub and TRIM, each disk's readings
zpool status -v default        # which files are damaged, per-disk error counts
youeye storage care            # whether a scrub or TRIM is due, and what holds it
```

- **First, a backup.** A disk that "needs attention" can still work for months; one that is "failing" may not last
  the day. Make sure the latest backup is recent (Settings → Backup), or make one now.
- **"The last full check repaired damaged data"** (warning): ZFS found blocks whose checksum did not match and
  rewrote them from a good copy. Once can be a cosmic-ray event or a power loss; repeated repairs, or growing read
  and write errors, mean the disk or its cable is going. The warning clears after the next clean monthly check
  (`youeye storage care --now` runs it now if a scrub is due).
- **Read, write or checksum errors** (error): they count since the pool was imported. Check the cable and the
  disk's own readings; when the cause is fixed, `zpool clear default` resets the counters and the issue resolves at
  the next hourly read.
- **Permanent data errors** (error): `zpool status -v default` lists the damaged files. Restore those apps from a
  backup; the counter stays until a later scrub no longer finds them.
- **The pool is not ONLINE** (critical): a disk is missing or failing. App installs and system-container updates
  wait while this issue is open (as for a full disk); the owner can ignore it in Health to go on.
- **A disk is worn, out of spares or failing** (warning to critical): replace it. Move the box to a new disk with a
  backup and a restore onto a fresh install ([control-panel.md](control-panel.md#backups)).
- **"Not readable on this disk"**: the disk does not pass its health readings through (a virtual disk, most USB
  enclosures). Nothing is wrong; the monthly scrub still finds damaged data. When the card says the disk answered
  the read with an error (`read-failed` in `youeye storage health`), the disk itself refused it: if it stays, keep
  the backup recent and watch the pool's errors, a failing disk can do this.

## The backup drive is full

An automatic backup removes the old automatic ones before it writes (it keeps the last 7 days, 4 weeks and 6 months), and
one that does not fit is not begun; what a backup that was cut off left goes with the next automatic one.

- **"The backup drive is full. Older automatic backups were already removed; use a larger drive or back up fewer
  apps."** What is kept and the new backup don't fit. Back up fewer apps, or without the shared folders or Home folders
  (Settings → Backup), or prepare a larger drive. The backups already on the drive stay and can be restored.
- **"The backup drive is full. Use a larger drive or back up fewer apps."** The same for a backup you made yourself. Those
  are never removed automatically.
- **"Older automatic backups could not be removed from the drive: …"** The new backup was made and checked; only the old
  ones stay. The next automatic backup tries again. When it keeps coming, the drive may be failing: use another one.

## A restore failed

`/var/lib/youeye/backups/.restore-status/<operationId>.json` holds the result of a platform restore; the Control
Panel's log (`youeye logs control`) has the details.

- **"Restore of `<app>` refused, nothing was changed: … is open in Health. Fix it, or ignore it in Health, then
  restore again."** (for a server restore: "Restore refused, nothing on the server was changed: … is open in
  Health, and this restore reinstalls `<app>`. …"; a restore of the core alone is not refused): an open critical Health issue (a full system
  disk, a degraded pool, a failing disk, or one of that app's own) would refuse the app's reinstall, so the restore
  stops before it removes anything. The app runs as before. Fix the issue, or ignore it in Health when the restore
  must go on, and restore again. Before this release the restore removed the app first, its reinstall was refused,
  and its rollback was refused the same way: the app was gone.
- **"Restore failed (…); `<app>` is back from its state before the restore, but … failed: …"**: the rollback
  reinstalled the app from its state before the restore, and a later step of it (its health check, its setup or
  its connections) failed. The app is installed and is not removed again. Look at it (`youeye app info <app>`,
  its logs): an app that is still starting is usually fine a few minutes later. Its state from before the restore is
  also kept, in the archive the message names under `/var/lib/youeye/backups/.rollback`; restore it again from a
  backup when the app is not right.
- **"Restore failed (…); rollback also failed (…). `<app>` is installed as the restore left it"**: the restore
  installed the backup's app, a later step failed, and putting back the earlier state failed twice before it
  removed anything. The app stays as the restore made it; look at it as above. Its state from before the restore
  is kept in the archive the message names.
- **"Restore failed and the previous server state was recovered: …. Some apps are back from their state before
  the restore, but not checked: …"**: a server restore's rollback put the box back, and the apps it names were
  installed again but a later step of theirs (usually the health check) failed. They stay installed; look at each
  (`youeye app info <app>`). The state from before the restore is kept as the recovery point the message names.
- **"`<app>` is not installed: its restore and the way back both failed"** (an error in Health,
  `app.<app>.restore-failed`): the restore failed after the app was removed, and both attempts to put it back
  failed. Its state from before the restore is kept in the archive the issue names
  (`/var/lib/youeye/backups/.rollback/…`). Fix what the message names (often an open critical issue or a full disk),
  then restore the app from a recovery point in Settings → Backup, or install it again; either resolves the issue.
  After a server restore whose rollback failed, the same issue names each app the rollback could not put back;
  the state from before the restore is the recovery point the restore's message names.
- **"The restore of `<app>` was cut off"** (critical in Health): the server or the Control Panel restarted while a
  restore was replacing the app, so the app does not run. Restore it again in Settings → Backup. Don't remove the
  app first: a restore of the app alone would then be refused.
- **"Copies of apps from before a restore take …"** (added to "not enough free space"), or that list in Settings →
  Backup: a restore that failed keeps the app's state from before it, and that copy stays until the app is restored
  well or removed with its data. When the app is right, or you don't need that state, remove it there with
  **Remove**. Before 0.14 nothing showed or deleted these copies; the list names the older ones too.
- **A restore of a large app (Immich) failed at its health check and was rolled back** (before this release:
  "Restored app … did not pass its health check", a few seconds after the start): the restore waited 3 s for an app
  that needs minutes on a small box. The restore now waits for each container with the app's own health-check
  time.

- **"Restore refused, nothing on the server was changed: …"**: the restore stopped at a check. The usual reasons:
  the backup was made by a newer release (update the box first), or "Retained `<app>` requires a matching core
  identity or its app archive" (the app was installed or reinstalled after the backup: choose its archive too, or
  remove the app, then restore again).
- **"Restore failed and the previous server state was recovered: …"**: the rollback worked. The box is as it was
  before the restore; the apps that were being replaced were put back from the pre-restore backup.
- **"Restore failed (…); automatic rollback also failed (…)"**: the rollback was tried twice. The second pair of
  brackets holds the rollback's own error (each attempt's, when they differ); `youeye logs control | grep -e
  '\[restore\]' -e 'Server restore'` shows the step each attempt stopped at. No app that was not being restored
  was removed, but the apps that were kept can be stopped with their service integration pending, an app that
  was being replaced can be missing, and the core (settings, routes) can be partly the backup's. In this order:
  1. **Core services.** The watchdog starts them again within a minute of the restore's end. Check `incus list
     youeye-`; restart Caddy once (`incus restart youeye-caddy`) so that it runs on its current data.
  2. **The whole state from before the restore** is a recovery point on the backup drive, made just before the
     restore (the message names it; if the drive could not take it, it names
     `/var/lib/youeye/backups/sets/<id>` instead, encrypted with the same recovery key). Restoring it with the
     core is the complete repair: it puts back the settings, the routes and the apps that were being replaced.
  3. **Or app by app.** For each stopped app, `POST /api/market/credentials/<appId>` with
     `{"action":"reconcile"}` ([app-service-credentials.md](app-service-credentials.md#admin-actions)): it renews
     the app's service access, also when the dashboard holds an older revision than the Control Panel, and starts
     the app if it was running before the restore. An app that is missing: restore it alone from a recovery point.
  4. **Removing an app in this state** (`youeye app remove <id>`) can stop at "Caddy route … still exists" with
     its network left `cleanup_pending`: Caddy was not answering. After step 1 run the same command again; a
     removal continues from where it stopped (`--force` if the app is reported as half removed).
  Before 0.6.13 this state could also come from the watchdog starting Caddy or the dashboard in the middle of a
  restore (log: "[watchdog] youeye-caddy should be running but is Stopped — starting"), and the message was
  "Server restore failed; retained app maintenance requires reconciliation" instead of the real error.
- **"Could not clear the current `<app>` installation before server restore: …"** (0.6.20): the restore
  replaces that app and removes the current installation first (deleting its data), but the app has an unfinished
  `--keep-data` removal (an earlier `youeye app remove <app> --keep-data` stopped part way). The restore does not
  turn a removal the owner asked to keep into a delete: the restore fails at that step and rolls back as above.
  Finish the removal first (`youeye app remove <app> --keep-data`), then restore again.
- **Before 0.6.13** a platform restore with apps failed in two ways, and its rollback removed every app:
  "Container maintenance already active for an update target" (step `reconcile-apps`, when any installed app was
  not being restored), and "App `<id>` already owns `yeapp<N>` (…) in active state" when an app was reinstalled.
  The second also stays behind: `/var/lib/youeye/networks/ipam.json` then lists networks for apps that are not
  installed, and installing such an app is refused with the same message. On 0.6.13, restoring the app from a
  backup releases that lease first. A core-only restore was not affected.
- **Before 0.6.13, an app with a `setup/install.yaml` could not be restored** ("`[<app>]` setup/install.yaml
  failed", in the log for Memos "POST /api/users returned HTTP 403"): the restore ran the app's first-run setup
  against its restored data, and the rollback failed the same way. Affected: audiobookshelf,
  calibre-web-automated, gramps-web, immich, jellyfin, kavita, memos, paperless-ngx, qbittorrent, trek, wallabag.
  The failed restore also left `/var/lib/youeye/app-<id>/secrets` and the app's database and role, and an install
  then refuses "App `<id>` has retained data without an active install" (since 0.13.0: "Files of an earlier `<id>`
  installation are still on this box. Finish its removal first: youeye app remove `<id>` --force --delete-data (deletes them)"). On 0.6.13: restore the app from a backup
  (the restore replaces those leftovers; if it fails it removes them).
- **After a restore, YouEye ID sign-in to a restored app fails**, and the restore reported "setup/sso.yaml failed:
  turn YouEye ID sign-in for … off and on again": the app came back, but its sign-in setup could not run (it signs
  in with the generated admin password, shown under the app's credentials; the owner may have changed it in the
  app). Set that password again in the app, then turn "YouEye ID sign-in" off and on in the app's settings.
- **After a server restore before 0.6.13, nobody can sign in to an app that was kept** (YouEye ID answers 401 to
  the app's token request): the restore put back the backup's YouEye ID client, and the app holds a newer secret
  (its client was made again after the backup, for example by an app-only restore). 0.6.13 keeps the box's own
  client through a restore. To repair such an app: turn "YouEye ID sign-in" off and on in its settings (apps with a
  `setup/sso.yaml`), or restore the app alone from a backup (its reinstall makes a new client).
- **An app installed after a core restore stops at "App service integration is pending; reconcile credentials"**,
  `reconcile` answers 409 and removal fails with "App credential publication requires reconciliation" (a restore
  before 0.6.13: the dashboard kept the backup's credential for an app that had been removed since). On 0.6.13,
  `youeye app remove <id>` works for such an app; then install it again.

## A scheduled backup left an app out

Settings → Backup shows "`<app>` was not backed up: its update had not finished. It is tried again once that update
has ended." (or "its update was still running"): the night's set was made without that app, because its update was unfinished (it waits for
`youeye app recover <app>`) or still running after the set's hour of waiting. The other apps and the core are in the
set. The app keeps its last backup time, so it stays due: the scheduler tries it again an hour later at the soonest,
once its update no longer holds it, and the message goes once a set holds it. An update that waits for recovery
holds it until it is finished: run `youeye app recover <app>`; the app is backed up at the next check after that. Before this
release the scheduler recorded the night's run for every app it asked for, so an app left out waited for its next
day or week and nothing said so.

## One app's record is damaged

A corrupt or wrongly owned `install.json` (`/var/lib/youeye/app-<id>/install.json`, root, mode 0600) or app update
record (`/var/lib/youeye/state/app-updates/operations/<id>_<operation>.json`) raises a critical health issue naming
the app and the file. Since 0.6.9 the other apps keep working: health checks, update checks and app lists skip the
broken app. Anything that must know who owns a container, volume or route (orphan cleanup, route removal, backup,
restore, starting or stopping a container no readable record owns) refuses until the record is fixed, so the broken
app's resources are never mistaken for leftovers. If only the owner or mode changed, set them back; otherwise restore
the app from a backup. An update record written before 0.6.9 (`operations/<operation>.json`) names no app, so a damaged
one still blocks every app update: every install and update is then refused at once with `queue_stopped` (503), until
the record is fixed and the Control Panel restarted ([the queue](market.md#installs-and-updates-wait-in-one-queue)).
