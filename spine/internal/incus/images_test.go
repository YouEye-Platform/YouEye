package incus

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateDebian12Image(t *testing.T) {
	valid := &imageInfo{
		Fingerprint:  "3b3bd7f47fcaf505ddedf82c2a61ca27207ea945d3f595fa61076330f471e95d",
		Architecture: "x86_64",
		Type:         "container",
		Properties: map[string]string{
			"architecture": "amd64",
			"os":           "Debian",
			"release":      "bookworm",
		},
	}
	if err := validateDebian12Image(valid); err != nil {
		t.Fatalf("validateDebian12Image(valid) returned error: %v", err)
	}
}

func TestValidateDebian12ImageRejectsWrongRelease(t *testing.T) {
	info := &imageInfo{
		Fingerprint:  "abc123",
		Architecture: "x86_64",
		Type:         "container",
		Properties: map[string]string{
			"architecture": "amd64",
			"os":           "Debian",
			"release":      "trixie",
		},
	}
	if err := validateDebian12Image(info); err == nil {
		t.Fatal("validateDebian12Image() accepted wrong release")
	}
}

func TestValidateDebian12ImageRejectsWrongArch(t *testing.T) {
	info := &imageInfo{
		Fingerprint:  "abc123",
		Architecture: "aarch64",
		Type:         "container",
		Properties: map[string]string{
			"architecture": "arm64",
			"os":           "Debian",
			"release":      "bookworm",
		},
	}
	if err := validateDebian12Image(info); err == nil {
		t.Fatal("validateDebian12Image() accepted wrong architecture")
	}
}

func TestParseLocalImageList(t *testing.T) {
	out := []byte(`[
		{
			"aliases": [{"name": "youeye-debian-12", "description": ""}],
			"architecture": "x86_64",
			"fingerprint": "c7dfccc48c6187fd2daf2846845d8cf98d88832b9d6aa76250a338a9ca4b7bf0",
			"properties": {
				"architecture": "amd64",
				"description": "Debian bookworm amd64 (20260602_05:24)",
				"os": "debian",
				"release": "bookworm",
				"serial": "20260602_05:24",
				"variant": "default"
			},
			"type": "container"
		}
	]`)

	info, err := parseLocalImageList(SystemBaseImageAlias, out)
	if err != nil {
		t.Fatalf("parseLocalImageList() returned error: %v", err)
	}
	if info.Fingerprint != "c7dfccc48c6187fd2daf2846845d8cf98d88832b9d6aa76250a338a9ca4b7bf0" {
		t.Fatalf("Fingerprint = %q", info.Fingerprint)
	}
	if err := validateDebian12Image(info); err != nil {
		t.Fatalf("parsed image failed validation: %v", err)
	}
}

func TestParseLocalImageListNoMatchIsNil(t *testing.T) {
	info, err := parseLocalImageList(SystemBaseImageAlias, []byte(`[]`))
	if err != nil || info != nil {
		t.Fatalf("parseLocalImageList([]) = %v, %v; want nil, nil", info, err)
	}
	// A filter match on another alias is not this alias.
	info, err = parseLocalImageList(SystemBaseImageAlias, []byte(`[{"fingerprint": "one", "aliases": [{"name": "youeye-debian-12-old"}]}]`))
	if err != nil || info != nil {
		t.Fatalf("parseLocalImageList(other alias) = %v, %v; want nil, nil", info, err)
	}
}

func TestParseLocalImageListRejectsAmbiguousMatches(t *testing.T) {
	out := []byte(`[
		{"fingerprint": "one", "aliases": [{"name": "youeye-debian-12"}]},
		{"fingerprint": "two", "aliases": [{"name": "youeye-debian-12"}]}
	]`)
	if _, err := parseLocalImageList(SystemBaseImageAlias, out); err == nil {
		t.Fatal("parseLocalImageList() accepted multiple matches")
	}
}

func TestShortFingerprint(t *testing.T) {
	got := shortFingerprint("1234567890abcdef")
	if got != "1234567890ab" {
		t.Fatalf("shortFingerprint() = %q, want %q", got, "1234567890ab")
	}
}

type fakeBaseImageStore struct {
	images  map[string]*imageInfo // by fingerprint
	alias   string                // fingerprint the alias names, "" for none
	calls   []string
	failErr error
}

