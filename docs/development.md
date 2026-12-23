# Development: building, releasing and testing

YouEye has boxes in real use (since 2026-11-22). Every release must update every installed box, from stable 0.6.15
on, through the normal update and without a reinstall. Test machines can still be wiped for a test, but a reinstall
never stands in for a working update. A change that can break an installed box, or seems to need a `v2`, goes to the
owner first, with alternatives ([naming rule](#naming-rule)).

## Toolchains

| Tool | Version | Why it is exact |
|---|---|---|
| Go | toolchain `go1.27.5` (`spine/go.mod`, `installer/go.mod`; language `1.26.0`, the lowest the `golang.org/x` modules take) | Go downloads it automatically when the local Go is older |
| Node | **exactly `v26.15.1`** (`.node-version`) | `scripts/bundle-node-runtime.mjs` (in `control-panel/`, `ui/` and the YouEye-Canvas app template, which pins its own in its `.node-version`) copies the running `node` binary into the package and checks its SHA-256; the build server builds each commit with the Node its `.node-version` names |
| pnpm | **exactly `12.30.1`** (`packageManager`; pnpm 11 and later read their settings only from `pnpm-workspace.yaml`) | Node builds run `pnpm install --frozen-lockfile --offline` against `YOUEYE_PNPM_STORE_DIR`; fill that store once online with `pnpm fetch --store-dir <dir>` |

## Building

The entrypoints in `.youeye/build/` build one component each (see
`.youeye/build/README.md`). Each needs a clean checkout of one commit plus
`YOUEYE_OUTPUT_DIR` and `YOUEYE_WORK_DIR`.

| Component | Where | Notes |
|---|---|---|
| Spine | any Linux | seconds |
| Control Panel, UI | any Linux | a few minutes; Node and pnpm pinned as above. The CP build also runs a set of spec files first. |
| Native apps | any Linux | the app repo's own `.youeye/build/app` |
| Appliance image | **as root** on Debian | needs `mmdebstrap`, `live-build` (`lb`), `ukify`, `xorriso`, `debugfs`, `jq`, `go`, exactly `zstd` 1.5.7, and an APT cache on `127.0.0.1:3142` (`LIVE_BUILD_APT_PROXY`). Takes tens of minutes. |

Every entrypoint needs `YOUEYE_VERSION` (the build version `X.Y.Z-dev.N`; `X.Y.Z` must equal `VERSION`) and builds
from a commit whose git tree identifies the build (`YOUEYE_SOURCE_TREE`); `.youeye/build/lib.sh` exports the line as
`YOUEYE_LINE`. Nothing in the source tree carries the build number `N`, and since 0.6.13 nothing built carries the
build name: Spine's `-ldflags` and the Control Panel's and UI's `version.json` name the line and the tree. Only the
image keeps the build name, as its internal identity (`image_version` in its manifests, never shown); see
[releases.md](releases.md).

**Version numbers (0.Y.Z).** `VERSION` holds the line `X.Y.Z` in YouEye, Pointer and every native app. A normal
release raises Y (the line after 0.6.24 is 0.7.0, then 0.8.0); a patch of a released line raises Z (0.7.1); X moves
only on the owner's word. Screens show **0.7**, documents keep **0.7.0**: anything a person reads (a screen, a short
CLI line, the console, a release title) goes through the one display rule, `X.Y` when Z is 0, `X.Y.Z` for a patch,
"0.7 Dev 5" / "0.7 Alpha 3" / "0.7 Beta 2" for a prerelease (Go `releasecache.DisplayVersion`, TypeScript
`displayRelease` and `displayAppVersion` in `control-panel/src/lib/version.ts`). Everything a program reads keeps the
full name: `VERSION`, release documents, indexes, tags, `minimum_release`, `requires.youeye`, API fields, `--json`,
`--verbose` and logs; the readers refuse a two-part `0.7`. Never print a raw `version` field on a screen, and never
test a version by its text (a "0.6" prefix): compare with `CompareLines` / `CompareReleases` (Go) or
`compareLines` / `compareReleases` (TypeScript). See
[releases.md](releases.md#versions-one-build-a-name-per-channel).

The image build takes `YOUEYE_BUILD_INPUTS`, a `youeye.build-inputs.v1` file:

- the Spine, CP and UI artifacts by source tree, SHA-256 and source epoch (no version since 0.6.13; a file that
  still names one is refused);
- the Debian snapshot, which comes from `appliance/recipe.json`. The image floor (`minimum_current_version`) is read
  from the recipe by the image build itself.

The snapshot pins `trixie`, `trixie-updates`, `trixie-security` and `trixie-backports` at one time, so Debian's
security fixes enter the image only when the snapshot moves: `appliance/build/bump-debian-snapshot` moves it (every
month, and at once for a high-urgency fix; see [releases.md](releases.md#debian-security-updates)). Run it with
`--dry-run` to see what would change, and with `--packages <debian-packages.tsv>` to compare with an image's own
list. Each image build prints its Debian package list (package, version, source package and source version) in its
log and writes it beside the outputs as `debian-packages.tsv` (`PACKAGE_LIST_PATH`); it is not one of the outputs.

Native apps (and Market apps that run as system containers) start from the Debian 13 (trixie) base image
pinned in `appliance/container-base.json` and carried in the System image. To move to a newer build of it (with the
monthly Debian snapshot bump, at once for a high-urgency fix, or when a build stops with "the pinned container base
is no longer published"), run `appliance/build/fetch-container-base.sh --bump` in your checkout: it pins the newest
build the image server lists and fills its cache. Commit `appliance/container-base.json` alone, then build the
image as usual; the image build log prints `container base fingerprint <sha256>`. Boxes take it with their next
System update, which imports it and moves the `youeye-debian` alias; native apps move onto it at their next app update
([appliance/build/README.md](../appliance/build/README.md), [releases.md](releases.md#debian-security-updates)).

YouEye's own OCI images (the `control-panel` and `ui` entrypoints write `image.tar` as their only output;
[architecture.md](architecture.md#the-pieces)) start from the base pinned by
digest in `.youeye/build/oci-base.json` (distroless Debian 13: the C library, the C++ runtime, CA certificates),
plus one layer for each Debian package the pin's `packages` adds (today `libatomic1`, which Node.js from 26 needs and
distroless leaves out; each pinned by name, version, sha256 and size, fetched from its first url that gives those
bytes, and recorded in `/var/lib/dpkg/status.d` as distroless records its own). The build refuses an image whose own
start program (`.youeye-runtime/node`, Pointer's Bun) names a library the base and its packages don't carry: add the
Debian package of the base's Debian release to `packages`. `scripts/build-oci-image.py --bump-base` pins the newest
build of its tag and fills the cache; move it with the Debian snapshot (every month, and at once for a fix the base
needs), move each package to the version that release carries, commit the pin alone, then build. The build fetches
the base's layers from its registry by digest into `YOUEYE_OCI_BASE_CACHE` (default: the work folder) and checks
every byte against the pin; `scripts/build-oci-image_test.py` tests it offline. The pin is outside
`appliance/`, so moving it does not make a new System image.

The builder and its tests are shared with YouEye Canvas, which builds an app file's image with them: its
`scripts/build-oci-image.py` and `scripts/build-oci-image_test.py` are the same files, and both copies change together.
`scripts/build-oci-image.sha256` (the same in both repositories) records their SHA-256 as last synced, and a test in
`scripts/build-oci-image_test.py` fails, naming the other repository, when either file differs from it. Make the same
change in both repositories, then refresh the record in both, from the repository root:
`sha256sum scripts/build-oci-image.py scripts/build-oci-image_test.py > scripts/build-oci-image.sha256`.
The record alone misses a change whose record was refreshed in one repository only, so a second test compares the
files themselves with YouEye Canvas checked out beside this repository (`../YouEye-Canvas`) when both are on the same
work branch, or with the folder `YOUEYE_OCI_OTHER_COPY` names; otherwise (no checkout, or two clones on `dev` while a
change is merged in one repository and not yet in the other) it is skipped, saying so. A download is tried again only
after a passing network failure (a dropped connection, a cut TLS record, DNS, a registry 5xx); a refusal (4xx) or a
failure to write into the cache (a full disk) stops at once.

The image bakes no repository, branch, channel or Market source: the installer records the repository and channel
in protected State, so one image is promoted unchanged through every channel. Pass the Spine you already built as
`YOUEYE_SPINE_FILE`; its SHA-256 must match the inputs.

**Image inputs.** The publish tool rebuilds a part only when its inputs changed: it hashes the git tree listing of
each part's paths and reuses the earlier release's files when the fingerprint is the same. The image's inputs are
`appliance/`, `installer/`, `releasecache/`, `.youeye/build/appliance`, `.youeye/build/installer` and
`.youeye/build/lib.sh`. A change to any of them, even a comment, makes a new image, and an image change reboots
every box into the other slot. Spine (`spine/`, plus `releasecache/` and `appliance/ordering`), the Control Panel and
the UI each have their own inputs and update without a reboot.

### Build the web apps with Docker

Run these commands from the root of a clean checkout. The Dockerfiles read the release line from `VERSION`
and use the commit and tree passed by the caller. The bundled Node runtime targets Linux on x86-64.

```sh
source_commit=$(git rev-parse HEAD)
source_tree=$(git rev-parse 'HEAD^{tree}')

docker build --platform linux/amd64 -f control-panel/Dockerfile \
  --build-arg YOUEYE_SOURCE_COMMIT="$source_commit" \
  --build-arg YOUEYE_SOURCE_TREE="$source_tree" -t youeye-control-panel .
docker build --platform linux/amd64 -f ui/Dockerfile \
  --build-arg YOUEYE_SOURCE_COMMIT="$source_commit" \
  --build-arg YOUEYE_SOURCE_TREE="$source_tree" -t youeye-ui .
```

## Publishing a System release

1. Put the 15 build outputs in one directory under their asset names:
   - the 12 image outputs (including both manifests and `build-inputs.json`);
   - `spine-linux-amd64`;
   - `cp-standalone.tar`;
   - `ui-standalone.tar`.
2. Run `scripts/assemble-core-release.py --version <X.Y.Z-dev.N> --source-tree <tree> --minimum-release <line>
   --artifacts <dir>` (`<line>` from `.youeye/minimum-release`; `--sequence` defaults to now). It writes
   `core-release.json` (no `build`, no member `build_version`, `minimum_reader: 2`) and `SHA256SUMS`. When the image
   did not change, add `--reuse <previous core-release.json>=image` (or `=spine`, `=cp`, `=ui`): those members are
   copied unchanged (a member of an older-shape release without its `build_version`) and their blobs name the
   earlier release that holds the file, so only the rebuilt files need to be in `<dir>`.
3. Create release `youeye-v<version>` (prerelease) in the development repository, upload every file plus
   `installer/scripts/install.sh`, and point the `dev` channel index at it.
4. Promote it to alpha, beta and stable without rebuilding: each promotion writes a new document for the same files
   (copied to GitHub for beta and stable) and moves that channel's index (see [releases.md](releases.md)). Promote
   `youeye` alone (`Tools/release/promote youeye <channel>`), not `all`, until the native apps and Pointer are
   rebuilt in the new document shape: `all` would carry their old-shape dev heads to every channel.

## Installing a development build

On a Proxmox host, as root:

```sh
curl -fsSLo install.sh https://<forge>/<owner>/YouEye/releases/download/<tag>/install.sh && \
  sh install.sh --repository https://<forge>/<owner>/YouEye --channel dev
```

- **Unattended test installs:** add `--silent --yes --erase-confirmed --vmid <id> --target-storage <storage>
  --iso-storage <storage> --cpu 4 --memory 8192 --target-disk-gb 64`.
- **Native apps and Pointer** come from the box's channel index, like the System. The official Market is the box's
  own setting, not its channel: every box reads `main` (`https://market.youeye.me/`), and `dev`
  (`https://market.youeye.me/dev/`) only when its owner chose it (`youeye market official-lane dev`, or "Change…" on
  Market → Sources); a test box that tests the catalog's `dev` branch sets it ([market.md](market.md),
  [market-format.md](market-format.md)).
- **Spine changes** never need a new image: a Spine-only release updates a box in about a minute without a reboot.
  To try a binary by hand, `youeye spine install <file> --sha256 <d> --version <v>` runs it as a trial and rolls
  back if it is unhealthy ([spine.md](spine.md)).

## The quick loop on a test box

A branch build and an update through the Spine API is the real test of a change (the developer's gate tests, and
every change to what a box does at install, update, boot or rollback). Between those, a part can be swapped on a test
box in minutes:

| Change | Quick loop | Undo |
|---|---|---|
| Spine | build `.youeye/build/spine`, then `youeye spine install <file> --sha256 <d> --version <v>` (a trial that rolls back when unhealthy) | `youeye spine rollback` |
| Control Panel (and YouEye ID) | build `.youeye/build/control-panel`, copy `image.tar` to the box, `youeye core try control image.tar --expect sha256:<digest>` | `youeye core try control --undo` |
| Dashboard | build `.youeye/build/ui`, then `youeye core try ui image.tar --expect sha256:<digest>` | `youeye core try ui --undo` |

- **The digest** is the image's manifest digest: the build prints it (`IMAGE <file> sha256:<digest> <bytes>`), and
  `python3 scripts/build-oci-image.py --digest image.tar` prints it again. A file that is another image is refused
  before anything changes.
- **What it does** ([spine.md](spine.md#core-containers)): the part's containers are made from the image as a System
  update makes them, the release's kept stopped beside them; each must answer within three minutes and the image's
  schema step runs; any failure gives the kept container back by itself. Trying another image keeps the release's
  container; `--undo` gives the release's container back at once. `--keep` removes it (and frees its image); a
  failure after that gives the kept try back, and `--undo` makes the part from the release's file again.
- **What it does not undo:** a schema change the tried image made to a database stays after `--undo`; use a box you
  can throw away.
- **A Spine change that `core try` needs** (a new Spine with a branch's Control Panel): `youeye spine install` the
  branch's Spine first, then `youeye core try`.
- **Before an update** on the same box, `--undo` first. A deploy puts the release's image back by itself; a System
  update commits a pending try and replaces the part only when the update changes it (the tried container it keeps
  goes with the next `core try` or the daily prune).
- **A try cut short** (the SSH session dropped, Ctrl-C): the next `youeye core try … --undo` gives the part its kept
  container back, started, with its marker, and removes the image the try loaded.
- Refused while a System update, a recovery or an independent copy is unfinished. Root only; hidden from help;
  never for a box in real use.

## Tests

| Suite | Command |
|---|---|
| Go | `umask 022` first, then `go vet ./... && go test ./...` in `releasecache`, `spine`, `installer` and `appliance/ordering`. With a group-writable umask (0002) some Spine tests fail with "unsafe … directory". |
| Control Panel | each spec file with `node --import tsx --test <file>` from `control-panel/`, using Node 26.15.1, plus `tsc --noEmit` |
| UI | `pnpm --dir ui run typecheck` |
| Motion (`packages/motion`, the one motion system of the dashboard and the Control Panel) | `pnpm --dir packages/motion test`; in a browser (the lockfile's Playwright Chromium) `pnpm --dir packages/motion run test:browser` |

Where two components exchange a document, a fixture in `contracts/` is written by the producer's test and parsed by
the consumer's real code (`contracts/README.md`). Regenerate it with `YOUEYE_UPDATE_CONTRACTS=1` after an intended
change and run both sides.

## Naming rule

Nothing first-party is versioned as a second or later variant: schema IDs stay `.v1` and change only compatibly
([compatibility rules](#compatibility-rules-for-later-changes)). Never change the meaning of a `.v1` format in place,
and never add a `v2` to get around that. A reader stays as long as a supported release (stable 0.6.15 or later) can
still produce what it reads. A change that can't be made compatibly is written up for the owner (what breaks, for
which releases, at least two alternatives, a recommendation) and is built only after the owner picks one.

- **Numbers start at 1.** Numeric schema and format versions are `1`. Database migration chains are never squashed
  again: installed boxes have run them (Pointer: `0001_baseline.sql`, version 1), so the next change adds `0002`.
- **No "legacy" paths.** Code that reads or converts data that no supported release produces is deleted, not
  renamed. If current code still produces the data, name the path after what it does.
- **Left alone:** external versions (third-party APIs such as `/api/v3`, Docker manifest media types, Go module
  `/vN` paths, IPv4/v6, OAuth2, HTTP/2), semver release versions, model and product names, and the live YouEye
  Names service's snapshot format.
- **A new manifest field** ships in a YouEye release before any market uses it, and gets a row in the "field, since
  version" table (`control-panel/src/lib/market/app-format/since.ts`). An older Control Panel refuses a field it
  doesn't know, so an app that uses it must say `requires: { youeye: ">=<that version>" }`; the generator refuses it
  otherwise, and older boxes list it as needing a newer YouEye ([market-format.md](market-format.md#building-a-market)).

Check with `git grep -nE '\b[vV][2-9]\b|[._-][vV][2-9]\b|V[2-9][A-Z]|schemaVersion:\s*[2-9]|format:\s*[2-9]|[Ll]egacy'`.

## Compatibility rules for later changes

Every installed box must keep updating for years (since 2026-11-22, from stable 0.6.15), and any feature must
arrive by update. Three kinds of code
are never replaced by an ordinary update before they act, so their formats follow fixed rules (the update-readiness
audit):

- **The readers that decide whether to accept the next update** (channel index, release documents, download rules):
  - Add fields freely; readers ignore unknown keys (index, core and product releases), skip unknown index products,
    and fail only the one entry that is invalid.
  - A new core role, a removed role, a renamed field or a changed meaning needs a higher `minimum_reader` and a
    **stepping stone** in the index (`Tools/release/index stone add`, or `--stone-previous` on publish and
    promote), so old boxes install an intermediate release first. The same for raising `minimum_release`
    (`.youeye/minimum-release`, a line) or the image floor (`appliance/recipe.json` `minimum_current_version`, an
    image identity that stays a build name).
  - **Reader 2** (Go `CoreReleaseReader`, CP `RELEASE_READER`, since 0.6.12) reads both document shapes: the old
    one with `build` and member `build_version` (`minimum_reader: 1`; 0.6.12 and earlier) and the new one without
    them (`minimum_reader: 2`; 0.6.13 and later). Releases are ordered by line and `sequence` only; `build` is
    checked when present and never used. Channel index entries keep a temporary `build` for 0.6.11 readers. The
    old shape, the temporary entry field and the 0.6.12 stones go at the Release cleanup (Backlog).
  - **Reader 3** (since 0.8.0): the core parts are OCI images. The assembler writes `minimum_reader: 3`, so no
    earlier Spine, a build of 0.8.0 from before the OCI core included, starts applying such a document; 0.8.0 is
    installed from its installer, and no stone leads to it.
  - Files may move to any HTTPS host: set `download_base` in the index entry. Never require a query string,
    credentials or a release-listing API on a box path.
- **Code frozen on a box** (the seed Spine in each image, the other slot after a rollback, Recovery):
  - Records on State and Data: readers ignore unknown keys and writers keep them (`internal/jsonkeep`); add fields,
    don't bump `schema_version` unless old readers must refuse the file ([spine.md](spine.md)).
  - **Dual-written records (0.6.12 until the Release cleanup).** The other slot may still hold a Spine up to 0.6.11
    (reachable from the boot menu), and a 0.6.11 Control Panel may meet records a newer one wrote, so these records
    carry the old fields next to the new ones:
    - the version floor `core-update/version-floor.json`: `build` next to `line`, `sequence` and `version` (a 0.6.11
      Spine refuses a floor without `build`;
      [core-release-contract.md](core-release-contract.md#checking-for-an-update));
    - the Spine selection `spine/selection.json`: every entry keeps a non-empty `version` (a 0.6.11 Spine drops an
      entry without one) next to `line`, `source_tree` and `described_sha256` ([spine.md](spine.md));
    - product floors (Market install records and Pointer state): `build` next to `line` and `sequence`
      ([product-release-contract.md](product-release-contract.md#never-older-never-different));
    - backup identities: `control_panel_version`, `ui_version` and `pointer_version` next to the release keys
      `release`, `control_panel`, `ui` and `pointer` (below).

    A record written by an older version, without the new fields, is read: its sequence comes from the release
    document it names, and the old build rule is used only when that document is gone. Stop writing the old fields
    only when no supported box can run a reader that needs them.
  - Spine's `GET /api/version` keeps answering the binary's own `version`: a 0.6.11 Spine trial-runs the next Spine
    and compares it. What callers show and compare is its `release` field.
  - Recovery reads only slots, ownership and digests. New Recovery actions are request kinds that the System image's
    `youeye-recovery-apply` implements; list them for the Recovery menu in `recovery/menu.json` on State.
- **Backups:** the CP and Spine exchange `youeye.backup.source.v1` (fixtures in `contracts/spine-cp/`, tested from
  both sides). Since 0.6.12 a backup records the installed releases as `release`, `control_panel`, `ui` and
  `pointer`, each `{version, line, sequence, source_tree}`, next to the old build-name fields. A restore refuses a
  backup made by a newer Control Panel, UI or Pointer (compared by key; the same tree is the same software) or a
  newer State/Data schema. An older backup with build names only is compared by line, and within one line by the
  old build rule only when both sides are dev build names. A 0.6.11 Spine refuses the new fields, so the Control
  Panel sends the store request once more with the old fields only when Spine answers "invalid repository store
  request". A backup also records `postgres_major` (the system database's major its dumps came from); a box on
  an older major refuses it until its next System update has moved the database.
- **Databases:** CP and UI tables change additively only (new columns nullable or defaulted) until they have a
  version table (Backlog).
- **Markets** ([market-format.md](market-format.md)): `market.json` and the index may only grow; readers ignore
  unknown fields, and an entry of an unknown `kind` is listed as needing a newer YouEye. Manifests change behind
  `requires.youeye` and the field-since table. A box never accepts a lower `sequence` from the same address, so a
  market is undone with a new commit, never by publishing an older one. The channel indexes carry no `market`
  entry since 0.6.13, so boxes up to 0.6.10 have no Market until they update
  ([releases.md](releases.md#the-frozen-market-entry)).
- **Image inputs** (`appliance/`, `installer/`, `releasecache/`, `.youeye/build/{appliance,installer,lib.sh}`; see
  Building) never change in a release that is meant to update boxes without a reboot. Collect such changes for the
  next image release.

**A check that runs in the installed Spine must never refuse an update because of the state of what the update did
not write.** Such a check runs in the Spine that is already on the box, so a mistake in it cannot be fixed by a
release: the box refuses the very update that would fix it. 0.6.8 and 0.6.9 refused every System update once a
browser had loaded the Control Panel's favicon (Next.js cached the response inside the installed tree). Instead:

- record what you find (counts in the step's evidence) for a tree the update did not write, and check strictly
  only what the request itself wrote ([core-release-contract.md](core-release-contract.md#installed-file-checks));
- put a new requirement in the new Spine (from `apply-cp` on, every step runs in it) or in the release document,
  never in a check the old Spine runs first (`verify-members`, the checkpoint preflight).

**`verify-members`, `checkpoint` and `apply-spine` always run in the installed Spine**, and so does the coordinator
until the Spine step is done. A later release may only loosen what they require; anything stricter is checked by
the new Spine after the Spine step, or in the release document. After `apply-spine` the installed Spine hands the
request to the new one ([core-release-contract.md](core-release-contract.md#the-hand-over-after-the-spine-step)),
which makes four things a contract between a release and the next one; keep all of them working in every Spine:

- `youeye update core resume --request <id>` continues a request whose last finished step is `apply-spine`;
- `youeye update core status --can-resume --request <id>` answers, by reading alone, whether this Spine's `resume`
  can continue the request now: exit 0 with `can_resume: true`, `can_resume_request` (the request asked about) and
  the judged `transaction` only when it can; otherwise a non-zero exit with `can_resume: false` and
  `can_resume_reason`. The previous release's Spine asks this before every hand-over, so a release's Spine must
  keep answering it the same way. A Spine that does not know the flag exits non-zero and is handed nothing;
- the answer of `youeye update core status` carries `transaction.request_id`, `transaction.manifest_sha256`,
  `transaction.phase` and `transaction.steps[].name` / `.state` with their current meaning;
- the checkpoint record's per-container `kept` (`CoreCheckpointContainer.Kept`): the installed Spine writes it, and
  the new Spine's health, completion and recovery read it. Every later Spine reads `kept: true` as "the checkpoint
  left this container alone: no hold, no stop, no start", and an absent `kept` as "fenced", as every Spine before
  it did ([core-release-contract.md](core-release-contract.md#checkpoint-and-recovery), step 2). Only a host update
  or a record of an earlier Spine has none.
- the journal's `postgres_move` and the record `/var/lib/youeye/postgres/upgrade/<sha256(request)>/move.json`
  (`youeye.postgres-move.v1`): the Spine that stages a request decides whether its graph has `move-postgres` and
  `recovery-postgres`, and every later Spine keeps that graph, runs `move-postgres` through the new Control
  Panel's `/api/appliance/core-postgres` (a 404 means "kept"), and undoes a move it finds in the record in
  `recovery-postgres` ([core-release-contract.md](core-release-contract.md#the-postgresql-move)). Keep the
  record's states and stages meaning what they mean today; a new stage after `starting` must be undoable the same
  way. The times are a contract too: the Control Panel undoes a move at 100 minutes and Spine waits 110, inside the
  action process's 2 hours; a change to one checks the others. The update check's `postgres_move` comes from the
  same decision (`CoreRequestMovesPostgres`) as the journal's.

A defect in a release's coordinator now shows during the update **to** that release, so the update from the
previous release with a Spine change is part of every release's tests.

**Which Spine runs what** in a service update with a Spine change. Every step is a unit that starts through the
launcher, so it runs the Spine that is current when it starts:

| Piece | Spine |
|---|---|
| `verify-members`, `checkpoint`, `apply-spine` | the installed one |
| `apply-cp`, `move-postgres`, `apply-ui`, `authenticated-health` | the new one |
| the coordinator | the installed one until `apply-spine` is done, then the new one (0.6.10 and older: the installed one to the end) |
| `recover` started after `apply-spine`: its coordinator, `recovery-fence`, `recovery-postgres`, `recovery-paired-restore` and the first pass of `recovery-health` (which returns the box to the previous Spine and then checks the services in the same process) | the new one |
| any later command on that box (`recover` again, `resume`, `status`) | the previous one |
| `recover` of an update that failed in `checkpoint` or `apply-spine` | the installed one, every step |

So what a release's Spine accepts in `apply-cp` and in the first pass of `recovery-health` is decided by the
release, and whatever a second pass of `recovery-health` checks is checked by the previous Spine: a recovery leaves
the box in a state the previous Spine accepts byte for byte (the recorded selection is the example,
[core-release-contract.md](core-release-contract.md#the-recorded-selection)). The update **from a box that took a
promotion as an update** (dev, then alpha, then the next dev build) is part of every release's tests as well.

`TestCorePayloadCheckSitesUseTheDecidedMode` (`spine/internal/systemupdate/core_payload_sites_test.go`) pins the
literal mode argument of each installed-file check call, per function in source order; a computed mode is pinned
there only as its expression, and what the mode functions return is pinned by
`TestCoreStageModeFollowsTheStageReceipt`, `TestCoreHealthIsStrictOnlyForATreeThisRequestWrote` and
`TestCoreInstalledHealthModeTable`. Changing a mode is a deliberate edit of these tests. A framework upgrade that starts
writing into the installed tree is caught by the Control Panel and UI build guard
([releases.md](releases.md#build-guard-control-panel-and-ui)).
