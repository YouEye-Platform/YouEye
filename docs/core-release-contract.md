# System release contract (`core-release.json`)

A YouEye System release is one document, `core-release.json`, plus the files it names. This page describes the
document and what a box does with it: install, check, update, recover. Channels, versions and promotion are in
[releases.md](releases.md).

Releases are unsigned for now. Integrity comes from SHA-256 plus HTTPS with normal certificate checks. Signing
returns before the public Release; the `authority` field is where it will attach.

| Code | Role |
|---|---|
| `scripts/assemble-core-release.py` | writes the document (since 0.6.13 without `build` and member `build_version`, `minimum_reader: 2`, `minimum_release` a line) |
| `releasecache/core_release.go` | the Go reader (`ParseCoreRelease`), used by Spine and the installer |
| `control-panel/src/lib/releases/core-release.ts` | the Control Panel reader; both parse `releasecache/testdata/core-release.json` |
| `spine/internal/systemupdate/core_*.go` | the update engine |
| `installer/scripts/install.sh`, `installer/internal/installer/` | install-time readers |

## The document

Schema `youeye.core-release.v1`. Top-level fields:

| Field | Meaning |
|---|---|
| `schema` | `youeye.core-release.v1` |
| `version` | the release name: `X.Y.Z-dev.N` on dev, `X.Y.Z-alpha.N`, `X.Y.Z-beta.N` or `X.Y.Z` after promotion. What the box shows; never compared |
| `build` | optional, old shape only (documents up to 0.6.12): the dev name of the build, equal to `version` on dev. Checked when present, used for nothing. Absent from 0.6.13 on |
| `tag` | `youeye-v<version>` |
| `source_tree` | the git tree the build came from (40 hex) |
| `sequence` | the build's publish time in Unix seconds, written once and kept by every promotion. With the line of `version` it orders releases ([releases.md](releases.md#ordering-line-then-sequence)) |
| `minimum_reader` | `1` in documents up to 0.6.12 (a 0.6.11 Control Panel accepts only 1); `2` from 0.6.13 |
| `authority` | `"digest"`; nothing else is accepted |
| `compatibility` | `state_min`/`state_max` (1), `data_min`/`data_max` (1), `minimum_release`, `capabilities` (must contain `core-release-v1`) |
| `members` | exactly one member per role, in dependency order |

`minimum_release` is a line (`0.6.12`): a box may install the document when its installed release's line is that
line or later (`MinimumReleaseMet` in `releasecache/order.go`). An old-shape value written as a build name
(`0.6.5-dev.2`) is read as its line. It comes from `.youeye/minimum-release` in the repository. It is not the image
floor: `appliance/recipe.json` `minimum_current_version` (written into `system-update-manifest.json` as
`minimum_current_image_version`) is an image identity that the A/B engine compares with image identities, and it
stays a build name.

