package releasecache

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// The offline installer carries one release and everything a fresh box would
// download for it (docs/install.md, "The offline installer"). On the ISO it is
// /offline: bundle.json, core-release.json (the exact document bytes) and a
// release cache in the media layout (release-cache/index.json and
// objects/<MediaObjectPath>). The installer copies it to State (OfflineStateDir,
// objects named by their full digest); first deployment moves it to Data
// (OfflineDataDir) once the data pool exists. Every object stays keyed by the
// exact URL its reader asks for, so readers take it like any cached file and
// still check its size and SHA-256 against their own pins.
const OfflineBundleSchema = "youeye.offline-bundle.v1"

// MaxOfflineBundleBytes is the largest bundle an installer takes: State is
// 4 GiB of ext4, about 3.9 GB of it free, and OfflineStateReserve of that
// must stay free after the copy. Packing refuses a larger bundle, so a release
// that outgrows it is caught before its ISO is made.
const MaxOfflineBundleBytes int64 = 3 << 30

// OfflineStateReserve is what the installer leaves free on State after
// copying the bundle there (the box's own settings and journal until first
// deployment moves the bundle to Data).
const OfflineStateReserve int64 = 512 << 20

var (
	// OfflineStateDir holds the bundle from the installation until first
	// deployment has moved it to Data.
	OfflineStateDir = "/var/lib/youeye-state/offline"
	// OfflineDataDir holds it afterwards, until the box has updated past it.
	OfflineDataDir = "/var/lib/youeye/offline"
)

// OfflineBundle is bundle.json.
type OfflineBundle struct {
	Schema string `json:"schema"`
	// Repository and Channel are what the box follows after the installation.
	Repository string `json:"repository"`
	Channel    string `json:"channel"`
	// YouEye is the channel's YouEye entry when the bundle was packed: the
	// release this bundle installs (its document is core-release.json).
	YouEye ChannelEntry `json:"youeye"`
	// Pointer is the channel's YouEye AI entry when the bundle was packed.
	Pointer *ChannelEntry `json:"pointer,omitempty"`
	// ReleaseCacheSHA256 is the SHA-256 of release-cache/index.json.
	ReleaseCacheSHA256 string `json:"release_cache_sha256"`
	// SystemImages are the pinned images of the system containers a fresh box
	// makes (PostgreSQL, Caddy, Pi-hole), each an OCI archive in the cache under
	// OfflineImageKey.
	SystemImages []string `json:"system_images,omitempty"`
	// Market is the address of the Market snapshot the cache holds.
	Market *OfflineMarket `json:"market,omitempty"`
	// Bytes is the size of all cached objects together.
	Bytes int64 `json:"bytes"`
}

// OfflineMarket names the Market whose files the cache holds (market.json, its
// index and app bundles, under their URLs below Address).
type OfflineMarket struct {
	Address string `json:"address"`
}

var pinnedImage = regexp.MustCompile(`^([a-z0-9.-]+\.[a-z]{2,}(?::[0-9]+)?)/([a-z0-9]+(?:[._/-][a-z0-9]+)*)@sha256:([0-9a-f]{64})$`)

// OfflineImageKey is the cache key of a pinned image's OCI archive. Only the
// offline bundle uses it: nothing downloads from it.
func OfflineImageKey(image string) (string, error) {
	m := pinnedImage.FindStringSubmatch(image)
	if m == nil {
		return "", fmt.Errorf("offline image %q is not a registry image pinned by digest", image)
	}
	return "https://" + m[1] + "/v2/" + m[2] + "/oci-archive/sha256:" + m[3], nil
}

// OfflineImageDigest is the pinned manifest digest (sha256:…) of an image.
func OfflineImageDigest(image string) string {
	if m := pinnedImage.FindStringSubmatch(image); m != nil {
		return "sha256:" + m[3]
	}
	return ""
}

