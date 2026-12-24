package systemupdate

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/youeye-platform/YouEye/appliance/ordering"
	"github.com/youeye-platform/YouEye/releasecache"
	"github.com/youeye-platform/YouEye/spine/internal/appliance"
)

// The release a box installs is chosen once. An installer that got an answer
// file, or carries its release, wrote the choice to State before the first
// start. An installer used from its own screens asks for no network and
// writes none: the policy names only the repository and channel, and the
// first start chooses the channel's release as soon as the box is online.
//
// The choice is three files, written in this order: where the release's files
// live (core-update/download-bases.json), the release document
// (bootstrap/core-release.json), and its digest in the policy, which makes it
// final. A choice cut off before the last write is finished from the document
// that is already there, so the box never holds half of two choices.

// Why the first start waits instead of going on. FirstWait.Detail says it in
// one sentence for the person at the box.
const (
	FirstWaitReleaseServer  = "release_server"
	FirstWaitNewerInstaller = "newer_installer"
	FirstWaitOldInstaller   = "old_installer"
)

// FirstWait is a reason to wait and look again; nothing was written.
type FirstWait struct {
	Reason string `json:"reason"`
	Detail string `json:"detail"`
	// Slower says the release host asked for fewer requests (403 or 429).
	Slower bool `json:"slower,omitempty"`
	// Cause is for the journal, not for the person.
	Cause error `json:"-"`
}

func (w *FirstWait) Error() string {
	if w.Cause != nil {
		return w.Detail + " (" + w.Cause.Error() + ")"
	}
	return w.Detail
}

func (w *FirstWait) Unwrap() error { return w.Cause }

// FirstChoice chooses the release of a box that has none yet.
type FirstChoice struct {
	Root            string // the bootstrap State directory
	ImagePath       string // the running image's sealed marker
	InstalledBundle string // the bundle manifest the installer left on State
	Client          *http.Client
}

// InstalledFirstChoice is the FirstChoice of the installed appliance.
func InstalledFirstChoice() FirstChoice {
	return FirstChoice{Root: CoreBootstrapPath, ImagePath: appliance.ManifestPath, InstalledBundle: CoreInstalledBundlePath}
}

// FirstChoiceResult is the release the box installs.
type FirstChoiceResult struct {
	Schema         string `json:"schema"`
	Version        string `json:"version"`
	ManifestSHA256 string `json:"manifest_sha256"`
	// Changed says this run made the choice (or finished one cut off).
	Changed bool `json:"changed"`
}

// Select chooses the release, once. It returns a *FirstWait when the box has
// to wait, and writes nothing then.
func (c FirstChoice) Select(ctx context.Context) (FirstChoiceResult, error) {
	policyPath := filepath.Join(c.Root, "release-policy.json")
	result := FirstChoiceResult{Schema: "youeye.first-choice.v1"}
	policy, err := LoadReleasePolicy(policyPath)
	if err != nil {
		finished, digest, finishErr := c.finishCutOff(policyPath)
		if finishErr != nil {
			return result, finishErr
		}
		if finished == nil {
			return result, err
		}
		result.Version, result.ManifestSHA256, result.Changed = finished.Version, digest, true
		return result, nil
	}
	if policy.Chosen() {
		release, digest, err := ReadCoreSelection(c.Root)
		if err != nil {
			return result, err
		}
		result.Version, result.ManifestSHA256 = release.Version, digest
		return result, nil
	}
	client := c.Client
	if client == nil {
		client = ReleaseHTTPClient()
	}
	choice, err := releasecache.ChooseCoreRelease(releasecache.LiveDiscovery(ctx), client, policy.Repository, policy.Channel, releasecache.InstalledRelease{Fresh: true})
	if err != nil {
		if errors.Is(err, releasecache.ErrNeedsNewerReader) {
			return result, oldInstaller("", err)
		}
		return result, releaseServerWait(err)
	}
	if err := c.installable(ctx, client, policy, choice); err != nil {
		return result, err
	}
	// Another channel chosen while the release server answered: look again.
	if now, err := LoadReleasePolicy(policyPath); err != nil || now != policy {
		return result, &FirstWait{Reason: FirstWaitReleaseServer, Detail: "The release channel changed. The box looks again in a moment.", Cause: err}
	}
	if err := RecordDownloadBase(choice.Release.Tag, choice.Entry.DownloadBase); err != nil {
		return result, fmt.Errorf("record where the release's files are: %w", err)
	}
	if err := atomicWrite(filepath.Join(c.Root, "core-release.json"), choice.Raw, 0600); err != nil {
		return result, fmt.Errorf("record the chosen release: %w", err)
	}
	if err := writeChosenDigest(policyPath, policy, choice.Digest); err != nil {
		return result, err
	}
	result.Version, result.ManifestSHA256, result.Changed = choice.Release.Version, choice.Digest, true
	return result, nil
}

