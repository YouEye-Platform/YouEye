package incus

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/progress"
)

const (
	// SystemBaseImageAlias names the pinned base of the system containers in the local image store. It names the
	// base by its role, not by its Debian release, so a later release moves it without a rename.
	SystemBaseImageAlias = "youeye-debian"
	// LegacyBaseImageAlias is the name a Control Panel before 0.7.0 creates the UI and Pointer from. Spine keeps it
	// on the pinned image while it exists (a System update starts the old Control Panel before the new one); the
	// new Control Panel deletes it (its image prune, lib/incus/image-prune.ts).
	LegacyBaseImageAlias = "youeye-debian-12"
	containerBaseSchema  = "youeye.container-base.v1"
	containerBasePinFile = "container-base.json"
)

// containerBaseReleases are the products a pin may name, each with the names Incus may give its release
// (image property `release`): the Debian releases the system containers run on. A new release is added here and in
// fetch-container-base.sh together.
var containerBaseReleases = map[string][]string{
	"debian:bookworm:amd64:default": {"bookworm", "12"},
	"debian:trixie:amd64:default":   {"trixie", "13"},
}

// containerBaseFiles are the two files of the pinned image, in the order Incus
// hashes them into the image fingerprint.
var containerBaseFiles = []string{"incus.tar.xz", "root.squashfs"}

// ContainerBaseDir is where the System image carries the pinned base image of
// the system containers: its two files and the pin (appliance/container-base.json).
var ContainerBaseDir = "/usr/share/youeye/container-base"

// legacyContainerBaseDir is where images before 0.7.0 carry it (Debian 12). Read only when ContainerBaseDir holds
// no pin.
var legacyContainerBaseDir = "/usr/share/youeye/container-base/debian-12"

// imageMetadataDir holds container-base.json, a record of the image the alias names (debian-12.json before 0.7.0,
// removed when the new record is written).
var imageMetadataDir = "/var/lib/youeye/images"

// baseImageLockPath serialises the import between a deploy and the start-up
// converge of a running Spine.
var baseImageLockPath = "/run/youeye/base-image.lock"

var sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)

type imageInfo struct {
	Fingerprint  string            `json:"fingerprint"`
	Architecture string            `json:"architecture"`
	Type         string            `json:"type"`
	Cached       bool              `json:"cached"`
	Properties   map[string]string `json:"properties"`
	Aliases      []struct {
		Name string `json:"name"`
	} `json:"aliases"`
}

type storedImageMetadata struct {
	Alias        string            `json:"alias"`
	Source       string            `json:"source"`
	Fingerprint  string            `json:"fingerprint"`
	Architecture string            `json:"architecture"`
	Type         string            `json:"type"`
	Properties   map[string]string `json:"properties"`
	VerifiedAt   string            `json:"verified_at"`
}

// containerBasePin is appliance/container-base.json as the System image carries it.
type containerBasePin struct {
	Schema      string                       `json:"schema"`
	Product     string                       `json:"product"`
	Version     string                       `json:"version"`
	Fingerprint string                       `json:"fingerprint"`
	Files       map[string]containerBaseFile `json:"files"`
}

type containerBaseFile struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// baseImageStore is what EnsureSystemBaseImage needs from Incus.
type baseImageStore interface {
	// Alias returns the image an alias names, or nil when there is no such alias.
	Alias(name string) (*imageInfo, error)
	// Image returns the image with this fingerprint, or nil when there is none.
	Image(fingerprint string) (*imageInfo, error)
	// Import imports an unaliased image from its metadata and rootfs files.
	Import(metadataPath, rootfsPath string) error
	// SetAlias points an alias at an image, creating the alias or moving it.
	SetAlias(name, fingerprint string, exists bool) error
	// Delete deletes an image, with its aliases. Containers created from it keep
	// their own copy of its file system.
	Delete(fingerprint string) error
}

// EnsureSystemBaseImage makes the pinned Debian image that the System image
// carries (ContainerBaseDir) the local Incus alias youeye-debian, from which
// the system containers are created and onto which RebaseContainer moves them. There is no network source: a System image
// without the pinned files is an error. An alias already on the pinned image is
// left as it is; an alias on another image (an older release's) is moved to the
// pinned image, and the old image stays, unaliased, for the Control Panel's
// unused-image pruning.
//
// The pinned image must not be a cached download: Incus deletes cached images,
// aliases and all, once they go unused for images.remote_cache_expiry. A box
// that created a container from images:debian/12 on a day the pinned build was
// the newest holds it as cached under the same fingerprint, so a cached copy is
// deleted and imported again from the System image.
func EnsureSystemBaseImage() error {
	unlock, err := lockBaseImage()
	if err != nil {
		return err
	}
	defer unlock()
	return ensureSystemBaseImage(cliBaseImageStore{}, containerBaseDir())
}