**0.8.0 is installed, never updated to.** Its documents say `minimum_reader: 3` and `minimum_release` `0.8.0`, and
no stepping stone leads to them: their core parts are OCI images ([Core parts from images](#core-parts-from-images)),
which a box before them can't take by an update. The reader is what refuses every earlier box, whatever its line:
a build of 0.8.0 from before the OCI core (reader 2) meets `minimum_release` 0.8.0 but not the reader, so it never
starts applying one. An earlier box's check refuses the document and reports that no release of the channel can be
installed from its version (a reader-2 box: "needs reader 3"). From 0.8.0 on, a channel head refused by its `minimum_release` with no stone is a
`ReinstallError` (`releasecache/channel.go`): `youeye update core check` and Spine's check answer
`reinstall_required` with the release and the words to back up, install it from its installer and restore; Settings
→ System and Settings → Updates show them, and the nightly job installs nothing and holds nothing.

Each member has `role`, `source_tree`, `input_sha256`, optional `depends_on`, an `artifact` blob
`{name, sha256, size_bytes, release?}`, and in the old shape `build_version` (the dev name of the build the member's
file came from; optional, checked when present, used for nothing, absent from 0.6.13 on; a member a 0.6.13 or later
document reuses from an older-shape release comes over without it). The `appliance` member
also has a `build_inputs` blob (`build-inputs.json`); no other member may. `input_sha256` is the SHA-256 of the text
`youeye.core-member-input.v1\n<role>\n<source_tree>\n<artifact sha256>\n`.

The 13 roles, in document order:

| Role | File | Built by | Changes need a reboot |
|---|---|---|---|
| `installer` | `youeye-installer-linux-amd64` | image build | no (install time only) |
| `media` | `youeye-appliance-amd64.iso` | image build | no (install time only) |
| `appliance` | `appliance-manifest.json` | image build | yes |
| `system-update` | `system-update-manifest.json` | image build | no |
| `system-root` | `system-root.img.zst` | image build | yes |
| `system-a-uki`, `system-b-uki` | `system-a.efi`, `system-b.efi` | image build | yes |
| `system-updater` | `youeye-system-updater-linux-amd64` | image build | yes |
| `internal-recovery` | `internal-recovery.img.zst` | image build | yes |
| `recovery-uki` | `recovery.efi` | image build | yes |
| `spine` | `spine-linux-amd64` | Spine build | no (trial on State) |
| `cp` | `cp-standalone.tar` (depends on `spine`): the Control Panel's OCI image archive, which YouEye ID runs too | CP build | no |
| `ui` | `ui-standalone.tar` (depends on `cp`): the dashboard's OCI image archive | UI build | no |

The reboot column is the list in `spine/internal/systemupdate/core_journal.go`: a release whose `appliance`,
`system-root`, either system UKI, `system-updater`, `internal-recovery` or `recovery-uki` digest differs from the
installed one needs a host restart.

From 0.8.0 the `cp` and `ui` files are OCI image archives under the names above (the build checks the standalone
folder, makes `image.tar` from it and publishes only that: `.youeye/build/oci-image.sh`); earlier releases carried
the standalone folder itself.

### Parser rules

A reader must be able to read documents published years later, so `ParseCoreRelease` (Go) and `parseCoreRelease`
(Control Panel) are lenient where a later release may add things and strict where a mistake would matter:

- **Read first:** `schema` must be `youeye.core-release.v1`; a higher `minimum_reader` than this reader's
  (`CoreReleaseReader` and `RELEASE_READER`: 2 since 0.6.12, 3 since 0.8.0) returns `ErrNeedsNewerReader` /
  `ReleaseNeedsNewerReader` before anything else is read. Reader 2 reads both shapes: documents with `build` and
  member `build_version` (`minimum_reader: 1`) and documents without them (`minimum_reader: 2`). Reader 3 is the
  first that makes the core parts from OCI images; 0.8.0's documents say `minimum_reader: 3`. Both parse the
  fixtures `releasecache/testdata/core-release.json` (old shape) and `core-release-no-build.json` (new shape).
- **Ignored:** unknown fields at any level (they are covered by the document digest but never interpreted).
- **"Needs a newer reader":** a role this reader doesn't know (a later release added one).
- **Refused, before any effect:** documents over 1 MiB, duplicate JSON keys at any depth, trailing data, a wrong
  authority, a `tag` that is not `youeye-v<version>`, duplicate or missing roles, invalid versions (including a
  `build` or `build_version` that is present but invalid), trees or digests, a missing or invalid `sequence`,
  `build_inputs` on the wrong member, and any dependency that is missing or not earlier in the list (CP must depend
  on Spine, UI on CP).

It returns the SHA-256 of the exact bytes; that digest is the release's identity. A box that gets "needs a newer
reader" for the channel head takes a stepping stone (below).

### Host independence

The document names files and never locates them. A client downloads `<repository>/releases/download/<tag>/<name>`,
using the repository and tag where it found the document, or `<download_base>/<tag>/<name>` when the channel index
entry names a `download_base` ([releases.md](releases.md)); Spine records the base per tag in
`core-update/download-bases.json` for later blob downloads. A blob's optional `release` names another `youeye-v`
release of the same repository that holds the file; publishing uses it to reuse unchanged image files
(`assemble-core-release.py --reuse`). There is no source, branch, channel, commit or URL inside, so the same
bytes are published on every host a release is promoted to. Downloads follow HTTPS redirects to any host (every
file is checked by SHA-256 and size); leaving HTTPS, credentials, fragments and release-listing APIs are refused.

**Payload digest.** `PayloadSHA256()` hashes `schema`, `minimum_reader`, `compatibility` and the members with every
blob's `release` cleared. All documents of one build (dev, alpha, beta, stable) have the same payload digest:
promotion changes only `version`, `tag` and where the files live. Boxes keep this digest (the version floor) and
compare it across Spines, so **the hashed JSON is frozen**: the field names, their order and which fields are left
out when empty (`build_version` is, so a new-shape member hashes without it) must not change for a document that
exists. `TestPayloadDigestIsFrozen` (`releasecache/core_release_test.go`) pins the digests of both fixtures and the
exact text of an old-shape member and compatibility block.

## Install

- `install.sh` reads the channel index, checks `core-release.json` against the index entry's SHA-256, checks the
  `installer` member's SHA-256 and size, and runs it with the tag and the document digest
  ([install.md](install.md)).
- The installer answer (`youeye.appliance.answer.v1`) carries the exact document bytes as `core_release`
  (`manifest_base64`, `manifest_sha256`), base64 so that JSON reformatting cannot change them, and
  `release_policy.core_manifest_sha256` must equal that digest. The installer refuses media whose image manifest
  differs from the `appliance` member, or whose files differ from the matching members
  (`bindCoreInstallBundle` in `installer/internal/installer/core_install_input.go`).
- On State it writes `bootstrap/core-release.json`, `bootstrap/release-policy.json` (`youeye.release-policy.v1`:
  `repository`, `channel`, `core_manifest_sha256`) and `installer/appliance-manifest.json`.
- First deployment records the installed release (`youeye update core initialize`, then `first-boot`) before setup
  opens. Spine also copies the document into `youeye-control` at
  `/var/lib/youeye-state/core-selection/core-release.json`, after checking its digest (see
  [The recorded selection](#the-recorded-selection)).

## Checking for an update

`youeye update core check` (and Spine `GET /api/appliance/core-update/check`):

1. Reads the channel index of the box's repository and channel ([releases.md](releases.md)).
2. Downloads the `youeye` entry's `core-release.json`, refuses it unless its SHA-256 equals the entry, and checks
   that its `tag` and `version` are the entry's. A `build` in either is not compared.
3. If the box can't install it (its `minimum_release` line is above the installed release's line, or it needs a
   newer reader), takes the newest **stepping stone** of the entry that it can install and that is newer than the
   installed release (`releasecache.ChooseCoreRelease`); with none, it reports that no release of the channel can be
   installed from this version.
4. Prints `release`, `manifest_sha256` and `channel`, plus `"stepping_stone": true`, `channel_head` and
   `head_refused` for a stone, or `"behind": true` and a message when the channel's release is older than the
   installed one (`channel stable offers 0.6.13; this box has 0.6.13-dev.7; waiting for it to catch up`).
   Spine's `GET` also says `"postgres_move": true` when a request for the release has the `move-postgres` step
   (it installs something; a promotion of the installed build does not): Settings says the update also moves the
   system database only then ([The PostgreSQL move](#the-postgresql-move)).

What the box holds comes from the committed receipt: its key (line and sequence) and its version, for messages.
Only a box with no receipt yet is a fresh install, which considers the channel head alone and ignores its
`minimum_release` (the installer and first boot say so explicitly, `InstalledRelease{Fresh: true}`). A receipt that
cannot be read is an error, never "nothing installed".

**Never downgrade.** Releases are compared by key, line then sequence, never by name. Two checks enforce it:

- Preparing an update refuses a target with an older key than the installed release
  (`YouEye <target> is older than the installed <installed>; a box never downgrades`); the update check reports it
  as `behind` instead.
- The version floor `core-update/version-floor.json` (`youeye.core-version-floor.v1`) remembers the highest accepted
  release and its payload digest. A release with the same key but a different payload is refused. Cancel, recovery
  and channel changes never lower the floor. The floor is written in both shapes (see below).

**The version floor in both shapes.** Both System slots read this file, and the other slot may hold a Spine up to
0.6.11, which reads only `build` and refuses a floor without it. So Spine from 0.6.12 writes `build` (the document's
`build`, or its `version` when it has none) next to `line`, `sequence` and `version`, plus `payload_sha256` and
`manifest_sha256` as before. A floor written by a Spine up to 0.6.11 has no sequence: Spine takes it from the
floor's document in `core-update/targets/<manifest_sha256>.json`. When that document is gone, a release of the
floor's line is placed by the floor's build name with the old rule (the number after the label; a name without a
suffix last), and a release that names no build is judged by the installed receipt alone and never replaces the
floor, so the floor is never lowered (`core_sequence.go`). The `build` field goes at the Release cleanup.

## The update transaction

State lives in `/var/lib/youeye-state/core-update/`:

| File | What |
|---|---|
| `journal.json` | the one current request: request ID, target digest, phase, steps |
| `targets/<digest>.json` | the frozen target document; the journal must match it |
| `committed.json` | the receipt of the installed release (`youeye update core status` shows it) |
| `version-floor.json` | see above |
| `image-bindings/<appliance sha256>.json` | the image a release's `appliance` member stands for (below) |

Downloads go to `/var/lib/youeye/cache/core-update/` (on Data) and are checked by SHA-256 and size.

**Binding the running image** (`core_image_binding.go`). The document binds the `appliance` member, the image
bundle's `appliance-manifest.json`, by SHA-256. That manifest names the image: `image_version`, `build_id` and
`source_tree`, and the running image's own sealed manifest must name the same three. No build name in the document
takes part. A slot cannot hold the digest of its own bundle manifest, so Spine records the three values on State
once, when the digest-checked manifest is at hand: the installer's bundle (`installer/appliance-manifest.json`) on a
fresh install, or the update cache at `verify-members`. Releases that reuse an image share the record. A missing
record is derived again from those two places only; when neither has it, the update downloads the appliance member
into the cache again (checked against the retained document) before staging and after the reboot into a new image,
because a Spine up to 0.6.11 that staged the release kept no record. The image keeps its own identity
(`image_version`, the image build's dev name): the A/B engine orders images and names boot entries by it. No
release document repeats it and no screen, command output or error message shows it
([releases.md](releases.md)); of the published files only `appliance-manifest.json` and
`system-update-manifest.json` carry it. Their
`release_set` names the Spine, Control Panel and UI the image pins by line, git tree and SHA-256 (since 0.6.13; up
to 0.6.12 by build name), and `build-inputs.json` by tree and SHA-256 only.

The Spine, Control Panel and UI members are identified the same way, by tree and SHA-256: the Spine trial checks
that the service runs the member's binary by SHA-256 ([spine.md](spine.md#spine-only-update-no-reboot)), and the
Control Panel and UI by the `source_tree` in their `version.json` (a build without one, before 0.6.12, by its baked
name). Since 0.6.13 nothing built carries a build name: Spine's own `version` and `version.json`'s are the line.

**Kinds of update** (`coreJournalStepNames`):

| Kind | When | Steps |
|---|---|---|
| no-op | the target is the installed document | `verify-members`, `authenticated-health` |
| metadata-only | different document, same payload digest (a promotion of the installed build) | `verify-members`, `authenticated-health` |
| service | Spine, CP or UI changed, no host part | `verify-members`, `checkpoint`, [`apply-spine`], `apply-cp`, [`move-postgres`], `apply-ui`, `authenticated-health` |
| host | a host part changed | `verify-members`, `stage-host`, `checkpoint`, `activate-host`, `host-health`, `apply-cp`, [`move-postgres`], `apply-ui`, `authenticated-health`, `commit-host` |

- `stage-host` writes the image to the inactive slot and checks it; nothing restarts yet.
- `checkpoint` runs only when the owner activates, not at staging time.
- `apply-spine` runs the target Spine as a trial on State and commits it when healthy ([spine.md](spine.md)).
  In a host update the new slot simply selects the release's Spine.
- `activate-host` arms the new slot for a counted trial boot (three attempts); `commit-host` makes it the
  known-good default. While the trial runs no boot default is set, and systemd-boot boots the first entry by
  version: the installer's `1-a` sorts above every candidate, so once the activation's one-shot was used, an
  interrupted trial boot fell straight back. From 0.8.0 each trial boot arms the one-shot again while systemd-boot's
  counter for the candidate (`+<left>-<done>` in its file name) has tries left, also for a trial an earlier release
  activated; only while the update applies (never once it recovers, nor after a failed health check). It writes EFI
  variables only, never a file on the ESP (FAT: a file rewritten there can be lost with
  the power). With its tries used up, the box boots the previous slot.
- `apply-cp`, `move-postgres`, `apply-ui` and `authenticated-health` of a host update run only on its trial boot.
  On the previous slot (the candidate's tries used up after `host-health` passed) they fail, also when one begun
  on the trial boot is observed there, and the update recovers before the new Control Panel runs on the old host
  (from 0.8.0).
- `apply-cp` and `apply-ui` make each changed part's new container from its image and run its schema step once; a
  completed schema receipt is never replayed ([Core parts from images](#core-parts-from-images)). An unchanged
  part's container is started again.
  When a create fails on a half-made image volume (a power cut while Incus unpacked the image: on ZFS the dataset
  without its `@readonly` snapshot), the volume is deleted and the create tried once more; Incus makes the volume
  again from the image, so a cut-short update can be tried again (from 0.8.0).
- **YouEye ID.** After the Control Panel's schema step, `apply-cp` makes `youeye-id` from the same image (or starts
  the one there) and waits until it serves its signing keys (`applyIdentity`).
- **YouEye ID's database.** The Control Panel's schema step (as the owner login) makes YouEye ID's own database
  `youeye_id` and its two logins `youeye_id_owner` and `youeye_id_app` when they are missing, puts its `pg_hba` block
  first, and runs YouEye ID's schema ([youeye-id.md](youeye-id.md#its-database)). Its tables are copied from `youeye`
  only when a restored backup was made before YouEye ID had its own database. A `youeye_id` the checkpoint holds is
  restored like the other platform databases, as its owner login, in one transaction that first lifts the owner's
  default privileges: `pg_dump` writes each table's grants against PostgreSQL's own default, so with the owner's
  defaults in force a table the runtime login may only read (`identity_database_origin`) would come back writable,
  and the recovery would stop on the changed permissions. Since 0.9.0 the owner's default privileges for the whole
  database (no schema) are lifted too, beyond PostgreSQL's own default (the owner's own privileges and PUBLIC's on
  routines and types stay). The archive's own grants and default privileges then give back exactly what was
  captured (`TestCoreCheckpointPostgresIdentityRestoreLiftsGlobalDefaultPrivileges`). A database restore that stops
  says why without SQL: the step's error and a journal line ("the restore of database `<name>` stopped: SQLSTATE
  42501 (table)") carry the first error's SQLSTATE and the kind of object it names, never the statement, names or
  rows.
- `move-postgres` moves the system database to a newer PostgreSQL major when its files are on an older one (see
  [The PostgreSQL move](#the-postgresql-move)). Every service and host request staged by a Spine from this release
  on has the step (the journal's `postgres_move`); a journal staged by an earlier Spine has none and keeps its
  graph, so the first update **to** this release never moves the database, and the next System update does.
- A metadata-only request installs nothing and downloads nothing. Its `authenticated-health` action first gives
  the Control Panel the promoted document (see [The recorded selection](#the-recorded-selection)) and then runs the
  health checks.
- `verify-members` downloads a member only when its files differ from the installed release's. Where a document
  says a file is stored (`artifact.release`: an alpha document names the dev release, a beta one holds the file
  itself) is not part of the member (`CoreMember.SamePayload`, as in the payload digest), so a promotion or a part
  reused from another release is not fetched again.

**Phases:** `prepared` → `applying` → (`awaiting-restart`) → `committed`, or `needs-recovery` → `recovering` → `rolled-back`, or
`cancelling` → `cancelled`. Only one unfinished request may exist.

**Requests.** Every request has a stable ID chosen by the caller (`--request`). `stage` binds it to the reviewed
document digest (`--manifest-sha256`). Repeating a command with the same ID observes the same request; it never
starts a second one. API calls also carry a delivery ID, so a lost HTTP response can be retried safely.

A failed step is never run again: resuming a request with a failed step keeps it in `needs-recovery`. Cancel it (see
Cancel) or recover it.

**An update that cannot go on restores the previous release by itself** (since 0.6.15). Past its checkpoint an update
holds the platform: the Control Panel and the dashboard are closed, so nobody can press "Restore previous release".
When the coordinator (`activate`, `resume`, the boot unit, the watchdog's `resume`) ends with the request past its
checkpoint and stopped (a step failed, or the request is in `needs-recovery` because a step left no word, for
example after a power cut in the middle of a step), it runs the same recovery as `youeye update core recover`
(`runCoreContinuationToAnEnd`, `spine/internal/cmd/core_commands.go`):

- once per request: a request that already has a recovery graph is only continued, and a recovery that itself
  fails stays in `needs-recovery` for a person. Three recovery steps may then be continued by `recover`
  (`core_recovery_continue.go`), once their child is proven gone: `recovery-fence` (0.13.0 on, see "A fence that
  gave up is run again"), `recovery-health`, and `recovery-paired-restore`
  (0.8.0 on), which resumes at its checkpoint record's stage (databases, files, roots) and runs only the restores
  that never began; a database, file set or root whose restore may have begun (`requested`) is still refused. So a
  paired restore refused before it changed anything (open database sessions, a full disk) is not terminal;
- after one more look, 15 s later, when no step failed and an outcome was only uncertain: a child that runs after
  all is followed to its end and the update commits;
- only for a step whose child is positively gone (`coreUncertainStep`). A look that failed says nothing about the
  step, and never marks the request `needs-recovery`: when another coordinator holds the action's lock at that
  moment ("native action is owned by another executor"; the boot unit, "Resume" and the console can each start a
  coordinator), when the step's child still runs, or when systemd cannot say (`systemctl show` failed), the
  coordinator looks again every 5 s until the step has an outcome or its child is gone
  (`CoreSystemdRunner.ChildState`). Processes that outlive the child's main process are waited for 10 minutes;
  then the step is given up and the recovery's fence stops them. A child that is gone and left `succeeded` as
  its last word (`ChildSucceeded`) did its work, and only the look failed: the coordinator looks again every
  5 s, and the first look that works records the step and the update goes on. So a failed look never rolls an
  update back. One bound keeps the box from staying held for ever: a step whose success no look at all can
  record for 30 minutes is given up. Each of the two bounds counts from the first look that met its own reason
  (the child gone with `succeeded`; only processes left): looks that failed for longer while the child still ran
  use up neither (the first cut counted both from the first failed look, so a long-running child that then
  succeeded was given up at once). Earlier Spines gave a step up on any error, and two such errors 15 s apart
  fenced a live child and restored the previous release over a healthy update; and until this fix "gone" covered
  a child that had succeeded, so a failed look after its end still restored the previous release;
- never before the checkpoint (nothing is held; the panel offers Cancel), never for an admission that ended early
  (the panel offers Retry and Cancel) and never in a single pass (`--once`).

It writes "the update of request <id> cannot continue (<reason>); restoring the previous release" to standard
error. Earlier Spines left such a request in `needs-recovery` with the box closed until someone ran `recover` over
SSH or on the console.

**A restart that did not happen** (since 0.6.15; `NativeCoreRuntime.RebootAgain`, `core_owed_reboot.go`).
`activate-host` and `recovery-host` end by asking for a restart, and only the next boot says how they went, so a
coordinator that finds one of them `started` with an unknown outcome ends without an error. That left the box
held, with the Control Panel closed, when the restart never came: `systemctl reboot` failed, the shutdown was
called off, the child was killed, or the activation failed before it asked for anything. Now the coordinator
judges such a step when its child is positively gone and was launched in this boot (the machine has not restarted
since), and not within 2 minutes of the child's end or of the last request (a shutdown stops every System update
command within seconds). A child whose main process ended without a last word and left processes in its unit is
waited for 30 minutes from its launch and then judged the same way (the restart, or the recovery's fence, ends
what is left); before, such a step was never judged and the box stayed held. Those 30 minutes count from what the
child left (its launch record) and never from a request made since, so the requests below follow each other after
2 minutes here too (the first cut started the 30 minutes again with every request). Once a request was made, the
2 minutes count from that request alone. A time in the future (the clock was set back) says nothing about how long
ago: the wait it belongs to begins anew from now, so it neither ends at once nor lasts as long as the clock was
set back:

- `activate-host`, the host update is pending in this boot (the new slot is selected for its counted trial boot):
  it asks for the restart again ("the restart that activate-host of request <id> asked for did not happen; asked
  for it again"). Asking again repeats nothing: the next boot decides as before, and a new slot that does not
  come up falls back by itself. After two such requests (the count is kept beside the step's launch record) it
  restores the previous release instead, which needs no restart (the old slot runs) and opens the box again;
- `activate-host`, the host update is not pending (the activation failed or never ran): a restart would boot the
  old slot and prove nothing, so the previous release is restored at once;
- `recovery-host`, its record says `reboot-requested`: the boot selection of the previous slot and the request are
  repeated (both repeat safely). A recovery has nothing to fall back to, so this is not counted out; a record in
  another state is left for a person.

The watchdog (below) starts the `resume` that does this: it judges these two steps like any other, and goes on
starting it (every 30 minutes after the first three) for as long as the restart is owed.

When a request is committed, cancelled or rolled back, Spine runs `systemctl reset-failed` on
its own transient units (`youeye-core-<hash>.service` and `youeye-core-control-<hash>.service`;
`CoreSystemdRunner.ResetFailedUnits`), so they don't stay in `systemctl --failed`. A request in `needs-recovery`
keeps its failed units until it ends.

### Core parts from images

From 0.8.0 the Control Panel (`youeye-control`), YouEye ID (`youeye-id`) and the dashboard (`youeye-ui`) are OCI
containers made by Spine from the release's `cp` and `ui` files (`spine/internal/corepart/`). Their images have no
shell, init or package manager; the command is the part's own Node runtime on `/opt/app/server.js` with its env
file. A part's container holds no state: what it reads comes from host folders mounted read-only (its env file,
tokens, the Incus client certificate, the selected release and its component marker; YouEye ID's in a folder on
State the Control Panel can't see) or from the data disk, so a new container from a new image is the whole update
of a part.

- **`verify-members`** loads every image the request changes into Incus, before anything stops (a file that is no
  OCI image refuses the update there, with the words "this release needs a reinstall from its own installer"), and
  writes the request's image record: the images loaded, the image each part runs now, and the parts' release files
  as they are. It first commits what an earlier, finished update left (below).
- **`apply-cp` / `apply-ui`** write the part's folder (env file, tokens) and its release files, then replace the
  container (`corepart.Replace`): the old one is stopped, its static address and autostart are moved into
  `user.youeye.core.*` keys, it is renamed `<name>-previous`, and the new one is made from the image with the same
  devices and address and started. YouEye ID follows the Control Panel's schema step ([The update transaction](#the-update-transaction)). Run again after an
  interruption, a step finishes what is left.
- **Recovery** restores the `-previous` containers ([Checkpoint and recovery](#checkpoint-and-recovery)). **Commit** removes them and their images once no request
  is unfinished (`commitCoreParts`, at the prune after a request ends); what is left then is removed by the next
  request's `verify-members`.

**Older releases.** Before 0.8.0 the parts were system containers on the pinned Debian base: an update exchanged
`/opt/app` inside them, the checkpoint took root snapshots of `youeye-control` and `youeye-ui`, and recovery restored
those. A box on such a release can't update to 0.8.0 ([The document](#the-document)).

### The recorded selection

The Control Panel reads the installed release document from
`/var/lib/youeye-state/core-selection/core-release.json` inside `youeye-control`, a read-only mount of Spine's host
folder `/var/lib/youeye-state/core/control/selection`: it takes the dashboard's file and the place of that file from
it. **After a finished request this file holds the installed release document**
(the one `youeye update core status` shows as `installed.manifest_sha256`):

| When | What is written |
|---|---|
| first deployment | the installed document (`writeCoreSelection`, `spine/internal/container/core_oci.go`) |
| `apply-cp` | the target document, also when the Control Panel itself is reused (`installCoreSelection`) |
| `authenticated-health` of a metadata-only request (since 0.6.11) | the promoted document, before the health checks, so the Control Panel answers them with it (`RecordPromotedSelection`) |
| `recovery-health` | the files the parts had before the update (the selection and both component markers, kept in the request's image record at `verify-members`) are written back before the old containers start (`recoverCoreParts`) |

Each of these steps reads the file first and goes on only when it **stands for the release the box should hold**
(`recordedSelectionStandsFor`, `spine/internal/systemupdate/core_parts.go`):

- it is the exact document, byte for byte; or
- it is another document of the same build: this box retains the same bytes in
  `core-update/targets/<their SHA-256>.json` (Spine retained them from the box's own channel), and its payload digest equals
  the expected release's (the same members, files, sizes and compatibility; only the release name and the place of
  the files differ).

Anything else is refused and never overwritten: a document of another build, a document this box never retained,
the same content in other bytes, a file that is not a release document. The errors are "CP selection differs from
retained transition" (`apply-cp`, and the action of a metadata-only request) and "restored CP selection is not the
exact previous release" (`recovery-health`). The checks of files, member digests, markers and machine identity are
unchanged.

**Why another document of the same build is accepted.** A Spine before 0.6.11 committed a metadata-only request
without writing the file, and compared the file byte for byte afterwards. A box that took a build on one channel
and then the promotion of that build on another (for example `0.6.10-dev.3` on dev, then `0.6.10-alpha.1` on alpha)
kept recording the first document. Its next service update exchanged the Control Panel tree and then failed in
`apply-cp`, and `recover` failed in `recovery-health` for the same reason and left the platform held
([troubleshooting.md](troubleshooting.md#a-system-update-is-stuck-or-failed)). A box that only ever followed one
channel is not in this state.

- `apply-cp` runs in the new Spine ([development.md](development.md#compatibility-rules-for-later-changes)), so
  such a box updates from 0.6.10 to 0.6.11 or later without failing, and records the target document afterwards.
- `recover` started after `apply-spine` runs its steps in the new Spine until `recovery-health` returns the box to
  the previous Spine. That first pass accepts the earlier document and writes the exact previous one, so a later
  pass by the previous Spine, which compares bytes, accepts it too. Observing a recovery writes nothing.
- A recovery that runs in a Spine before 0.6.11 from its first step (the update failed in `checkpoint` or
  `apply-spine`, or it was a host update, whose `recovery-health` runs after the previous slot has booted) still
  compares bytes. On a box in this state it stops in `recovery-health`; the two commands in
  [troubleshooting.md](troubleshooting.md#a-system-update-is-stuck-or-failed) finish it.

The promoted document is written by the request's action only. When that action is lost, or refuses a file that
does not stand for the release, the coordinator still judges the request by observing its health, as before, and a
healthy box commits; the file then keeps what it held. An earlier document of the build is accepted by every later
step; a foreign file is refused by the next `apply-cp`.

Tests: `TestCoreServiceUpdateAfterPromotion`, `TestCorePromotionRecordsSelectionOverAnEarlierDocumentOfTheBuild`,
`TestCoreRecordedSelectionRefusesOtherPayloadsAndUnretainedDocuments` and
`TestCoreRecoveryOnAStaleSelectionEndsRolledBack` (`core_selection_promotion_test.go`).

### Installed-file checks

A core part is a container made from an OCI image; what an installed part holds is the image it was made from, the
digest in its `user.youeye.core.image` key. Spine records, when it loads a release file, the image digest that file
holds (`<State>/core/images/<file sha256>`). A check compares the two (`VerifyCoreContainerImage`,
`spine/internal/systemupdate/core_parts.go`): `youeye-control` and `youeye-id` against the `cp` file, `youeye-ui`
against the `ui` file. A part made from another image counts as one **changed** entry; a file Spine never loaded on
this box as one **unrecorded** entry. Nothing inside a container is read.

**The rule.** A check that runs in the installed Spine never refuses an update, a recovery or a boot because of a
part this request did not make. Such a part (about to be replaced, reused, restored, or merely installed) is
checked in **record** mode: the counts go into the evidence, nothing is refused. A part this request made is checked
in **strict** mode: another image is refused. A missing container is an error in both modes.

| Mode | Where |
|---|---|
| record | `observe` and the status API's observation; `authenticated-health` for a reused member and for no-op and metadata-only requests; `recovery-health` always |
| strict | `update core initialize` on a fresh install (first deploy made the containers moments ago); `youeye appliance health` until first deployment is complete; `authenticated-health` for a member this request replaced (`coreHealthPayloadMode`); the destination of an independent copy at `commit` |

**What a check reports.** Evidence carries counts, never paths: `authenticated-health` appends `; installed <role>
differs: …` when a recorded part differs, and `verify-members` names the images it loaded (`cp image sha256:… loaded;
ui unchanged`).

**Independent copies** ([independent-copy.md](independent-copy.md)): inventory and `reserve-source` refuse a
source whose part runs another image and say so; `release-source` accepts it, so a source can always release its
hold; `commit` checks the destination's parts strictly.

### The PostgreSQL move

The system database (`youeye-postgres`) runs the PostgreSQL major its files were made by (`PG_VERSION`); the
Control Panel pins one image per major (`POSTGRES_PINS` in `lib/infrastructure/system-images.ts`) and every path
that creates or rebuilds the container takes the pin of that major (`postgres-major.ts`). Only `move-postgres`
moves the files to the newest pin, by dump and restore:

1. Spine starts it once with `POST /api/appliance/core-postgres` (the request ID, CLI token) to the **new**
   Control Panel, after `apply-cp`, while the checkpoint still holds the platform and the apps on the shared
   server. Then it only reads `GET /api/appliance/core-postgres?request=<id>` and the record the Control Panel
   writes before each stage: `/var/lib/youeye/postgres/upgrade/<sha256(request)>/move.json`
   (`youeye.postgres-move.v1`, snake_case; `spine/internal/systemupdate/core_postgres_move.go`). A step that is
   observed again (after a power cut, by another coordinator) never starts a second move. A Control Panel without
   the endpoint (404) cannot move it: the step succeeds as "kept".
2. The Control Panel checks first and changes nothing when the move is not due or cannot be done: already on the
   newest major, no image for the files' major, files of an earlier move (any `data-<n>`) still on the disk, an image that cannot
   be downloaded, PostgreSQL not running, a program still connected, or too little room on Data (twice the
   databases plus 512 MB), or a database too large for the time a System update gives the move (below). The record
   ends `kept` with the reason, the step **succeeds** and the update goes on; the next System update tries again.
   Settings → System → Services shows the reason.
3. Then it dumps every database and the globals into the request's folder, stops the container, renames `data` to
   `data-<old major>`, rebuilds `youeye-postgres` on the new image, starts it, restores, analyzes, and compares
   every table's row count and the extensions with the old database. Any failure is undone the same way (the old
   files and image back, PostgreSQL started) and the record ends `kept`; only a failed undo ends `failed`, which
   fails the step and starts the update's recovery.
4. `moved` records the new pin on the container and keeps `data-<old major>` and the dumps for 14 days; the
   health monitor's six-hour pass removes them after that (`postgres-cleanup.ts`), never while a move or a
   System update is open. A record whose old major a later move moved from again (after a way back by hand) has
   only its dumps removed: `data-<old major>` is then the later move's way back.

**Time.** Each step runs in an action process that systemd stops after 2 hours (`RuntimeMaxSec`,
`core_runner.go`). So Spine waits 110 minutes for the move and then fails the step ("did not end within 110
minutes"); the Control Panel stays inside that: it keeps a database it expects to need more than 80 minutes for
(5 minutes plus 4 MB a second over the databases' size, `postgresMoveEstimateMs`), before it changes anything, and
undoes a move that is not done 100 minutes after it began (`kept`, "the move was not done 100 minutes after it
began"). A large database therefore stays on its major and never rolls an update back; the docs for the owner say
so ([troubleshooting.md](troubleshooting.md#the-system-database-did-not-move-to-the-newer-postgresql)).

A Control Panel that stops in the middle leaves the record `started` with nothing behind it: Spine fails the step
(`interrupted at <stage>`). The recovery graph then has `recovery-postgres` before `recovery-paired-restore`. Its
fence accepts a stopped `youeye-postgres` in this request when the record shows the move got past its checks (the
move stops it between its stop and its start, and a failed undo may leave it stopped; no SQL writer can be open
then) and checks every other container as before. `recovery-postgres` stops the container, puts
`data-<old major>` back, rebuilds on the old image's fingerprint (still in the local image store: the move
downloaded the new image and never removed the old one), puts the recorded config and devices back, starts
PostgreSQL, checks `PG_VERSION` and readiness, and marks the record `rolled-back`; a record that changed nothing is
only closed. Inside one run each of its actions checks what is already done, so the step can be started again by
the watchdog or `resume` when its action process never got to run (`retryable`). A `recovery-postgres` that ended
failed or unknown is not run again, as for every recovery step: the request stays in `needs-recovery`, and a person
puts PostgreSQL back by hand ([troubleshooting.md](troubleshooting.md#going-back-to-the-previous-postgresql-by-hand)).
The databases are then restored from the checkpoint's archives on the old major, as before.

After a move commits, the old image is no longer used and the image prune removes it within a day; a way back after
that downloads it again (the record keeps its digest-pinned reference in `from.image`).

While a move is open the Control Panel answers database work with "the database is moving" and refuses to
rebuild `youeye-postgres` (Settings' image update included). A backup records the major its dumps came from
(`postgres_major` in the source identity); a box on an older major refuses to restore it until it has moved.

### Checkpoint and recovery

The checkpoint lets a failed update return to the previous release:

1. **Fence:** settle running native actions, close ingress, hold autostart.
2. **Quiesce:** record each container's power state and stop the writers of what the checkpoint captures. Which
   containers stop depends on the update:
   - **An update with no host part** (Control Panel, UI and/or Spine) stops the Control Panel, YouEye ID, the UI, Pointer,
     the apps with a database in the shared PostgreSQL and the apps with `exec:` sidecars. It leaves Caddy, Pi-hole
     and every other app running: their containers are marked `kept` in the checkpoint record and get no hold, no
     autostart change and no stop. The checkpoint captures and restores only platform state (the core parts'
     containers, the platform files, the databases `youeye`, `youeye_ui`, `pointer` and `youeye_id`), and a kept
     container writes none of it. Apps with a shared database stay fenced because the rollback's security
     fingerprint covers the roles and databases of the whole cluster: a change such an app made to its own role or
     database during the update would refuse the rollback. An app whose `install.json` has no `databaseMode` (older
     installs) is fenced too. So is an app with `exec:` sidecars: Spine runs its commands as Incus operations
     ([architecture.md](architecture.md#app-doorways)), and the checkpoint, health and release steps wait for every
     Incus operation to settle. Caddy and Pi-hole keep running because the apps resolve names through Pi-hole (and
     many households use the box as their LAN DNS).
   - **A host update** (it reboots) stops every owned container except PostgreSQL, as before.

   PostgreSQL keeps running for the database capture. A kept app may stop by itself; the checkpoint leaves it
   stopped and never starts it. For a kept container the checkpoint checks only that it is the same instance and
   carries no hold, whatever its power state (a container caught stopping, or in error, never fails the update). After a power cut in the middle of an update, kept containers come back by their
   own autostart and the checkpoint accepts them running. Pi-hole has no autostart: Spine's start-up check starts it
   at boot, and that check waits while the update holds the platform (it retries at least every minute). The
   update's health step needs DNS, so when Pi-hole ran at the checkpoint and is stopped now, the health step (forward
   or recovery, also when the box restarted during that step) starts it the way that check does (its DNS address on
   the host's current address, then the start); if it cannot, the step fails like any failed health check. The rest
   of the start-up check runs once the update ends.

   **What a running app sees while the Control Panel is down:** YouEye ID sign-in, token refresh and the YouEye gate
   (Caddy's `forward_auth` to the Control Panel) fail, and so do its calls to the UI's app API and to Pointer. Web access
   over the LAN through Caddy (ports 80 and 443) is held by the ingress gate as before. An app's own LAN address,
   its own host ports, outgoing traffic, DNS and app-to-app traffic keep working.

   **The first update to a release with `kept`** still stops every app: the installed Spine takes that checkpoint,
   and an earlier Spine fences every container. A record without `kept` (written by an earlier Spine) means every
   container is fenced, in every Spine that reads it ([development.md](development.md#compatibility-rules-for-later-changes)).
3. **Capture:** ZFS snapshots of the datasets that hold platform files, and logical PostgreSQL archives on Data.
   Capacity is checked first. The core parts take no snapshot: they keep nothing in their containers, and a part the
   update replaces keeps its old container (`<name>-previous`, below) until the update commits.

**The order Spine starts held containers in.** When the health step (`PrepareHealth`, after an update or in
recovery) or the release after a reboot (`startCompletedPower`) starts the containers the checkpoint stopped, it
starts them in the order Incus uses at boot ([architecture.md](architecture.md#boot)): `youeye-control`, `youeye-id`
and `youeye-ui` first; then the containers with neither `boot.autostart.priority` nor
`boot.autostart.delay` (an app's database and cache); then the others, highest priority first, ties by name
(`coreStartOrder`, `core_checkpoint_order.go`). The priorities are read from each container's configuration as
Incus has it at that moment, so the checkpoint record is unchanged; a container whose configuration cannot be read
counts as having no priority. On a box whose Control Panel has not written priorities yet, the order is by name, as
before.

**Closed SQL writers.** Before it reads the databases, the checkpoint checks that no session is left on the platform
databases (`youeye`, `youeye_ui`, `pointer`); the recovery fence and an abort make the same check. PostgreSQL's
autovacuum workers do not count: they change no row a logical archive keeps, and right after a boot PostgreSQL runs
them on its own. Every other session counts (a client of any container, a replication sender, an extension's
background worker). A session that was running a statement when its container stopped ends only when PostgreSQL
notices its client is gone, after the statement; right after a boot, when the apps are busy starting and the disk is
cold, that can take a few seconds. So the check asks again every 2 s for up to 60 s
(`requireClosedDatabaseWriters`, `core_checkpoint_postgres.go`). It passes only when PostgreSQL answers with zero
sessions. If sessions are still there after the wait, the step fails with "platform database writers are not closed"
and the system journal says how many sessions were left and of what kind (kind, application name, role, database,
state; never addresses or SQL), as a warning, so a support report keeps it with the week's warnings; e.g.
`journalctl -b | grep "platform database"`. Before
0.6.22 the check asked once, with no wait, and counted autovacuum workers too: an update started in the first minute
after a boot could fail there and roll back, and the same update started again later went through.

The preflight only reads. It checks the release files and that `verify-members` loaded the parts' images; what the
installed parts run never refuses it.

**Waiting for the lifecycle locks.** Activation takes the lifecycle reservation (`core-reservation.json`), which
keeps new app, container and backup work out; the checkpoint then confirms it under the exclusive lifecycle locks.
Ordinary work still holds those locks for moments (the Control Panel's health checker reads the reservation for
every running app every 30 s, and YouEye Names maintenance holds the lifecycle lock through a network call), so the
checkpoint waits up to 60 s for them (`BeginAdmitted`, `core_lifecycle.go`). If they stay busy for the whole wait,
the checkpoint fails as a refused preflight (code `checkpoint_preflight_refused`, evidence "checkpoint preflight
refused before any writer was stopped: other app or platform work kept the lifecycle lock busy …"): nothing was
read, stopped or captured. The coordinator then ends the request by itself, as for any proven preflight refusal
(see Cancel): the phase becomes `cancelled`, the lifecycle reservation is released, the installed release is
unchanged, and the error says "System update stopped before any service was touched: the checkpoint preflight
refused (see the checkpoint step)." Nobody has to press Cancel; the update can be started again
(`TestCoreCheckpointBusyLifecycleLockEndsAsRefusedPreflight`). The recovery fence and the release of the hold at
commit or rollback wait the same way.

**Waiting for Incus, and a checkpoint that stops at its start.** Since 0.9.0, after the preflight the checkpoint
waits up to 2 minutes for Incus to finish what it runs (an app update's containers that are still starting, the
image refresh after a boot) before it stops anything; Incus still busy then is a refused preflight too ("native
provider operation remains unsettled"). So is a check of Quiesce that fails before its first effect (the
reservation, the machine, a container's identity or the apps' ownership changed since the inventory): the record
it wrote (`prepared`, an inventory only) is removed with its directory, so the request carries no checkpoint record,
and the coordinator ends it by cancellation as above. A record an earlier try wrote stays, and that failure is
treated as before (`quiesceCheckpoint`, `core_runtime.go`; `TestCoreCheckpointRefusesBeforeItsFirstEffect`).

**A native command that fails.** A command of the checkpoint, the fence or the release that fails (`incus stop`,
`incus config set`, `zfs snapshot`, …) names itself in the error: `native command "incus stop" failed (exit status
1)`. Its whole command line, exit status and the last 2 KiB of what it printed go to the journal of the unit that
ran it ("native command failed: incus stop app-… --timeout=60 (exit status 1): Error: …"); the step's evidence and
the status answer carry only the command's name. The journal line leaves out secrets: the value of every environment
variable given to a command (`--env`, `-e`, `--setenv`, `-E`), of every Incus `environment.` key (`environment.NAME=value`,
or `config set`/`profile set … environment.NAME <value>`), and of a key or `NAME=value` whose name says it is a
secret (password, secret, token, key, `PGOPTIONS`); those values (and, for a secret's name, the parts after an `=`)
are taken out of what the command printed too, and a printed tail that begins inside a line starts at the next line
or word
(`coreRedactedArgs`). A failed change of a database role's password says only its SQLSTATE ("role password change
failed (SQLSTATE …)"): PostgreSQL's own error would quote the password, to the journal and to its own log. An expected end (an app's stop that ends with its container, a look at a container while
Incus stops it) writes no line. When it fails after the checkpoint's first effect (the ingress gate,
a hold, a stop), the step ends `failed` with code `native_action_failed` and the evidence "checkpoint stopped while
closing writers: …", not uncertain, so the coordinator starts the recovery at once instead of after the grace.

**An app that does not stop.** Since 0.13.0 an app's container that is still running after its app's stop and
Incus's stop (60 s) is stopped by force in the checkpoint too (`stopWriter`; journal: "app-… did not stop (…);
stopping it by force"), as the Control Panel's own stops do, and the update goes on. Only a container of YouEye
itself (`youeye-*`) still ends the checkpoint there: by force it is stopped only on the recovery fence's last try.
Until 0.13.0 one app that ignored its stop ended every update.

**The DHCP clients of app connections.** A connection between two running apps adds a network interface to a running
container, and the Control Panel starts a DHCP client for it inside the app. On an image whose PID 1 is Incus's init
that client kept the container running through a clean stop, so an app that was connected and not restarted since did
not stop in time. Since 0.13.0 the checkpoint, the fence and the update's own restarts of the host end these clients
first (`endConnectionDhcpClients`, `core_checkpoint_dhcp.go`), with the Control Panel's own script
(`appNICDhcpStopScript`; `control-panel/tests/spine-dhcp-stop-script.spec.ts` compares the two). Only a running container with
such an interface (`eth-` and 11 hex digits) is entered, for 8 s at most, and a failure changes nothing of the stop.

**A container Incus is still stopping.** Incus refuses a change of a container it is stopping ("Instance is busy
running a "stop" operation"), also when whoever asked for the stop is gone. Since 0.13.0 a hold that is refused is
set again after the container is stopped the way any writer is (`holdWriter`, up to 5 times, 2 s apart); until then
the checkpoint's own unfinished stop made all three tries of the fence fail at the hold. One that can be neither
stopped nor held on the fence's last try is left open like a writer that does not stop (below): it carries no hold
then, and the later recovery steps and the release accept that only after such a fence (`coreWriterHeld`).

**An app's unfinished start or stop.** The checkpoint reads each app's record. An operation that still goes on
(`lifecycleOperation.state` `applying`) refuses it before anything is touched: "the last start or stop of <app> has
not finished", and the status carries `code: "app_unsettled"` and `app: "<id>"` on that step (optional fields),
so Settings names the app. One that ended with an error (`partial`) has nobody working on it and no longer refuses:
the app's containers are recorded and brought back as they are. The nightly job tries again the next
night after such a refusal. The Control Panel finishes such records by itself: see
[troubleshooting.md](troubleshooting.md#a-system-update-is-refused-because-of-an-apps-last-start-or-stop).

**The recovery fence tries again.** Since 0.9.0 the fence runs up to three tries in one action when a try fails at
a native command, at Incus still busy or at the lifecycle locks; it waits 10 s and for Incus between tries
(`fenceWithRetries`). Its last try stops a container that is still running after its app's stop and Incus's stop by
force (`incus stop --force`, said in the journal: "<name> did not stop (…); stopping it by force, the recovery's last
try"; since 0.13.0 an app's container is stopped by force on every try). Any other failure (a changed machine, a changed container identity) fails at once as before. A container that
reads `Stopped` after a stop that Incus reported failed counts as stopped. With the writers closed, the recovery goes
on as always: a checkpoint that changed no payload is aborted without a restore (`aborted-unapplied`),
`recovery-health` starts what ran, and the release opens the box on the installed release
(`TestCoreRecoveryFenceRetriesAWriterThatDidNotStop`).

**A fence that cannot stop a writer.** When the last try still cannot stop a container (it does not stop even by
force) and the checkpoint never activated (`coreCheckpointUnapplied`: nothing after `checkpoint` started), the fence
passes anyway: nothing of the request reached the data or the release, so nothing is restored and a closed writer
protects nothing. That try still holds and stops every other container, so only those that did not stop are left as
they are. A core part (Control Panel, YouEye ID, dashboard) is left so only when it runs, or stopped after all (a
forced stop can fail while the container goes down), since `recovery-health` starts and checks it; one in another
state, or whose state cannot be read twice, makes the fence give up as below. During such a fence an app
container an earlier try left neither running nor stopped (Error, Frozen) is one more writer to stop, not a changed
box (`fenceUnapplied`). The evidence begins "activation never started and nothing is restored; the recovery fence
left writers open: " and names the command (`coreFenceLeftOpenEvidence`), and the journal says "the recovery fence
could not stop <names> (…); the update never changed anything, so the box opens again on the installed release with
<names> left as it is", naming each container in the order tried.
The paired restore's abort then accepts that container running (it checks only identities), `recovery-health` records
it as observed instead of starting it, and one Incus shows neither running nor stopped (Error, Frozen) is left as it
is ("<name> is <state> after the recovery fence could not stop it; it is left as it is and needs attention"; the
release lists it under "could not be started"). The request ends `rolled-back` with its hold released: Settings →
System shows "The last update was rolled back", with the checkpoint step and its reason. Other causes on the last try
(Incus still busy, Incus refusing a setting, open database sessions), and any cause after activation (a restore may
follow, which needs closed writers), still give up ("recovery fence gave up after 3 tries"). A fence that left
writers open skips its own wait for Incus to settle; `recovery-health` still waits (up to 10 minutes), so a stop that
never ended in Incus stops the recovery there ("native provider operation remains unsettled").

**A fence that gave up is run again** (since 0.13.0; `coreRecoveryContinued`, `lockSettledRecoveryHealth`).
`youeye update core recover` and the watchdog run it again once its child is proven gone, also when the child was
killed, or never launched, and left no result. That is safe: the fence restores nothing, it gives the replaced parts
their old containers back, holds and stops the writers, and finds each of these done when it runs again. The
watchdog does it by itself 5 minutes after the box stopped moving, three times; for an update that never activated (nothing to
restore, the installed release is whole) then every 30 minutes, without end. Until 0.13.0 such a fence was never
started again, and the way on was the console steps in [troubleshooting.md](troubleshooting.md#the-recovery-stopped-at-its-fence).

**Apps stop by their own signal.** An OCI container whose entry point runs under LXC's init (most Market apps, and
`youeye-postgres`) is cut off by Incus's stop: that init sends SIGTERM to every process and SIGKILL one second after,
whatever time the stop allows, so a database starts with crash recovery. Since 0.9.0 the checkpoint and the fence
first stop such a container's app the way the Control Panel does (`letAppFinish`): its image's STOPSIGNAL (TERM
when it has none), a PostgreSQL postmaster with a CHECKPOINT and SIGINT, up to 60 s, then Incus's stop for what is
left (the CHECKPOINT is bounded: 5 s to connect, 30 s to run; the command gets a minute beyond the stop's own
time). The image's stop signal and entry point come from the OCI config in the image's metadata
(`/var/lib/incus/images/<fingerprint>`); a container with its own init, one whose entry point can't be read, and one
with `boot.autorestart` (the core parts, and Caddy, Pi-hole, YouEye AI and PostgreSQL: Incus would start it again
when its app exits by itself; each of them stops cleanly on Incus's stop) go straight to Incus's stop. So does, after its try, one without `sh` and `sleep` (the stop runs as a small shell script; YouEye AI's
image has no shell) and one that still runs two seconds after its app's process exited (an app whose child outlives
it, such as Immich's machine learning server). Before the update's own restarts of the host (`activate-host`, a restart owed after it, the
recovery's restart into the previous slot) every running container gets the same stop first (`youeye-postgres` up
to 120 s), and is started again when the restart could not be requested (`LetRunningAppsFinish`; one whose state
can't be read is started all the same). Each container is named in `/run/youeye/core-restart-stops.json` just
before its stop and taken out again when it still runs after it (Incus's stop at shutdown is then its stop) or was
started again; one that could not be seen stopped in time stays named and is started again too; the restart removes the file. When a
name is still there (the restart was accepted and did not happen, or the action died before asking), the recovery
fence starts a `youeye-postgres` it names again, where it would otherwise refuse a stopped shared database; not
during a PostgreSQL move of the request, where `recovery-postgres` puts its image and data back first. The journal says
"<name> stopped with its app (SIGINT)".

`youeye update core recover --request <id>` first gives each replaced part its old container back (the recovery
fence: the new container goes, the `-previous` one takes back its name, address and autostart, still stopped and
held; `restoreCoreParts`), then restores the databases and the UI data, recovers the host slot if needed, and in
`recovery-health` writes the parts' release files back as they were, starts the old containers, checks that each runs
the image it ran before the update, waits for YouEye ID, and checks the previous release's health
(`recoverCoreParts`). The restored parts are checked in record mode. The restored Control Panel must record the
previous release ([The recorded selection](#the-recorded-selection)). Live configuration, credentials and Pointer's
own data are kept as they are; old secrets are not copied back.

**Old checkpoints** (since 0.6.15; `PruneFinished`, `core_prune.go`). Every update leaves a held ZFS snapshot of each platform dataset
(and, before 0.8.0, two Incus root snapshots of `youeye-control` and `youeye-ui`), SQL dumps under
`state/core-checkpoints/<sha256(request)>/` on Data, its downloaded release files
(`/var/lib/youeye/cache/core-update/blobs/`) and, on State, its checkpoint record, action and runner receipts,
continuation receipts and payload indexes. Earlier Spines never removed any of it. Now:

- **Kept:** everything of the current request (the journal), whatever its phase; the last good checkpoint, which
  is the complete (`captured`) checkpoint of the committed request that installed the newest release (ordered by
  line and sequence, never by a clock; after an ordinary update that is the current request, after a promotion, a
  cancelled or a rolled-back request it is an earlier one); every request's journal (`requests/`) and release
  document (`targets/`), which keep a repeated request ID from becoming a new update; the cached files and payload
  indexes of the installed release and of the current request's target and previous release.
- **Removed:** for every other finished request, its Incus snapshots, its ZFS snapshots (hold released, then
  destroyed), its SQL dumps, its checkpoint record and its receipts; cached release files and payload indexes of
  other releases.
- **When:** after a request ends and is released (the coordinator logs one line, "pruned N finished request(s):
  … ; kept the checkpoint of <request>"), from Spine's host maintenance 15 minutes after the API service starts and
  then daily (which cleans a box that earlier Spines updated), and by hand with `youeye update core prune`, which
  prints what was removed, kept and left as JSON.
- **Never** while a request is unfinished (`prepared`, `applying`, `awaiting-restart`, `needs-recovery`,
  `recovering`, `cancelling`), while a System or copy reservation exists, or while a coordinator holds the lock:
  only the current request can be unfinished or rolled back, and then nothing on the box is pruned.
- **The lock.** Pruning holds the coordinator lock for one finished request at a time (deleting its snapshots
  can take a minute) and lets go of it in between; every hold decides again what stays, from what is on the box.
  A stage or cancel that arrives during a hold answers "core update cannot start yet: old checkpoints of finished
  System updates are being removed; try again in a minute" on the CLI (the lock file holds `pruning` for that
  time), and leaves a request to yield beside the lock (`lock.wanted` in the core state directory). The pruning
  looks for it after every request and ends its run there ("left: the rest (a System update or cancel is waiting
  for the coordinator)"); what is left goes in the next run, whose first hold forgets a request nobody came back
  for. So the wait is one old request at most. Through the API (the panel's Update and Cancel) the same action
  waits for that, up to 90 s, trying every half second; only after that it is refused. The Control Panel waits
  150 s for Spine's answer to a System update action (`CORE_UPDATE_ACTION_TIMEOUT_MS`), so it never reports an
  error for a request that Spine stages a moment later. A lock that is held while its file is still empty (the
  pruning writes its mark right after it has taken the lock) is looked at again for 50 ms before it counts as a
  coordinator's ("core update is already running"). Until 0.6.15 one hold covered the whole run, up to 30 minutes
  on a box with many old checkpoints, and the answer was "core update is already running".
- A snapshot is deleted only when it carries the request's own mark (`user.youeye.core-request` on the Incus
  snapshot, `org.youeye:core-request` on the ZFS snapshot). One that does not, or that cannot be deleted, is left
  with its record and tried again the next time (`left` in the answer).
- **What host and Spine updates leave** (since 0.6.22), removed in the run's last hold, under the same conditions:
  - **System update folders** on Data (`/var/lib/youeye/system-update/update-<24 hex>/`, about 590 MB each: the
    root image and both UKIs a host update downloaded). Only the folder of the host journal's own transaction
    (State `system-update/journal.json`) can be read again, so every other one goes. The journal's own folder is
    kept whole while it is failed or rolled back (a retry of the same update reuses its downloads); once it is
    `healthy` its downloads go and `system-update-manifest.json` and `core-release.json` stay (a few KB). This runs
    only with the host updater's own lock (taken without waiting; busy means "left") and only while its journal is
    `healthy`, `failed` or `rolled-back`: during a host update nothing is touched. No journal, or one that cannot be
    read: nothing removed. `incoming/` and any name that is not `update-<24 hex>` stay.
  - **Boot backups** on State (`/var/lib/youeye-state/system-update/boot/<a|b>/<image version>/`, a UKI and its
    manifest, about 70 MB each). Kept: for each slot, the versions `appliance-state.json` names for it (current,
    previous and candidate), which is exactly what Recovery reads to rebuild the boot entries (`select_slot_asset` in
    `youeye-recovery`) and what `Activate` checks. Every other version folder goes. An appliance state that cannot
    be read removes nothing; links and names that do not look like a version stay.
  - **Spine binaries** on State (`/var/lib/youeye-state/spine/<sha256>/`, about 15 MB each). Kept: every digest
    `selection.json` holds (both slots; current, previous and trial; entries this Spine cannot read included), the
    Spines running now (the command's own and the API service's) and a payload written within the last hour (`youeye
    spine adopt` stages before it selects, outside the coordinator lock; staging an existing payload again marks it
    fresh). Every other payload goes, so a box keeps two to four. A missing selection record removes nothing; an
    unreadable one removes nothing and is "left".
  - The answer of `youeye update core prune` (and the log line) counts them: `system_update_folders` (folders removed
    or emptied of their downloads), `boot_backups` (version folders) and `spine_binaries` (payloads). New fields
    only; older readers ignore them.

Rules that hold throughout:

- An effect whose outcome is unknown (lost acknowledgement, crash) is observed, never repeated. A failed schema
  request is never retried.
- Maintenance holds (ingress, autostart, lifecycle lock) stay until a verified commit or a verified rollback.
- App, container and backup operations share a lock with the update. Unfinished app work blocks activation until
  it is recovered.

### The hand-over after the Spine step

Every step runs as its own process through the launcher, so the steps after `apply-spine` already run in the new
Spine. The coordinator loop (`update core activate|resume`, the process that advances the journal) stays in the
Spine that started the request until the Spine step is done. In a service update with an `apply-spine` step, once
that step is recorded as succeeded and nothing after it has started, the coordinator:

1. checks that the slot's committed Spine is the release's Spine;
2. asks it, through the launcher, `youeye update core status --can-resume --request <id>`, with a limit of 20 s
   (when the time is up, the question's whole process group is killed). The new Spine builds the runtime its
   `resume` would build and runs `CheckResume` (`core_resume_check.go`): the checks `Advance` makes before its first
   write, in the same order, by reading alone (no independent copy owns the installation, the journal is this
   request, the phase is `applying` with no recovery graph and no step `started` or `failed`, and the executor
   authorises the request). It takes no lock, observes or starts no action and records nothing;
3. hands over only when the answer exited 0 with `can_resume: true`, `can_resume_request` equal to the request,
   and a `transaction` whose `request_id`, `manifest_sha256`, `phase` and every `steps[].name` and `state` equal
   its own journal;
4. then replaces itself (`exec`, same PID and unit) with the launcher running
   `youeye update core resume --request <id>`, so the new Spine coordinates the rest of the request.

The journal and the step list are unchanged; the journal at that point is exactly what a lost coordinator leaves,
and `resume` is the command that continues it (as after a reboot). Every hold of the request is durable state, not
a lock of the process. Anything else (no answer in time, a non-zero exit, `can_resume: false`, an answer about
another request or journal state, an unreadable answer, a failed exec) leaves the request with the installed
Spine, which logs why and finishes it itself. A Spine that does not know `--can-resume` fails on the flag, so it is
never handed a request. A request that is resumed with the Spine step already done, and a recovery, hand over
nothing. The hand-over takes effect from the update after the release that ships it (it runs in the installed
Spine). The commands and fields it relies on are a contract with the next release
([development.md](development.md#compatibility-rules-for-later-changes)).

**The release after a reboot.** When a request is committed (or rolled back), its release restores each
container's autostart setting, removes the power holds, opens the ingress gate and removes the lifecycle
reservation (`ReleaseCompleted`, `core_checkpoint_complete.go`). Until then every held container has
`boot.autostart=false`. A reboot or power cut between the commit and the release therefore leaves them all stopped,
the Control Panel included. The boot unit runs the release, and since 0.6.15 the release starts every container
that ran at the checkpoint and is stopped now (the Control Panel and the dashboard first, PostgreSQL before the
identity check), then finishes as usual and writes "core update: release of request <id>: … started after a restart: <names>" to
standard error (`journalctl -u youeye-core-update.service`). A container that cannot be started, or one that runs although it was stopped at the checkpoint, does not
keep the box closed: the Control Panel's monitor looks after it. Earlier Spines refused such a release with
"original container power intent has not been restored" and the box stayed closed until a console repair.
`recover` on a committed request (CLI and API) runs this release too; earlier it answered "completed core request
cannot roll back".

**A lost continuation.** While a service update is past its checkpoint, the Control Panel and the dashboard are
held, so nothing on screen can continue a request whose coordinator was lost; only a reboot (the boot unit resumes
it) or `youeye update core resume` on the console would. The same holds for a request that reached `committed` or
`rolled-back` but whose release of the holds failed or was cut short. The API service (`api serve`, in the selected
Spine) therefore looks once when it starts and then once a minute (`CoreContinuationWatchdog`,
`core_continuation_watchdog.go`), and starts `youeye update core resume --request <id>` again, through the runner
the Control Panel's resume uses, only when all of these hold:

- the request is lost in one of these ways (the last three and image updates since 0.6.15):
  - **between two steps:** phase `applying` with no recovery graph, the checkpoint succeeded and no step is
    `started` or `failed`. Service and image updates alike (a request that waits for the owner's restart is
    `awaiting-restart`, and the reboot itself is the started step `activate-host`);
  - **finished and not released:** phase `committed` or `rolled-back` (not a no-op or metadata-only request), the
    lifecycle reservation still names this request and manifest, and its checkpoint record's `completion_state`
    is empty, `releasing` or `ready`. The release removes the reservation last, so a reservation that names the
    request proves holds remain; `resume` on such a journal only runs the release, and a second run changes
    nothing;
  - **a started step with nobody behind it:** phase `applying`, a step after the checkpoint is `started` (or the
    checkpoint itself, once it has a checkpoint record), and its action child positively does not run
    (`CoreSystemdRunner.ChildGone`: the child left its last word, or was launched in an earlier boot, or systemd
    has no such unit or the unit has no main process and its cgroup is absent or empty; a unit or cgroup that
    cannot be observed counts as running). The unit keeps `RemainAfterExit=yes`, so a process the child started
    can outlive its main process in the cgroup: such a step counts as lost only after 30 minutes without a change
    (`ChildLingering`), and the continuation then gives it up so that the recovery's fence stops what is left.
    `resume` reads the step's result and continues, or finds none and restores the previous release. A step that
    restarts the machine (`activate-host`, `recovery-host`) is judged the same way since 0.6.15: its child is gone
    once it has asked for the restart, and a box that is still up 5 minutes later, with no System update command
    at work, is not restarting (see "A restart that did not happen");
  - **needs recovery:** the request stopped past its checkpoint (`needs-recovery`, or a failed step) and has no
    recovery graph; `resume` restores the previous release;
  - **a recovery that stopped:** a recovery graph with no failed step, in `recovering` or `needs-recovery`, with
    no action child running; `resume` continues it. A failed recovery step is never run again and stays for a
    person;
- the watchdog itself has seen this same journal state (request and change time, compared as text) for at least
  5 minutes (a monotonic clock; no wall-clock time is compared, so a clock that is corrected after boot changes
  nothing; a live coordinator moves on within seconds). Since 0.6.15 a state that was already there when the API
  service started is watched like any other, from that start on: after a boot the boot unit continues it first
  (it counts as a running command), and when that failed, or only the service was restarted, nobody else would.
  Earlier Spines never touched such a state;
- no process on the host runs an `update core` command;
- fewer than three continuations were started for this situation, the last one at least 5 minutes ago. Between
  two steps and for a release the situation is the journal state (a continuation that fails there leaves the
  journal as it is). A continuation that fails over a started step or a recovery rewrites the journal, so those
  are counted per request and step: three in all, however often the journal changes. Three situations are the
  exception (the first two since 0.6.15): after the three they are started again every 30 minutes, without end.
  - The release of a finished request: it changes nothing when it fails, and until it succeeds the box is closed.
  - A started `activate-host` or `recovery-host` whose restart did not happen. Such a continuation starts and
    repeats no action; it asks `RebootAgain`, which counts the restarts it asked for in its own record. Counting
    an activation out takes three continuations that each get that far, and one that does not (it came within
    the 2 minutes after the last request, or the boot ID could not be read just then) used to use up one of
    exactly three: the box then stayed held with a restart owed. Now it ends in a restart or, for
    `activate-host`, in the restore of the previous release.
  - The recovery fence of an update that never activated (since 0.13.0): it changes nothing that is not already
    so, and what stopped it, such as an Incus busy with a container, passes.

  The slow attempts are one delivery made again: they share one command ID, and before each the previous one's
  transient unit and delivery receipt are removed (`CoreControlRunner.Forget`; never while the unit runs, and
  never for a unit that is neither running nor ended, such as one that is starting or stopping: that is left for
  the next look). A box
  that stays closed for weeks therefore keeps four continuation units and receipts per situation, not one more
  every half hour. The first three keep their own, which is what counts them across restarts of the API service.

It starts at most three continuations per situation (one was too few: the release of a finished request does
not change the journal, so one transient failure, such as Incus still busy after a boot, left the box closed).
The attempts are counted by the runner's retained delivery receipts, so a restart of the API service neither
repeats an attempt nor resets the count; a continuation of an unfinished request that is lost a third time is
left for a person, because every further one would start or observe actions again. A finished request is
different: its release changes nothing about what is installed, a release that fails leaves everything as it was
and the next one continues it, and until it succeeds the Control Panel stays closed. So it is tried every 30
minutes for as long as the request holds the platform (earlier, an Incus or a database that was not ready for a
quarter of an hour left the box closed until the next reboot). It never acts on `cancelled`, `prepared`, `awaiting-restart` or `cancelling`, or on a request
whose checkpoint has not begun: a request whose first admission
timed out (the lifecycle lock was busy for 60 s before the checkpoint started) holds nothing, the Control Panel
is open, and the update panel offers "Retry update" and Cancel (see Cancel).

A coordinator started by the API writes its standard error to the system journal (unit
`youeye-core-control-<hash>.service`): the hand-over decision ("handing request <id> over to Spine of YouEye
<version> (sha256 <prefix>)" or
"this Spine keeps coordinating the request: <reason>") and a fatal error can be read there afterwards with
`journalctl -u 'youeye-core-control-*'`. Progress is not written there. Since 0.6.15 the action units
(`youeye-core-<hash>.service`, one per step) write standard error to the journal as well (it was discarded): the
error an action ended with, the same text its result keeps as evidence, also when it could not write that result.

### Cancel

`youeye update core cancel --request <id>` works while only `verify-members` and `stage-host` ran, when the
checkpoint's read-only preflight refused (then nothing was stopped or captured), or when the checkpoint's admission
never ended in a launch (below). It removes only the inactive-slot boot entries and candidate data it created. Once
the checkpoint ran, use `recover`. A failed preparation step
can be cancelled even when activation was already requested; the update panel then shows the failed step, its
reason and Cancel, and no "Resume checks".

A checkpoint whose preflight refused (a checkpoint that could not take the lifecycle locks within 60 s is such a
refusal) is cancelled by the coordinator itself: it proves that the preflight refused before any effect, publishes
`cancelling`, removes what preparation created and ends the request `cancelled`; `recover` does the same for such
a request (the panel's notice for it is below, under Commands and API). Only when that cancellation does not
finish does the request stay `cancelling`; the panel offers Cancel in that state, and Cancel finishes it. Without
the proof, and anywhere else, a failed checkpoint needs `recover`.

**A first admission that timed out** (since 0.6.15). Before the checkpoint's child is launched, the coordinator
takes the lifecycle reservation, waiting up to 60 s for the lifecycle locks. When ordinary work (a long app
operation, Names maintenance) keeps them for the whole wait, the checkpoint step is recorded `started`, its action
says `action_state: retryable`, `stage: admission`, `code: admission_timeout`, `effect_state: not-started`, and
the request waits in `applying` for "Retry update" (`resume`). Nothing was launched and nothing is held. Such a
request can also be cancelled: `cancel` (the panel's Cancel, offered beside "Retry update", also when activation
was requested) and `recover` both end it `cancelled`, on the executor's proof that its own admission receipt says
"ended before launch" and that no checkpoint record exists, and remove the reservation if it is this request's
own. A coordinator that was lost while it waited at this admission (a power cut during the wait) is treated the
same way: its "waiting" record proves that no child was launched, so `resume` (the boot unit) admits the request
again and `cancel` ends it. Earlier Spines refused Cancel ("core update requires lifecycle recovery before
cancellation"), the panel hid it, and only a console `recover` ended the request, by a full recovery of a request
that had changed nothing. A checkpoint that was launched is never cancellable.

## Commands and API

| CLI | API (Spine socket) |
|---|---|
| `youeye update core status` | `GET /api/appliance/core-update/status` |
| `youeye update core check` | `GET /api/appliance/core-update/check` |
| `youeye update core stage --request <id> --manifest-sha256 <sha>` | `POST …/stage` |
| `youeye update core activate --request <id>` | `POST …/activate` |
| `youeye update core resume --request <id>` | `POST …/resume` |
| `youeye update core recover --request <id>` | `POST …/recover` |
| `youeye update core cancel --request <id>` | `POST …/cancel` |
| `youeye update core prune` | (none; runs by itself, see Old checkpoints) |
| `youeye update core observe` | `GET …/status?observe=1` |

After a reboot `youeye-core-update.service` runs `youeye update core resume --boot`, which continues only the
retained request. The Control Panel reaches these routes through its own
`/settings/api/appliance/core-update/{status,[action]}` routes (`control-panel/src/app/settings/api/appliance/`).

The status answer lists the request's `steps[]` (`name`, `state`, `action_state`, `stage`, `code`,
`effect_state`); once recovery owns the request, these are the recovery steps. Some steps also carry `evidence`, as
one line of printable text of at most 600 characters, with absolute paths (words starting with `/`) replaced by "…"
(`coreStepEvidence` in `spine/internal/api/core_update.go`):

- a `failed` step, in every phase: the reason it failed;
- a `started` step while the phase is `needs-recovery` (its outcome is uncertain): the error its action recorded, if
  any. `CoreSystemdRunner.RetainedEvidence` reads it from the runner's result file only (no systemd query, no lock);
  when there is no result, for example because the child was killed, nothing is shown.

Other steps' evidence is not shown. Once recovery owns the request, `transaction.stopped_step`
(`{ name, state, evidence? }`) names the apply step that stopped the update: the first one that `failed` or was left
`started` (uncertain), with its reason as above. So a rolled-back update still says which step stopped it and why.
The nightly job records the same step and reason for its own attempts (`api.CoreStoppedStep`). Since 0.6.22
`transaction.from_version` names the release the request started from.

The update panel (Settings → System, `core-system-update.tsx`) shows the reason next to an uncertain step and below
a failed one. After a request ended `rolled-back`, or `cancelled` with a failed step, it shows a notice that the
installed release is unchanged, with the step that stopped the update and its reason (`stopped_step`, else the
failed step).

## Automatic updates

From this release a box installs System updates by itself at night (on by default, for new boxes and for boxes
that update to it). Spine's nightly job (`spine/internal/cmd/system_auto_update.go`, started by `api serve`) looks
once a minute and acts only inside the box's **update window**, read in the box's **time zone**:

- **Settings** (`youeye.yaml`, every key optional, `spine/internal/autoupdate`): a top-level `timezone` (an IANA
  name; absent or unknown means UTC, with a log line) and a block
  `updates: { system, apps, window: { start: "HH:MM", end: "HH:MM" }, notice_shown }`. Absent `system`/`apps` means
  on; an absent or unusable window means 03:00–05:00. A window may cross midnight (23:00–01:00). It keeps its clock
  times across a daylight-saving change, so that night it is an hour shorter or longer; a time the clocks skip
  moves later by the skipped length (02:30 is 03:30), east and west of UTC. Spine embeds `time/tzdata`, so the
  image needs no zone files. `PATCH /api/config` refuses an unknown zone or a block it can't use (unknown keys, a
  window of two equal times). Older Spines keep both keys untouched.
- **What it does**, with `updates.system` on and setup completed: the same `Check` and `Submit` as the owner's
  buttons, under a request id starting with `auto-`. It checks at most every 30 minutes; when the channel offers a
  release (stepping stones included, never a downgrade) it `stage`s it. Service parts (Spine, Control Panel,
  dashboard) finish there, without a restart. For a release with an image part the coordinator waits at
  `awaiting-restart`; the job `activate`s it only while at least 30 minutes of the window are left, and does not
  stage such a release at all with less left (`window-short`). A staged release that missed the margin waits for the
  next night. The checkpoint, the counted trial boot and the automatic rollback are the update's own.
- **What it skips:** it never starts beside an unfinished request it did not start (an owner's update, including one waiting for
  its restart), while the System lifecycle barrier is not quiet (setup or restore, container maintenance, an
  unsettled app update, a backup status other than idle or completed), or while the backup operation lock is held.
  Since 0.9.0 it also waits while app work has not settled: in the first 10 minutes after the box started, within 5
  minutes of an app update's end (the newest `updatedAt`, `commit.verifiedAt` or `rollbackVerifiedAt` in the app
  update records), while any app or platform work holds the lifecycle lock (an install, update, removal, backup or
  setup, or the Control Panel's update of an app, a system container or YouEye AI, the night's own included; looked at
  up to five times a second apart, taking the locks without waiting and letting go at once), and while Incus still runs
  an operation (up to five looks; one clear look is enough). Each gives `busy` with its own reason. It asks again right
  before it stages a release it found, and goes on at the first tick after that work ends in the same window; its
  `busy` or `backup` hold is cleared then.
- **Back-off:** a target whose automatic update failed or rolled back, that the owner cancelled, or whose update
  by hand rolled back (seen as the current request when the job looks), is not tried again by the job (`failed[]`);
  a newer release is. These end with nothing changed and are tried again in the next window (the one after the
  night the attempt started in, `deferred_night`): an admission of the checkpoint or of `verify-members` that
  ended before any launch (the job cancels the request, asking again on every tick until Spine has ended it), and a
  checkpoint preflight refusal (Spine cancels it itself; the attempt is recorded `failed` with the preflight's
  reason, which is usually free space). A preparation step (`verify-members`, `stage-host`: download and checks,
  nothing on the box changed yet) that failed, or that was left `started` with an unknown outcome (the phase
  `needs-recovery`), is cancelled the same way (`failed`, its evidence as the reason) and tried again the next
  night: a lost connection or a full download directory is not a reason to skip a release. Such attempts carry
  `retry: true` and stay out of `failed[]`. The owner can still install any of them by hand. A request of the job's own that is
  missing from the record (a lost or unreadable file) is followed again from journal.json.
- **Record:** `/var/lib/youeye/state/updates/system-auto.json` (`youeye.system-auto.v1`, 0644, written only on a
  change): the job's `current` request, the last 30 finished `attempts` (request, from and target versions,
  the night it started in, times, phase and step reached, `result`: installed, rolled-back, failed, cancelled, deferred, unknown, a
  reason, and `retry` when the same release is tried again the next night), `failed[]`, `last_check` and `held` (why the latest window did nothing: `owner-request`,
  `owner-request-awaiting-restart`, `busy`, `backup`, `setup`, `failed-before`, `window-short`, `check-failed`,
  `start-failed`, `admission`, `waiting-restart`, with the night it is for).

The Control Panel turns the record into the update history, notices and Health issues
([control-panel.md](control-panel.md#automatic-updates)); `youeye updates` shows and changes the settings
([spine.md](spine.md#automatic-updates)). A box rolled back to an older release has no job and updates by hand as
before; the settings stay in youeye.yaml for when it comes back.

## Read-only observation

`youeye update core observe` checks, without changing anything, that the machine still runs the installed release:
the running image and seed Spine, the CP and UI files against their archives (record mode, see Installed-file
checks), and the completed schema markers. It creates no users, sessions, migrations or jobs. The `state` is:

- `verified`: every shipped file is present and unchanged (extra files are allowed and counted);
- `modified`: a shipped file is changed or missing; `reason` names the counts per member. A modified box still
  updates;
- `pending` (a System request is running) or `unverified` (the installation could not be observed).

`members[]` gives each role's `summary` and `findings` (`unrecorded`, `changed`, `missing`, `reasons`). Only
`observe` prints `findings.paths` (a sample of up to 20 paths, for the operator's terminal; not stored anywhere).
The status API's observation (`?observe=1`, as `installed.observation`) has the same members without paths.

## Older readers and stepping stones

An update always starts in the installed Spine (only after its own Spine step does the new Spine take over), so
there is no bridge that lets an older box run a newer release's checks. When the installed Spine cannot install the
channel's head, the channel index offers a stepping stone: an intermediate release the box can install first, after
which it updates again. Each stone repeats its document's `minimum_release`, `minimum_reader` and (from 0.6.12)
`sequence` so a box can choose without downloading every document; the document must agree. Stones are tried newest
first (line, then sequence); a box takes the newest one whose reader and `minimum_release` it meets and that is
newer than its installed release, so a chain of stones is walked in order and never skipped. A stone from an index
written before 0.6.12 has no `sequence`; its document says it once fetched. Mark stones with
`Tools/release/index stone add`, or make the outgoing head a stone as the new head is written (`--stone-previous`).

The first real use is the walk 0.6.11 → 0.6.12 → 0.6.13
([releases.md](releases.md#stepping-stones-from-0611-to-0613)): 0.6.13 documents need reader 2 and drop `build`,
which a 0.6.11 reader requires, so 0.6.12 (reader 2, documents still in the old shape) is the stone on every
channel.

Rules for later releases:

- Adding a field to the document, a role, or a capability is fine: old readers ignore the field and treat the role
  as "needs a newer reader" (so publish a stone when old boxes must still update).
- Removing a role, renaming a field or changing a field's meaning needs a new `minimum_reader` and a stone.
- Raising `minimum_release` (`.youeye/minimum-release`, a line) needs a stone for boxes below it, unless the
  release is installed only (0.8.0: reader 3; boxes below it get `reinstall_required` or "needs reader 3", and
  `Tools/release` publishes the first reader-3 head without a stone). Raising the image
  floor (`appliance/recipe.json` `minimum_current_version`, an image identity) does too.
- A State or Data schema bump (a release whose `state_min`/`data_min` excludes older boxes) must also raise
  `minimum_release` and publish a stone that migrates: stones are chosen by `minimum_release` and reader only, so
  a head that refuses a box's schema would otherwise be chosen and then refused at staging.