// ParseOfflineBundle reads bundle.json strictly: it decides what a box installs.
func ParseOfflineBundle(raw []byte) (OfflineBundle, error) {
	var b OfflineBundle
	if len(raw) > 1<<20 {
		return b, errors.New("offline bundle description is too large")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&b); err != nil {
		return b, fmt.Errorf("offline bundle description is invalid: %w", err)
	}
	if dec.More() {
		return b, errors.New("offline bundle description has trailing data")
	}
	if b.Schema != OfflineBundleSchema {
		return b, fmt.Errorf("offline bundle schema %q is not %s", b.Schema, OfflineBundleSchema)
	}
	if err := validateRepositoryURL(b.Repository); err != nil {
		return b, fmt.Errorf("offline bundle repository: %w", err)
	}
	if !ValidChannel(b.Channel) {
		return b, fmt.Errorf("offline bundle channel %q is not a channel", b.Channel)
	}
	if err := validateOfflineEntry(b.YouEye); err != nil {
		return b, fmt.Errorf("offline bundle release: %w", err)
	}
	if b.YouEye.Repository != b.Repository {
		return b, errors.New("offline bundle release is not in the bundle's repository")
	}
	if b.Pointer != nil {
		if err := validateOfflineEntry(*b.Pointer); err != nil {
			return b, fmt.Errorf("offline bundle YouEye AI: %w", err)
		}
	}
	if !validDigest(b.ReleaseCacheSHA256) {
		return b, errors.New("offline bundle needs the SHA-256 of its file list")
	}
	seen := map[string]bool{}
	for _, image := range b.SystemImages {
		if _, err := OfflineImageKey(image); err != nil || seen[image] {
			return b, fmt.Errorf("offline bundle image %q is invalid or repeated", image)
		}
		seen[image] = true
	}
	if b.Market != nil {
		u, err := url.Parse(b.Market.Address)
		if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || !strings.HasSuffix(u.Path, "/") {
			return b, errors.New("offline bundle Market address must be an HTTPS folder")
		}
	}
	if b.Bytes <= 0 {
		return b, errors.New("offline bundle size is missing")
	}
	if b.Bytes > MaxOfflineBundleBytes {
		return b, fmt.Errorf("offline bundle is %d bytes; an installation holds at most %d", b.Bytes, MaxOfflineBundleBytes)
	}
	return b, nil
}

func validateOfflineEntry(e ChannelEntry) error {
	if err := validateRepositoryURL(e.Repository); err != nil {
		return err
	}
	if e.Tag == "" || e.Version == "" || e.Document == "" || strings.ContainsAny(e.Tag+e.Document, "/\\") || !validDigest(e.SHA256) {
		return errors.New("entry needs its tag, version, document and SHA-256")
	}
	if e.DownloadBase != "" && !ValidDownloadBase(e.DownloadBase) {
		return errors.New("entry has an invalid download base")
	}
	if len(e.SteppingStones) > 0 {
		return errors.New("entry may not carry stepping stones")
	}
	return nil
}

func validateRepositoryURL(value string) error {
	u, err := url.Parse(value)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || strings.HasSuffix(value, "/") {
		return fmt.Errorf("%q is not an HTTPS repository address", value)
	}
	return nil
}

// OfflineMedia is a verified bundle on installer media.
type OfflineMedia struct {
	Dir         string
	Bundle      OfflineBundle
	CoreRelease []byte
	Index       Index
}

