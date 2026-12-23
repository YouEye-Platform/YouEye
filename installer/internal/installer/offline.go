package installer

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	"github.com/youeye-platform/YouEye/releasecache"
)

// defaultOfflineDir is where the live launcher links the offline installer's
// bundle (the ISO's /offline folder), when the ISO has one.
const defaultOfflineDir = "/run/youeye-appliance/offline"

// offlineRelease is the release an offline installer carries
// (releasecache.OfflineBundle): it installs that release, with or without a
// network, and never looks up a channel. Reading it checks the description,
// the release document and that the document is this ISO's own release; every
// file is checked later, before any disk change (verifyOfflineFiles).
type offlineRelease struct {
	dir     string
	bundle  releasecache.OfflineBundle
	release releasecache.CoreRelease
	raw     []byte
	digest  string
}

// readOfflineRelease returns nil when dir holds no bundle (an ordinary ISO).
// A bundle that is there but wrong stops the installer: it would otherwise go
// online for a release the owner did not download.
func readOfflineRelease(dir string, media verifiedApplianceBundle) (*offlineRelease, error) {
	if dir == "" {
		return nil, nil
	}
	if _, err := os.Stat(filepath.Join(dir, "bundle.json")); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	bundle, err := releasecache.LoadOfflineBundle(dir)
	if err != nil {
		return nil, offlineDamaged(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "core-release.json"))
	if err != nil {
		return nil, offlineDamaged(err)
	}
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	if digest != bundle.YouEye.SHA256 {
		return nil, offlineDamaged(errors.New("its release document differs from its description"))
	}
	release, parsedDigest, err := releasecache.ParseCoreRelease(raw)
	if err != nil {
		return nil, offlineDamaged(err)
	}
	if parsedDigest != digest || release.Tag != bundle.YouEye.Tag || release.Version != bundle.YouEye.Version {
		return nil, offlineDamaged(errors.New("its release document names another release"))
	}
	if err := releasecache.CheckSourceChannel(bundle.Repository, bundle.Channel); err != nil {
		return nil, offlineDamaged(err)
	}
	if err := bindCoreInstallBundle(release, media); err != nil {
		return nil, offlineDamaged(errors.New("its release is not the one this ISO's System belongs to"))
	}
	return &offlineRelease{dir: dir, bundle: bundle, release: release, raw: raw, digest: digest}, nil
}

func offlineDamaged(err error) error {
	return fmt.Errorf("The offline files on this installer are damaged (%v). Nothing on any drive was changed. Download the offline installer again.", err)
}

// selection is the release as the installer answer carries it.
func (o *offlineRelease) selection() *coreAnswerSelection {
	return coreAnswerFromRelease(applianceRelease{core: &o.release, coreRaw: o.raw, coreSHA256: o.digest, Repository: o.bundle.Repository, TagName: o.release.Tag, DownloadBase: o.bundle.YouEye.DownloadBase})
}

// policy is what the box follows after the installation: the bundle's
// repository and channel, whatever was chosen on screen.
func (o *offlineRelease) policy() applianceReleasePolicy {
	return applianceReleasePolicy{Schema: releasePolicySchema, Repository: o.bundle.Repository, Channel: o.bundle.Channel, CoreManifestSHA256: o.digest}
}

// title names the release in words: "YouEye 0.12 (Stable)".
func (o *offlineRelease) title() string {
	return "YouEye " + releasecache.DisplayVersion(o.release.Version) + " (" + channelTitle(o.bundle.Channel) + ")"
}

// verifyOfflineFiles checks every file of the bundle by size and SHA-256, and
// that this is still the bundle that was read, before any disk change.
func verifyOfflineFiles(o *offlineRelease) error {
	media, err := releasecache.VerifyOfflineMedia(o.dir)
	if err != nil {
		return offlineDamaged(err)
	}
	if media.Bundle.YouEye.SHA256 != o.digest || media.Bundle.ReleaseCacheSHA256 != o.bundle.ReleaseCacheSHA256 {
		return offlineDamaged(errors.New("its files changed while the installer ran"))
	}
	return nil
}

// offlineCopyArgs copies a verified bundle onto State (stateMount/offline):
// objects by their full digest, each checked again after it is written, into
// a partial folder that becomes offline/ in one rename. First deployment moves
// it to Data (releasecache.MoveOfflineToData). It refuses to fill State:
// releasecache.OfflineStateReserve must stay free once the boot files
// (bootFiles, written to State after it) are there too.
func offlineCopyArgs(dir string, bootFiles ...string) []string {
	return offlineStateArgs("copy", dir, bootFiles)
}

// offlineSpaceCheckArgs only checks that the copy will fit (State mounted, nothing written): a reinstall that keeps
// the box's settings runs it before it changes anything.
func offlineSpaceCheckArgs(dir string, bootFiles ...string) []string {
	return offlineStateArgs("check", dir, bootFiles)
}

func offlineStateArgs(mode, dir string, bootFiles []string) []string {
	script := `set -eu
source="$1"; state_root="$2"; reserve="$3"; mode="$4"; shift 4
bundle="$source/bundle.json"
test -f "$bundle"
test ! -L "$bundle"
cache="$source/release-cache"
target="$state_root/offline"
partial="$state_root/offline.partial"
need=$(jq -er '.bytes' "$bundle")
boot=0
for file in "$@"; do boot=$((boot + $(stat -c %s -- "$file"))); done
# A copy already there (a reinstall) is replaced: its room counts as free.
held=$(du -sb -- "$target" "$partial" 2>/dev/null | awk '{s += $1} END {print s + 0}')
free=$(df -B1 --output=avail "$state_root" | tail -n 1 | tr -d ' ')
if [ $((free + held)) -lt $((need + boot + reserve)) ]; then
  echo "The offline files need $need bytes; the settings area has $((free + held)) free." >&2
  exit 1
fi
[ "$mode" = copy ] || exit 0
test "$(sha256sum "$cache/index.json" | awk '{print $1}')" = "$(jq -er .release_cache_sha256 "$bundle")"
rm -rf "$target" "$partial"
mkdir -p "$partial/release-cache/objects"
cp -- "$bundle" "$partial/bundle.json"
cp -- "$cache/index.json" "$partial/release-cache/index.json"
jq -r '.objects[].sha256' "$cache/index.json" | sort -u | while IFS= read -r digest; do
  printf '%s\n' "$digest" | grep -Eq '^[0-9a-f]{64}$'
  relative=$(printf '%s\n' "$digest" | awk '{print substr($0,1,16) "/" substr($0,17,16) "/" substr($0,33,16) "/" substr($0,49,16)}')
  test -f "$cache/objects/$relative"
  test ! -L "$cache/objects/$relative"
  cp -- "$cache/objects/$relative" "$partial/release-cache/objects/$digest"
  test "$(sha256sum "$partial/release-cache/objects/$digest" | awk '{print $1}')" = "$digest"
  chmod 0400 "$partial/release-cache/objects/$digest"
done
chmod 0400 "$partial/bundle.json" "$partial/release-cache/index.json"
chmod 0700 "$partial" "$partial/release-cache" "$partial/release-cache/objects"
sync -f "$partial"
mv -T "$partial" "$target"
sync -f "$state_root"`
	name := "youeye-offline-" + mode
	return append([]string{"-c", script, name, dir, stateMount, strconv.FormatInt(releasecache.OfflineStateReserve, 10), mode}, bootFiles...)
}
