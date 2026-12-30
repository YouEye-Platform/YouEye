# Control Panel

The Control Panel (CP) is the Next.js app in `control-panel/`. It runs the box above the host: it deploys the
platform's containers (PostgreSQL, Caddy, Pi-hole, YouEye AI), installs Market apps, configures Caddy and Pi-hole, runs YouEye ID, holds settings, runs app
and platform backups, and drives updates through Spine. Spine ([spine.md](spine.md)) is the host agent; the CP asks it
to do everything that needs the host.

## Container

Spine makes the CP's container at first deploy (`youeye deploy`) and at each System update that changes it, from the
release's Control Panel image ([spine.md](spine.md#core-containers)).

| Item | Value |
|---|---|
| Incus container | `youeye-control`, an OCI container from the release's `cp` file (an OCI image archive: distroless Debian 13, no shell) |
| App | `/opt/app` (Next.js standalone) in the image; the command is the bundled Node 26.15.1, `/opt/app/.youeye-runtime/node --env-file-if-exists=/etc/youeye/control.env --env-file-if-exists=/etc/youeye/sso.env /opt/app/server.js` ([web-runtime.md](web-runtime.md)) |
| YouEye ID | runs the same image in its own container `youeye-id` (port 3001, `IDENTITY_SERVICE=true`; [youeye-id.md](youeye-id.md#where-it-runs)) |
| YouEye ID's data | its own database `youeye_id`; the CP opens none of its tables and asks YouEye ID through its internal API (`lib/identity/internal-api.ts`, [youeye-id.md](youeye-id.md#the-control-panels-way-in-the-internal-api)). Only the schema step, backups, restores and the independent copy use the owner login `youeye_id_owner` (`withIdentityDatabase`). While YouEye ID does not answer, API calls that need it answer 503 `identity_unavailable` ([youeye-id.md](youeye-id.md#when-it-does-not-answer)) |
| Its own files | `/etc/youeye` and `/var/lib/youeye-state/core-selection`, read-only mounts of Spine's host folders on State (env files, tokens, the Incus client certificate, the selected release). It writes nothing into its container: its state is on the data disk |
| Host data | the host's `/var/lib/youeye` is mounted at the same path |
| Spine API | the host socket `/var/run/youeye/youeye.sock` is proxied into the container at `/run/youeye/youeye.sock` (`lib/spine/client.ts`) |
| Incus API | HTTPS on the `incusbr0` gateway, port 8443, with a client certificate in `/etc/youeye/incus-client.*` |
| Host memory | the host's `/proc/meminfo` at `/host/proc/meminfo` |
| Host locks | the host's `/usr/bin/flock`, read-only at the same path: the CP takes the lifecycle and admission locks on Data with it, as Spine does on the host |
| Local access | host `127.0.0.1:3000` is proxied to the CP (recovery and Spine calls) |
| Logs | its console output: `youeye logs control` |

Its environment (`control.env`, written by Spine): `JWT_SECRET`, `HOST_IP`, `TEST_ADMIN_SECRET` (the deploy secret;
also on the host in `/var/lib/youeye/control/.deploy_secret`), `SECURE_COOKIES=true`, `INCUS_HTTPS_URL`,
`INCUS_CLIENT_CERT`, `INCUS_CLIENT_KEY`.

**No shell tools.** The image has no `tar`, `bash`, `systemctl` or `curl`, so the CP spawns none: it lists tar
archives itself (`lib/market/tar-listing.ts`: ustar, pax and GNU long names, plain or gzip, checksums checked),
checks the core parts over HTTP, and asks Spine for what it once did inside other core containers (the dashboard:
`POST /api/core/ui`; YouEye ID: `POST /api/core/identity/restart`). Commands it runs in other containers
(`incus exec`) run their own tools.

**Incus operations and commands.** Every change the CP asks of Incus (a start, stop, restart, config change, snapshot,
delete, volume change) is an operation it waits for before it goes on: `waitForIncusOperation`
(`lib/incus/operations.ts`) waits on Incus's side in steps of at most 30 s and throws with Incus's own reason when the
operation fails or is cancelled. A source check (`tests/incus-operations-awaited.spec.ts`) keeps new Incus writes
waited for. A command in a container (`execCommand`, `lib/incus/server.ts`) runs over Incus's exec websockets
(`lib/incus/websocket.ts`, shared with the lifecycle events). Its control stream connects first (Incus starts the
command once the other three are connected, and a quick command may end before a later control stream could join),
its input is closed at once, the last 1 MiB of each of its outputs is kept (marked when cut) except where the output
is data (`wholeStdout`: a database dump, rows, a file read with `cat`), which is kept whole, and its exit code comes
from the operation. Nothing is written on the host. A
command still running at its timeout is cancelled, which kills it, and the call fails with "Exec operation timed out;
the command was stopped"; streams that do not connect within Incus's 10 s mean "the command did not start" (a caller
may try again), not a failed command. The platform's health checks use no exec at all
([below](#platform-health)).

A CP update is a new container from the new image, made by the System update; no reboot
([core-release-contract.md](core-release-contract.md#core-parts-from-images)).

## What runs where

The CP serves its pages on the box's main domain and on `control.<domain>`:

- `https://<domain>/settings` and `/market` are routed by Caddy to the CP (`ensureControlSettingsRoute` in
  `lib/caddy/client.ts`). Everything else on the main domain is the dashboard (`youeye-ui`).
- The `/api/…` requests those pages make reach the CP on the main domain only for the paths listed in the
  `control-settings-support-route` route (matched with a `Referer` of `/settings`, `/market` or `/onboarding`), or
  through the `/settings/api/…` aliases. Any other `/api/…` path falls through to the dashboard and answers its 404.
  A screen that calls a new `/api/…` path adds it to that list; `tests/control-surface-api-routes.spec.ts` fails for
  any path the browser code of those pages requests that the routes miss. The CP re-applies these routes on every
  start, so an update brings a new path to installed boxes.
- Settings is the only admin surface. `control.<domain>/` and the old shell paths (`/apps`, `/health`, `/people`,
  …) redirect to `/settings` (`proxy.ts`).
- On a bare IP (setup, recovery) the CP signs people in with host PAM through Spine; on a domain it uses YouEye ID
  (`lib/auth/mode.ts`). See [youeye-id.md](youeye-id.md).

Background jobs start in `src/instrumentation.ts`, only in the CP process (none in YouEye ID's):

- app-network bootstrap, then recovery of unfinished app updates (before anything else touches apps);
- DNS-provider and YouEye Names maintenance ([youeye-names.md](youeye-names.md));
- the app reconcile queue, then the health monitor (about every 60 s: service checks, container watchdog, disk every
  5 ticks, certificate expiry every 360 ticks, notifications on state changes; `lib/health/monitor.ts`) and the app
  prober (about every 30 s); see [App health and automatic restarts](#app-health-and-automatic-restarts);
- the Market version checker (45 s after start, then every 6 hours plus jitter), the UI and Pointer update checks
  (`lib/apps/update-cache.ts`, every 3 hours plus jitter), the backup scheduler;
- automatic app updates (`lib/market/auto-update/`, a look every minute): inside the update window, once the night's
  System job is settled and no backup or restore runs, the System's parts (Pi-hole, Caddy, PostgreSQL, YouEye AI)
  and then the apps, one at a time; see
  [Automatic app updates](market.md#automatic-app-updates). `GET /api/market/auto-updates` lists what it will do
  tonight and what it held, skipped or failed; `GET|PATCH /api/apps/<id>/auto-update` is the per-app switch
  (`youeye app auto-update <id> on|off`);
- admission reconciliation at start, app by app (an app that fails or is busy stays pending alone; a failure is
  logged once with its step and tried again every 20 s, a busy app every 5 s), and the 20 s admission loop to the
  dashboard (a changed app in full, the other leases renewed in one batched call)
  ([app-admission.md](app-admission.md#revocation-and-synchronization));
- startup reconciliation of Incus containers.

## Platform health

`/api/health/services` and the health monitor ask each system container over the network, never inside it
(`lib/health/service.ts`). The start time is the instance's `last_used_at`, which Incus already returns with its
state. Pi-hole is checked with a DNS query to its address on port 53 and a signed-in read of its API, which also gives
its version (kept until the container starts again). Caddy's admin API is asked over HTTP from the Control Panel
(`lib/caddy/client.ts`). The certificate expiry check (every 6 hours) is a TLS connect to Caddy's `:443`. Caddy's root
certificate, which app proxy connections need, is read once per start of Caddy (`lib/caddy/root-ca.ts`). The app pass
reads the dashboard's app registrations once per start of the dashboard or PostgreSQL, for at most 10 minutes, and
every write to them (a registration, a connection, a restore of the dashboard's database) reads them again. Its audit
of each app's connection list (`pushConnectionsToUI` with `auditOnly`) takes the addresses the list shows from one
instance list per pass and the lease kept for each running container's start (`AddressRound` in
`lib/bridges/manager.ts`), not one instance read per app and wanted provider; a list that differs is repaired with
fresh reads. Drive's pass (every 5 minutes) reads the names and icons of all apps from the dashboard's database with one
command (`dashboardAppRegistrationsOnce` in `lib/market/app-icon.ts`), not one per app. Whether an app is
reserved by an update is looked up for every app in every round: the update receipts are read again only when a file
changed (`AppUpdateJournalStore.look`). The Control Panel's and YouEye ID's database connections (`lib/postgres/platform-transport.ts`) turn
PostgreSQL's JIT off: compiling a statement whose estimate is high took longer than running it on these small tables.

## App health and automatic restarts

Three parts keep an app container that should run running, and none of them fights an update, a backup or the
owner (since 0.6.14):

- **The app prober** (`lib/market/app-prober.ts`, run by `lib/market/health-checker.ts`) checks each installed app
  and publishes its health. It never takes the app's lifecycle lock. It reads intent first: an app reserved by an
  update is `maintenance`; an app the owner stopped is "Intentionally stopped by administrator"; an app another
  operation of this process holds (the in-memory held marker that `withAppLifecycle` sets) is "Busy with another
  operation on this app". None of these counts as a failure. Then: storage reachable, the main container Running
  (L1, read from the instance record, not `/state`, which would make Incus measure disk usage), its service active
  for a native app (L2), its other containers Running (else `starting`), and its HTTP health check (L3; 2xx, 401 and
  403 pass). A round reads every instance at once (`GET /1.0/instances?recursion=1`) when it reaches its first app
  that is not stopped on purpose, and again when that list is more than 5 seconds old, so a box whose apps are all
  stopped asks Incus nothing; a container the list does not show Running is read on its own
  (`GET /1.0/instances/<name>`) before it counts as down, as is every container of a probe outside a round (a
  restore's check). The storage locations are looked at once per round too, however many apps use them: each pool once,
  and one list of its volumes (`StorageRound` in `lib/market/storage.ts`, also used by the watchdog), so an unplugged
  drive shows within a round. The round waits at most 10 seconds for one app: a check that takes longer (an app that takes the
  connection and never answers) goes on by itself to the health check's own limit and counts then, the app keeping its
  last result meanwhile. A running container's address comes from its listed record and its bridge's lease, kept while
  the container keeps the same start, network and MAC address, for at most 10 minutes (`runningInstanceAddress` in
  `lib/incus/container-ip.ts`); a check that fails on a kept address reads the lease again and checks the new one
  once. A healthy app's probe state is written only when it changes. The dashboard's drawer gets a status when it
  changes, every app's once after the Control Panel starts, and again after the dashboard container started again
  (`observeUIStart` in `lib/ui/app-status.ts`, from the round's list); a push the dashboard refused is sent again on
  the next round. The service is asked only when the app has no HTTP check or the check
  fails; a passing HTTP check proves it runs. A service with a declared port is asked over TCP; one without is asked
  with `systemctl is-active` (an exec), whose answer is kept for 5 minutes while the container has not started again,
  and asked afresh at once after a failure. The outcome order is
  unchanged: an inactive service is L2 before a waiting dependency, and a failing check with an active service is L3. A failure seen while the app was taken by an operation counts as busy.
  **A start gets its time:** a running container whose app has not answered since the container last started
  (`last_used_at`) is `starting`, and its L2 and L3 failures do not count, until the health check's `timeout` (120
  seconds when the install record has none) has passed since that start: after an install, an update, a restart of
  the box and a start by hand alike. Once the app answered in this start, when its container does not run (L1), or
  when the start time cannot be read, every failure counts at once.
  After `retries` failures in a row (default 3) and with auto-restart on, it asks the app's queue for a restart,
  with a backoff from 10 s doubling to 5 minutes; after two rounds at 5 minutes the app is `crash-looping` and an
  issue is raised. Ten healthy minutes reset the backoff.
- **The watchdog** (in the health monitor) lists the Incus instances each tick. It starts the platform's own
  `youeye-*` containers itself (not `youeye-control` and `youeye-pihole`), with its own crash-loop rule (below).
  **Incus restarts the system containers first.** Caddy, Pi-hole, YouEye AI and PostgreSQL carry `boot.autorestart`
  (`lib/incus/platform-autorestart.ts`; Spine sets it on the dashboard and YouEye ID): Incus starts such a container
  again a few seconds after it exits by itself, up to 10 times a minute, and never after a stop through its API (an
  update, the owner's stop, a restart route). The deployer writes the key when it makes one of them, and the
  Control Panel's start writes it once on containers made before (one that has the key either way is left alone;
  apps never get it). For a container with the key the watchdog does not restart it after a stop; it counts Incus's
  own restarts (lifecycle events with no requestor, `lib/incus/incus-restarts.ts`) for the crash-loop rule, and
  starts it only when it was Stopped on two ticks in a row: the watchdog acts after Incus gives up, or never started
  it.
  App containers it only observes: one that should run (the app not stopped by the owner, its storage reachable,
  `boot.autostart` not `false`, no container maintenance) and is Stopped is a start request for the app's queue.
  Its first pass runs after the start-up reconciliation (`runWatchdogPassNow`,
  `lib/incus/startup-reconciliation.ts`), also when that reconciliation gave up, once Incus's own autostart is done:
  Incus answers its API long before it has started every `boot.autostart` container (one by one, by priority), and
  holds a start sent meanwhile until it is done. So the pass first waits until no container Incus will still
  autostart is Stopped (`waitForAutostartSettled`, `lib/incus/readiness.ts`; a container that never comes up ends the
  wait after 30 s without progress, 3 minutes at most), then a container that did not come up at boot is started at
  once, not a minute later. It runs in the background: the reconciliation, and a repair from System Health, do not
  wait for it. A start that Incus refuses because the container is already running (anything else started it
  meanwhile) is no start and no failure (`startWatchdogContainer`).
- **One reconcile queue per app** (`lib/apps/app-reconciler.ts`, one per process) is the only part that starts or
  restarts app containers by itself. Requests merge (start and start is one start; anything with a restart is a
  restart). Every operation that takes the app with `withAppLifecycle` (the owner's stop or start, an update, a
  backup, a restore) cancels what is pending at its begin and asks again at its end, so a container that crashed
  meanwhile is started at once. The listener hears who took the app. A user's request (anything inside
  `withUserOperationLockWait`: the owner's stop, start, restart or uninstall, an update) drops what was pending for
  good, and its end asks for a plain start. A background pass (the 30 s app reconcile, a scheduled backup) only
  postpones a restart the prober asked for: its end asks for that restart again, also when the worker was already
  working on it (it finds the app busy and gives up). If the background operation restarted the app itself, that
  restart is one too many; the two are not told apart. The queue's own work runs outside
  the context of the operation whose end asked (`outsideOperation` in `update-admission.ts`): it never waits like a
  user, is never cancelled by a user's request ending, and holds no admission of that operation. The worker takes
  the app's lock without waiting, re-checks every condition under
  it, then starts the stopped containers in the order updates use (database, cache, sidecar, worker, the main
  container last; `lib/apps/container-order.ts`), waiting after a database or cache until it accepts work as an
  update's reopen does (`pg_isready` as the app's user for its own PostgreSQL, else its declared HTTP health check;
  one that is not ready in time is logged and the rest start anyway). A restart starts the stopped dependencies the
  same way, then reads the main container's state again and restarts it cleanly (forced only after 20 s, logged:
  shorter than the 30 s a user waits for the app), or starts it when it is not running any more. If that fails, the
  dependencies it had started still count towards the crash loop. Every rule of an automatic
  start holds for a restart too: the owner's stop, container maintenance, unreachable storage, an update's
  reservation, `boot.autostart` `false` on the main container and the crash-loop pause (below) each leave the app as
  it is, and a stopped dependency that is paused or has autostart off is not started. A busy
  lock is retried after 2–5 s. A user operation waiting for the lock goes first, for at most two minutes, then the
  queue takes its turn. That also holds while the queue has the lock: the wait for a database to get ready ends as
  soon as a user waits (polled every 2 s), and a restart checks before each dependency and before it stops the main
  container; the queue gives the lock back and asks again. Only a clean stop of the main container that has begun
  is finished first (seconds for most apps, 20 s at most). An app reserved by an update or stopped by the owner is
  left alone.

**Crash loops.** Three automatic starts of one app container within 5 minutes pause its automatic starts and raise
the issue `container.<name>.crash-loop` ("`<name>` keeps crashing", "Automatic starts are paused; one more try 10
minutes after the last start."). The prober gives every start its time to answer (the health check's `timeout`,
[app-manifest.md](app-manifest.md)), so for its restarts of an app that has not answered in between, two such start
times come on top of the 5 minutes. A restart the prober asked for is an automatic start: it counts (for the main
container and for each dependency it had to start), and while a container is paused neither the watchdog's start nor
the prober's restart touches it. Ten minutes after the last start one more round is allowed. The record and the
issue clear when the container has run for 10 minutes after its last automatic start, if that was a start of a
stopped container; if it was a restart the prober asked for, the container ran all along without answering, so they
clear only when the prober finds the app healthy 10 minutes or more after that restart (an app that runs but never
gets healthy keeps its issue). They also clear when the owner starts or
restarts the app, or at the next watchdog tick once no install record owns the container any more (the app was
uninstalled). The platform's own containers follow the same numbers in the watchdog: 3 starts in 5 minutes, one
more try 10 minutes after the last, cleared after 10 minutes without a restart. For a container Incus restarts,
Incus's own restarts are the ones counted: the third within 5 minutes raises `container.<name>.crash-loop` and a
notification ("If it stays stopped, one more start 10 minutes after the last restart"); Incus goes on restarting it
up to its own limit.

**Timers** (`lib/health/jittered-timer.ts`): the prober and the health monitor each run first at a random point
60–90 s after the Control Panel starts, then every period ±15 % (30 s and 60 s). Their ticks never line up for
long. The memory throttle check runs every 15 s on a plain interval.

**Memory throttle** (`lib/health/memory-throttle.ts`): when the host's available memory and free swap together fall
under 1 GB, each running app container (`app-*`, `ye-app-*`) gets a soft memory limit at its current use (`limits.memory` with
`limits.memory.enforce=soft`, the cgroup's `memory.high`: the kernel reclaims from it first), never under 256 MiB, and
the admins the notice "Server memory is low". Over 2 GB the limits go again ("Memory recovered").

- **Never limited:** an app that serves AI models (its install record provides `ai-models`): a model that loads would be
  pushed into swap, which keeps memory low and the limit on, and the model never answers. Nor the containers of an app
  an operation holds (an install, an update, a restore: a container that has just started would be starved at its first
  few MiB), and a hard limit someone set by hand is left alone. While the install records cannot be read nobody is
  limited; the next check, 15 s later, tries again.
- **Lifted while memory is still low:** the limit of an app an operation takes, of a stopped container, one that was not
  set in this spell (it came with a container an update gave back), and that of a container whose memory and swap
  together have grown by a quarter, and by at least 256 MiB, since it was limited. That one stays free until the box has
  recovered.
- **The notice** names the app that uses the most memory and swap, its containers added up, by its name on this box
  ("Ollama uses the most: 3.2 GB."), also when that app is not limited or no app is. Without a readable name it is left out.
- **The mark:** each limit carries `user.youeye.memory_throttle`, and the release clears every container with the mark,
  read from Incus, whatever its name (an update's rollback copy keeps its app's config). A container Incus refuses (one
  that is stopping) is tried again at every check until its limit is gone, with one line for the first refusal and one
  for the success.
- **At a Control Panel start** the first check clears the marked limits and the unmarked soft limits on app containers
  that versions before 0.6.22 left (a container Incus refused is tried again at the next three checks, that one only, so
  a limit the throttle has set since stays, and one with the mark at every check after them; those versions kept their list in memory only, so a Control Panel restart left the
  limits on; a freshly installed app could keep 64 MiB).
- **While memory is fine** the marks are looked for every 10 minutes too (since 0.14.0): an update's rollback can give a
  limited copy its app's name back after the release.

Each lift is one `[throttle] lifted the memory limit of …` line per container.

The queue logs every action as `[app-reconciler] <app>: …`: "started `<container>` (`<reason>`)", "restarted
(`<reason>`)", "busy, retrying in N s", "a user operation goes first, retrying in N s", "automatic recovery
failed: …", "`<container>` keeps crashing; automatic starts paused, one more try in 10 minutes". An automatic
restart is also written to the Timeline.

## Disk health

Spine reads the pool and its disks at its start and hourly ([spine.md](spine.md#disk-care-api-service)); the Control
Panel reads its report through `GET /api/appliance/disk` (admins; the settings shell proxies it).

- **Settings → System → This machine** (`components/settings-shell/disk-health-card.tsx`): each disk's model, size,
  health in words (Good, Needs attention, Failing, Not readable on this disk), wear, temperature, powered-on time and
  unreadable blocks; the stored data's state; the last full check (scrub) and the last trim. At warning or worse it
  says what to do, with a link to Settings → Backup. On Settings → System the Disk card turns amber and leads there.
- **Health issues** (`lib/health/disk-health.ts`, called by the health monitor at its first tick and then hourly;
  source `disk-watcher`): `host.pool.state` for the pool and `host.disk.health.<disk>` per disk, with the reasons and
  what to do, in the box language. The severity is Spine's level (warning, error, critical); a critical one holds app
  installs and system-container updates like any critical issue, until it clears or the owner ignores it. An issue
  resolves when Spine's report no longer has it.
- **Notices:** admins get one when an issue is new or its level rises, compared with the issue store, so a Control
  Panel restart never sends it again. An ignored issue stays ignored; only a higher level notifies.
- No report, no change: an older Spine (404), one not read yet (503), one Spine could not read, or Spine away leave
  the issues as they are; the monitor asks again after 5 minutes. A disk that does not pass its readings through is
  never a warning.

## Disk space

The health monitor reads Spine's `GET /api/appliance/space` every 5 minutes (`lib/health/host-space.ts`; source
`disk-watcher`; [spine.md](spine.md#disk-space)) and keeps two Health issues, in the box language:

| Issue | Warning | Error | Critical |
|---|---|---|---|
| `host.disk.state`: State (YouEye's logs, its earlier versions, the files of System updates) | below 15% free | | below 5% free: updates may fail |
| `host.disk.root`: Data (apps and their data) | 75% used | 90% | 95% |

The State issue says how much is free and what to do: YouEye prunes old versions and update files daily; if it
stays, `youeye update core prune` on the console, or a diagnostics report for support. A critical Data issue holds
app installs, app restores and system-container updates (Caddy, Pi-hole, PostgreSQL) like any critical issue; a
critical State issue holds none of them (apps and the system containers live on Data; `INSTALL_GATE_IGNORED_ISSUES`,
and the system gates pass `host.disk.state`). Admins get a notice when an issue is new or its level rises (compared
with the issue store, so a restart never sends it again). An open issue steps down a level, or resolves, only once
the area is 2 points past that level's line (State: critical kept below 7% free, warning below 17%; Data: critical kept
from 93% used, error from 88%, warning from 73%); until then it keeps its level with the current numbers, so a box
on a line neither flaps nor notifies every 5 minutes, and a lower level never notifies. So installs still wait at
93-94% used after a critical Data issue, and a box that freed room 2 points past a line steps down at once: a critical
Data issue at 74% used becomes a warning, so installs no longer wait and its text is true again. The State issue's "free" counts the 5% only root may use (df's Avail shows less):
Spine and the journal write State as root. An older Spine (404): Data is measured from inside `youeye-control` (its root and
`/var/lib/youeye`, both on the pool), and State is left as it is. A State Spine could not read changes nothing; a
Data pool it could not read is measured from inside `youeye-control` the same way. That reading counts the unused
part of the system reserve as free (a few points below Spine's), so it may raise an open Data issue or keep it, but
never lowers or resolves it: one round whose `zfs list` ran out of time never opens the install gate.

A third one, `host.disk.growth`, warns before a disk is full: [Usage](#usage).

## Deploy job

Spine's `youeye deploy` creates the CP container, then calls `POST /api/deploy/infrastructure` with the deploy
secret in `X-Deploy-Secret` and a body `{ "host_ip", "deployment_id" }` (`app/api/deploy/infrastructure/route.ts`).
The job runs on its own; the response is a Server-Sent Events stream of its progress. The job state is kept in
`/var/lib/youeye/control/deployments/<id>`, so Spine can query `GET /api/deploy/infrastructure/jobs/<id>` after a
dropped stream and retry with the same ID without starting a second job.

`deployInfrastructure` (`lib/infrastructure/deployer.ts`) runs five steps:

1. **PostgreSQL** (`youeye-postgres`, OCI): password from `/var/lib/youeye/postgres/.pg_password`; waits until it
   accepts connections. The image is the pin of the major the files were made by (`PG_VERSION`), the newest pin for
   an empty folder (`lib/infrastructure/postgres-major.ts`).
2. **Caddy** (`youeye-caddy`, OCI): writes a base Caddyfile (admin API on its `incusbr0` address only,
   on-demand TLS asking the CP at `/api/setup/config`, internal issuer, everything proxied to the CP), then adds
   the default, ping and header-stripping routes.
3. **Pi-hole** (`youeye-pihole`, OCI): DNS bound to the host IP; the web password is set through a one-shot exec.
   The box's own names (the wildcard for the domain, the identity host) are dnsmasq lines in Pi-hole's
   `misc.dnsmasq_lines`, written with `pihole-FTL --config` in the container (`lib/apps/pihole-api.ts`): Pi-hole's
   API refuses that setting since 2026.09. The write returns once Pi-hole's API shows the new lines. Pi-hole is
   healthy when `/api/info/login` (FTL's page that needs no sign-in) answers 200 and `dig pi.hole` in the container
   answers with an address (`waitForPiHole`; deploy and System update). Its `/` answered 403 up to 2026.05 and 404
   since, so it says nothing about health. Its `TZ` is the box's time zone (`readPlatformTimezone`, as for apps), so
   its weekly list update, its nightly log rotation and its log times run on it; boxes made by earlier releases had
   America/New_York, and a System update or the update window moves them
   ([the box's time zone in apps](#the-boxs-time-zone-in-apps)).
4. **Dashboard** (`youeye-ui`, an OCI container Spine makes from the release's `ui` image when the CP asks,
   `POST /api/core/ui`): the CP writes its env file (`/var/lib/youeye/ui/.env` on the host, copied by Spine into
   the dashboard's folder), Spine makes it stopped, the CP makes its database and has it started; health (HTTP
   `/api/health` on port 3000) and egress ACL checked.
5. **Pointer** (`youeye-pointer`, an OCI container from the image of Pointer's release): made stopped, configured
   when setup has set the domain; then started, checked (`/readyz`) and routed ([pointer-runtime.md](pointer-runtime.md)).

The images of PostgreSQL, Caddy and Pi-hole are pinned by digest in `lib/infrastructure/system-images.ts`. They
ship with the Control Panel and change only with a System release (a container follows its new pin the next night
with the automatic System updates on, else when an admin updates it in Settings → Apps; see the Updates table);
no Market source can supply or replace them, so
first deployment does not need the Market for them. Each container records its image in the Incus keys
`user.youeye.market.image` and `user.youeye.market.version` (the names are older than the pins and are kept so that
existing containers stay tracked). Each container gets the `critical` resource policy.

PostgreSQL has one pin per major (`POSTGRES_PINS`: 17 and 18). PostgreSQL refuses to start on files of another
major, so a first deploy, a missing or unhealthy container's repair and Settings' image update all take the pin of
the files' major, refuse a major this release has no image for, and refuse while a move is open. Only the System
update's `move-postgres` step moves the files to the newest major
([core-release-contract.md](core-release-contract.md#the-postgresql-move); `lib/infrastructure/postgres-system-move.ts`,
`POST`/`GET /api/appliance/core-postgres`, CLI token only). Settings → System → Services shows the major on the
PostgreSQL row with one line: the move is due with the next System update, the last move did not happen (its
reason), or until when the previous files are kept. The health monitor's six-hour pass removes those files 14 days
after a move (`lib/infrastructure/postgres-cleanup.ts`).

Pi-hole's own update check is off: Pi-hole changes only with a System release. The pinned image has no setting for
it (its `start.sh` runs `pihole updatechecker` at every start and its crontab daily, and that script asks
`api.github.com` and `git ls-remote https://github.com/pi-hole/…`), so `lib/infrastructure/pihole-update-check.ts`
replaces each line of `/opt/pihole/updatecheck.sh` that asks GitHub with `echo "null"`; the local versions that
`pihole -v` and the web interface show are still recorded. A new container is created stopped and edited before its
first start (deploy, reconcile, repair, image rebuild), and the Control Panel edits an existing one at every start.
The edit never fails a deploy or an update, and Pi-hole always starts after it: only whole simple lines are replaced
(no continuation, keyword or brace, balanced quotes), the result must name no GitHub address and pass `bash -n`, and
otherwise (a future pin with another form, or a failed write, which puts the original back) the original script
stays and `[Pi-hole] Update check left as it is: …` is logged.
Pi-hole's block list still comes from GitHub (`raw.githubusercontent.com`, weekly) until it moves to a YouEye host.

`POST /api/deploy/infrastructure/reconcile` (used by `youeye deploy --resume`) creates only missing containers and
re-checks the security posture; it never replaces running ones. A dashboard turned off (`DELETE /api/ui`: its saved
file `/var/lib/youeye/ui/.env` keeps everything but its YouEye ID client) stays off: Repair gives it no sign-in back,
and still checks its health, resource policy and egress ACL ("YouEye UI turned off; service and HTTP health
verified"). A saved file missing anything else, or holding only half of the client, still fails the step. Repair then
gives the dashboard the box's time zone again ([the box's time zone in apps](#the-boxs-time-zone-in-apps)).

## Who may call what

- **The proxy** (`src/proxy.ts`, Next 16's name for middleware; Node.js runtime) runs before every page and API
  route. Outside its `PUBLIC_ROUTES` and `/embed`, it needs a valid session cookie, or, for `/api/*`, the CLI token:
  an `X-CLI-Token` header passes only when it equals `/etc/youeye/cli-token` (`lib/auth/cli-token.ts`), else 401.
  Without `JWT_SECRET` it refuses everything non-public (503).
- **Same-origin writes:** a cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` must carry an `Origin` equal to the
  request's own origin (scheme from `X-Forwarded-Proto`), or no `Origin` and a `Sec-Fetch-Site` of `same-origin` or
  `none` (or none at all: curl, Spine); else 403. The session cookie is `SameSite=None` on HTTPS names, so this is what
  stops other sites posting with it. One helper decides it everywhere (`isSameOriginRequest` in
  `shared/same-origin.ts`, re-exported by `lib/identity/same-origin.ts`): the proxy, and `POST /api/auth/logout`
  (public, so the proxy does not check it: a cross-site sign-out answers 403 and clears nothing). The dashboard's own
  `POST /api/auth/logout` uses it too. YouEye ID's own forms use its stricter mode,
  `isSameOriginFormPost`, which needs the `Origin` (only a browser posts them).
- **Shared secrets** (`X-Deploy-Secret` on the deploy, reconcile, job and host-IP routes; the UI's bridge token) are
  compared in constant time (`shared/secret-equals.ts`: both sides hashed, then `timingSafeEqual`); an empty secret
  never matches.
- **In the handler:** admin routes call `requireAdmin()`, and admin writes `requireAdminCsrf(request)`
  (`lib/auth/rbac.ts`; the CLI token passes both), or guard with `if (!session?.isAdmin)`. `tests/route-auth.spec.ts`
  walks every `route.ts`: each handler checks for an admin, or is listed there as public or as one a standard user may
  call, with the reason. A session check alone is not enough: the standard-user list holds reads (the Market, the
  Apps list, the domain, branding) and the caller's own account (profile, avatar, password, consents, sign-out).
  The Pi-hole, Caddy, TLS, Names, bridges, people and container reads are admin-only. There is no SQL console
  (0.6.15 deleted `/api/apps/postgres/*`, whose `query` let any signed-in user run SQL and a root shell in
  `youeye-postgres`). There is no raw Incus API route either (0.6.21 deleted `/api/incus/*`, whose reads were open to
  standard users), and no mail relay (0.6.21 deleted `/api/mail/send`, which took an `X-App-Slug` header as
  authentication). `GET /api/containers` lists the containers for [Usage](#usage) (admins; the route of that name deleted in 0.6.21 was another one). The spec counts
  `if (!session?.isAdmin)` as an admin check only as a whole `if` condition, alone or joined with `||`: a guard joined
  with `&&` (`if (needsAdmin(path) && !session.isAdmin)`) refuses only some requests.
- **What the public setup routes show:** `GET /api/setup/config` answers an admin session the whole `youeye.yaml`;
  anyone else gets only `setup_completed`, `site_name`, `domain`, `language` and `tls_choice`
  (`lib/setup/public-config.ts`), never SMTP, DNS provider, TLS details, step errors or app network pools. The probes
  that read a system container, `GET /api/setup/check-dns` (Pi-hole's config) and `GET /api/setup/profile` (the device
  trust profiles), answer on the setup surface (check-dns only before setup completes; the profile also after, because
  the setup-complete page offers it) and elsewhere only to an admin session (`lib/auth/setup-probe.ts`; 401/403).
  `GET /api/setup/home-dns` (whether the home network's DNS answers the box's name, from Spine's DNS check,
  [youeye-names.md](youeye-names.md#routers-that-block-private-answers)) is gated the same way, before and after setup. The
  root certificate behind the profile, `ca-cert` and `ca-fingerprint` is read from `youeye-caddy` at most once a minute
  (`readCaddyRootCertificate`, `lib/caddy/root-ca.ts`).
- **YouEye ID's forms** (the consent answer `POST /application/o/authorize`, the password form `POST /identity/login`
  and the sign-out confirmation `POST /application/o/<client>/end-session`) are taken only with an `Origin` equal to
  the page's own (`isSameOriginFormPost`): the ID cookie is `SameSite=lax` and apps are same-site with `id.<domain>`,
  so an app's page could otherwise post an approval in the signed-in user's name, sign the browser in to another
  account (login CSRF), or sign the user out. The sign-in check comes before the form is read; a refused sign-in shows
  the form again (403).
- **Waiting for a busy app:** user-facing lifecycle routes (install, remove, start/stop, update and recovery,
  connections and suggestions, access, credentials, AI Settings, bundles, restore, URL and Names changes, Health's
  Fix) run as user operations (`withUserOperationLockWait`, `lib/http/lifecycle-busy.ts`): every app, inventory and
  app-network lock they take waits up to 30 s for its holder. Background passes never wait, skip a busy app, and an
  automatic start yields to a waiting user. Still busy after 30 s: `409 {"code": "operation_in_progress"}`, never a
  500. Other failures are logged with their cause chain (`[Market] <operation> failed: …`) and answered with a fixed
  message.
- **Market sources:** an install, bundle install, app update or source switch reads only the official Market, a
  custom market the owner accepted, or an app added by URL with its own confirmation (`lib/market/source.ts`; see
  [market.md](market.md#markets-and-consent)). Markets are read as static files from their HTTPS address and kept in
  `/var/lib/youeye/markets/` ([market-format.md](market-format.md)); pages read that copy, never the network.
- **Orphans** (`/api/admin/orphans`, `youeye orphans [clean]`): admin only. Only resources an install left behind are
  listed: installation-tagged containers no record names, Market app routes (id `app-route-<app>-…`, since 0.6.8) of
  apps with no install or kept-data record, app databases and YouEye app storage no record names. Platform routes,
  hand-made routes and platform databases are never listed; cleanup re-checks each item before removing it.

## Setup hosts and cookies

- **Setup hosts** (`isLocalSetupHost` in `lib/auth/mode.ts`): an IPv4 literal or exactly `youeye.local` /
  `youeye-<N>.local` (the names Avahi publishes), on any port except 3000, and never the platform domain or a name
  under it. `youeye(-N).local` is refused as a platform domain. Setup hosts serve only the onboarding surface: claim
  and setup before setup is complete; afterwards only setup-complete, reset-owner and what those pages call
  (`lib/auth/setup-host-paths.ts`). A password sign-in over plain HTTP on a setup host is refused. Every other host
  is a named host (YouEye ID sign-in, dashboard, apps).
- **Password sign-in** (`/api/auth/login`, PAM) is taken only on a setup host or on the raw-port recovery path: a
  loopback `Host` (`localhost`, `127.0.0.1`, `[::1]`) **and** a loopback TCP peer (`isPasswordSignInRequest`,
  `lib/auth/mode.ts`; the peer is `x-youeye-peer`, which the launcher sets from the socket, `lib/auth/peer.ts`), as
  with `curl http://127.0.0.1:3000/api/auth/login` inside `youeye-control` or through Spine's `port3000` device. Caddy
  forwards any unknown `Host` to the Control Panel, so before 0.6.21 `Host: localhost` sent to the box's IP gave
  password sign-in to the LAN after setup, outside YouEye ID. The sign-in pages, `/api/auth/mode` and the
  proxy's sign-in redirect pick the mode by the same request check (`getAuthModeForRequest`): a loopback
  `Host` through Caddy or an SSH tunnel goes to YouEye ID once it is set up; before that the pages show where to sign
  in instead of a password form the proxy would refuse (`passwordSignInRefused`, `PasswordSignInUnavailable`), in
  the words of the reason (`passwordSignInRefusal`): a loopback `Host` hears that localhost works only on the
  box itself, a named one (`control.<domain>`) that password sign-in works only at the box's IP or `youeye.local`
  until YouEye ID is set up.
- **Password sign-in usernames** (`/api/auth/login`): `PAM_USERNAME` in `lib/auth/pam.ts`,
  `^[A-Za-z0-9_][A-Za-z0-9_-]{0,31}$`. Another name is answered `400` "Invalid username format" before the sign-in
  limits and without asking Spine, which checks the same rule.
- **HTTP on setup hosts:** Caddy's `:80` server `setup_http` (`lib/caddy/servers.ts`) proxies setup hosts to the
  Control Panel and redirects every other host to HTTPS (308). Caddy's own redirects are off only while `setup_http`
  exists; the CP adds it at every start (`lib/caddy/setup-http-startup.ts`), so updated boxes keep redirecting. Every writer of the live
  Caddy config picks the `:443` server by its listen address and never puts routes on `setup_http`.
- **Caddy reloads** (`setConfig` in `lib/caddy/client.ts`, the one writer of the live config): every write is a full
  reload of every server (every app install, start, stop, update and route change writes), so a write that changes
  nothing is not sent. Every write sets two reload settings (`lib/caddy/servers.ts`):
  - `apps.http.grace_period` 30 minutes (`HTTP_GRACE_PERIOD`; unset, it is eternal). On Caddy 2.11.9 it changes
    nothing for running HTTP/1.1 and HTTP/2 transfers: a reload neither waits for them nor cuts them (caddy#8078).
    From the Caddy release with caddy#8082 (2.12) it is what ends them, so a long download, upload, backup or film
    has 30 minutes to finish.
  - `stream_close_delay` 10 minutes on every `reverse_proxy` handler (`PROXY_STREAM_CLOSE_DELAY`,
    `applyProxyStreamCloseDelay`): the apps', the Control Panel's and YouEye ID's, inside subroutes too; a forward-auth
    check (`handle_response`) is left as it is. Unset, a reload closes every proxied stream at once, so a WebSocket
    (Home Assistant's frontend, Immich, Jellyfin) dropped at every app operation; now it stays up to 10 minutes on the
    config from before the reload. The `:80` setup server and the managed-route reconcile build their handlers with
    it, so converging them writes nothing.
  Caddy applies the previous config's settings to what it stops, so every Control Panel start also writes them when
  the live config lacks either (`ensureReloadSettings`; "[Caddy] reload settings written" once in the journal): the
  first reload after an update from an older release is the last one without them. Before 0.6.24 a reload had no
  grace bound and closed every proxied stream, and a write that changed nothing reloaded Caddy all the same.
- **Cookies** (`secureCookieFor`): on setup hosts (and loopback) `Secure` follows `X-Forwarded-Proto`, so a claim
  over HTTP keeps its session; named hosts always get `Secure`. No HSTS is sent anywhere. The dashboard decides its
  cookies (`ye-ui-session`, `ye-ui-csrf`, `ye-ui-id-token`, the sign-in attempt and the Timeline PIN session) the same
  way (`ui/src/lib/auth/secure-cookie.ts`: named hosts `Secure`; an IP, `youeye(-N).local` or localhost by the scheme).
  Older releases had Spine write `SECURE_COOKIES=false` into the dashboard's environment, so none of them got
  `Secure`; boxes set up before keep that line in `/var/lib/youeye/ui/.env`, and the dashboard no longer reads it.
- **Internal certificates:** 7-day leaves and a 30-day intermediate under the box CA (Spine places its root before
  Caddy starts). `on_demand_tls` asks `GET /api/setup/config?domain=<name>` (`permission http`,
  `lib/caddy/tls-permission.ts`), which answers Caddy's ask with 200 only for the box's own names: the platform domain
  and one label below it, `youeye(-N).local`, and the box's own addresses (loopback, `HOST_IP`, the host's interface
  addresses); anything else 403, so a LAN client sending a made-up SNI gets no certificate made and stored. Caddy asks
  over the container network; a request that came through Caddy gets the public setup config, whatever its query. The
  launcher tells them apart (`x-youeye-forwarded`: whether the client itself sent `X-Forwarded-For`/`-Host`, as every
  Caddy route does), because Next adds those headers to every request, Caddy's own ask included (`cameThroughProxy`,
  `lib/auth/peer.ts`). Before 0.6.21 that route answered 200 to anyone. **The endpoint stays the one every release
  answers**: Caddy keeps its live config (`autosave.json`) across an update's recovery, so a permission only
  the new release answers leaves a box recovered to the old one without HTTPS on its IP and `youeye.local`. The 0.6.21
  development builds wrote `/api/internal/tls-permission` (0.6.20 answers it 401); that route still answers the same
  for such a box, and the start-up code writes the permission back (live config and Caddyfile), also when the Control
  Panel's dial changed, and leaves any other endpoint alone. The Caddyfile is built in
  `lib/caddy/caddyfile.ts`. `GET /api/setup/ca-fingerprint` (setup hosts only) gives the root's SHA-256, which the
  "Use a secure connection" panel shows next to the download; tty1 and the Preparing page show the same value.
  **State's root follows Caddy's** (`spine/internal/boxca`): Caddy's root is the one devices trust, so when Caddy
  already has a usable root and State's copy (`/var/lib/youeye-state/tls/root.{crt,key}`, which tty1 and the
  Preparing page read) differs, is missing or has expired, `youeye deploy` copies Caddy's pair into State, and no new
  root is made while Caddy has one. After a core restore onto a new box (the backup brings Caddy's root back) all
  three then show the same root.
- **The bare IP:** `https://<box IP>` (no SNI) gets a certificate for that address (`IP Address:<ip>`) under the box
  CA: the proxy devices send a PROXY header, so Caddy knows the address the client connected to, and the on-demand
  permission allows the box's own addresses. A device that trusts the box CA opens it without a warning.
- **The box certificate for a YouEye Names name:** `POST /api/tls/youeye-names/fallback {"on": true|false}` (an admin
  session with CSRF, or the CLI token: `youeye tls fallback on|off`; 409 without an active name) serves the name and
  its subdomains under the box CA and keeps the stored Names certificate, or loads it again; maintenance switches it
  in the last day before an unrenewable certificate expires ([youeye-names.md](youeye-names.md#the-box-certificate)).
- HTTP pages aren't a secure context: the setup pages avoid the Clipboard API (`lib/copy-text.ts` falls back to a
  selected text field), `crypto.subtle`, service workers and WebAuthn.

### Pages shown inside another app

A page provider (`provides: - type: page`, from 0.6.24; [app-manifest.md](app-manifest.md#connections-by-type-links-and-pages))
lets another app on the box show its web page in a frame. Its Caddy route gets two `headers` handlers right before
the app's `reverse_proxy` (after the sign-in check), both `deferred` so they act on the app's answer
(`pageFrameHandlers` in `lib/caddy/client.ts`): one deletes `X-Frame-Options`; the other sets
`Content-Security-Policy: frame-ancestors 'self' https://<domain> https://*.<domain>` only when the app sends no
`Content-Security-Policy` of its own (`require` with a null header). An app that sends its own policy keeps it whole:
it frames only where it allows. Every other route is written as before, byte for byte.

Every writer of an app's route passes the setting: the install (`ensureRoute`), the route reconciler at start, a
restore, and an update (which adds or removes the handlers when the release adds or drops `type: page`, and
writes nothing when the route is already right, `setRoutePageFrame`). A domain change moves the handlers to the new
domain in the same write as the routes (`movePageFrameDomain`, from `updateCaddyDomain`). On a box:
`curl -sI https://<page app>.<domain>` shows no `X-Frame-Options` and the `frame-ancestors` line.

## Apps picked during setup

While the box sets itself up ("Setting up your home", step 8 of [install.md](install.md#setup-wizard)), the owner can pick
popular apps by what they do: six groups ("Photos and memories", "Watch, listen and read", …), each app a card
with its Market picture, one plain line of what it does, its name and a round tick; the whole card is one checkbox. The picks are installed one at a time once the
server is ready, and the admin's home shows them installing ([home.md](home.md#your-apps-installing)).

- **The list** is the Control Panel's own (`lib/setup/starter-apps.ts`: 17 apps, their lines in the interface
  messages, `starterApps.*`), not a Market field, so older boxes read the same Market. Only apps the accepted
  official Market lists are offered, and never one whose install would ask something or need another app or part (a
  credential to choose, a required input, `ai:`, a required connection, a GPU it can't do without, `remote_access`,
  a bundle), nor one whose household folders this box would refuse (its reason is in the Control Panel log);
  `tests/setup-starter-apps.test.ts` refuses such an app in the list, and `scripts/check-starter-apps.ts
  <AppMarket checkout>` checks the Market, its dictionary of household folders (`catalog.yaml` `spaces` and
  `folders`) included. No Market answer: one line says the list can't be loaded, and setup goes
  on as before.
- **Household folders:** a picked app says on its card what it will see of the household folders ("Jellyfin will see
  Movies and TV shows (can't change them)", and the warning when it can see a private folder and reach the internet),
  in the install dialog's own lines ([market.md](market.md#household-folders)); the checkbox is linked to them. An
  app without household folders says nothing.
- **Kept picks:** `GET`/`PUT /api/setup/app-picks` (`?list=0` leaves the groups out) and
  `GET /api/setup/app-picks/icon/<id>`, for the claim's setup session only (an SSO or CLI session gets 403, a write
  needs its CSRF token). The page saves each change (debounced) into `/var/lib/youeye/state/setup/app-picks.json`
  (0600 in a 0700 folder of its own, written atomically) and sends it again until the Control Panel answers after
  its restart, so a reload or the restart keeps them; a file that can't be read as picks is written over by the next
  save. A box set up before this release has no file and sees nothing new.
- **A backup restored instead** drops the picks: `POST /api/setup/restore` removes the file before it starts or resumes,
  and again before it marks setup done (another tab may have saved meanwhile), and the page forgets what was ticked. The
  box then has the backup's apps and no others. A restore refused before it starts keeps them; a file that can't be
  removed stops the restore. A setup session from before the restore is nobody's on the restored box, so the
  hand-off below answers the dashboard's address for it.
- **In view:** the page is as high as the window. The step, count and bar are at the top, the picked apps' icons (five at
  most), their count and the actions at the bottom, and only the list between them scrolls. Where that leaves the list
  less than 200 px, or the window is under 480 px high (a phone on its side, a page zoomed in, large text), the page
  scrolls as a whole instead (`components/setup/use-window-fit.ts` measures it) and keeps the person's place.
  **Continue** is there from the start, off, with "You can continue when your server is ready." beside it. After a
  failed step the top names the step and its error, its list of steps opens, and **Try again** takes Continue's place
  (right below the error where the page scrolls as a whole).
- **Ready:** the bar says "Your server is ready." and the picker stays; the actions show what is picked ("2 apps
  picked.", with the names for a screen reader) and **Continue** works, instead of an automatic jump to `/setup-complete`. A reload
  of a finished setup with unconfirmed picks opens this ready screen again (`/setup` stays open to the setup session
  after setup, for a `GET` only; anyone else goes to `/setup-complete`).
- **Confirming:** Continue saves what is left and posts `/api/setup/app-picks/confirm`: each pick in list order is
  queued as the owner through the install route's own checks (`lib/setup/app-picks-queue.ts`). A pick the box
  refuses (already installed or queued, gone from the Market, needs a newer YouEye, an open critical
  issue) is skipped with its reason. One that fails (a 5xx answer, the database or the store restarting just after
  setup) is tried again within a minute, then skipped with its cause in the Control Panel log; a stopped app queue
  skips it at once. YouEye ID not answering for that minute makes the confirm answer 503, and the picks stay for the
  next try. What each pick came to is written as it happens, so a confirm cut half-way goes on where it stopped and
  never queues a pick twice; once Continue was pressed the boxes are read-only, and once confirmed a `PUT` answers
  409. A confirm that fails says so in plain words (the server's own are for the log; a setup session that ended
  says that) and offers **Continue anyway** beside Continue. An owner who leaves without passing the picks on loses
  nothing: the setup-complete page's button (`POST /api/appliance/handoff`, `lib/identity/setup-handoff.ts`)
  confirms them first, waiting 8 seconds at most (a confirm still running goes on by itself; a pick that keeps
  failing is kept for the next try rather than skipped, the others are queued), and a failure there never stops
  the sign-in. Picks
  never confirmed (the owner closed the page and never came back to the setup address) stay in the file; the Market
  has the same apps.
- **`/setup-complete`** says what installs next ("Installing next, one at a time: Immich, Vaultwarden. They appear
  on your home screen as each one is ready."), one line per skipped pick with its reason, or "No apps picked. Add
  them from the Market on your home screen." (`components/setup/SetupInstallNext.tsx`). It reads the picks with the
  setup session, so another browser shows only the page as before.

## A person's picture

The first visit (`/onboarding`) and Settings → Profile (**Change picture**) use one picker
(`components/settings-shell/profile-icon-picker.tsx`): the picture large, twelve side by side from the 96 the Control
Panel draws (`lib/picture-choices.ts` has the rules), **Show others**, **See all** by category, and **Upload a photo**.

- The current picture is `avatarUrl` of `GET /api/user/profile`, else the dashboard profile's `image`; it is the first of
  the twelve, also when it is a photo. On the first visit someone without one starts with a random one picked; Settings
  starts with none.
- Nothing is sent while picking. **Continue** or **Use this picture** saves once (`POST /api/user/avatar`), and only a
  picture that differs from the current one. A current picture that can't be read leaves nothing picked, so going on
  never replaces a photo by accident. A failed save stays on the page with its reason and keeps the pick.

## Settings

The platform settings file is **`/var/lib/youeye/config/youeye.yaml`** on the host. Spine owns it. The CP reads it
with `GET /api/config` on the Spine socket and writes with `PATCH /api/config` (`lib/settings/service.ts`); it never
writes the file itself. Reads are cached for 5 s. If Spine cannot be reached, the CP reads the file directly.

Keys the CP uses:

| Key | Meaning |
|---|---|
| `site_name` | server name shown in titles; `YouEye` counts as no name there ([title-studio.md](title-studio.md#the-boxs-name-in-titles)) |
| `domain` | the box's domain, e.g. `sandy-spring.ui.bingo` |
| `subdomains` | `identity` (YouEye ID host, setup proposes `id`), `control`, `dns`, optional `ui` |
| `setup_completed` | the setup wizard finished |
| `language` | instance default language |
| `timezone` | the box's time zone (IANA name): its nightly update window is read in it ([automatic updates](#automatic-updates)), and apps get it ([the box's time zone in apps](#the-boxs-time-zone-in-apps)) |
| `updates` | automatic updates: `system`, `apps`, `window: {start, end}`, `notice_shown`; every key optional, absent means on, 03:00–05:00 |
| `smtp_host`, `smtp_port`, `smtp_username`, `smtp_from`, `smtp_require_tls` | outgoing mail (password in `/var/lib/youeye/control/.secret_smtp_password`) |
| `identity` | `provider: youeye-id`, optional display `name` |
| `extra` | free key/value settings |

Every app container starts with the platform variables `YOUEYE_SITE_NAME`, `YOUEYE_TIMEZONE`, `YOUEYE_LOCALE` and
`YOUEYE_PLATFORM_VERSION` (`platformVariables` in `lib/market/platform-env.ts`; `YOUEYE_TIMEZONE` and the manifest's
`platform.timezone` are the box's `timezone` key when it names a zone Spine knows, else the host's `/etc/timezone` as
it stands, else UTC (a zone that is the host's spelled another way, `UTC` for `Etc/UTC`, keeps the host's spelling,
so apps that hold it are not restarted for the same zone): `readPlatformTimezone` in `lib/updates/auto-settings.ts`, the one reader for an install, an update
and a reconfigure; the context is cached 10 s and read again at once after this panel writes the zone): the install engine sets them on each
container it creates (a fresh install, a reinstall from kept data or a backup), and an app update sets them again with
the values of the moment. An OCI container has them in its environment, so its processes see them. A native
container has them only in its instance environment (`environment.*`), not in its env file (`/etc/<container>.env`),
and systemd starts the app's service from that env file alone: a native app's service does not see them (no native
app reads them today). At install, at update, at a domain change and at every settings change below, a key
the app's manifest declares itself for a container keeps the app's value there (no catalog app declares one).
They hold the values of the install, the last update or the last settings propagation that wrote them. A language change writes
`YOUEYE_LOCALE` only into an OCI container it writes or restarts anyway (an app whose manifest uses
`${platform.locale}`, [app environment](app-environment.md)); every other container keeps the language it had until
the next update, site name change or address change writes the platform variables (and restarts the app) again.

A value from the language that an older release cut down to the bare language (`en` for FreshRSS's
`--user … --language en`) is put right in the background at the Control Panel's start (`startLocaleRepair`). One made of
box settings alone is written there, its restart owed; one that also holds the app's own values (a password) and lost
its fixed text is rendered whole as a language change does it, and an app it had stopped is started, unless its owner
turned it off. A whole value is left alone, and only names of values are logged.

Changed settings reach installed apps through their containers' environment (`lib/market/propagation.ts`): saving
SMTP settings writes `SMTP_*` to every app whose manifest declares `capabilities.smtp`, and a reconfigure writes
the four platform variables to every app, with the values its manifest gives from the zone (below). An app whose
containers already hold every value is left alone: no lock, no write, no restart, so a reconfigure that changed none
of them restarts no app. An app whose kept manifest cannot be read (the database still starting) is named among
the apps that failed, never written as one that declares nothing. Any other app is changed under its lifecycle lock; its running containers are then restarted
as one (clean stops in stop order, forced only after each role's timeout, then starts in start order). A stopped
container reads the new values at its next start. A domain change restarts each app once: its URL step writes the
four platform keys before its own restart, and the propagation after it finds them in place.

Every such write also sets `user.youeye.env-restart-pending: "1"` on the container, in the same request; the mark
is removed once the container has been stopped or restarted (a stopped one loses it at once). While it is set the
container does not count as holding the values, so a write whose restart never happened (the Control Panel died, a
stop failed, a URL change threw after writing its keys) is finished by the next propagation: it restarts the app's
running containers and clears the mark. The URL step sets the same mark with the domain values it writes, and an
env file it changed is marked before it is rewritten. The restart happens only when at least one marked container
is Running or Stopped: a container that is Frozen, or whose state can't be read, keeps its mark without restarting
the app's other containers at every propagation. The owner's start clears the mark of each container it starts (one
that already ran keeps it), and the owner's restart clears it on every container. A mark that can't be cleared is
logged and costs one more restart at the next propagation; it never leaves stopped containers unstarted.

#### The box's time zone in apps

A zone change reaches the apps through the same writes (`propagateTimezoneToApps` in `lib/market/propagation.ts`):
`YOUEYE_TIMEZONE` (unless the manifest declares it) and every value the manifest gives an OCI container from
`${platform.timezone}` (`TZ`, `PAPERLESS_TIME_ZONE`, `VIKUNJA_SERVICE_TIMEZONE`…; its `env_mapping` for the app's own
container, `environment` for each container), rendered again with the platform values of the moment. Those values were
fixed at install before; now an install, an update, a reconfigure and a zone change all render them from the box's
zone. Only the zone's keys are written, and each app whose containers don't hold them yet is restarted once (a stopped
app reads them at its next start); an app that holds them is left alone, apps one at a time. A template that mixes
the zone with anything but platform values (a credential, say), or with `${platform.version}` (it would change at every
release), keeps what the install wrote (logged once). A native app is not written or restarted for a zone change: its
service sees no platform variables yet (install, update and reconfigure write `YOUEYE_TIMEZONE` to its instance
environment, as before). A change seen while a move runs (a save, the CLI) runs again right after it, so the last zone
wins. When the apps move (`lib/market/timezone-move.ts`):

- **Settings → Updates** saves a zone: its apps move at once, in the background (the page says so).
- **The CLI** (`youeye updates timezone <zone>`, through Spine): the app job's minute tick sees the zone change and
  moves the apps at once, as Settings does.
- **Otherwise in the update window:** an app that holds another zone (apps installed before the box had a zone of its
  own hold UTC; a move that failed) is moved one app per minute tick, after the night's System job and app updates and
  while no backup or restore runs, each app at most once a night (a failure is tried the next night). A zone set for
  the first time (setup, the first start's zone from the first admin's profile) is not a change: a box that updates to
  this release moves its apps in its first night, not in a burst of restarts at the update. Each move is a log line
  (`[timezone] … now on <zone>`, or why not).

**The dashboard** answers apps' `GET $YOUEYE_GATEWAY/platform` with the box's zone (`timezone`, the same as
`YOUEYE_TIMEZONE`), never its container's own (UTC on the OCI image). It keeps a copy in its database
(`system_settings` key `timezone`), handed over through the UI bridge (`PUT /api/ui-bridge/timezone`,
`lib/ui/timezone.ts`): at a zone change before the apps move (a change while apps still move to an earlier one: when
that move ends, or at the next tick), at the minute tick whenever this Control Panel has not
given it the zone yet (after a start, setup, the first start's zone, the CLI, a failed try, a full restore that put
back the dashboard's database), and at Repair. A write,
no restart; the same zone again writes nothing. A hand-over that fails is logged once per zone and tried again at the
next tick; it never stops a move or Repair. A dashboard that never got a zone answers `UTC`.

**Pi-hole** (`TZ` of `youeye-pihole`, `lib/infrastructure/pihole-timezone.ts`) follows the zone too, but **only in the
update window, also after a zone change**: its restart drops the home network's DNS for some seconds, and nothing in it
needs the zone sooner (its weekly list update and nightly log rotation, its log times). It is one more item after the
apps, under the same rules (after the night's System job and app updates, never started during a backup or restore,
at most once a night, a failure tried the next night): when it holds another zone, or owes a restart (the mark above),
the zone is written with the mark and a running Pi-hole is restarted, then its health check; a restart that stopped it
and could not start it starts it again. A stopped Pi-hole reads the zone at its next start (Spine starts it). The log
line is `[timezone] Pi-hole now on <zone>`, or why not. The move holds the platform lifecycle (a core update and the
Control Panel's restart wait for it) and Pi-hole itself (`lib/infrastructure/system-container-lock.ts`): a System
update of Pi-hole (not a dry run), a core backup and a full restore wait for it; while one of them holds
Pi-hole, the move does nothing that night, and a move that waited for an update which wrote the zone restarts nothing
(`[timezone] Pi-hole already on <zone>`). A zone change makes a settled night look again, so Pi-hole takes the new zone in the
same window while it is open: a night is the window's start, which moves with the zone's offset, so a change to a zone
with another offset begins a new night. Only after a change between zones of the same offset does a Pi-hole that moved
that night already wait for the next night. A System update of Pi-hole
writes the box's zone after the rebuild, before the first start (the rebuild keeps the old config), with no restart
owed; a write that fails is logged, never stops the update, and the window moves it.

The backup schedule is also in `youeye.yaml`, but Spine reads and writes it (`spine/internal/backup/scheduler.go`).
The release channel and repository are Spine's host policy (`youeye channel get|set`, `/api/releases/channel`).

### Changing the server address

A server address change (Settings → Network, a Name applied there or with `youeye names import`, `youeye domain set`;
`lib/reconfigure/index.ts`) streams its steps over Server-Sent Events.

**A box still starting.** Before it changes anything, a change that moves the address (a new domain or subdomains,
a Name or domain bundle, or a change left unfinished; not a server name, title style or YouEye ID name alone) waits
until the box has finished starting
(`lib/health/box-ready.ts`): YouEye AI's `/readyz`, YouEye ID, Caddy with its routes loaded, Pi-hole's web API, and
the Control Panel's own start-up pass (`startupReconciliationSettled`; that pass writes Caddy's routes from the
settings it read when it began, and a change running beside it ended with two TLS policies for one host, which Caddy
refuses). The wait shows as the step `ready` and lasts up to 3 minutes; then the change is refused before any journal
or setting is written, with "The box is still starting. Try again in a minute." (code `box_starting`, 409: the
stream's error event carries `code` and `httpStatus`, as the stream has already answered 200; `status` stays a
string in every event, as `youeye domain set` reads it; a refusal before the stream
is a 409 response). A YouEye Name (`tls: names-bundle`) also waits for the YouEye Names service to answer its
service document: right after a boot the box's own way out can lag its parts, and the Name's certificate step calls
the service past the change's first stage. When only the service is left at the end of the wait, the refusal is "The
YouEye Names service does not answer the box. Check the box's internet connection, or try again later." (code `names_unreachable`,
409). A part that is stopped is not waited for as starting: Pi-hole stopped while the box ran (by an admin, or by a
step that did not start it again) refuses the change at once with "The network shield is stopped, and this change
needs it. The box starts it again by itself within a few minutes, or you can start it now from Health; then try
again." (code `box_part_stopped`, 409), as its DNS step needs Pi-hole running. The watchdog never starts Pi-hole;
Spine's steady-state check (every 5 minutes, confirmed 30 s later; `spine/internal/cmd/hostipcheck.go`) does, up to
5½ minutes after it stopped, longer than the wait. Right after a boot Pi-hole is stopped until Spine
starts it (its `boot.autostart` is false); Incus's `volatile.last_state.power` is still RUNNING then, so it is waited
for, and refused as stopped only if it is the only part left when the wait runs out. The
refusals `box_starting` and `box_part_stopped` carry `parts` (`pointer`, `identity`, `caddy`, `pihole`, `control`,
`names`), and Settings names them. The wait runs inside the stream because `youeye domain set` and `youeye names import` give up on
a response that takes more than 2 minutes to start.

**A Control Panel restart still owed.** The last change, a restore or new YouEye ID clients ask Spine to restart the
Control Panel, and Spine holds that restart until no app or platform work runs (an app install started right after
an address change keeps it waiting). Made while a new change runs, it would stop that change part-way, so a change
that moves the address is refused before anything moves while one is owed (`GET /api/control/restart` on Spine says
`waiting` or `restarting`): "YouEye is finishing the last change; try again in a minute." (code `restart_owed`,
409). A Spine that does not answer within 5 seconds refuses nothing here. The box's own resume of an unfinished change
is refused the same way and tried again on its back-off, as while a part of the box still starts: the owed restart
starts the Control Panel again, which resumes the change. `youeye domain set` and `youeye names import` wait for an
owed restart first (up to 3 minutes, printing "The Control Panel is restarting; waiting up to 3 minutes...") and send
the change once it is made; still owed after that, the change is sent and refused as above. Only a restart Spine's
API service says is coming is waited for: with that service down, its record alone makes no restart, so the change
goes at once.

**The new name.** Every route that takes the box's domain (the change, first setup, `POST /api/domain` before setup,
an ACME order) checks it with `lib/domain-name.ts`: labels of 1–63 letters, digits and hyphens, no hyphen at either
end of a label, at least two labels, a top label that is not all digits (an IPv4 address is refused), 189 characters
at most, so every name the box serves under it (an app's own label is up to 63 characters) stays within DNS's 253;
stored trimmed, lower-cased and without trailing dots (`home.my-site.com`, `a1.b2.example` and
`xn--bcher-kva.example` are names). A change whose certificate comes from a connected DNS provider (`tls: provider`,
or `auto` with one connected) is also checked, before anything moves, as the provider takes names
(`lib/dns-providers/domain.ts`: a top label of 2 to 63 letters, so no IDN top label such as `xn--p1ai` and no digits):
a name it cannot take is refused with "The address change did not start. The connected DNS provider cannot take …",
and nothing is written; a self-signed certificate takes it. The saved connection is then asked about the name, still
before anything moves and without a test record (`validateDnsProvider`, `writeTest: false`): a name in a zone its
token cannot reach, one with a record in the way, or a provider that does not answer refuses the change the same way,
with the provider's reason. A change already past its first stage is not refused there: the certificate step's own check
(with the test record) fails it, and its error says how to finish it without the provider (the same change again with
`--tls selfsigned`). Pi-hole's local DNS and CNAME records (Settings → Network and the DNS page) are
stored the same way and use the same label rules, with one label allowed (a LAN host such as `nas` is a record name
too) and 253 characters at most.

**Its journal.** `/var/lib/youeye/config/server-url-change.json` (`lib/reconfigure/journal.ts`) records the old and
new address and how far the change got: stage `identity` while only the settings, Caddy's routes and YouEye AI's
identity have moved, stage `apps` once DNS, the certificate and the apps move. A change asked for in Settings, by a
Name or a domain bundle keeps its request beside it, `server-url-change.request.json` (0600, encrypted with the deploy
secret as the TLS keys are: it holds the bundle's keys and a DNS token; another box's copy reads as none), removed with
the journal. The journal also keeps YouEye ID's settings from before the change, put back with the old address.

**A change that stops half-way settles by itself** (`lib/reconfigure/recovery.ts`):

- Stopped at stage `identity`: the change puts the old address back at once. When that restore fails too (YouEye AI
  stopped during the change, say), the box puts it back (settings, Caddy's routes and certificate, YouEye ID's route, YouEye AI's identity; each step
  safe to repeat). The change answers 409 `rename_restore_pending`. A journal written before stages existed counts as
  this stage while the settings still name the old address.
- Stopped at stage `apps`: the same change is run again from its kept request, at most 3 times by itself (counted in
  the journal under the change lock; a run that finishes ends with a Control Panel restart, one that fails leaves the
  journal for the next try on the back-off); then only Retry runs it. The kept request is the last one a person ran:
  running the same change again (a fresh bundle for the same name, say) replaces it and counts the box's own runs
  afresh, so they and Retry use the newest. A copy's run leaves an earlier request as it is. A change
  with no kept request (started by an older Control Panel), or one whose request no longer reads (it is then dropped),
  is finished by applying the same name or address again. A restart that ends a change but did not take is looked at
  again 30 s after it was scheduled.
- When: at Control Panel start once the box has finished starting; after a failed try, again after 1, 2, 5 and then
  every 10 minutes; at once with Retry. Sessions the change ended stay ended. Each try waits only for the parts it
  uses: putting the old address back for YouEye AI, Caddy and the start-up pass (`restoreProbes`; not YouEye ID or
  Pi-hole, which a restore does not touch), a run of the change for all of them. A stopped part (Pi-hole) fails a run
  with that reason, and the banner names it.
- While a change is left unfinished (either stage), the app queue starts no install or update (`blockedBy`
  `address`; docs/market.md): a job would read the address the change then moves. It looks again every 5 seconds,
  so a waiting job starts once the change is settled: by the box, or by the owner when the box no longer runs it by
  itself (Retry after its runs ran out, or the same address applied again when it kept no request).
- A new change to another address first puts back a stage-`identity` leftover, then goes ahead from the old address.
  Behind a stage-`apps` leftover it is refused (409 `rename_unfinished`) and the box finishes the earlier change at
  once when it kept its request and has runs left. A change while another runs is refused with 409 `rename_running`;
  the box's own attempts skip while one runs.
- Settings → Network shows "The last name change did not finish" with what the box is doing and a Retry button:
  `GET /api/setup/reconfigure/recovery` (admin) gives `pending` (being put back), `unfinished` (past the first stage),
  `resumable` (the box runs it), `exhausted` (only Retry does), `changeRunning`, the addresses, `attempts`,
  `lastError`, `nextAttemptAt` and `stoppedParts` (stopped parts that held the last try); `POST` (admin, CSRF) tries now (202), a change the box stopped running included.
- The Control Panel log has each try: `[Reconfigure] … was undone`, `… was finished`, or `settling the unfinished
  change failed (attempt N; next in M min)`.

### Settings pages

`app/settings/(shell)/` and `components/settings-shell/`. The menu has two groups: **You** (Profile,
Appearance, Language, Privacy, Apps, AI, Keys and access; every user) and **This server** (General, Users, Drive, Network, Backup, Updates,
System; admins). On a phone it is a list of sections, each page with a back link, moving like a phone's own
settings (`settings-stack.ts` for the rules, `settings-slide.ts` for the motion): going deeper slides the new screen
in from the right with the push spring over an `inert`, `aria-hidden` copy of the screen before (taken on the
link's click or the browser's Back), which moves a third to the left and dims; Back reverses it, by history when
the screen before was the Back link's target. Only in the installed app (`display-mode: standalone` or
`navigator.standalone`), a swipe from the left 20 px drags the screen 1:1 and goes back past half the width or on a
flick faster than 500 px/s; not while a sheet or dialog is open over Settings. The back link and the swipe go where
`backTarget` says. Moves between sections and between AI's pages don't slide. On a phone and in the installed
app, Settings and the Market show the home's floating bar (`control-header.tsx`, `tab-parts.tsx` `BarTab`): Home and
Timeline go to the dashboard, Search and All apps open one full-height sheet with the dashboard's app list
(`apps-sheet.tsx`, `/embed/drawer?surface=sheet`, Search adds `focus=search`), then YouEye's button. No place is
marked current; Search or All apps is lit while its sheet is open. Signed in with the server's own account (no
YouEye ID person), only YouEye's button shows, in the corner.

The account menu (the picture at the top right, and on a phone the sheet behind YouEye's button) is the
dashboard's, from the shared package `packages/account` (`@youeye/account`: `AccountTrigger`, `AccountPanel`,
`AccountSheet`, `accountItems`, with its own five catalogues): the same rows, look and words on the home, in
Settings and in the Market. The Control Panel gives it its own links (Home and Timeline on the dashboard's address)
and its sign out; the look it picks is saved for the person and put on at once. In the sheet, the notifications are
the dashboard's list in a frame (`/embed/notifications?surface=sheet`), as tall as that list says
(`youeye:resize`). Signed in with the server's own account, the menu is short: the account's name, Settings (System)
and Sign out. Native apps show the same menu as a frame of the dashboard (`docs/native-apps.md`, "The header").

- **Keys and access** (`/settings/keys`, `components/keys-access/`, You): what can use the person's YouEye as them, one section each. **App keys**
  (each person's own key in each app) is described in [app-manifest.md](app-manifest.md#app-keys). **AI agents**
  lists the agents connected with their account (name, what each may do, last used; Details shows the software,
  the ticks to change, the apps it may use as the person with "Also make changes" where an app offers it, the latest
  activity and Remove, which refuses its next call; a row names the apps it uses) and Connect an agent
  (`connect-agent-dialog.tsx`): one prompt to copy, in the person's language, with the box's name, its address and
  `/agents.md` ([youeye-api.md](youeye-api.md#agentsmd)), enough to connect also when the agent cannot read that page. The dialog then waits:
  while it is open and the tab is seen it reads the list again 3 seconds after each answer, and an agent that signed in since the page's own list was read
  (`signedInAt`) shows as connected, with Details. "Set it up by hand", folded, has tabs (the arrow keys, Home and End move between them) with the `/mcp`
  address and what to paste: Claude Code's commands for all the person's projects (`--scope user`), Codex's, Claude Desktop's
  `claude_desktop_config.json` entry with a local bridge (`npx mcp-remote`, pinned; Claude's own connectors run in
  the cloud and cannot reach a box on a home network), Cursor's `mcp.json`, or the address for another client. **Personal keys** makes a key with a name, ticks
  (scopes and apps; at least one) and a lifetime, shows it once, and lists the person's keys (`yek_…` and its last four, expiry, last use) with
  Revoke. On a box with its own certificate the agent's computer has to trust it first: Connect an agent opens
  with that step (`trust-box.tsx`; folded once the person has an agent), and a new personal key shows it too
  ([youeye-api.md](youeye-api.md#on-every-box-whatever-its-certificate)). A box whose agent server is not running says so. The 51st working key is refused
  with the reason, and a Remove or Revoke of one already gone in another tab reads the list again. The
  API is `/settings/api/agents` (`GET`; `POST keys`; `PATCH`/`DELETE <id>`; `GET <id>/activity`), only for a person
  signed in with YouEye ID, writes with the CSRF token ([youeye-id.md](youeye-id.md#ai-agents)). For an admin, the
  ticks show **Manage the box** apart, marked powerful (never for a personal key), and **Waiting for you** lists what
  their agents asked to do and wait for (removing an app, updating YouEye, an install or update the Market would ask
  about, with where it comes from and its warnings) with Allow and Deny; the dashboard
  notification of one opens `/settings/keys/requests/<id>` (`GET`/`POST {decision}` at
  `/settings/api/agents/requests[/<id>]`). **System → Agent activity** (`/settings/system/agents`, admins) lists every
  agent's calls with whom they acted for ([youeye-api.md](youeye-api.md#managing-the-box)).
- **The agent door** (`/api/internal/agent-admin/<action>`, `lib/agents/`): youeye-api's only way into the Control
  Panel, for an admin's agent managing the box: not routed through Caddy, from youeye-api's address only, with its key,
  the agent's home-network address (never one of the box's own) and its credential checked again at YouEye ID; each action runs as that admin
  (`lib/auth/agent-session.ts`) through the routes Settings uses; an install or update the Market would ask the person
  about waits for them as a request ([youeye-api.md](youeye-api.md#managing-the-box)).
- **General** (`/settings/general`): the installed release (below), the server title studio (`general/title`: the
  server's name and title for everyone) and the licences (`general/licenses`).
- **Updates** (`/settings/updates`, `components/settings-shell/updates-client.tsx`): automatic updates
  ([below](#automatic-updates)): the "Install YouEye updates automatically" switch, the nightly window, the server's
  time zone (its hint says apps follow it and restart once when it changes), the next window (also in the reader's own time when theirs differs), the installed version, what the
  nightly update last found or why it waits, versions it will not try again, the release channel as one line
  (Change… switches the channel, or the repository after a confirmation: `release-channel.tsx`; it lists Stable and
  Beta for the official repository and every channel for another, `lib/releases/release-source.ts`
  `offeredChannels`, and a box already on Alpha or Dev of the official one keeps it listed), automatic app
  updates (a slot for that part), and Recently updated.
- **System** (`/settings/system`): the installed version with Check for updates and the update itself, a line
  saying whether updates install automatically (linking to Updates), one list of the platform's services and their
  updates (`system/services`), grouped health (`system/health`), this machine's disk, network adapter and console access
  (`system/machine`), AI and SSH keys.
  - **Usage** (`/settings/system/usage`): every app and container, what each takes now and over time, its log and a
    restart ([below](#usage)). The old `/settings/containers` leads here.
  - **Host network** (`components/settings-shell/host-network-card.tsx`): **Join Wi-Fi** looks for networks as soon as
    its sheet opens and again 10 seconds after each scan (`lib/host-network/wifi-look.ts`). It pauses while a name or
    password is typed, while the change is being sent and while the tab is hidden, and ends with the sheet or after
    five minutes; a click in the sheet starts it again. The list follows the installers' rule
    (`lib/host-network/wifi-list.ts`): rows keep their place, the choice stays on its network, and one that is gone
    leaves after three scans.
- **Network** (`/settings/network`): a row of tabs, moved between as on an app's page (below). Among its sections, Open ports lists every port apps hold on the box's address,
  each linking to its app's Ports section ([app-manifest.md](app-manifest.md#ports-on-the-box-and-apps-with-no-web-page)).
- **Apps** (`/settings/apps`): every user's apps in one grouped list; for admins also the waiting updates, said once.
  On an installed app’s page (`/settings/apps/<id>`), admins see the app’s name, status and controls above a row of tabs.
  The first tab opens by default. The arrow keys, Home and End move between tabs. On a phone the row scrolls sideways.
  A tab loads when it is first opened and stays as it is while another one shows: a running removal or save, its answer,
  typed values and the app's own settings panel are still there on return.
  Household members and people viewing a platform component keep a single page, with the app’s own settings first
  when available. Managing an installed app lives here. The Market is a [store](market.md#what-the-market-shows).
  - When the app provides a settings panel, the first tab bears the app’s name and opens that panel.
    When the app is off, the panel explains that an admin must turn it on before anyone can change its settings.
    If the app is on but the panel cannot load, open the app in a new tab to finish signing in, then return and choose Try again.
  - **Overview** links to the app’s own settings, Access, Connections and Updates. It shows the installed version,
    whether updates are blocked, and any update or connection waiting for approval. Name and icon changes how the app looks for you.
  - **Access** includes Who can use it and the YouEye ID sign-in switch for apps with a web page, Away from home
    for remote access apps, the sign-in made at installation and Permissions you gave it, where applicable.
  - **Connections** includes AI, connections to other apps, home network and devices, and Ports. An admin can open,
    close or renumber a port or open another port of one of the app’s containers (`components/market/app-ports.tsx`).
    In `components/settings-shell/app-connections.tsx` admins can disconnect an app, approve or dismiss suggestions,
    and revoke an existing internet grant through `/api/bridges`, `/api/suggestions` and `/api/internet-grants`.
    When another installed app provides a requested type, “Use <other>” switches it in one request
    (`/api/bridges/switch`). A failed switch keeps the previous provider. “Add your key” supplies a
    [personal key](app-manifest.md#connections-that-carry-a-persons-key) through `PUT /api/bridges/<id>/key`.
    The Apps list, tab and Overview count only suggestions that can be approved now, from a list refreshed after changes.
  - **Updates** shows the update source, Change, Sync manifest and automatic updates. A ready update counts once
    on both the tab and the Overview row.
  - **Advanced** holds Keys and values, Default look for everyone, Diagnostics and Uninstall. The title studio
    (`apps/<id>/title`) edits your title, or the default with `?scope=server`.
- **Drive** (`/settings/drive`, `components/settings-shell/drive-client.tsx`): each person's space, the Library, older
  versions, Time Machine and Open with ([drive.md](drive.md)). Its Library section (`drive-library-section.tsx`) lists every
  [shared folder](market.md#shared-folders) with who may use it and by what it is used or why it is kept, says when apps don't have their
  [household access](market.md#household-access) and why, and deletes one nothing uses. That part comes from
  `GET /api/shared-folders`, so while Drive's settings can't be read, or take longer than 6 seconds, the folders are listed from it alone, still with Delete.
- **Appearance** has your own title studio (`appearance/title`).

Admin pages redirect a standard user to `/settings` on the server (`getSession()`, `session.isAdmin`), and admin APIs
check `session.isAdmin`; changes also need a CSRF token (`X-CSRF-Token`).

**Old addresses keep working** (redirects in their old `page.tsx`, checked by `tests/settings-old-links.spec.ts`):
`/settings/about` → `general`, `about/licenses` → `general/licenses`, `branding` → `general/title`, `containers` →
`system`, `dns` → `network?tab=dns`, `remote-access` → `network?tab=remote` (Away from home; console access is in System → SSH), `apps-list` and `app-management` → `apps`, `accounts` → `/settings`, `market` →
`/market`. `/settings/apps#shared-folders` leads to `/settings/drive#shared-folders` (in the page: a server never sees the fragment). On `/settings/apps/<id>`, choosing a tab replaces `?tab=` without adding a history entry.
The first tab needs no parameter. A native app’s `app_settings_url` with `?tab=app-settings` opens its own
settings, or Overview if it has none. The other tab values are `overview`, `access`, `connections`, `updates` and
`advanced`. Old `manage` and `permissions` links open Access, `branding` opens Name and icon on Overview,
`ai` and `network` open the AI and Connections sections on Connections, and `link-handling` opens Diagnostics
on Advanced. A section anchor selects its tab and focuses the section heading when available. For example,
`#ports` opens Connections, `#away-from-home` and `#default-sign-in` open Access, `#name-and-icon` opens Overview,
and `#default-look` and `#diagnostics` open Advanced. Diagnostics unfolds automatically. A matching anchor also
works alongside a current tab value. An explicit tab wins over a conflicting anchor. See
`components/settings-shell/app-tabs.ts` for the full map.

### Usage

Settings → System → Usage (`components/usage/`, admins only: anyone else is led to Settings) shows what every app,
YouEye itself and every other container takes of the box. It shows, reads a log and restarts; it makes, changes and
deletes nothing.

**Addresses** (`lib/usage/address.ts`): `/settings/system/usage`, an app's `…/<app id>`, its container's
`…/<app id>/<container>`, YouEye itself `…/_youeye`, any other container `…/_other/<project>/<name>` (an app id never
begins with `_`). Back leads from a container to its app, from an app to Usage, from Usage to System, and says where
(`settings-stack.ts`). An app with one container has one page: its container's address leads to the app's.

**Where the numbers come from.** Spine measures ([spine.md](spine.md#usage)); the Control Panel only says whose each
container, volume and database is (`lib/usage/join.ts`, from the install records, kept data included). Nothing is
measured for the page, and it reads only while it is visible: every 5 seconds in Live, else every 30.

| Route | Who | Answer |
|---|---|---|
| `GET /api/usage` | admin | now: the box, each app with its containers, YouEye itself, what lies on each disk |
| `GET /api/usage?range=day\|month\|year` | admin | averages and small lines over that time; with `&app=<id>` that one alone, every step |
| `GET /api/containers` | admin | every container of every Incus project, whose it is, its state and what is wrong with it |
| `GET /api/containers/<project>/<name>` | admin | addresses, ports, image, disks, snapshots and limits; never its environment or its settings' values |
| `GET /api/containers/<project>/<name>/log` | admin | its last 500 lines, passwords and keys taken out by Spine |
| `POST /api/containers/<project>/<name>/restart` | admin, CSRF | below |

- **Processor** is a share of the whole box: 100% is all its cores. Memory counts what was moved to swap.
- **An app's storage** is its containers, its own volumes and its databases in the shared PostgreSQL. A household folder
  or a Home it uses is never counted as the app's; the page names it with its size. Storage is counted once an hour.
- **The shared database's** processor and memory can't be split between apps: an app shows a dash there and says why.
  The database's own row says "in the apps" for its storage.
- **What does not run** has empty cells; what could not be measured is a dash. Neither is ever 0.
- **An older Spine** has no numbers: the containers are listed, and the page says that the numbers come with the next
  System update.

**A restart** (`lib/containers/restart.ts`) goes one way per kind, always under the locks of installs, updates and
backups; busy after the usual wait it answers `409 operation_in_progress`. An app's container restarts alone, and the
health check knows of it; it waits only for what runs on that app. A part of YouEye waits for every app: an install,
update, restore or removal of any app may be in the middle of using it, and none begins until the restart is over. The dashboard, YouEye ID and the Control Panel are restarted by Spine; YouEye AI, Caddy,
Pi-hole and PostgreSQL through Incus. Drive and the AI agents' access have no button: YouEye restarts them itself. There
is none either for an app that is off, for a container that isn't running, for a copy an update kept and for a container
YouEye doesn't know. The page first says who will notice (for the shared database every app that uses it).
System → Services uses the same code.

**The disk warning.** When a disk will be full within a week if it goes on as in the last 24 hours (at least 5 GB in
that day, and still growing in its last 6 hours; `lib/usage/filling.ts`), Usage says so on top and Health opens
`host.disk.growth` (another disk than the main one has its own, `host.disk.growth.<pool>`), naming what grew most of
what is still there. Admins get one notification per disk, sent again at the next look when the dashboard couldn't take
it; it closes by itself, and one that comes back within three days is not notified again. It is a warning only: nothing is stopped or held.

**Containers YouEye doesn't look after** have a row only while there are any:

| What | Why it is there | What removes it |
|---|---|---|
| An app's container "before its update" | the update can go back to it | the update itself, when it is done or undone |
| A YouEye part's old container (`<name>-previous`) | the new one has not proven itself yet | the System update, or the part's, when it is done or undone |
| YouEye AI's old container | the same | YouEye AI's update; one that is left goes with the next |
| A removed app's container | the app was removed and its data kept, part of which is in this container | installing the app again takes it back; deleting the kept data removes it |
| Not known to YouEye | somebody made it by hand | whoever made it |

One that somebody made in Incus's `default` project holds back System updates, because an update can't keep it safe
(`coreCheckpointContainers` in Spine); Usage says so on top. In an Incus project of its own it holds nothing back.

**Changes made by hand** to a container of YouEye or of an app (with `incus` on the console):

| Change | What becomes of it |
|---|---|
| A container of an app that is on, or of YouEye, was stopped | started again within about two minutes; one that keeps stopping only gets another try after 10 minutes. PostgreSQL is not: the Control Panel's checks need it, so start it by hand (`incus start youeye-postgres`) |
| An app was turned off in Settings and its container started | it runs until the box or the app is started or stopped again; Usage goes on calling the app off |
| `limits.cpu.priority` on an app's container | set again when YouEye starts it because it was stopped, and at the app's next update |
| `limits.memory` (hard) and `limits.cpu` on an app's container | stay, also through updates of the app; the page shows them under Limits |
| `limits.memory` with `limits.memory.enforce=soft` on an app's container | taken away when the Control Panel starts, or once the box has been short of memory: YouEye uses this one itself then |
| An environment variable the app's manifest declares, its command, a templated file | replaced at the app's next update and when the box's address changes |
| Network devices, addresses and the doorways of an app | put back within minutes by the app network's check, or reported in Health when it can't tell |
| `boot.autostart.priority` | set again when the Control Panel starts |
| Files in the container that are not on one of its volumes | gone at its next update: it is made again from its image |
| Settings of YouEye's own containers | stay until the next System update (or the part's own), which makes the container again |
| Drive's folders and doorways | set again within 5 minutes |

A limit meant to last on one of YouEye's own containers therefore can't be set by hand.

### The installed release

What the box shows and reports as its YouEye version is the `version` of the System release document Spine
accepted (`lib/releases/installed-release.ts`): `0.6.13-dev.5` on dev, `0.6.13-alpha.1`, `0.6.13-beta.1` or
`0.6.13` for the same files promoted ([releases.md](releases.md#what-a-box-shows)). It is read from the recorded
selection (`/var/lib/youeye-state/core-selection/core-release.json` in `youeye-control`), else from Spine's
`GET /api/version` `release`. A version baked into a file (`version.json`, Spine's own `version`) is never shown.

- **General** (Settings → General) shows the version and a details line, `<version> · <short git tree>` (`0.6.13 · b39fe307`), with a Copy
  button for support. Settings → System, Settings → Apps (Spine, Control Panel and UI), the UI's app list and
  backups show release versions too; the AI page and service health show Pointer's release version.
- **YouEye Names:** the heartbeat sends it as `youeyeVersion`.
- **Apps:** the platform context (`lib/market/platform-env.ts`) carries it, and `requires.youeye` is checked
  against it by line.
- **The dashboard** cannot read State, so the Control Panel writes `release.json` (`{version, source_tree}`, mode
  0644) into the dashboard's folder on the host, `/var/lib/youeye/core/ui/etc` on Data, which `youeye-ui` mounts
  read-only at `/etc/youeye`; nothing is written into the container. A publisher started by `instrumentation.ts`
  looks at the accepted document every 60 s, reads the file and replaces it in one step when it differs (a core
  update, a promotion that only renamed the release, or the file lost); after a failure it retries at 30 s, doubling
  up to 30 minutes. The dashboard reads the file on each request, so no restart is needed. The UI reports that version in its platform API;
  without the file it falls back to its own `version.json`, and a development server reports `development`.

## Data on the host

`youeye-control` sees `/var/lib/youeye` at the same path, so these are also the Control Panel's own paths.

| Path | Contents |
|---|---|
| `/var/lib/youeye/config/` | `youeye.yaml`, `tls/` (certificates), `cli-token`, `server-url-change.json` and its kept request `server-url-change.request.json` ([changing the server address](#changing-the-server-address)) |
| `/var/lib/youeye/control/` | deploy secret, UI bridge token, SMTP password, `deployments/`; YouEye Names (`youeye-names/`) and own-domain (`byo-domain/`) state; `release-notes/seen.json`, per person the version whose release notes they have seen (`{<YouEye ID user id>: <version>}`, [release-notes.md](release-notes.md#what-the-box-shows)) |
| `/var/lib/youeye/state/` | `installed-apps.json`, `update-status.json`, `app-updates/` (update journals), `app-service-credentials/`, `container-maintenance/`, `core-component-schemas/`, `setup/app-picks.json` (the apps picked during setup) |
| `/var/lib/youeye/app-<id>/` | per app: `install.json`, `secrets/` (mode 0600), app volumes |
| `/var/lib/youeye/<service>/` | secrets and data of `postgres`, `caddy`, `pihole`, `ui`, `ui-data`, `pointer` |
| `/var/lib/youeye/networks/` | app network allocations (`ipam.json`, operations) |
| `/var/lib/youeye/backups/` | backup staging, imports from a drive, restore status |

YouEye ID and the admission tables are in PostgreSQL (`youeye` database); the dashboard uses `youeye_ui`, Pointer
`pointer`.

## Updates

| What | How |
|---|---|
| Spine, CP, dashboard, image (Incus and the host packages with it) | the System release, applied by Spine. Settings → System; `GET /api/appliance/core-update/check`, then `POST …/core-update/{stage,activate,resume,recover,cancel}` with exact request, command and manifest IDs. The CP only forwards; see [releases.md](releases.md) and [spine.md](spine.md). |
| Release notes | `GET /settings/api/appliance/release-notes[?candidate=<version>]` (admins): Spine's `notes.json` lines for that update, the installed line, the history and whether this person has unread notes, in their language; `POST …/release-notes/seen` (CSRF) marks the installed version's notes seen for them. [release-notes.md](release-notes.md#what-the-box-shows). |
| Release channel and repository | `GET`/`PUT /api/releases/channel` (admins; `{"channel"}` with `dev`, `alpha`, `beta`, `stable`, and optionally `"repository"`, which Spine checks first: [releases.md](releases.md#the-boxs-channel)). The form offers only the official repository; any other is typed. The official repository publishes `stable` and `beta` only: Spine refuses `alpha` and `dev` there (400), unless the box already follows that channel and nothing changes. The box never downgrades. |
| PostgreSQL, Caddy, Pi-hole | Settings → System: `GET`/`POST /api/deploy/infrastructure/system-updates` compares each container with the image pinned in `system-images.ts` and rebuilds it on that image (`lib/infrastructure/system-updater.ts`). Settings → Apps and the `/embed/apps` page use `POST /settings/api/apps/{postgres,caddy,pihole}/update` with the same acknowledgements (`confirmMaintenanceWindow`, `confirmContainerName`, and `allowDatabaseUpdate` for PostgreSQL). `POST /api/apps/{postgres,caddy,pihole}/update` (the progress stream behind `youeye app update <id>`) runs the same action (`lib/apps/system-container-update.ts`) when the body carries those acknowledgements; without them, as from the CLI, which has no flags for them, its stream ends `failed` with "… is a system container … Update it in Settings → Apps" before anything is touched. The two JSON routes answer HTTP 423 naming the issue while a critical health issue is open. Every one of these update paths ignores that container's own issue (`service.<id>.down`, `container.<name>.crash-loop`), which the update may repair, and a nearly full State (`systemUpdateIgnoredIssues`); another system's issue still holds the update. There is no moving-tag update path (`updateOCIApp`, which no built-in app could use, was deleted in 0.6.15). An update whose rebuild, start or health check fails is rebuilt on the previous image. A core backup holds the three containers (`system-container-lock.ts`) from its database dumps through Spine's volume copy, an app's backup holds PostgreSQL while it dumps the app's database, and a full restore (not its check) and an app's restore hold all three while they write them: one that starts during a rebuild waits for it (a backup set says "Waiting for the update of …"), and a rebuild clicked meanwhile waits for them; the night's update does not wait, it is busy and asks again on its next tick (after its window and backup checks). Pi-hole's query database (`/etc/pihole/pihole-FTL.db`, on its volume) is migrated by a newer FTL at its first start and refused by the older one ("Expected query database version 21 but found 22": no query log or statistics, DNS unaffected), so before the stop the updater copies it with SQLite's online backup to `pihole-FTL.db.before-update`; the way back puts the copy in place and restarts Pi-hole, and an update that holds removes it (`lib/infrastructure/pihole-query-db.ts`). A copy that fails is logged and never stops the update. **When:** with the automatic System updates on, a container whose image differs from its pin is updated the next night through the same action (`updateSystemContainerAtNight`, the acknowledgements implied; a PostgreSQL major move only with the System update); with them off, only when an admin updates it ([market.md](market.md#the-systems-parts-at-night)). |
| YouEye AI | Settings → Apps: `POST /settings/api/apps/pointer/update` loads the new release's image, replaces the container and puts the old one back when the new one fails (`lib/apps/lxd-updater.ts`, [pointer-runtime.md](pointer-runtime.md)). A release that needs a newer YouEye waits. **When:** with the automatic System updates on, the night after its channel offers it; with them off, only when an admin updates it. |
| Incus, host packages | only with the image of a System release. There is no apt route. For Spine, the Control Panel, the UI and Incus, `/settings/api/apps/<id>/update` answers HTTP 404 ("No update handler for …", nothing recorded); `/api/apps/<id>/update` (the CLI's progress stream) answers 200 with a stream that ends `failed`: "… updates with the System release (Settings → System)". |
| Market apps | `POST /api/market/update`; a journaled, recoverable transaction. Status and recovery: `GET /api/market/update/status?appId=…`, `POST /api/market/update/recovery`. See [app-update-transactions.md](app-update-transactions.md). |

All update routes need an admin session; changes also need a CSRF token.

### Automatic updates

Spine installs System updates by itself in a nightly window, read in the box's time zone
([core-release-contract.md](core-release-contract.md#automatic-updates)). The Control Panel's part:

- **Settings** (`lib/updates/auto-settings.ts`): reads `timezone` and the `updates` block with their defaults and
  writes them through `PATCH /api/config`, keeping the keys nobody changed. `GET`/`PATCH
  /settings/api/settings/updates` (admins, CSRF; `{system?, apps?, window?: {start, end}, timezone?}`) serve
  Settings → Updates (`lib/updates/updates-view.ts`). `windowAt` places a moment against the window in the zone.
- **The box's time zone:** setup sends the browser's zone with its first step (`/api/setup/run`), written unless one
  is set; a zone that can't be written never stops setup. Only an IANA name both the panel and Spine read is taken
  (`validTimeZone`: no offsets such as `+05:00`). On a box set up before this release, the first start after setup takes the first admin's profile zone (from
  the dashboard's admin list, by creation time), else UTC; it waits while the dashboard can't say. An explicit zone is
  never replaced. Each person's own zone (Language & region) is separate. Apps get the box's zone too, and a change
  restarts each app that uses it once ([the box's time zone in apps](#the-boxs-time-zone-in-apps)).
- **The watch** (`lib/updates/auto-update-watch.ts`, started by `instrumentation.ts` 30 s after start, then every 10
  minutes, once setup is completed): the zone above; the one-time notice "Automatic updates are on" to admins (in
  the box's language, naming the window and the zone), then `updates.notice_shown: true` (with every switch off it is
  marked without a notice; a notice that could not be sent is tried again). It waits until the box's zone is set, so
  it never names UTC while an older dashboard during the update can't say the admins' zone yet. And the update
  history.
- **Update history** (`/var/lib/youeye/state/update-history.json`, `lib/updates/history.ts`, newest first, 100
  entries): each finished attempt of the nightly job (`system-auto.json`) and each finished System request someone
  started by hand (marked so). An installed update is a quiet entry. A failed or rolled-back one also sends one bell
  notice to admins (once per release, result and reason: a release refused for the same reason night after night
  is told once) and opens the Health issue `updates.system-auto.failed` (warning), resolved once a later update
  installs or the installed version changes. An attempt the job tries again the next night (`retry`: nothing changed,
  e.g. no space or no connection) is worded so, in the notice, the issue and the history row ("Not installed yet").
  The job's own request left at `needs-recovery` sends one notice and opens `updates.system-auto.needs-recovery`
  (error) until it ends; not while only its download and checks have run, since the job cancels that one itself. An update an admin started that waits for its
  restart, holding the nightly job, is told once. Each notice is sent once (its key is kept in the history file).
- **For the automatic app updates:** `lib/updates/system-auto.ts` reads the job's record (`systemJobSettled`,
  `systemJobDoneSince`), so app work starts only once the System side is done with the night.
- **Automatic app updates** (`lib/market/auto-update/`): the job that installs app updates in the same window, after
  the System side; with the System switch on it first updates Pi-hole, Caddy, PostgreSQL (within its major) and
  YouEye AI through their Update buttons' paths ([The System's parts at night](market.md#the-systems-parts-at-night));
  its outcomes are in [app-update-transactions.md](app-update-transactions.md#automatic-updates) and
  what the owner sees in [market.md](market.md#automatic-app-updates). Its installed updates are app entries in the
  same history (with the release's notes); held and failed ones send one notice each. Settings → Updates gets its
  apps part from `components/settings-shell/app-auto-updates-section.tsx` (the `apps` switch through the route
  above, tonight's count, the app updates that wait for the owner).

## Backups

Backups go to an external drive. The code is `lib/backup/` (CP) and `spine/internal/backup/` (Spine).

**Drive.** A drive must have an ext4 partition labelled `YOUEYE-BACKUP`. Settings → Backup can prepare (format) a
blank drive (`POST /api/backup/media` with `action: prepare`, `confirm: true`). When a drive is plugged in, the
CP shows a notification that links to Settings → Backup.

**Recovery key.** Every backup is encrypted with a passphrase of 12–256 characters. For scheduled backups Spine
stores it at `/var/lib/youeye/backup/.passphrase`, encrypted with a key derived from the deploy secret. Lose the
key and the backups cannot be read.

**What a backup holds** (`createPlatformBackup` in `platform-backup.ts`): one backup set,
`backup-<UTC time>-<random>`, with

- a **core** archive (`core-backup.ts`): dumps of the `youeye`, `youeye_ui` and `pointer` databases, `youeye.yaml`,
  the installed-apps list, infrastructure secrets, Caddy and Pi-hole configuration, and the data of
  `/var/lib/youeye/{caddy,pihole,config,networks,ui,ui-data,pointer}`, and the Market's sources and apps added by
  URL (`market/`, listed as `marketFiles` in `backup-meta.json`) and from a file (`fileApps`; see
  [market.md](market.md#backups)), and each person's app keys (`vault/`, `vault: true`, `lib/backup/vault-backup.ts`;
  from 0.11.0). A full restore brings back the keys of the apps it restores (step `restore-app-keys`, after the Market sources and
  before the apps): an app it restores takes the backup's entries in place of the box's, an app it keeps as it is
  (already installed and not restored) keeps the box's, and the entries of an app that is neither go; a backup without
  `vault` leaves it as it is, and an entry that is not valid refuses the restore
  before anything changes. An app-only restore leaves the vault alone (its clear of the app keeps each person's key, `keepVault`). The system
  containers are frozen briefly while their volumes are copied. (`networks` is in the archive as a record of the
  box; no restore applies it.)
- one archive per selected app (`app-backup.ts`): its frozen manifest, `install.json`, secrets, database dump,
  volumes and admission metadata. Its shared folders (`shared:`, `ye-shared-<group>`) are never in it, nor in the
  rollback point an app restore makes first: they belong to the household, not to one app.
  An app whose update is unfinished (it waits for recovery) is left out with its reason (`skippedApps`). An update
  that runs now holds its app from the start and downloads the new images for minutes before it records anything
  (an automatic update at night as well). The core archive holds every installed app, so a set that starts during
  an update waits for it to end before it makes anything; an app whose update starts later (the owner's) is backed
  up after the other apps, once that update has ended, and so is a shared folder one of whose apps is being updated.
  A set waits up to an hour in all: an update still running then fails the set before the core archive ("… was still
  running after an hour of waiting"; a scheduled backup tries again 30 minutes later), or leaves that app or folder
  out with its reason, and the set still completes. Until 0.6.22 the set failed on the app's lock after ten seconds.
  A **scheduled** backup counts only the apps its set holds (`scheduler.ts`): an app it left out keeps its last
  run, so it stays due, and the backup's error names it ("photos was not backed up: its update had not finished. It
  is tried again once that update has ended."). It is tried again, alone if nothing else is due, an hour later at
  the soonest and once its update no longer holds it (an update that waits for `youeye app recover` would leave it
  out of every set); the error clears once a set holds it, or once it is no longer selected. (Before, the run was recorded for every app it was asked
  for, so a left-out app waited for its next day or week with no word.) The hour is kept in memory: after a restart
  the app is tried at the next check. An app that was removed stays in the saved choice, so it is backed up again once
  it is installed again, and every automatic backup (and one an AI agent starts) leaves it out; until 0.14.0 every
  automatic backup failed from then on. A choice made by hand that names an app that is not installed is still refused.
- with the **Shared folders** choice on, one archive per shared folder on the box under `youeye/shared/<group>/`
  (`shared-backup.ts`; Spine's backup run with `backup_type: "shared"` and `shared_group`), made after the apps; the
  running apps that mount it are frozen while its volume is snapshotted, as for an app. The copy holds those apps'
  lifecycles (no update, removal, restore or device change of them), not the app inventory, so installs and removals
  of other apps go on; the set's backup operation lock keeps restores and shared folder deletes out. One that Data lacks the room
  to copy (about three times its size on disk and a tenth, plus 1 GiB, free outside the system reserve) is left out with its reason (`skippedSharedFolders`, like
  `skippedApps`), and the set still completes. The set's record lists the folders it holds (`sharedFolders`), and so
  does the drive's catalog (`shared_folders`). Both are always written since 0.6.22: an empty list when the
  choice is off and in the pre-restore backup of a restore, which never holds shared folders; missing (or `null` in
  the catalog) means the point was made before, when each app's archive held its shared folders.
- with the **Home folders** choice on, one archive per Home on the box (each person's `ye-home-<person>`, the kept
  Home of a removed person included) under `youeye/home/<person>/` (`home-backup.ts`; Spine's backup run with
  `backup_type: "home"` and `home_person`), made after the shared folders. Beside the volume the archive holds
  `home-meta.json` (`youeye.backup.home-meta.v1`: the person, the username, the owner uid, the pool and the limit).
  Drive, the only instance that mounts a Home, is held from its keeper while the Homes are copied (no Home is
  unmounted, made or deleted under the copy) and frozen while each volume is snapshotted. A Home Data lacks the room
  to copy (the same rule as a shared folder) is left out with its reason (`skippedHomeFolders`), and the set still
  completes. The set's record lists the people whose Home it holds (`homeFolders`), and so does the drive's catalog
  (`home_folders`, written only when the set holds one; a Spine without it is asked again without the field, and
  that point then offers no Home to restore). An older Spine (a box fallen back to its previous slot) drops
  `home_folders` from the list when it writes it; the list carries `home_folders_listed`, and a Spine that finds it
  missing reads each point's Homes back from its set's own record at its next alignment. The pre-restore backup of a restore never holds Homes.

<a id="where-homes-and-shared-folders-are"></a>
**Where Homes and shared folders are** (`lib/storage-places.ts`). Each Home and each shared folder is one volume on one
storage location (an Incus pool): internal storage, or a drive set up for apps. `config/storage-places.json`
(`youeye.storage-places.v1`, 0600) records it: `homes.<person>: {volume, pool, uid, username}` and
`spaces.<group>: {volume, pool}`, and `time_machine.<person>` (as `homes`) for [Time Machine disks](drive.md#time-machine), names only, never a path. An entry is written when the volume is made or first found, follows
the volume when it is found on another location, and goes only when YouEye deletes the volume. At its start the Control
Panel adds what it finds on the locations it can read. The record only speaks for those it can't: a folder it names on
such a location is **not connected**, not gone. Then:

- no new, empty Home or shared folder is made in its place, and Drive says that its storage isn't connected
  ([drive.md](drive.md#folders-whose-storage-isnt-connected));
- a backup set leaves it out ("its storage isn't connected") and still completes, and earlier sets that hold it are kept;
- a restore of it, or of an app or kept data that has a volume there, is refused before anything changes ("… is on storage
  that isn't connected; connect it first"), never put on internal storage beside the real one. A backup of another box,
  whose locations this box never had, comes back on internal storage as before;
- a full restore keeps the box's own record, never the backup's: the folders are where this box has them.

A record that can't be read is made again when every storage location can be read; until then nothing is taken for gone. When a
drive is lost for good, take its entries out of `/var/lib/youeye/config/storage-places.json` (and remove the drive's
storage location): the next pass makes the person a new Home, and a backup of the old one can be restored into it.

Each archive is encrypted by Spine (`openssl enc`, AES-256-CBC, the key from the passphrase by PBKDF2-SHA256 with
10,000 iterations; `spine/internal/backup/encryption.go`) and authenticated by an HMAC-SHA256 file beside it
(`.hmac`, `integrity.go`). Since 0.6.15 the HMAC key is derived from the passphrase by PBKDF2 too (the same digest and
iterations, salted with the label `youeye-backup-archive-mac:` and the archive's own OpenSSL salt), so guessing the
passphrase against the `.hmac` file costs as much as against the ciphertext. Spine passes every parameter to OpenSSL
and reports them with the finished archive. Since 0.6.15 the set records them in `backup-set.json` as
`encryption: {cipher, kdf, digest, iterations, mac}` (`mac: "hmac-sha256-pbkdf2"`), and a restore sends them back
with each archive of the set (`readBackupEncryption` in `full-restore.ts`; an app's rollback archive uses its own
backup's). A set with no `backup-set.json`, or one with no `encryption` (made up to 0.6.14), or one without `mac`,
is read with the parameters of that time, which are the same values, and its `.hmac` file is checked with the raw
passphrase as its key. A `backup-set.json` that is there but cannot be read, or is not a JSON object, is refused
with "The backup set's record (backup-set.json) is damaged" (never read as an older set, which would fail as a wrong
passphrase). Spine refuses parameters it cannot read. The set is then written to a restic repository on the
drive, checked, and the local copy deleted. A failed set is deleted; it is never a recovery point. A set left `creating` by a backup that
ended midway (a power cut) is deleted by the next backup, before it writes anything. One whose store to the drive
never finished is complete (its record already says `completed`, which restic reads; `sets/<id>.storing` marks it
from just before the store until its local copy is gone) and may be the only complete copy of that backup, so it
goes only when a later set that holds what it holds is safe: written, and stored on the drive when it was made for
one. The same holds when the store ends without Spine's answer (Spine restarted under it, as a System update may
do: a store holds only the backup operation lock; its socket was not there or refused at that moment; or it did
not answer within the step's limit; all three are a `SpineTransportError` of the Spine client): the backup fails, but the set is kept as such a set instead of
being deleted as a failed one (since 0.6.15; a store that Spine refuses, or that fails on the drive, still deletes
it). Every set holds the core, so "holds" means each of the kept set's apps that is still installed (its
`backup-set.json` lists them) and each of its shared folders still on the box (kept when Incus can't be read); a set of fewer apps (a scheduled backup of the apps that are due, a selection, a
set that skipped an app with an unfinished update) leaves it alone (the first cut let any successful set delete
it, and with it the only complete copy of the other apps). A backup that fails
keeps it (before that, it was deleted before anything was written, and a backup that then failed left no complete
copy). Of several such sets, one that a newer one of them holds goes when the next backup starts, and so does one
whose record is missing or does not say `completed` (not a recovery point). Until such a backup succeeds it takes
a whole backup's space on
Data; `rm -rf /var/lib/youeye/backups/sets/<id> /var/lib/youeye/backups/sets/<id>.storing` removes it by hand. A
completed set without the marker (made without a drive, or a pre-restore backup the drive
could not take) is a local recovery point and stays. The set records
the source's identity (`youeye.backup.source.v1`, `lib/backup/compatibility.ts`): runtime kind, image, Spine, the
State/Data schema versions and, since 0.6.12, the installed releases as `release` (YouEye), `control_panel` and `ui`
(the YouEye release with each part's own git tree) and `pointer` (its product release), each `{version, line,
sequence, source_tree}`. The older build-name fields (`control_panel_version`, `ui_version`, `pointer_version`) are
still written next to them until the Release cleanup. A backup shows the YouEye release version it was made by.

**Schedule.** `POST /api/backup/media` with `action: schedule`: daily or weekly at a time (default 03:00), each app
daily or weekly. The CP checks every minute whether a backup is due. `action: schedule, enabled: false` turns it
off. A backup that failed is tried again after 30 minutes. One that did not fit on the drive (Spine's 507) waits for the
next time of day the schedule names, because each try writes the whole set to the box first; it is tried sooner when the drive has 1 GiB
more room than when it failed (`free_bytes` of `GET /api/backup/media`), was taken out and put back, or another drive, other apps,
other folders or another time were chosen. A last run more than a day ahead of the clock was saved while the clock was
wrong and counts as none. A manual backup: `POST /api/backup/core` with the key, the drive and the app IDs. The drive
keeps the automatic backups of the last 7 days, 4 weeks and 6 months; Spine removes the older ones before it writes a new
one, and never a manual one ([spine.md](spine.md), "Which automatic recovery points stay on the drive"). When it could
not remove them, the backup still counts as done and the schedule's `lastError`, which Settings → Backup shows, says why until a later
automatic backup succeeds.

**The Shared folders choice** (Settings → Backup, under the apps; `POST /api/backup/media` with `action:
shared-folders, enabled`) is `sharedFolders` in Spine's backup config (`youeye.yaml` `backup.shared_folders`). The
switch lists each shared folder with its size and the apps that use it, and says they can be large. New boxes start
with no value, which reads as off. While there is none, the Control Panel looks once per drive and Control Panel
start (and again before a scheduled backup) at the recovery points of each backup drive it sees and at the local
completed sets: when a point made before 0.6.22 (no `sharedFolders`) lists an app that mounts a shared folder
on this box, its backups already held that folder, and it writes `sharedFolders: true` so they keep doing so. The
owner's switch writes true or false and ends that rule; `schedule` and every other writer keep the value (the
writers of the backup config take turns, `backup-config.ts`).

**The Home folders choice** (Settings → Backup, under Shared folders; `POST /api/backup/media` with `action:
home-folders, enabled` (a boolean)) is `homeFolders` in Spine's backup config (`youeye.yaml` `backup.home_folders`).
It is off until the owner turns it on (no value reads as off, and nothing turns it on by itself): Homes can be large,
and they hold each person's own files. `schedule` and every other writer keep the value. The Control Panel keeps a
copy of the choice in `/var/lib/youeye/config/backup-home-folders.json`: an older Spine (a box fallen back to its
previous slot) drops the field when it writes its config, so a config without it takes the copy's value (a backup,
Settings → Backup, the scheduler's inventory check) and puts it back into Spine's config.

**Restore** (`POST /api/backup/restore`, admin) needs:

- the drive (`mediaId`) and the recovery point (`backupId`) on it;
- the recovery key;
- `confirm: true` and a fresh `operationId` (UUID v4);
- `restoreCore: true` and/or `appIds`, and/or `sharedFolders` (the shared folders to restore, by name), and/or
  `homeFolders` (the Homes to restore, by person; only people the point's `home_folders` lists).

Rules:

- The recovery point must be compatible: same runtime kind, not made by a newer System (higher State or Data
  schema), and not made by a newer Control Panel, UI or Pointer. Releases are compared by line and sequence (the
  same git tree is the same software); a backup from before 0.6.12 has build names only and is compared by line,
  and within one line by the old build rule only between two dev build names. Update the box first in that case
  (`compatibility.ts`).
- **Platform restore** (`restoreCore`, `full-restore.ts`) first runs the checks that can refuse it (below), then
  makes a pre-restore backup of the current box, then restores the core (settings, secrets, databases, Caddy,
  Pi-hole) and the chosen apps, and restarts the CP.
  - **Apps.** The chosen apps (`appIds`, possibly none) are replaced by their archives: removed, then reinstalled.
    Every other installed app is kept and is never removed, by the restore or by its rollback. A kept app is
    stopped while the core is replaced, then its service credential is reconciled and it is started again if it
    was running. An installed app the backup's core does not know (installed or reinstalled after the backup) can't
    be kept: the restore refuses before it changes anything ("Retained `<app>` requires a matching core identity or
    its app archive"). An app in the backup that is neither chosen nor installed stays absent, and what the
    restored core recorded for it (route, sign-in client, DNS) is removed.
  - **App networks.** The backup's `/var/lib/youeye/networks` is never applied. The allocator (`ipam.json`)
    describes the bridges on the box now: kept apps keep their `yeapp<N>` bridge and subnet, a removed app's lease
    was released with it, and a restored app gets a network like any install (the lowest free bridge and subnet,
    which can differ from the ones in the backup; nothing else in a backup refers to them). A lease still held by
    an app that is not installed is released before the app is reinstalled.
  - **YouEye ID sign-in.** The apps' YouEye ID clients are rows of the restored `youeye` database. A kept app
    still holds the client secret it was given last, so its client row (secret, redirect addresses, scopes, role
    claim) is read before the databases are replaced and written back after: the box's own client, not the
    backup's. Nothing changes inside the app and no setup file runs. (A restored app is reinstalled and gets a new
    client. Forward-auth sign-in has no client.) The rollback of a failed restore writes back the same rows.
  - **AI Settings.** Pointer's database comes back from the backup, and Pointer keeps only the hashes of the app keys
    it issued. A kept app still holds the key it was given last, so after its credential is reconciled its AI
    connection is checked against Pointer (`reconcileKeptManagedAI` in `managed-ai.ts`): when Pointer still has that
    key, the model group (while it still has models) and the enabled state the owner chose since the backup are
    applied again; when it does not (AI connected
    after the backup), the backup's record is archived and the app gets a new connection for the same owner, in its
    group (or the owner's default group), in the state it had, with a new key written into it. When that is not
    possible (Pointer not ready, the owner or every model group gone), the restore still finishes and its log asks
    the owner to connect the app's AI again.
  - **App service credentials.** The dashboard's credential table comes back with its database; the Control
    Panel's credential store is outside every restored volume. A kept app is reconciled, a restored app gets a new
    credential, and every other app either side knows is revoked at one revision on both sides, so that it can be
    installed again later ([app-service-credentials.md](app-service-credentials.md#restore)).
  - **Failure.** A restore refused before it changed anything is not rolled back ("Restore refused, nothing on the
    server was changed"); the refusing checks run before the pre-restore backup is made. An app that cannot be
    restored does not stop the apps after it: they are restored, and the restore then fails naming every app
    that did not come back (the same in the rollback). Otherwise the rollback is a restore of the same kind from
    the pre-restore backup: the apps that were being replaced come back from it, an app the failed restore added is removed, the core services
    it left stopped are started, and the kept apps are reconciled and started. A rollback that fails is run once
    more from where it stopped. If that fails too, the kept apps are still installed (see
    [troubleshooting.md](troubleshooting.md#a-restore-failed)), the message gives the rollback's own error, and
    the pre-restore backup is written to the backup drive as a recovery point (it stays in
    `/var/lib/youeye/backups/sets/<id>` only when the drive cannot take it).
  - **Core services.** The restore stops Caddy, Pi-hole, the dashboard and Pointer while it replaces their data
    and starts them again itself. From its first change to its end, rollback included, the watchdog does not start
    them and the health monitor does not report them as down (`holdContainersForOperation` in
    `lib/maintenance/container-maintenance.ts`; in memory only, so it ends with the Control Panel process). Each
    step of the restore and of the rollback is written to the Control Panel's log (`[restore] …`).
  - **YouEye AI's folder.** `/var/lib/youeye/pointer` comes back whole except its `etc` (the env file and the trust
    bundle `youeye-pointer` mounts), which stays this box's own (`keepBoxPointerFolder` in
    `lib/backup/pointer-folder.ts`): a backup from before 0.8.0 has none, and another box's holds that box's
    secrets. Pointer stays stopped until its folder is written again from the restored settings and it starts
    (`configurePointerForPlatform`: with the setup's runtime, or the `configure-pointer` step in place). If that
    fails in place, the restore still finishes, says so, and starts Pointer as it is.
- **App restore** (`app-restore.ts`) replaces one app: refusals first, then a rollback point of the installed app,
  uninstall, restore secrets and database, reinstall in restore mode, restore volumes, restart and health-check.
  Ownership and admission are checked against the current box; see [app-admission.md](app-admission.md). App service
  credentials are never taken from the archive ([app-service-credentials.md](app-service-credentials.md)).
  - **Refused before anything is removed.** Everything the reinstall would refuse is asked before the rollback point
    and the removal (`app-restore-preflight.ts`): the install's gate (an open critical Health issue of the box, a
    full system disk or a degraded pool, or of this app; the issues an install does not wait for, such as Pointer
    down, do not refuse), the YouEye version the backup's manifest needs, its storage declarations and a
    storage location other than `default`, for an app with a native runtime whether the archive carries it (from
    its `incus/recovery.json`), and for an app with managed AI whether Pointer answers and its model group is still
    there. A refusal reads "Restore of immich refused, nothing was changed: <issue> is
    open in Health. Fix it, or ignore it in Health, then restore again." The reinstall does not ask the gate a
    second time (`criticalIssuesChecked`, in memory only), so an issue raised while the restore runs does not
    stop it half way. Before, the gate was asked by the reinstall, after the app was removed, and the rollback was
    refused by the same issue: the restore ended with the app gone. A server restore asks the gate for each app
    it reinstalls, before its `checkOnly` answer and before its pre-restore backup ("Restore refused, nothing on
    the server was changed: … is open in Health, and this restore reinstalls immich. …"); a core-only restore
    reinstalls nothing and is not asked (it is one way back from such a state); its rollback is not refused.
  - **A slow app is not a failed restore.** After each container starts, its default route is repaired (as after
    an install on a home network), then each container that has a health check is waited for, in start order,
    with the manifest's own timeout, and the app's own health probe is asked up to three times. The progress says
    how long it took ("immich answered its health checks after 48 s"). Before, the app had a fixed 3 s and one probe of every app, and a restore of Immich on a 3 GB box failed
    and was rolled back while Immich was still starting. Caddy's root certificate is put into an app's containers
    with 15 s to read it and 60 s to write it, each tried once more after 5 s (`caddy-ca.ts`).
  - **`sso.yaml` after the database.** An app whose own database comes back from a dump (Immich's `pg_dumpall`)
    runs its `setup/sso.yaml` after the dump is loaded and the app is healthy: run before, the dump replaced what
    it had set (the restore reported sign-in set up, and YouEye ID sign-in did not work). An app on the shared
    database runs it in the reinstall as before. An app restored stopped runs once more after the dump, until its
    credential check stops it: its `sso.yaml` runs then, once it answers its health checks.
  - **A failed rollback keeps the app.** When the restore fails after the app was removed, it is reinstalled from
    its rollback point, tried twice. A rollback that brought the app back is never removed again, even when a later
    step of it (its health check, its connections) fails: the message says so and keeps the rollback point ("…
    immich is back from its state before the restore, but its health check failed: … Its state from before the
    restore is also kept in <archive>."). When both attempts fail before they removed the app the failed restore
    installed, that app stays as the restore left it, and the message says so. When both fail with the app gone, an
    error issue `app.<id>.restore-failed` opens in Health, naming the archive kept in
    `/var/lib/youeye/backups/.rollback`; the next install or restore of the app resolves it. A server restore's
    rollback keeps the apps it reinstalled in the same way: when those are all that failed, the rollback ends
    recovered (the kept apps are reopened, it is not run a second time, which would start by removing them), its
    message names those apps ("Some apps are back from their state before the restore, but not checked: …"), and
    the pre-restore backup is kept as a recovery point. When its last attempt fails, each app it was putting back
    that is not installed gets the same issue.
  - **A restore cut while it replaced the app (since 0.14).** A Control Panel restart can end a restore after it revoked
    the app's service credential and deleted a container; the record then says `removalForRestore`
    (`restoreUnfinished`, `src/lib/apps/unfinished-removal.ts`). Restoring the app again finishes that removal and
    puts the app in. The gate does not refuse it for the app's own network issue (`market.app-network.<app>`, whose missing container
    is what the cut left), and it makes no second copy of what is left: the one the cut restore made stays until a
    restore ends well. What the app had of AI Settings before the first try is noted beside that copy (`ai.json`),
    so the repeated restore keeps today's choices ([market.md](market.md), "AI Settings and a restored app"). Health ("The restore of `<app>` was cut off"), Settings → Apps and the CLI's start say to
    restore it again, not to remove it: a removal closes the access record that a restore of the app needs.
  - **What a failed restore leaves goes (since 0.14; `src/lib/backup/leftovers.ts`).** The copies in
    `/var/lib/youeye/backups/.rollback` (folders `app-<id>-<time>-<random>`) of an app are deleted once a restore of that app
    ended well (its own, or a server restore that brought it back), and when an admin removes the app with its data.
    A plain install leaves them: it starts empty, so the copy may be the only one. The app id must match exactly
    (`note` never takes a copy of `note-pro`). Settings → Backup lists what is there (app, date, size) with
    **Remove**, which asks first (`GET`/`POST /api/backup/restore-copies`, admin). While a backup or restore runs, its own
    copy may be in use: the list is empty with `running`, and Remove answers 409 `busy`. A "not enough free space" refusal of a backup or restore adds what
    those copies take and where they are removed. Unpacked archives in `/var/lib/youeye/backups/.staging/restore` and
    `…/create` that a cut-off run left are deleted 16 minutes after the Control Panel starts and once a day, when no
    backup or restore runs here or in Spine and nothing in them changed for 15 minutes; the sweep never follows a
    link or leaves its own disk.
  - **Shared folders stay as they are.** An app archive made before 0.6.22 still holds the app's shared
    folders. When the box has the folder, that copy never comes back with the app: Spine's Incus prepare imports
    only a volume that is not there, and a folder the box keeps on another storage location than the archive's is
    left out by name (`exclude_volumes`). The progress says so ("The shared folder media is not restored with
    qbittorrent; pick it under Shared folders to restore it"). When the box has lost the folder (a new box, or the
    folder was deleted), the app's copy is the only one, so it comes back as before ("…is not on this box, so it
    comes back from the backup of qbittorrent"). An older Spine (the other boot slot) reads its requests strictly
    and refuses `exclude_volumes`: that restore stops before it changes anything ("This system's backup service
    cannot leave the shared folder … out of the restore of …"); one whose answer still names an excluded volume
    stops before it applies any volume and deletes what the prepare made. The same holds for the apps of a
    platform restore.
  - The reinstall does not run `setup/install.yaml`: the app's first-run state is in the restored data. It runs
    `setup/sso.yaml` when sign-in is on, and a failure there is reported without failing the restore
    ([app-manifest.md](app-manifest.md#setup-files-setupyaml)).
  - **Connections** (since 0.6.21; before, `GET /api/bridges` was empty afterwards and the household
    approved them again). The app's backup carries its approved connections (`connections.json`, both ways: the
    app as the consumer and as the target). The restore takes those and the ones the box has before it removes the
    app; the removal runs no connect file's `remove:` steps, so the other app keeps its settings. Once the restored
    app is healthy, each connection is approved again for its original approver and activated (its record, ACL
    grant and connection NIC, and the consumer's connect file, `connectApps`). One whose target is not installed
    waits and is wired when the target is installed or restored; one whose other app is installed but stopped is
    approved and wired when that app starts (the progress says "it is set up when <app> starts"; a stopped
    consumer gets its connection NIC and ACL at once, up when it starts); one whose consumer is not installed is left to
    the consumer's own restore; one that fails is named in the restore's progress and does not fail the restore. A restored connection is
    not listed among the suggestions waiting for approval.
    A backup made before 0.6.21 has no `connections.json`: only the box's connections come back.
  - When the reinstall fails, the secrets (`/var/lib/youeye/app-<id>`) and the shared database and role the
    restore had put in place are removed again, so the app can be restored or installed afterwards. The data is
    still in the archive.
  - With several apps and no core (`restoreCore` false), an app that cannot be restored does not stop the apps
    after it; the request fails at the end with "Failed to restore `<app>`: …" for each and "(restored: …)".
- **Shared folder restore** (`shared-restore.ts`), only for the folders picked in `sharedFolders`, alone or with apps
  and the core. Settings → Backup's restore dialog lists what the point can give back: its `shared_folders`, or
  for a point made before, the shared folders its apps use on this box now, each marked as coming from that app's
  backup; each names the apps that are stopped while it is restored (`/api/backup/core` answers them per point as
  `sharedFolders`, with `onBox: false` for one the box does not have now). Those the box has start unticked; one it
  does not have starts ticked, marked "not on this server now: picked for you". The copy is the set's own `youeye/shared/<group>/` archive or, for a
  set made before, the first archive of an app that uses the folder here whose `install.json` lists it. Every
  picked copy is decrypted and checked first: a set that holds none of a picked folder, or a copy whose archive
  needs more room than Data has free (three times the archive and 1 GB), is refused before anything changes. A
  folder an unfinished app update holds (its volume reserved in the update journal) is refused too. After the apps and the core, for each folder the apps that mount it are stopped and held from the
  watchdog, and Spine (`POST /api/backup/shared/restore`, `spine/internal/backup/shared_restore.go`) imports the
  copy under a one-use name, gives it the box's current share identity (never the backup's), takes the stopped
  instances' disk devices off, renames the live folder to `ye-replaced-<random>` and the copy to its name, reads it
  back, puts the devices back, and only then deletes the old folder. Any failure before that puts the live folder,
  its name and the devices back and deletes the copy. Spine writes the swap down first
  (`/var/lib/youeye/backups/.shared-restore/<group>.json`: the folder's moved name and the devices it took off),
  so a Spine that stops halfway (a crash, a restart, power lost) leaves nothing under a one-use name: the next start
  of Spine, or the next restore of that folder, finishes a swap whose copy had read back (devices on, old folder
  deleted) and undoes any other (live folder back under its name, devices back). The apps that were running start
  again either way, except after a failure that left an app without its device on the folder: that app stays off,
  and the restore says the folder's files are kept whole and put back at the next restore of the folder or the next
  start of the system service. Devices on one folder of the space (`ye-shared-media/media/movies`) are taken off and
  put back like those on the whole of it, each with its own source. Before an app starts again, the household folders it
  mounts are made in the restored copy, which may be older than they are; an app whose folder is a link or a file there
  stays off, and the restore names it with the reason. A shared folder that fails after the apps and the core rolls nothing back: the
  restore fails saying the rest was restored and that folder is as it was. A restored folder is another volume:
  Spine stops and forgets the folder's household access pass before the swap and imports the copy without the
  household access marker (a folder its owner took access off keeps `removed`), and once the apps run again the
  Control Panel asks for the pass again, so the restored files get household access too (or have it taken off) ([market.md](market.md#household-access)); that never fails
  the restore.
- **Home restore** (`home-restore.ts`), only for the Homes picked in `homeFolders`, alone or with the rest, after
  the shared folders. The restore dialog lists the point's `home_folders` by the person's name (from the box's
  Homes, then its YouEye ID users; "a removed person" when neither knows them; `/api/backup/core` answers them per
  point as `homeFolders: [{person, name, onBox}]`). None starts ticked, not even one the box does not have now
  (marked "not on this server now"): a Home may have been deleted on purpose. Each picked copy is the set's newest
  `youeye/home/<person>/` archive; it is decrypted and checked first (its `recovery.json` and `home-meta.json` name
  that person), and a point without it, or a copy that needs more room than Data has free (three times the archive
  and 1 GB), is refused before anything changes. Then, for each Home: Drive is held from its keeper and the
  watchdog, the keeper's lock waits for a pass (and its container work) that runs now. The restored Home gets the
  person's live Home's uid; with no live Home, the backup's uid when no other Home (or Home set aside) has it, else
  the lowest free one, and Drive gives the files to that uid ([drive.md](drive.md#homes)). Drive is stopped, and Spine (`POST /api/backup/home/restore` with `{staging_dir, pool,
  person, drive_uid}`, `spine/internal/backup/home_restore.go`) swaps the copy in the way it does a shared folder
  (one-use name, the live Home renamed to `ye-replaced-<random>`, read back, then the old one deleted; written down
  first in `/var/lib/youeye/backups/.home-restore/<person>.json`, so a Spine that stops halfway finishes or undoes
  it at its next start). Spine refuses a copy that is not a Home or not that person's, and a request without `drive_uid`; it sets the
  restored Home's `user.youeye.drive_uid` to the uid asked; the
  restored Home keeps the backup's limit and the live Home's mark for deletion with its person (none when there is
  no live Home). Drive starts again, also after a failure, and the keeper is asked for a pass, which mounts the
  Homes as the people are now. A Home that fails rolls nothing back: the restore fails naming it, saying it is as
  it was (or that its files are kept whole and put back at the next restore or start of the system service).
- Progress streams as SSE; the result is kept in `/var/lib/youeye/backups/.restore-status/<operationId>.json`.
  Only one backup or restore runs at a time (a kernel lock).

The setup wizard can also restore from a drive on a fresh box, the point's shared folders and Homes included; that
path is in [setup-readiness.md](setup-readiness.md).

**A drive whose list of recovery points can't be read** (a power cut right after a backup left it empty on an older
release, an older release shortened it to its newest point, or it is damaged; Spine's side is in [spine.md](spine.md))
is never shown as an empty or a short drive
(`lib/backup/drive-recovery-list.ts`). `GET /api/backup/core` and the setup wizard's `GET /api/setup/restore` name it in
`unreadableDrives`, and the screen asks for the recovery key: Settings → Backup with `POST /api/backup/media`
(`action: read-drive`, `mediaId`, `passphrase` or `useStoredPassphrase: true` when automatic backups keep it), the
setup wizard with `POST /api/setup/restore/drive` (`mediaId`, `passphrase`; the claimed setup owner, before setup
completes). Both take the backup operation lock (409 `busy` while a backup or restore runs) and call Spine's catalog
rebuild, which reads every point back from the drive and writes the list again; a key that does not open the drive
answers 422 `wrong-key`. The next backup to that drive does the same read-back by itself. Points read back are marked
"Found on the drive" (`foundOnDrive`, from the catalog's `rebuilt_at`), and until the next backup to the drive checks
them, "Checked at the next backup to this drive" instead of a verified time. A drive with an unreadable list also
counts as backups set up, so Settings asks for the existing key, never a new one.

## The dashboard

The dashboard (`ui/`, container `youeye-ui`) is a separate Next.js app on the main domain. The CP deploys it,
creates its YouEye ID client and pushes data to it over the authenticated UI bridge (`/api/ui-bridge/*` on the
dashboard). Its home page holds widgets: server name, greeting, clock, bookmarks, and widgets from installed native
apps (`ui/src/components/widgets/`), on the person's wallpaper ([home.md](home.md)). It also has the Timeline ([timeline-collection.md](timeline-collection.md)),
notifications and an app drawer, and works as an installable web app.

### The home: pages, guides and the phone's sizes

- **Desktop pages.** Each widget row has a `page` (0 is the first; the column is added with a default of 0, so a
  layout saved before pages is one page). Saving closes up gaps: a page left empty goes and the pages after it
  move up (`closeUpPages` in `ui/src/lib/hooks/home-pages.mjs`, also run by `parseWidgetLayout` on the server).
  `DesktopHome` (`ui/src/components/dashboard/desktop-home.tsx`) draws the pages side by side and turns them with
  the side arrows (a + on the last page adds an empty one), the arrow, Page and Home/End keys, one page per
  sideways trackpad gesture (a 450 ms lock), or a drag on an empty spot that settles with the motion package's
  push spring. The page in view is kept per device and account in `localStorage` (`youeye:home:page:<user>`). A save sent without pages (a tab open since before them) keeps each widget on its saved page, matched by its home key. In edit mode a widget
  held at the screen's side for 0.6 s moves to the page beyond (carried right, it arrives just past an open gallery); empty pages go when editing ends.
- **Guides.** A moved or resized widget snaps within 8 px to the page's edges and centre, to the edges and centres
  of the widgets on its page, and to a 16 px gap beside one (`snapMove`, `snapResize` and `nudge` in
  `ui/src/lib/hooks/widget-guides.mjs`); Alt places freely. A focused widget moves 10 px with the arrows and
  resizes with Shift and the arrows.
- **Phone sizes.** The phone's home has its own layout (`ui/src/lib/phone-home.ts`). A widget's left, right and
  bottom sides and its corner resize it to the nearest size it comes in (`sizeFromTravel`; a side counts its own
  direction four times); the left side keeps the right edge where it is.
- **Motion on the phone.** Everything that moves uses `@youeye/motion` (`packages/motion`: the feel's springs,
  Reduce Motion, FLIP, release velocity), on `transform` and `opacity` only. The pager follows the finger and a
  release settles with the push spring at the finger's speed; the dots' marker follows the scroll each frame
  (`markerOffset`). A press shrinks an app or a tile to 0.94 at once and lets go past 10 px. In Edit home every
  change of layout (a tile making room, a page carry, a resize, × taking a tile off) is one FLIP with the reflow
  spring from where each tile is drawn at that moment (`flipOffset`), a held tile lifts with the lift spring (apps
  1.12, widgets 1.04), and once a hold has fired the document's `touchmove` is cancelled (nothing scrolls) and the
  click after it is swallowed for 400 ms. A tap on an app (the home, the drawer, All apps) grows an overlay from
  its icon with the app spring while the browser opens the app, and leaves `{ app, page, time }` in
  `sessionStorage` (`ui/src/lib/app-launch.ts`); back on the home within 10 minutes a cover goes up as the home
  mounts (before its apps have loaded) and shrinks into the icon once that is found on the page in view, else it
  fades (`returnMotion`; after 800 ms without the icon). The drawer embedded in Settings, the Market and native apps
  opens apps as before and leaves no note. The phone's sheets (both `bottom-sheet.tsx`, through `useSheetMotion` in
  `packages/motion/react.ts`, rules in `sheet.ts`) rise with the sheet spring and the backdrop's dimming follows
  them; a drag down from the handle or title follows 1:1 and resists upwards; a touch drag from the list does the
  same only while the list is at its top (a list scrolled down scrolls, and a touch something in the list takes
  first, such as a held icon, never moves the sheet); let go past a third or with a flick faster than 500 px/s and
  it closes at the finger's speed, else it springs back; a new touch catches it mid-way. The Control Panel's
  `flush` sheet (the app list's frame) drags from its handle and title only. Escape, the backdrop and Close slide
  it away; taps reach the page behind while it goes. The dashboard's tabs (`BarTab` through `TransitionLink`) cross-fade inside
  `document.startViewTransition`, and the dashboard and Settings both opt into `@view-transition` with the same
  160 ms fade (150 ms with Reduce Motion). In the installed app at a phone's width the document never
  rubber-bands. With Reduce Motion nothing grows, shrinks, slides or springs; fades stay.

### Apps: the drawer and All apps

Each person arranges their apps twice, and the two never change each other:

- **The drawer** (the header's apps button, `/embed/drawer`) holds only what the person pins: apps and All apps
  folders, in the order they put them (`user_drawer_pins`: kind `app` or `folder`, the id, a position). Pinning and
  unpinning happen in the drawer, in All apps and after an install; a pin of an app the person can no longer use, or
  of a folder that is gone, is not shown (it stays stored, so the app comes back pinned when the person may use it
  again). Edit also sets the drawer's columns (2 to 6) and icon size (`PUT /api/v1/apps/drawer/prefs`). The panel
  opens at that size: the frame reads the pins and these settings while it waits hidden, and is first drawn once both
  are there (or after 1.5 s, with placeholder tiles), so the open never starts at the default size and snaps; a size
  that changes while it is open (saved on another device) moves width and height together. On a phone
  the Control Panel and the native apps show the drawer in a sheet (`/embed/drawer?surface=sheet`), whose All apps
  opens in the same sheet with Back to the drawer. An empty drawer suggests up to four apps.
  Drive comes first when the person has it. The rest are the apps the household opens most (`user_app_opens`, one
  count per person and app, added by `POST /api/v1/apps/<id>/opened` from the dashboard's own pages; another origin
  gets `403`), ties by name, then the first apps of All apps. Ctrl+K (Cmd+K on a Mac) opens the drawer with the
  cursor in its search from the dashboard, Settings and the native apps.
- **All apps** (`/embed/launcher`) is one grid of apps and folders the person orders by dragging; dropping one app
  onto another makes a folder of the two, named after their Market category when they share one
  (`user_app_config` order and folder, `user_launcher_folders`). Every host (the dashboard's header and phone bar,
  Settings, the native apps) shows it in a full-window transparent frame, where the page draws it as a floating box
  in the drawer's material with a light dim around it: below the host's header on a computer and a tablet, over the
  phone bar on a phone. A click on the dim, Escape or the close button closes it; an open folder and the message
  with Undo stay inside the box. In a phone's drawer sheet (`?surface=sheet`) it opens in the sheet instead.

**New apps.** An app installed from the Market (not a restore or an update) is marked new once, when it is first
registered (`apps.place_as_new`). The next time each person who may use it reads their apps, it lands at the start
of their All apps with a New dot, which goes once they open it; apps installed together as a bundle (the Market's
bundles: the Control Panel registers each with the bundle's id and name) land together in one folder named after
the bundle, and a bundle app installed later joins that folder. It is never pinned by itself: the Market's install
done state, and each bundle row, offer **Pin to drawer** (the Control Panel's
`POST /api/ui-settings/apps/drawer/pin` with `{appId}` or `{bundleId}`, passed to the dashboard's bridge; a bundle
pins its folder, or its apps when the person has no folder for it). The placement runs in one transaction under a
lock per person (`getUserAppsWithConfig` in `ui/src/lib/db/queries/apps.ts`; the rules in
`ui/src/lib/apps/arrangement.ts`), so two tabs never place an app twice. Someone admitted to an app later finds it
the same way; a person added after the install finds it among their apps without a New dot.

**APIs.** `GET /api/v1/apps/drawer` answers `apps`, `folders`, `pins` and `suggestions`. For the apps that read the
version 1 fields: `pinned` and `visible` both mean "in the drawer"; `order` is the place in the drawer when pinned,
else in All apps; `launcher_order` is always the place in All apps. `PUT /api/v1/apps/drawer/pins` saves the whole
drawer (at most 500 pins, `400` for a malformed list; a pin of an app or folder the person does not have is left
out, and the answer is the drawer as saved).
`PUT /api/v1/apps/drawer/<id>` keeps working for older callers: `visible`/`pinned` pin or unpin, `order` moves the pin
(or the All apps place when it is not pinned). `PUT /api/v1/apps/launcher/layout` saves All apps and leaves the drawer
alone, except that a folder that is gone leaves it. Removing an app removes its pins, opens and arrangement for
everyone, and the folders it leaves empty. Removing it with its data kept (and a restore, or a failed one) keeps
them: its pins and a folder that holds it outlast later drawer and All apps saves, and it comes back where it was.

**The update to this release** removes the drawer's sections and its separate visibility (`user_drawer_sections`,
`user_app_config.visible` and `section_id`): every drawer starts empty and shows its suggestions until the person
pins something. All apps keeps its order and folders.

The dashboard keeps its own copy of the server name and title (`system_settings` in its database; see
[title-studio.md](title-studio.md)); YouEye ID (its name, sign-in, sign-out and error pages), the apps
(`YOUEYE_SITE_NAME`) and the CLI read `site_name` in `youeye.yaml`. Every rename goes through one path,
`lib/ui/server-name.ts`: Title Studio's save (`PUT /api/ui/branding`, when the design's name differs from
`youeye.yaml`'s), a reconfigure with `site_name` (or a Title Studio design alone, which takes the current name), and
the start-time sync below. It patches `youeye.yaml` (`site_name`, and YouEye ID's own name `identity.name`, its
sign-in page title, while it is still the `<old name> ID` setup gave it; a name the owner chose for YouEye ID stays),
then writes the dashboard through its branding bridge
(`PUT /api/ui-bridge/branding`, `lib/ui/site-name.ts`; a saved design takes the new name, so the title shows it).
When the dashboard does not take it (a stale revision, `409`; a design it refuses; unreachable), `youeye.yaml` gets
its old names back and the rename is an error, never "done"; a write that got no answer is first watched for 45 s,
since the dashboard may still commit it, and a name it took stays. Renames run one at a time. Then YouEye ID follows by itself (it reads the settings
per request, cached 5 s), `settings.changed` goes out and the apps whose containers do not hold the new
`YOUEYE_SITE_NAME` get it with a restart (`propagateSettingsToApps`; after Title Studio's answer, in the
background; in a reconfigure, its step 11c, after the URL steps). A name both places hold writes nothing and
restarts no app. A reconfigure's failure is its step's: the rest of the change is applied, then it ends with the
error. Reconfigure refuses a `site_name` that is not 1 to 64 characters (code points) with 400 before applying
anything, as Title Studio's save does: a saved Title Studio design carries the name and the dashboard refuses a
longer one. Setup writes both itself (`lib/ui/setup-branding.ts`, or the bridge for a body without a design). The
dashboard's own `PUT /api/v1/branding` refuses a new name (`409`): it cannot write `youeye.yaml`.

Releases before this one renamed the server in Title Studio in the dashboard alone, and older ones used a psql
command with only `"` escaped, so a reconfigured name with a `'` (`Bob's Box`) never reached the dashboard although
the step said done. So once, at the first start after the update, a box whose two names differ gets one
(`syncServerNameOnce`, in the background, retried until the dashboard answers): the dashboard's saved Title Studio
name is the owner's last, and `youeye.yaml`, YouEye ID and the apps take it. `youeye.yaml`'s name goes to the
dashboard instead when the dashboard holds no saved Title Studio design with its name (its database new or
restored), or for that lost write, told by both of its marks: the `youeye.yaml` name has a `'` or a `\`, and YouEye
ID's name (`identity.name`) is still the `<dashboard name> ID` setup gave it, which that reconfigure never changed.
A box set up as `Bob's Box` and renamed later in an older Title Studio has YouEye ID's `Bob's Box ID` and keeps
the dashboard's name. A name the dashboard cannot take never wins.
Both go through the rename path. The marker `/var/lib/youeye/control/server-name-synced` ends it; after that every
rename keeps the two in step and no start-time sync is needed.

The dashboard reads a setting's value decoded once (`settingValue` in
`ui/src/db/schema.ts`): with drizzle's `jsonb()` a name that is itself JSON text (`"Quoted"`, `2024`) came back
changed, though it was saved as typed.

## Troubleshooting

- `youeye deploy --resume` re-runs the reconcile job without replacing containers.
- CP logs: `youeye logs control`; YouEye ID's: `youeye logs id` (the containers' console output; their images have no
  journald and no shell).
- The CP answers on the host at `http://127.0.0.1:3000` even when Caddy is down.
- System Health (Settings → System → Health) lists open issues with their repair actions.