// writeChosenDigest makes the choice final. The document is already beside the
// policy, so only the chosen policy is checked, not the state before it.
func writeChosenDigest(path string, policy ReleasePolicy, digest string) error {
	policy.CoreManifestSHA256 = digest
	if err := SaveReleasePolicy(path, policy); err != nil {
		return fmt.Errorf("record the release's digest: %w", err)
	}
	return nil
}

// finishCutOff finishes a choice whose last write is missing. nil means there
// is none: the caller reports why the policy was refused.
func (c FirstChoice) finishCutOff(policyPath string) (*releasecache.CoreRelease, string, error) {
	raw, err := os.ReadFile(policyPath)
	if err != nil {
		return nil, "", nil
	}
	var policy ReleasePolicy
	if json.Unmarshal(raw, &policy) != nil || policy.Validate() != nil || policy.Chosen() {
		return nil, "", nil
	}
	for _, later := range []string{"core-update/committed.json", "first-deploy/complete"} {
		if _, err := os.Lstat(filepath.Join(c.Root, "..", later)); !errors.Is(err, os.ErrNotExist) {
			return nil, "", nil
		}
	}
	selection, err := ReadCoreBootstrapSelection(c.Root)
	if err != nil {
		return nil, "", fmt.Errorf("finish the choice of the release: %w", err)
	}
	release, digest, err := releasecache.ParseCoreRelease(selection.Raw)
	if err != nil {
		return nil, "", err
	}
	return &release, digest, writeChosenDigest(policyPath, policy, digest)
}

// installable reports whether this installer may install the chosen release:
// the image it wrote is the release's, or the release's is newer and this
// Spine can write it. An older image never replaces a newer one.
func (c FirstChoice) installable(ctx context.Context, client *http.Client, policy ReleasePolicy, choice releasecache.CoreChoice) error {
	member, err := coreApplianceMember(choice.Release)
	if err != nil {
		return err
	}
	installed, err := ReadCoreState(c.InstalledBundle, maxManifestBytes)
	if err != nil {
		return fmt.Errorf("read the installed image's manifest: %w", err)
	}
	if bytesDigest(installed) == member.Artifact.SHA256 {
		return nil
	}
	raw, err := releasecache.Download(ctx, client, releasecache.AssetURL(policy.Repository, choice.Entry.DownloadBase, choice.Release.Tag, member.Artifact), maxManifestBytes)
	if err != nil {
		return releaseServerWait(err)
	}
	if bytesDigest(raw) != member.Artifact.SHA256 || int64(len(raw)) != member.Artifact.SizeBytes {
		return releaseServerWait(errors.New("the release's image manifest differs from the release"))
	}
	runningRaw, err := os.ReadFile(c.ImagePath)
	if err != nil {
		return err
	}
	running, err := appliance.ParseManifest(runningRaw)
	if err != nil {
		return err
	}
	return imageUpgrade(running, raw, member, policy, choice.Release.Version)
}

// imageUpgrade checks that the image described by raw may replace the running
// one before anything is installed.
func imageUpgrade(running appliance.Manifest, raw []byte, member releasecache.CoreMember, policy ReleasePolicy, version string) error {
	bundle, err := parseImageBundle(raw, member)
	if err != nil {
		return oldInstaller(version, err)
	}
	have, err := ordering.ParseVersion(running.ImageVersion)
	if err != nil {
		return err
	}
	offered, err := ordering.ParseVersion(bundle.ImageVersion)
	if err != nil {
		return oldInstaller(version, err)
	}
	if ordering.CompareVersion(offered, have) <= 0 {
		channel := titleWord(policy.Channel) + " channel"
		if policy.Repository != releasecache.OfficialRepository {
			channel += " of " + policy.Repository
		}
		return &FirstWait{Reason: FirstWaitNewerInstaller, Detail: fmt.Sprintf(
			"This installer holds YouEye %s, but the %s offers %s. Install again and choose the channel it came from, or leave the box on: it goes on when the channel has caught up.",
			releasecache.DisplayVersion(running.ImageVersion), channel, releasecache.DisplayVersion(version))}
	}
	if err := bundle.writableBy(running); err != nil {
		return oldInstaller(version, err)
	}
	return nil
}

func oldInstaller(version string, cause error) *FirstWait {
	release := "the current YouEye"
	if version != "" {
		release = "YouEye " + releasecache.DisplayVersion(version)
	}
	return &FirstWait{Reason: FirstWaitOldInstaller, Cause: cause,
		Detail: "This installer is too old for " + release + ". Download the current installer and install again."}
}