func debianImage(fingerprint string) *imageInfo {
	return &imageInfo{Fingerprint: fingerprint, Architecture: "x86_64", Type: "container",
		Properties: map[string]string{"architecture": "amd64", "os": "Debian", "release": "bookworm"}}
}

func (f *fakeBaseImageStore) Alias(name string) (*imageInfo, error) {
	if f.failErr != nil {
		return nil, f.failErr
	}
	if name != SystemBaseImageAlias || f.alias == "" {
		return nil, nil
	}
	return f.images[f.alias], nil
}

func (f *fakeBaseImageStore) Image(fingerprint string) (*imageInfo, error) {
	return f.images[fingerprint], nil
}

func (f *fakeBaseImageStore) Import(metadataPath, rootfsPath string) error {
	f.calls = append(f.calls, "import "+filepath.Base(metadataPath)+" "+filepath.Base(rootfsPath))
	h := sha256.New()
	for _, path := range []string{metadataPath, rootfsPath} {
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		h.Write(data)
	}
	fingerprint := hex.EncodeToString(h.Sum(nil))
	if f.images[fingerprint] != nil {
		return fmt.Errorf("image with same fingerprint already exists")
	}
	f.images[fingerprint] = debianImage(fingerprint)
	return nil
}

func (f *fakeBaseImageStore) Delete(fingerprint string) error {
	f.calls = append(f.calls, "delete "+shortFingerprint(fingerprint))
	if f.images[fingerprint] == nil {
		return fmt.Errorf("image not found")
	}
	delete(f.images, fingerprint)
	if f.alias == fingerprint {
		f.alias = ""
	}
	return nil
}

func cachedImage(fingerprint string) *imageInfo {
	image := debianImage(fingerprint)
	image.Cached = true
	return image
}

func (f *fakeBaseImageStore) SetAlias(name, fingerprint string, exists bool) error {
	f.calls = append(f.calls, fmt.Sprintf("alias %s %s exists=%v", name, shortFingerprint(fingerprint), exists))
	if exists != (f.alias != "") {
		return fmt.Errorf("alias exists=%v but the store says %q", exists, f.alias)
	}
	f.alias = fingerprint
	return nil
}

// writeContainerBase writes a pinned container base (two small files and the pin) into a new directory.
func writeContainerBase(t *testing.T) (string, containerBasePin) {
	t.Helper()
	imageMetadataDir = t.TempDir()
	dir := t.TempDir()
	contents := map[string]string{"incus.tar.xz": "metadata", "root.squashfs": "rootfs"}
	pin := containerBasePin{Schema: containerBaseSchema, Product: containerBaseProduct, Version: "20990101_05:24",
		Files: map[string]containerBaseFile{}}
	combined := sha256.New()
	for _, name := range containerBaseFiles {
		data := []byte(contents[name])
		if err := os.WriteFile(filepath.Join(dir, name), data, 0444); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(data)
		combined.Write(data)
		pin.Files[name] = containerBaseFile{Path: "images/" + name, SHA256: hex.EncodeToString(sum[:]), Size: int64(len(data))}
	}
	pin.Fingerprint = hex.EncodeToString(combined.Sum(nil))
	data, _ := json.Marshal(pin)
	if err := os.WriteFile(filepath.Join(dir, containerBasePinFile), data, 0444); err != nil {
		t.Fatal(err)
	}
	return dir, pin
}

const olderImage = "1111111111111111111111111111111111111111111111111111111111111111"

func TestEnsureSystemBaseImageImportsWhenAliasMissing(t *testing.T) {
	dir, pin := writeContainerBase(t)
	store := &fakeBaseImageStore{images: map[string]*imageInfo{}}
	if err := ensureSystemBaseImage(store, dir); err != nil {
		t.Fatalf("ensureSystemBaseImage: %v", err)
	}
	want := []string{"import incus.tar.xz root.squashfs", "alias youeye-debian-12 " + shortFingerprint(pin.Fingerprint) + " exists=false"}
	if fmt.Sprint(store.calls) != fmt.Sprint(want) {
		t.Fatalf("calls = %v, want %v", store.calls, want)
	}
	if store.alias != pin.Fingerprint {
		t.Fatalf("alias names %s, want the pinned %s", store.alias, pin.Fingerprint)
	}
	record, err := os.ReadFile(filepath.Join(imageMetadataDir, "debian-12.json"))
	if err != nil || !strings.Contains(string(record), pin.Fingerprint) || !strings.Contains(string(record), pin.Version) {
		t.Fatalf("debian-12.json = %s, %v", record, err)
	}
}