// containerBaseDir is ContainerBaseDir, or the folder of an image before 0.7.0 when only that one holds a pin.
func containerBaseDir() string {
	if _, err := os.Stat(filepath.Join(ContainerBaseDir, containerBasePinFile)); err != nil {
		if _, legacy := os.Stat(filepath.Join(legacyContainerBaseDir, containerBasePinFile)); legacy == nil {
			return legacyContainerBaseDir
		}
	}
	return ContainerBaseDir
}

// PinnedBaseFingerprint is the fingerprint of the base image the System image pins.
func PinnedBaseFingerprint() (string, error) {
	pin, err := readContainerBasePin(containerBaseDir())
	return pin.Fingerprint, err
}

func ensureSystemBaseImage(store baseImageStore, dir string) error {
	fmt.Println("Ensuring YouEye base image is available locally...")
	pin, err := readContainerBasePin(dir)
	if err != nil {
		return err
	}

	current, err := store.Alias(SystemBaseImageAlias)
	if err != nil {
		return fmt.Errorf("read local image alias %s: %w", SystemBaseImageAlias, err)
	}
	if current != nil && current.Fingerprint == pin.Fingerprint && !current.Cached {
		if err := validateBaseImage(current, pin); err != nil {
			return fmt.Errorf("local image %s failed validation: %w", SystemBaseImageAlias, err)
		}
		if err := followLegacyAlias(store, pin); err != nil {
			return err
		}
		if err := writeImageMetadata(current, pin); err != nil {
			return err
		}
		fmt.Printf("✓ Base image %s already pinned (%s, %s)\n", SystemBaseImageAlias, pin.Version, shortFingerprint(pin.Fingerprint))
		return nil
	}
	if current != nil && current.Fingerprint != pin.Fingerprint {
		fmt.Printf("Base image %s is %s; moving it to the pinned %s (%s)\n", SystemBaseImageAlias,
			shortFingerprint(current.Fingerprint), pin.Version, shortFingerprint(pin.Fingerprint))
	}

	existing, err := store.Image(pin.Fingerprint)
	if err != nil {
		return fmt.Errorf("look up image %s: %w", shortFingerprint(pin.Fingerprint), err)
	}
	aliasExists := current != nil
	if existing == nil || existing.Cached {
		progress.Report("incus", "Importing the Debian container image", 44)
		// Checked before a cached copy is deleted: a System image with bad files
		// leaves the box's image as it was.
		if err := verifyContainerBase(dir, pin); err != nil {
			return err
		}
	}
	if existing != nil && existing.Cached {
		fmt.Printf("Image %s is a cached download, which Incus expires; importing it again from the System image\n",
			shortFingerprint(pin.Fingerprint))
		if err := store.Delete(pin.Fingerprint); err != nil {
			return fmt.Errorf("delete the cached copy of the pinned base image: %w", err)
		}
		if current != nil && current.Fingerprint == pin.Fingerprint {
			aliasExists = false // the alias went with the image
		}
		existing = nil
	}
	if existing == nil {
		if err := store.Import(filepath.Join(dir, "incus.tar.xz"), filepath.Join(dir, "root.squashfs")); err != nil {
			return fmt.Errorf("import the pinned base image %s: %w", pin.Version, err)
		}
	}
	if err := store.SetAlias(SystemBaseImageAlias, pin.Fingerprint, aliasExists); err != nil {
		return fmt.Errorf("point %s at the pinned base image: %w", SystemBaseImageAlias, err)
	}

	info, err := store.Alias(SystemBaseImageAlias)
	if err != nil || info == nil {
		return fmt.Errorf("base image import completed but local alias %s is unavailable: %v", SystemBaseImageAlias, err)
	}
	if info.Fingerprint != pin.Fingerprint {
		return fmt.Errorf("local alias %s names %s, want the pinned %s", SystemBaseImageAlias, info.Fingerprint, pin.Fingerprint)
	}
	if info.Cached {
		return fmt.Errorf("local alias %s names a cached image, which Incus would expire", SystemBaseImageAlias)
	}
	if err := validateBaseImage(info, pin); err != nil {
		return fmt.Errorf("imported base image %s failed validation: %w", SystemBaseImageAlias, err)
	}
	if err := followLegacyAlias(store, pin); err != nil {
		return err
	}
	if err := writeImageMetadata(info, pin); err != nil {
		return err
	}
	fmt.Printf("✓ Base image %s ready (%s, %s)\n", SystemBaseImageAlias, pin.Version, shortFingerprint(pin.Fingerprint))
	return nil
}

