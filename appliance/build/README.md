# Appliance build

`build-appliance.sh` runs as root and builds the immutable System image, the
Recovery image, the A/B/Recovery UKIs and the hybrid UEFI installer ISO. It has a
single mode and never signs anything.

## Inputs

The Debian snapshot and the oldest image this image may update from
(`minimum_current_version`, an image build name) are pinned in
`appliance/recipe.json`. The build reads the image floor from there and writes it
into `system-update-manifest.json`; tooling copies the snapshot into the build
inputs below.

The snapshot (`debian_snapshot`, a snapshot.debian.org timestamp) pins every
Debian suite the image uses at that time: `trixie`, `trixie-updates`,
`trixie-security` (from `archive/debian-security/<snapshot>`, which serves the
newest security snapshot before it) and `trixie-backports` (Incus only). APT
installs the newest version any of them offers. Both `mmdebstrap` (the System
image) and `live-build` (the installer system) use the first three, and the build
refuses an image or an installer system in which APT would still upgrade a
package from the pinned suites.

`bump-debian-snapshot [TIMESTAMP] [--packages LIST] [--dry-run]` moves the
recipe to a newer snapshot (by default the newest one at least six hours old,
so its security snapshot has finished importing). It checks that the four
suites answer at that time, refuses a snapshot older than the pinned one or in
the future, and
prints the packages that change: those of the image's package list (`--packages`,
see Outputs) or, without one, the packages the build names. Changing the
snapshot builds a new image, which every box takes through an ordinary System
update; see `docs/releases.md` ("Debian security updates").

The base image of native apps (and of Market apps that run as system containers) is pinned in `appliance/container-base.json`: one build of the official
Incus image `debian:trixie:amd64:default`, with its build version, combined fingerprint
(the Incus image fingerprint) and the SHA-256, size and server path of
`incus.tar.xz` and `root.squashfs`. `fetch-container-base.sh --into DIR` takes
both files from a cache folder (`CONTAINER_BASE_CACHE`, default
`container-base-cache` in the work directory; `<cache>/<fingerprint>/`), filling
it from `images.linuxcontainers.org` while that build is still listed there, and
refuses any byte that differs from the pin. The image server keeps a build only
for a few days: when the pinned one is neither cached nor listed, the script
stops and asks for `fetch-container-base.sh --bump`, which writes the newest
listed build into the pin and fills the cache (like `bump-debian-snapshot`, it
never moves back). Commit the pin, then build. The build copies the two files and
the pin into the System image at `/usr/share/youeye/container-base/` (about
110 MB) and prints the fingerprint; the Recovery image is made without them. A
new pin means a new image, and boxes move to it with their next System update:
Spine imports it and moves the `youeye-debian` alias, and native apps move onto it
at their next app update. The Control Panel, dashboard and AI service run from OCI
images on their own pinned base (`.youeye/build/oci-base.json`) and are never
rebased. Move the pin with the monthly Debian snapshot bump
(`fetch-container-base.sh --bump`), so the containers get Debian's fixes too.

A box never sleeps: `appliance/systemd/logind.conf.d/20-youeye-appliance.conf` (a shut
lid and the sleep keys do nothing) and `appliance/systemd/sleep.conf.d/20-youeye-appliance.conf`
(no suspend, no hibernation) go into the System image and into the installer's live
system, both under `/usr/lib/systemd`.

`BUILD_INPUTS_PATH` (default `appliance/build-inputs.json`, absent from source)
names a `youeye.build-inputs.v1` file, validated by `build-inputs.sh`. It names
the exact Spine, Control Panel and UI artifacts by git tree and sha256, and no
version (since 0.6.13):

```json
{
  "schema": "youeye.build-inputs.v1",
  "debian_snapshot": "20260805T142647Z",
  "components": {
    "spine":         {"source_tree": "<40 hex>", "artifact_sha256": "<64 hex>", "source_date_epoch": 1},
    "control_panel": {"source_tree": "<40 hex>", "artifact_sha256": "<64 hex>", "source_date_epoch": 1},
    "ui":            {"source_tree": "<40 hex>", "artifact_sha256": "<64 hex>", "source_date_epoch": 1}
  }
}
```