func TestEnsureSystemBaseImageKeepsPinnedAlias(t *testing.T) {
	dir, pin := writeContainerBase(t)
	store := &fakeBaseImageStore{images: map[string]*imageInfo{pin.Fingerprint: debianImage(pin.Fingerprint)}, alias: pin.Fingerprint}
	// The files are not even read when the alias is already right.
	if err := os.Remove(filepath.Join(dir, "root.squashfs")); err != nil {
		t.Fatal(err)
	}
	if err := ensureSystemBaseImage(store, dir); err != nil {
		t.Fatalf("ensureSystemBaseImage: %v", err)
	}
	if len(store.calls) != 0 {
		t.Fatalf("an alias on the pinned image changed Incus: %v", store.calls)
	}
}

func TestEnsureSystemBaseImageMovesAliasFromAnotherImage(t *testing.T) {
	dir, pin := writeContainerBase(t)
	store := &fakeBaseImageStore{images: map[string]*imageInfo{olderImage: debianImage(olderImage)}, alias: olderImage}
	if err := ensureSystemBaseImage(store, dir); err != nil {
		t.Fatalf("ensureSystemBaseImage: %v", err)
	}
	want := []string{"import incus.tar.xz root.squashfs", "alias youeye-debian-12 " + shortFingerprint(pin.Fingerprint) + " exists=true"}
	if fmt.Sprint(store.calls) != fmt.Sprint(want) {
		t.Fatalf("calls = %v, want %v", store.calls, want)
	}
	if store.alias != pin.Fingerprint {
		t.Fatalf("alias names %s, want the pinned %s", store.alias, pin.Fingerprint)
	}
	if store.images[olderImage] == nil {
		t.Fatal("the older image was deleted; it stays unaliased for the Control Panel's pruning")
	}
}

func TestEnsureSystemBaseImageReusesImportedImage(t *testing.T) {
	// An import that finished before the alias moved (Spine stopped in between).
	dir, pin := writeContainerBase(t)
	store := &fakeBaseImageStore{images: map[string]*imageInfo{olderImage: debianImage(olderImage), pin.Fingerprint: debianImage(pin.Fingerprint)}, alias: olderImage}
	if err := ensureSystemBaseImage(store, dir); err != nil {
		t.Fatalf("ensureSystemBaseImage: %v", err)
	}
	want := []string{"alias youeye-debian-12 " + shortFingerprint(pin.Fingerprint) + " exists=true"}
	if fmt.Sprint(store.calls) != fmt.Sprint(want) {
		t.Fatalf("calls = %v, want %v", store.calls, want)
	}
}

func TestEnsureSystemBaseImageReplacesCachedPinnedImage(t *testing.T) {
	// A container created from images:debian/12 on the day the pinned build was the newest.
	dir, pin := writeContainerBase(t)
	store := &fakeBaseImageStore{images: map[string]*imageInfo{olderImage: debianImage(olderImage), pin.Fingerprint: cachedImage(pin.Fingerprint)}, alias: olderImage}
	if err := ensureSystemBaseImage(store, dir); err != nil {
		t.Fatalf("ensureSystemBaseImage: %v", err)
	}
	short := shortFingerprint(pin.Fingerprint)
	want := []string{"delete " + short, "import incus.tar.xz root.squashfs", "alias youeye-debian-12 " + short + " exists=true"}
	if fmt.Sprint(store.calls) != fmt.Sprint(want) {
		t.Fatalf("calls = %v, want %v", store.calls, want)
	}
	if store.alias != pin.Fingerprint || store.images[pin.Fingerprint].Cached {
		t.Fatalf("alias names %s (cached %v), want the imported pinned image", store.alias, store.images[pin.Fingerprint].Cached)
	}
}

func TestEnsureSystemBaseImageReplacesCachedImageUnderTheAlias(t *testing.T) {
	// An earlier converge put the alias on the cached copy.
	dir, pin := writeContainerBase(t)
	store := &fakeBaseImageStore{images: map[string]*imageInfo{pin.Fingerprint: cachedImage(pin.Fingerprint)}, alias: pin.Fingerprint}
	if err := ensureSystemBaseImage(store, dir); err != nil {
		t.Fatalf("ensureSystemBaseImage: %v", err)
	}
	short := shortFingerprint(pin.Fingerprint)
	want := []string{"delete " + short, "import incus.tar.xz root.squashfs", "alias youeye-debian-12 " + short + " exists=false"}
	if fmt.Sprint(store.calls) != fmt.Sprint(want) {
		t.Fatalf("calls = %v, want %v", store.calls, want)
	}
	if store.alias != pin.Fingerprint || store.images[pin.Fingerprint].Cached {
		t.Fatalf("alias names %s (cached %v), want the imported pinned image", store.alias, store.images[pin.Fingerprint].Cached)
	}
}

