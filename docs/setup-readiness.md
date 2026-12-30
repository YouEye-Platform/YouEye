# Setup readiness and interrupted setup

The setup wizard (`control-panel/src/app/setup/`, `app/api/setup/*`) changes the whole box: domain, TLS, Caddy,
DNS, Pointer, the Control Panel's and dashboard's YouEye ID clients, or a restore from a backup drive. This page
explains what setup checks before it changes anything, and how it survives a lost browser or a crash.

## Readiness check

Setup does not offer a System update. Before any setup or restore effect it checks that the installed System is
settled (`lib/setup/readiness.ts`, `assertSetupReadiness`):

- Spine's core status (`youeye.core-status.v1`) is managed and has an installed, machine-bound release receipt;
- the Control Panel's component manifest digest equals the installed receipt's `manifest_sha256`;
- there is no update transaction, or the last one is complete (`committed`, `rolled-back` or `cancelled`).

The receipt is the record from install or the last update (`payload_observation: not-observed`); this is not a
fresh scan of the installed files or a health check. If the check fails, setup stops with Retry and recovery
guidance: finish or recover the update first (see [releases.md](releases.md)).

## One setup operation at a time

Setup and restore effects run inside `withSetupMutation` (`lib/setup/lifecycle.ts`):

- they hold the shared platform lifecycle lock (the same one app updates use) and a setup lock
  (`setup-operation.flock`) for the whole asynchronous operation;
- they write a marker `setup-operation.json` (`youeye.setup-lifecycle/1`) in the app-update journal directory
  (`/var/lib/youeye/state/app-updates`). It holds only the owner, the kind (`setup` or `restore`) and the operation
  ID; it is written with fsync and mode `0600`;
- only the same owner, kind and operation ID can continue a marked operation. A different request is refused with
  "An unfinished setup operation must be resumed before another can start";
- successful work removes the marker. A failed restore keeps it;
- a System update checkpoint is refused while a marker exists or cannot be read.

Process loss releases the locks (they are kernel locks) but keeps the marker and journals.

## Setup progress

Setup streams its steps over Server-Sent Events. Steps that must be done: `config`, `caddy`, `names` (YouEye Names
only; "not used" otherwise), `dns`, `ai`, `sso_control`, `sso_ui`. `config` runs first, then `caddy`; then `names`,
`dns`, `ai`, `sso_control` and `sso_ui` run **at the same time** (`runSetupStepsTogether` in
`lib/setup/provisioning-steps.ts`), each with its own record and error, and `finalize` waits for all. Caddy writes
are serialized (`withCaddyMutation`), because Caddy refuses overlapping writes. Each step's start and finish are in
`setup_step_times` in `youeye.yaml`. Retrying one step cannot finish a setup whose other steps are unfinished.

A restart during provisioning (steps recorded, none failed) reopens the wizard at provisioning with the saved
choices; only unfinished steps run again. A setup cookie whose owner is no longer this box's owner (the box was
reset) is cleared and the browser goes back to claim/sign-in.

If the stream breaks or ends without completion, the browser does not submit setup again. It reads
`GET /api/setup/status` (admin session), which returns each step's state and `pending`, `error` or `complete`.
Complete needs all three: `setup_completed` in `youeye.yaml`, the identity setup finished, and no setup marker. A
saved config alone is not proof. Unreadable evidence returns `503` and never means "done".

Setup ends by asking Spine to restart the Control Panel (to load the new SSO environment). The browser then waits
for readiness; a timeout there is an error, and retrying only repeats that wait. Spine makes the restart when no app
or platform work runs: an app install started right after setup delays it until the install ends. Caddy holds
requests to the Control Panel through it (since 0.6.18) instead of answering 502.

## Restore during setup

A fresh box can be set up from a backup drive (`POST /api/setup/restore`; `lib/setup/restore-recovery.ts`):

- The restore journal is `/var/lib/youeye/backups/.setup-restore/` (`youeye.setup-restore/1`). It binds the owner,
  browser session, machine credential digest, operation UUID, drive, recovery point, selected apps and a
  fingerprint of the encrypted input.
- `GET /api/setup/restore` (no `operationId`) lists the attached drives' recovery points and, in
  `unreadableDrives`, the drives whose list of recovery points can't be read or lacks some (lost or damaged, e.g. by a power cut).
  The wizard says so and offers "Read the drive" once the recovery key is typed: `POST /api/setup/restore/drive`
  (`mediaId`, `passphrase`) reads the points back from the drive, writes its list again and answers them as the
  wizard offers them (`foundOnDrive: true`; 422 `wrong-key`, 409 `busy`). See [control-panel.md](control-panel.md)
  (Backups).