`YOUEYE_VERSION` (the image build name `X.Y.Z-dev.N`) and `YOUEYE_LINE` (`X.Y.Z`,
the line in `VERSION`) come from `.youeye/build/lib.sh`. The build name is the
image's internal identity: it is written only as `image_version` in
`appliance-manifest.json` (and in the image) and as `target_image_version` in
`system-update-manifest.json`, because the A/B engine orders and keys images by it.
It is never shown. The manifests' `release_set` names each
part by the line, its git tree and sha256.

The build compiles Spine (or reuses `YOUEYE_SPINE_FILE`) with the line and tree in
its ldflags, like `.youeye/build/spine`, and refuses to continue unless its sha256
equals `components.spine.artifact_sha256`. Control Panel and UI hashes are pinned
in the image so first deployment fetches exactly those bytes. `ARTIFACT_KIND=test`
marks a build as test-only. Other optional variables: `OUTPUT_DIR`, `WORK_DIR`,
`LIVE_BUILD_APT_PROXY`, `LIVE_BUILD_ATTEMPTS`, `PACKAGE_LIST_PATH`, `APPLIANCE_TEST_FAULT`.

## Outputs

Exactly eleven files: `system-root.img.zst`, `internal-recovery.img.zst`,
`system-a.efi`, `system-b.efi`, `recovery.efi`, `youeye-appliance-amd64.iso`,
`youeye-installer-linux-amd64`, `youeye-system-updater-linux-amd64`,
`appliance-manifest.json`
(`youeye.appliance.manifest.v1`), `system-update-manifest.json`
(`youeye.system-update.v1`) and `build-inputs.json`. Both manifests are unsigned
and list their image assets by sha256 and size. The ISO carries the manifests
and build inputs in its `appliance/` payload directory. `core-release.json`
binds the manifests by sha256, so no detached signature exists.

Beside them (never one of the eleven), the build writes the image's Debian
package list, `debian-packages.tsv`: a comment line with the snapshot, then one
line per installed package with its version, source package and source version,
tab-separated. It goes to `PACKAGE_LIST_PATH` (an absolute path outside the
output and work directories; default `debian-packages.tsv` in the output
directory's parent), and the build log prints it between
`== Debian packages in the System image (snapshot …) ==` and
`== end of Debian packages ==`.

## How full the images are

A System slot is 6 GiB and never grows by an update. After making each image the
build prints its fill level, `System image: <used> GiB of 6 GiB (<n>%)` and
`Recovery image: <used> GiB of 4 GiB (<n>%)` (blocks in use from the ext4
superblock, file system metadata included), and refuses an image over 90%
(`IMAGE_FILL_LIMIT_PERCENT` in `image-fill.sh`) with a message that names it:
before `mkfs.ext4` when the files alone are over the limit, after it when the
image is, and in its place when `mkfs.ext4` can't fit them. Both levels go into
`system-update-manifest.json` as `image_fill.system` and `image_fill.recovery`
(`used_bytes`, `size_bytes`, `percent`, `limit_percent`), an optional field that
Spine's reader ignores; `appliance-manifest.json` is unchanged, because the
installer reads it strictly. `image_fill_test.sh` checks the helper on small
images.

The installer ISO is a release file, and GitHub takes release files only under
2 GiB. The build prints `Installer ISO: <n> bytes, limit <n>.` and refuses an ISO
of 2 GiB less 32 MiB or more, so growth is caught while there is still room.
What keeps it small: the System and Recovery images at Zstandard level 19, 1 MiB
squashfs blocks for the installer's live system, no firmware for router and ARM
board chips (dpkg `path-exclude`, in both systems) and no Bluetooth firmware in
the installer's live system, which joins Wi-Fi only.

## Reproducibility

Filesystem UUIDs, the ISO GPT GUID and all timestamps derive from the source
commit and `SOURCE_DATE_EPOCH`. System and recovery images use Zstandard 1.5.7,
level 19, four workers and a 27-bit long window; the two images compress one
after the other, so compression holds about 1.3 GB at a time, not twice that. The
output is the same for any number of workers. The source pins
these parameters and rejects a different compressor version.