// VerifyOfflineMedia checks a bundle on installer media completely: its
// description, the release document against it, the file list against it, and
// every object by size and SHA-256. Nothing is trusted that is not checked here.
func VerifyOfflineMedia(dir string) (OfflineMedia, error) {
	media := OfflineMedia{Dir: dir}
	raw, err := readSmallFile(filepath.Join(dir, "bundle.json"))
	if err != nil {
		return media, err
	}
	if media.Bundle, err = ParseOfflineBundle(raw); err != nil {
		return media, err
	}
	if media.CoreRelease, err = readSmallFile(filepath.Join(dir, "core-release.json")); err != nil {
		return media, err
	}
	if sum := sha256.Sum256(media.CoreRelease); hex.EncodeToString(sum[:]) != media.Bundle.YouEye.SHA256 {
		return media, errors.New("the offline release document differs from its description")
	}
	cacheRoot := filepath.Join(dir, "release-cache")
	rawIndex, err := readSmallFile(filepath.Join(cacheRoot, "index.json"))
	if err != nil {
		return media, err
	}
	if sum := sha256.Sum256(rawIndex); hex.EncodeToString(sum[:]) != media.Bundle.ReleaseCacheSHA256 {
		return media, errors.New("the offline file list differs from its description")
	}
	if media.Index, err = Load(cacheRoot); err != nil {
		return media, err
	}
	var total int64
	for _, digest := range uniqueObjects(media.Index) {
		total += digest.Bytes
	}
	if total != media.Bundle.Bytes {
		return media, errors.New("the offline files' size differs from their description")
	}
	for _, image := range media.Bundle.SystemImages {
		key, _ := OfflineImageKey(image)
		if _, ok := media.Index.Objects[key]; !ok {
			return media, fmt.Errorf("the offline files lack the image %s", image)
		}
	}
	// Each object once (many URLs may name the same bytes), read in full.
	for _, obj := range uniqueObjects(media.Index) {
		if err := checkObjectFile(filepath.Join(cacheRoot, "objects", MediaObjectPath(obj.SHA256)), obj); err != nil {
			return media, fmt.Errorf("offline file %s: %w", obj.SHA256, err)
		}
	}
	return media, nil
}

func checkObjectFile(path string, obj Object) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("cached release object is missing")
	}
	if !info.Mode().IsRegular() || info.Size() != obj.Bytes || info.Mode().Perm()&0022 != 0 {
		return fmt.Errorf("cached release object has invalid size or permissions")
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if n, err := io.Copy(h, f); err != nil || n != obj.Bytes || hex.EncodeToString(h.Sum(nil)) != obj.SHA256 {
		return fmt.Errorf("cached release object digest rejected")
	}
	return nil
}

func readSmallFile(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0022 != 0 || info.Size() > 1<<20 {
		return nil, fmt.Errorf("%s is not a protected regular file", filepath.Base(path))
	}
	return os.ReadFile(path)
}

func uniqueObjects(index Index) []Object {
	byDigest := map[string]Object{}
	for _, obj := range index.Objects {
		byDigest[obj.SHA256] = obj
	}
	out := make([]Object, 0, len(byDigest))
	for _, obj := range byDigest {
		out = append(out, obj)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].SHA256 < out[j].SHA256 })
	return out
}

// OfflineDir is where this box's offline bundle is now: on Data once first
// deployment moved it, on State before; "" when the box has none.
func OfflineDir() string {
	for _, dir := range []string{OfflineDataDir, OfflineStateDir} {
		if info, err := os.Lstat(filepath.Join(dir, "bundle.json")); err == nil && info.Mode().IsRegular() {
			return dir
		}
	}
	return ""
}

// OfflineRoot is the release cache of the box's offline bundle, or "".
func OfflineRoot() string {
	if dir := OfflineDir(); dir != "" {
		return filepath.Join(dir, "release-cache")
	}
	return ""
}

// LoadOfflineBundle reads an installed bundle's description (State or Data).
func LoadOfflineBundle(dir string) (OfflineBundle, error) {
	raw, err := readSmallFile(filepath.Join(dir, "bundle.json"))
	if err != nil {
		return OfflineBundle{}, err
	}
	return ParseOfflineBundle(raw)
}