// followLegacyAlias moves the alias older Control Panels create containers from onto the pinned image, when the
// box still has it. It is never created: a box set up from this release has none, and the new Control Panel deletes
// it once it runs. An older Spine that runs again (the previous slot after a failed update) makes it again on its
// own pin.
func followLegacyAlias(store baseImageStore, pin containerBasePin) error {
	legacy, err := store.Alias(LegacyBaseImageAlias)
	if err != nil {
		return fmt.Errorf("read local image alias %s: %w", LegacyBaseImageAlias, err)
	}
	if legacy == nil || legacy.Fingerprint == pin.Fingerprint {
		return nil
	}
	if err := store.SetAlias(LegacyBaseImageAlias, pin.Fingerprint, true); err != nil {
		return fmt.Errorf("point %s at the pinned base image: %w", LegacyBaseImageAlias, err)
	}
	return nil
}

func readContainerBasePin(dir string) (containerBasePin, error) {
	var pin containerBasePin
	data, err := os.ReadFile(filepath.Join(dir, containerBasePinFile))
	if err != nil {
		return pin, fmt.Errorf("the System image carries no pinned container base in %s: %w", dir, err)
	}
	if err := json.Unmarshal(data, &pin); err != nil {
		return pin, fmt.Errorf("read the container base pin in %s: %w", dir, err)
	}
	if _, known := containerBaseReleases[pin.Product]; pin.Schema != containerBaseSchema || !known {
		return pin, fmt.Errorf("the container base pin in %s is %q for %q, want %s for a Debian release Spine knows", dir, pin.Schema, pin.Product, containerBaseSchema)
	}
	if !sha256Hex.MatchString(pin.Fingerprint) {
		return pin, fmt.Errorf("the container base pin in %s has no valid fingerprint", dir)
	}
	for _, name := range containerBaseFiles {
		file, ok := pin.Files[name]
		if !ok || !sha256Hex.MatchString(file.SHA256) || file.Size <= 0 {
			return pin, fmt.Errorf("the container base pin in %s has no valid entry for %s", dir, name)
		}
	}
	return pin, nil
}

// verifyContainerBase checks both files against the pin: size, sha256 and the
// combined fingerprint Incus gives the image.
func verifyContainerBase(dir string, pin containerBasePin) error {
	combined := sha256.New()
	for _, name := range containerBaseFiles {
		want := pin.Files[name]
		path := filepath.Join(dir, name)
		file, err := os.Open(path)
		if err != nil {
			return fmt.Errorf("the pinned container base is incomplete: %w", err)
		}
		own := sha256.New()
		n, err := io.Copy(io.MultiWriter(own, combined), file)
		file.Close()
		if err != nil {
			return fmt.Errorf("read %s: %w", path, err)
		}
		if n != want.Size {
			return fmt.Errorf("%s is %d bytes, the pin says %d", path, n, want.Size)
		}
		if got := hex.EncodeToString(own.Sum(nil)); got != want.SHA256 {
			return fmt.Errorf("%s has sha256 %s, the pin says %s", path, got, want.SHA256)
		}
	}
	if got := hex.EncodeToString(combined.Sum(nil)); got != pin.Fingerprint {
		return fmt.Errorf("the container base in %s has fingerprint %s, the pin says %s", dir, got, pin.Fingerprint)
	}
	return nil
}

func lockBaseImage() (func(), error) {
	if err := os.MkdirAll(filepath.Dir(baseImageLockPath), 0755); err != nil {
		return nil, fmt.Errorf("create %s: %w", filepath.Dir(baseImageLockPath), err)
	}
	file, err := os.OpenFile(baseImageLockPath, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", baseImageLockPath, err)
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		file.Close()
		return nil, fmt.Errorf("lock %s: %w", baseImageLockPath, err)
	}
	return func() {
		_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
		file.Close()
	}, nil
}

type cliBaseImageStore struct{}

func (cliBaseImageStore) Alias(name string) (*imageInfo, error) {
	return localImageInfo(name)
}