- New requests use `action: start` (the default). Only `action: resume` with the same operation UUID, drive,
  recovery point, app selection and recovery key (in the body) continues retained work. Both need the claimed
  owner's session and CSRF token.
- `GET /api/setup/restore?operationId=<uuid>` (no-store) returns `status`, `phase`, `active`, `recovery`,
  `messageCode`, `message`, the original `mediaId`, `backupId` and `appIds`, and `sharedFoldersNotRestored`
  (`[{ group, reason }]`, empty when every shared folder came back; since 0.6.22), and `homeFoldersNotRestored`
  (`[{ person, reason }]`, only when a Home did not come back) and `appsWithAIOff` (app ids, only when an app came back
  with its AI off; since 0.14.0).
  - A running operation reports `status: running`, `recovery: none`; keep polling.
  - An interrupted one reports `status: failed` with `recovery: resume`, `finalize` or `operator-required`.
- The apps picked during setup go before the recovery point is read, and once more before setup counts as done, so
  the box gets the backup's apps and no others (see [control-panel.md](control-panel.md), "Apps picked during setup").
- A wrong recovery key fails validation and can be resumed with the right key.
- Each retry re-imports the recovery point from the drive (an old import is moved aside first, so changed bytes
  on the drive are never hidden) and skips completed steps.
- After the apps, the restore gives back every shared folder the recovery point holds its own copy of
  (`youeye/shared/<group>/`, listed in `backup-set.json` `sharedFolders`), as its own step
  (`shared-folders`). Each copy is decrypted and checked first, then swapped in as on Settings → Backup. A point
  made before shared folders had their own copy holds them inside its apps' archives, so they came back with the
  apps. A folder that can't be restored (no room on Data, no readable copy, a failed swap) never holds up setup:
  the restore goes on and completes, that folder stays as the app installs made it (empty), and the journal keeps it
  with a reason code (`sharedFoldersNotRestored`: `no-space`, `no-copy` or `failed`; the log has the same). The
  wizard names each one and waits for Continue; the owner restores it later from Settings → Backup, where it can be
  picked. Anything that stops one folder, the installed-app list unreadable included, counts against that folder
  (`failed`). Only a stop of the step itself (the journal unwritable, the service stopped) leaves it unfinished, and
  `resume` runs it again, skipping the apps already restored.
- After the shared folders, the restore gives back every Home the recovery point holds (`youeye/home/<person>/`,
  listed in `backup-set.json` `homeFolders`), as its own step (`home-folders`), each swapped in as on Settings →
  Backup. Drive is held from its keeper from the core's restore on, so the keeper makes no empty Home (with an owner
  uid of its own) before the people's Homes are back. A Home that can't be restored never holds up setup either: it
  is kept in the journal with a reason code (`homeFoldersNotRestored`: `no-space`, `no-copy` or `failed`), and the
  wizard says how many and waits for Continue; the owner restores it later from Settings → Backup.
- An app that YouEye AI could not connect again comes back with its AI off (see [market.md](market.md), "AI Settings and
  a restored app"). The wizard names it (`appsWithAIOff`) and waits for Continue; AI is turned on again in the app's AI
  settings.
- Finishing records completion before removing the marker and never re-applies a completed restore.
- A setup restore whose operation ID already has a normal backup-restore status is refused (`409`,
  `operator-required`).

**Operator-required.** If the journal shows partial app, volume, SQL or routing changes that cannot be
reconciled, or an import or restart whose outcome is unknown, `GET` still works, `resume` returns `409` with
`code: operator-required`, and the lock stays held. Resolve it with the appliance recovery tools before going on.
Changing IDs or deleting the marker is not a recovery.

## TLS during setup

Names enrollment and preview, ACME and certificate upload also take the shared lifecycle lock, and need readiness
when called from a setup session. Certificate changes take an exclusive TLS lock (`tls-operation.flock`,
`lib/acme/mutation.ts`); ACME work keeps it even when the HTTP request times out. An uploaded certificate is size
bounded and checked (key match, names, issuer signatures, validity) before it is stored or activated. If
activation fails, the previous proxy and stored certificate are put back; a failed put-back is reported as an
error. A valid chain does not prove that the browser trusts its issuer; setup checks the named origin from the
browser at the end.

## Title in setup

The wizard's title step uses Title Studio ([title-studio.md](title-studio.md)). It keeps the saved shared title and
its revision and sends that revision with each save, so a stale save is refused. Browser Back keeps the local
draft; a reload shows the saved design, not an unsaved draft.

## Tests

`control-panel/tests` cover receipt mismatch, damaged or unfinished state, lock contention, resuming a retained
operation and the System checkpoint refusal. They do not prove a first deploy, a physical restore or browser trust
of the box's origin; check those on a test VM.