// MoveOfflineToData moves the bundle from State to Data once the data pool is
// mounted at Data's parent: every object is copied, synced and checked again,
// the folder appears on Data in one rename, and only then is State's copy
// removed. Run again after an interruption, it finishes what is left. Nothing
// to move is not an error.
//
// A State copy that can't be read or fails its checks is reported as
// ErrOfflineDamaged: it will never move, so the caller drops it
// (RemoveOfflineState) and the box gets its files over the network.
func MoveOfflineToData() error {
	if err := removeOfflineLeftovers(); err != nil {
		return err
	}
	if _, err := os.Lstat(filepath.Join(OfflineStateDir, "bundle.json")); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if same, err := sameBundle(); err != nil {
		return damaged(err)
	} else if same {
		// Moved before; State's copy was not removed yet.
		return removeDir(OfflineStateDir)
	}
	bundle, err := LoadOfflineBundle(OfflineStateDir)
	if err != nil {
		return damaged(err)
	}
	parent := filepath.Dir(OfflineDataDir)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return err
	}
	tmp := OfflineDataDir + ".partial"
	if err := removeDir(tmp); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(tmp, "release-cache", "objects"), 0o700); err != nil {
		return err
	}
	if err := copyChecked(filepath.Join(OfflineStateDir, "bundle.json"), filepath.Join(tmp, "bundle.json"), "", 0o400); err != nil {
		return err
	}
	rawIndex, err := readSmallFile(filepath.Join(OfflineStateDir, "release-cache", "index.json"))
	if err != nil {
		return damaged(err)
	}
	if sum := sha256.Sum256(rawIndex); hex.EncodeToString(sum[:]) != bundle.ReleaseCacheSHA256 {
		return damaged(errors.New("the offline file list on State differs from its description"))
	}
	index, err := Load(filepath.Join(OfflineStateDir, "release-cache"))
	if err != nil {
		return damaged(err)
	}
	for _, obj := range uniqueObjects(index) {
		src := filepath.Join(OfflineStateDir, "release-cache", "objects", obj.SHA256)
		if err := copyChecked(src, filepath.Join(tmp, "release-cache", "objects", obj.SHA256), obj.SHA256, 0o400); err != nil {
			return err
		}
	}
	if err := copyChecked(filepath.Join(OfflineStateDir, "release-cache", "index.json"), filepath.Join(tmp, "release-cache", "index.json"), bundle.ReleaseCacheSHA256, 0o400); err != nil {
		return err
	}
	for _, dir := range []string{filepath.Join(tmp, "release-cache", "objects"), filepath.Join(tmp, "release-cache"), tmp} {
		if err := syncDir(dir); err != nil {
			return err
		}
	}
	// Whatever Data holds (another installation's files kept on the data
	// disk by a reinstall, or a folder without its bundle.json) gives way to
	// this installation's whole copy, only now that it is complete.
	if err := removeDir(OfflineDataDir); err != nil {
		return err
	}
	if err := os.Rename(tmp, OfflineDataDir); err != nil {
		return err
	}
	if err := syncDir(parent); err != nil {
		return err
	}
	return removeDir(OfflineStateDir)
}

// ErrOfflineDamaged: State's copy of the offline files can't be moved (a file
// missing, unreadable or not what the list says).
var ErrOfflineDamaged = errors.New("the offline installer's files are damaged")

func damaged(err error) error {
	if errors.Is(err, ErrOfflineDamaged) {
		return err
	}
	return fmt.Errorf("%w: %v", ErrOfflineDamaged, err)
}

// sourceReader marks a failed read of the source as damage (a failed write is
// not: the next attempt may finish).
type sourceReader struct{ r io.Reader }

func (s sourceReader) Read(p []byte) (int, error) {
	n, err := s.r.Read(p)
	if err != nil && err != io.EOF {
		err = damaged(err)
	}
	return n, err
}

// sameBundle reports whether Data already holds State's bundle (the same
// bundle.json bytes). A Data bundle.json that can't be read is another one.
func sameBundle() (bool, error) {
	data, err := readSmallFile(filepath.Join(OfflineDataDir, "bundle.json"))
	if err != nil {
		return false, nil
	}
	state, err := readSmallFile(filepath.Join(OfflineStateDir, "bundle.json"))
	if err != nil {
		return false, err
	}
	return bytes.Equal(data, state), nil
}