func TestEnsureSystemBaseImageKeepsCachedImageWhenFilesAreBad(t *testing.T) {
	dir, pin := writeContainerBase(t)
	if err := os.Remove(filepath.Join(dir, "root.squashfs")); err != nil {
		t.Fatal(err)
	}
	store := &fakeBaseImageStore{images: map[string]*imageInfo{pin.Fingerprint: cachedImage(pin.Fingerprint)}, alias: pin.Fingerprint}
	if err := ensureSystemBaseImage(store, dir); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Fatalf("ensureSystemBaseImage(missing file) = %v, want a refusal", err)
	}
	if len(store.calls) != 0 || store.alias != pin.Fingerprint {
		t.Fatalf("the cached image was touched without a good replacement: %v, alias %q", store.calls, store.alias)
	}
}

func TestEnsureSystemBaseImageRefusesTamperedFile(t *testing.T) {
	dir, _ := writeContainerBase(t)
	path := filepath.Join(dir, "root.squashfs")
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("rootfX"), 0444); err != nil {
		t.Fatal(err)
	}
	store := &fakeBaseImageStore{images: map[string]*imageInfo{olderImage: debianImage(olderImage)}, alias: olderImage}
	err := ensureSystemBaseImage(store, dir)
	if err == nil || !strings.Contains(err.Error(), "the pin says") {
		t.Fatalf("ensureSystemBaseImage(tampered) = %v, want a refusal", err)
	}
	if len(store.calls) != 0 || store.alias != olderImage {
		t.Fatalf("a tampered file reached Incus: %v, alias %s", store.calls, store.alias)
	}
}

func TestEnsureSystemBaseImageRefusesMissingDirectory(t *testing.T) {
	imageMetadataDir = t.TempDir()
	store := &fakeBaseImageStore{images: map[string]*imageInfo{}}
	err := ensureSystemBaseImage(store, filepath.Join(t.TempDir(), "missing"))
	if err == nil || !strings.Contains(err.Error(), "carries no pinned container base") {
		t.Fatalf("ensureSystemBaseImage(missing) = %v, want a clear error", err)
	}
	if len(store.calls) != 0 {
		t.Fatalf("a missing directory still changed Incus: %v", store.calls)
	}
}

func TestEnsureSystemBaseImageRefusesMissingFile(t *testing.T) {
	dir, _ := writeContainerBase(t)
	if err := os.Remove(filepath.Join(dir, "incus.tar.xz")); err != nil {
		t.Fatal(err)
	}
	store := &fakeBaseImageStore{images: map[string]*imageInfo{}}
	if err := ensureSystemBaseImage(store, dir); err == nil || !strings.Contains(err.Error(), "incomplete") {
		t.Fatalf("ensureSystemBaseImage(missing file) = %v, want a refusal", err)
	}
}

func TestEnsureSystemBaseImageReportsIncusErrors(t *testing.T) {
	dir, _ := writeContainerBase(t)
	store := &fakeBaseImageStore{images: map[string]*imageInfo{}, failErr: fmt.Errorf("incus is starting")}
	if err := ensureSystemBaseImage(store, dir); err == nil || !strings.Contains(err.Error(), "incus is starting") {
		t.Fatalf("ensureSystemBaseImage(incus down) = %v, want the Incus error", err)
	}
	if len(store.calls) != 0 {
		t.Fatalf("calls = %v", store.calls)
	}
}

func TestContainerBasePinInSourceIsValid(t *testing.T) {
	// The pin the appliance build copies into the System image.
	pin, err := readContainerBasePin(filepath.Join("..", "..", "..", "appliance"))
	if err != nil {
		t.Fatalf("appliance/container-base.json: %v", err)
	}
	for _, name := range containerBaseFiles {
		if pin.Files[name].Path == "" {
			t.Fatalf("appliance/container-base.json has no path for %s", name)
		}
	}
}