func releaseServerWait(cause error) *FirstWait {
	wait := &FirstWait{Reason: FirstWaitReleaseServer, Cause: cause,
		Detail: "The release server doesn't answer. The box asks again by itself."}
	var server *serverError
	if errors.Is(cause, releasecache.ErrRateLimited) || (errors.As(cause, &server) && server.busy()) {
		wait.Slower = true
		wait.Detail = "The release server is busy. The box waits and asks again by itself."
	}
	return wait
}

func titleWord(word string) string {
	if word == "" {
		return word
	}
	return strings.ToUpper(word[:1]) + word[1:]
}

func bytesDigest(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// imageBundle is what the first start reads of an image bundle's manifest to
// write that image itself.
type imageBundle struct {
	Schema       string `json:"schema"`
	ImageVersion string `json:"image_version"`
	BuildID      string `json:"build_id"`
	SourceTree   string `json:"source_tree"`
	Architecture string `json:"architecture"`
	FirmwareMode string `json:"firmware_mode"`
	DiskLayout   struct {
		Version int `json:"version"`
	} `json:"disk_layout"`
	StateSchemaMin  int          `json:"state_schema_min"`
	StateSchemaMax  int          `json:"state_schema_max"`
	DataSchemaMin   int          `json:"data_schema_min"`
	DataSchemaMax   int          `json:"data_schema_max"`
	RecoveryVersion string       `json:"recovery_version"`
	Artifacts       []imageAsset `json:"artifacts"`
}

type imageAsset struct {
	Role                  string `json:"role"`
	SHA256                string `json:"sha256"`
	SizeBytes             int64  `json:"size_bytes"`
	Compression           string `json:"compression"`
	UncompressedSHA256    string `json:"uncompressed_sha256"`
	UncompressedSizeBytes int64  `json:"uncompressed_size_bytes"`
}

// written is the asset as it is on its partition.
func (a imageAsset) written() (digest string, size int64) {
	if a.Compression == "" {
		return a.SHA256, a.SizeBytes
	}
	return a.UncompressedSHA256, a.UncompressedSizeBytes
}

// firstImageRoles are the files a first start writes, besides the manifest.
var firstImageRoles = []string{"system-root", "system-a-uki", "system-b-uki", "recovery-uki", "internal-recovery"}

func (b imageBundle) asset(role string) (imageAsset, error) {
	var found []imageAsset
	for _, asset := range b.Artifacts {
		if asset.Role == role {
			found = append(found, asset)
		}
	}
	if len(found) != 1 {
		return imageAsset{}, fmt.Errorf("the image manifest needs exactly one %s", role)
	}
	return found[0], nil
}

// parseImageBundle reads a manifest whose bytes were checked against member.
func parseImageBundle(raw []byte, member releasecache.CoreMember) (imageBundle, error) {
	var bundle imageBundle
	if _, err := parseCoreImageBundle(raw, member); err != nil {
		return bundle, err
	}
	if err := json.Unmarshal(raw, &bundle); err != nil {
		return bundle, err
	}
	return bundle, nil
}

// writableBy reports whether the running Spine can write this image onto the
// drive its own installer laid out.
func (b imageBundle) writableBy(running appliance.Manifest) error {
	if b.Architecture != runtime.GOARCH || b.FirmwareMode != running.FirmwareMode {
		return errors.New("the image is for another machine")
	}
	if b.DiskLayout.Version != running.DiskLayoutVersion {
		return errors.New("the image needs another disk layout")
	}
	if appliance.CurrentStateSchema < b.StateSchemaMin || appliance.CurrentStateSchema > b.StateSchemaMax ||
		appliance.CurrentDataSchema < b.DataSchemaMin || appliance.CurrentDataSchema > b.DataSchemaMax {
		return errors.New("the image needs another settings format")
	}
	if strings.TrimSpace(b.RecoveryVersion) == "" {
		return errors.New("the image manifest names no Recovery version")
	}
	for _, role := range firstImageRoles {
		asset, err := b.asset(role)
		if err != nil {
			return err
		}
		digest, size := asset.written()
		if (asset.Compression != "" && asset.Compression != "zstd") || !validSHA256(asset.SHA256) || asset.SizeBytes <= 0 || !validSHA256(digest) || size <= 0 {
			return fmt.Errorf("the image's %s can't be read by this installer", role)
		}
		if limit := map[string]int64{"system-root": RootSlotBytes, "internal-recovery": recoverySlotBytes}[role]; limit > 0 && size > limit {
			return fmt.Errorf("the image's %s doesn't fit this drive's layout", role)
		}
	}
	return nil
}

// recoverySlotBytes is the Recovery partition of disk layout 1.
const recoverySlotBytes = int64(4) << 30

// releaseServerFailure reports whether a download failed on the way or by the
// server (then the first start waits). Anything else is this box's, or a file
// with other bytes: a real failure, which counts as an attempt.
func releaseServerFailure(err error) bool {
	var server *serverError
	return errors.As(err, &server)
}