// removeDir removes a bundle folder so that it is never seen half removed:
// it is renamed aside in one step (OfflineDir finds no bundle.json from then
// on), then removed. A removal cut short is finished by the next one
// (RemoveOffline sweeps every leftover).
func removeDir(dir string) error {
	aside := dir + ".removing"
	if err := os.RemoveAll(aside); err != nil { // an earlier removal cut short
		return err
	}
	if err := os.Rename(dir, aside); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := syncDir(filepath.Dir(dir)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return os.RemoveAll(aside)
}

// RemoveOfflineAfterUpdate removes the box's offline bundle once the box runs
// another release than the bundle's: it updated past it (a box never
// downgrades), and every reader now takes the network. installedSHA256 is the
// installed release document's digest. It reports whether it removed one. A
// bundle that can't be read goes too: no reader ever uses it.
//
// The prune calls it only once the box records an installed release, which
// first deployment does after it moved State's copy (MoveOfflineToData): no
// move is under way, so its leftovers can go.
func RemoveOfflineAfterUpdate(installedSHA256 string) (bool, error) {
	// Leftovers of a removal, a move or an installer's copy cut short (none
	// of them a bundle any reader uses) go whatever happens to the bundle.
	if err := removeOfflineLeftovers(); err != nil {
		return false, err
	}
	dir := OfflineDir()
	if dir == "" || installedSHA256 == "" {
		return false, nil
	}
	if bundle, err := LoadOfflineBundle(dir); err == nil && bundle.YouEye.SHA256 == installedSHA256 {
		return false, nil
	}
	if err := RemoveOffline(); err != nil {
		return false, err
	}
	return true, nil
}

// RemoveOffline removes the box's offline bundle wherever it is, with any
// leftovers of an interrupted copy, move or removal.
func RemoveOffline() error {
	var errs []error
	for _, dir := range []string{OfflineDataDir, OfflineStateDir} {
		if err := removeDir(dir); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(append(errs, removeOfflineLeftovers())...)
}

// RemoveOfflineState drops State's copy (one that can't move) with any
// leftovers of a copy or move; a whole copy already on Data stays (each of
// its files is checked against its pin whenever it is read).
func RemoveOfflineState() error {
	return errors.Join(removeDir(OfflineStateDir), removeOfflineLeftovers())
}

// removeOfflineLeftovers removes what an interrupted copy (the installer's
// on State, first deployment's on Data) or removal left beside the bundle
// folders. None of it is ever read.
func removeOfflineLeftovers() error {
	var errs []error
	for _, dir := range []string{OfflineDataDir, OfflineStateDir} {
		for _, leftover := range []string{dir + ".partial", dir + ".removing", dir + ".partial.removing"} {
			if err := os.RemoveAll(leftover); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

func copyChecked(src, dst, digest string, mode os.FileMode) error {
	info, err := os.Lstat(src)
	if err != nil {
		return damaged(err)
	}
	if !info.Mode().IsRegular() {
		return damaged(fmt.Errorf("%s is not a regular file", filepath.Base(src)))
	}
	in, err := os.Open(src)
	if err != nil {
		return damaged(err)
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	h := sha256.New()
	if _, err := io.Copy(io.MultiWriter(out, h), sourceReader{in}); err != nil {
		out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	if digest != "" {
		if hex.EncodeToString(h.Sum(nil)) != digest {
			return damaged(fmt.Errorf("offline file %s is not what the list says", filepath.Base(src)))
		}
		// The source was read once; check what was written by reading it back.
		written, err := fileDigest(dst)
		if err != nil {
			return err
		}
		if written != digest {
			return fmt.Errorf("offline file %s changed while it was written", filepath.Base(src))
		}
	}
	return os.Chmod(dst, mode)
}

func fileDigest(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}