func (cliBaseImageStore) Image(fingerprint string) (*imageInfo, error) {
	out, err := exec.Command("incus", "image", "list", fingerprint, "--format", "json").Output()
	if err != nil {
		return nil, incusError(err)
	}
	var images []imageInfo
	if err := json.Unmarshal(out, &images); err != nil {
		return nil, err
	}
	for i := range images {
		if images[i].Fingerprint == fingerprint {
			return &images[i], nil
		}
	}
	return nil, nil
}

func (cliBaseImageStore) Import(metadataPath, rootfsPath string) error {
	out, err := exec.Command("incus", "image", "import", metadataPath, rootfsPath).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (cliBaseImageStore) SetAlias(name, fingerprint string, exists bool) error {
	var cmd *exec.Cmd
	if exists {
		// One request moves the alias: there is no moment without it.
		body, _ := json.Marshal(map[string]string{"target": fingerprint, "description": ""})
		cmd = exec.Command("incus", "query", "-X", "PUT", "/1.0/images/aliases/"+name, "--data", string(body))
	} else {
		cmd = exec.Command("incus", "image", "alias", "create", name, fingerprint)
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (cliBaseImageStore) Delete(fingerprint string) error {
	out, err := exec.Command("incus", "image", "delete", fingerprint).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func incusError(err error) error {
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && len(exitErr.Stderr) > 0 {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(exitErr.Stderr)))
	}
	return err
}

// localImageInfo returns the image a local alias names, or nil when no image has it.
func localImageInfo(alias string) (*imageInfo, error) {
	out, err := exec.Command("incus", "image", "list", alias, "--format", "json").Output()
	if err != nil {
		return nil, incusError(err)
	}
	return parseLocalImageList(alias, out)
}

func parseLocalImageList(alias string, out []byte) (*imageInfo, error) {
	var images []imageInfo
	if err := json.Unmarshal(out, &images); err != nil {
		return nil, err
	}
	var found []imageInfo
	for _, image := range images {
		for _, a := range image.Aliases {
			if a.Name == alias {
				found = append(found, image)
				break
			}
		}
	}
	if len(found) == 0 {
		return nil, nil
	}
	if len(found) > 1 {
		return nil, fmt.Errorf("local image alias %s matched %d images", alias, len(found))
	}
	return &found[0], nil
}

// validateBaseImage checks that an image is the amd64 container image of the Debian release the pin names.
func validateBaseImage(info *imageInfo, pin containerBasePin) error {
	if info == nil {
		return fmt.Errorf("image info is empty")
	}
	if info.Fingerprint == "" {
		return fmt.Errorf("fingerprint is empty")
	}
	if info.Type != "container" {
		return fmt.Errorf("type is %q, want container", info.Type)
	}
	if info.Architecture != "x86_64" && info.Properties["architecture"] != "amd64" {
		return fmt.Errorf("architecture is %q/%q, want amd64", info.Architecture, info.Properties["architecture"])
	}
	if !strings.EqualFold(info.Properties["os"], "debian") {
		return fmt.Errorf("os is %q, want Debian", info.Properties["os"])
	}
	release := strings.ToLower(info.Properties["release"])
	names := containerBaseReleases[pin.Product]
	for _, name := range names {
		if release == name {
			return nil
		}
	}
	return fmt.Errorf("release is %q, want %s", info.Properties["release"], strings.Join(names, "/"))
}

func writeImageMetadata(info *imageInfo, pin containerBasePin) error {
	if err := os.MkdirAll(imageMetadataDir, 0700); err != nil {
		return fmt.Errorf("failed to create image metadata directory: %w", err)
	}
	metadata := storedImageMetadata{
		Alias:        SystemBaseImageAlias,
		Source:       "system image " + pin.Product + " " + pin.Version,
		Fingerprint:  info.Fingerprint,
		Architecture: info.Architecture,
		Type:         info.Type,
		Properties:   info.Properties,
		VerifiedAt:   time.Now().UTC().Format(time.RFC3339),
	}
	data, err := json.MarshalIndent(metadata, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to encode image metadata: %w", err)
	}
	path := filepath.Join(imageMetadataDir, "container-base.json")
	if err := os.WriteFile(path, data, 0600); err != nil {
		return fmt.Errorf("failed to write image metadata: %w", err)
	}
	_ = os.Remove(filepath.Join(imageMetadataDir, "debian-12.json"))
	return nil
}

func shortFingerprint(fingerprint string) string {
	if len(fingerprint) <= 12 {
		return fingerprint
	}
	return fingerprint[:12]
}
