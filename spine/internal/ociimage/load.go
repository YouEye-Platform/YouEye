// Package ociimage loads an OCI image from a file into Incus.
//
// YouEye's own images (the Control Panel, YouEye ID, the dashboard, the native apps) come as release files, checked
// by sha256, not from a registry. A file is a standard OCI image archive ("oci-archive": an OCI image layout in one
// tar, as scripts/build-oci-image.py, skopeo or docker save write it). Load checks it against the digest the caller
// expects before it writes anything, merges the layers into one root filesystem (whiteouts included), and imports it
// into Incus as an application-container image (property type=oci), the same shape Incus makes when it pulls from a
// registry. The image's digest is kept as the property youeye.oci.digest, so a second load of the same image reuses
// it.
package ociimage

import (
	"archive/tar"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/youeye-platform/YouEye/spine/internal/storage"
)

// DigestProperty is the Incus image property that holds the OCI manifest digest a loaded image came from.
const DigestProperty = "youeye.oci.digest"

// Error codes a caller can act on.
const (
	CodeInvalidRequest = "invalid_request"
	CodeDigestMismatch = "digest_mismatch"
	CodeInvalidArchive = "invalid_archive"
	CodeNoSpace        = "no_space"
)

// Error is a refusal with a code; other errors are failures of the box (Incus, the disk).
type Error struct {
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Message }

func requestError(format string, args ...any) error {
	return &Error{Code: CodeInvalidRequest, Message: fmt.Sprintf(format, args...)}
}

func archiveError(format string, args ...any) error {
	return &Error{Code: CodeInvalidArchive, Message: "not a usable OCI image archive: " + fmt.Sprintf(format, args...)}
}

// Result is what a load gives back.
type Result struct {
	// Digest is the image manifest digest (sha256:…).
	Digest string `json:"digest"`
	// Fingerprint is the Incus image fingerprint.
	Fingerprint string `json:"fingerprint"`
	// Reused is true when Incus already had the image and nothing was imported.
	Reused bool `json:"reused"`
}

// ImageInfo is what the loader reads back about an Incus image.
type ImageInfo struct {
	Fingerprint string
	Properties  map[string]string
}

// Store is the Incus image store.
type Store interface {
	// FindByDigest returns the fingerprint of an OCI image whose DigestProperty is digest.
	FindByDigest(ctx context.Context, digest string) (string, bool, error)
	// Image returns the image with exactly this fingerprint.
	Image(ctx context.Context, fingerprint string) (ImageInfo, bool, error)
	// Import imports a split image (metadata tar, root filesystem tar) and returns its fingerprint.
	Import(ctx context.Context, metadataPath, rootfsPath string) (string, error)
	Delete(ctx context.Context, fingerprint string) error
}

// Loader loads image files into a Store.
type Loader struct {
	Store Store
	// WorkRoot holds one temporary folder per load; it is on the data disk, never in memory.
	WorkRoot string
	// ImagesPath is where Incus keeps imported images (checked for free space).
	ImagesPath string
	// LockPath serialises loads.
	LockPath string
	// Reserve is the space a load leaves free on each disk.
	Reserve uint64
	// FreeSpace returns the bytes free to root at path and the file system's id.
	FreeSpace func(path string) (free uint64, fsid string, err error)
}

// Defaults for the box.
var (
	DefaultWorkRoot   = "/var/lib/youeye/cache/image-load"
	DefaultImagesPath = "/var/lib/incus/images"
	DefaultLockPath   = "/run/youeye/image-load.lock"
)

// NewLoader returns the box's loader: Incus through its command line, work files on the data disk.
func NewLoader() *Loader {
	return &Loader{
		Store:      CLIStore{},
		WorkRoot:   DefaultWorkRoot,
		ImagesPath: DefaultImagesPath,
		LockPath:   DefaultLockPath,
		Reserve:    1 << 30,
		FreeSpace:  statfsFree,
	}
}

const workPrefix = ".load-"

// Load loads the OCI image archive at file into Incus, after checking that it is the image expect names
// (sha256:<64 hex>: the image manifest digest, or the digest index.json names). A mismatch is refused before
// anything is written. An image Incus already has is reused. Temporary files are removed on success and failure.
func (l *Loader) Load(ctx context.Context, file, expect string) (Result, error) {
	if _, ok := digestHex(expect); !ok {
		return Result{}, requestError("the expected digest must be sha256:<64 lowercase hex>, got %q", expect)
	}
	if !filepath.IsAbs(file) {
		return Result{}, requestError("the image file must be an absolute path")
	}
	unlock, err := l.lock()
	if err != nil {
		return Result{}, err
	}
	defer unlock()

	a, err := openArchive(file)
	if err != nil {
		return Result{}, err
	}
	defer a.Close()
	img, err := a.resolve()
	if err != nil {
		return Result{}, err
	}
	if expect != img.manifestDigest && expect != img.named {
		return Result{}, &Error{Code: CodeDigestMismatch, Message: fmt.Sprintf("the file is image %s, not the expected %s", img.manifestDigest, expect)}
	}
	digest := img.manifestDigest
	if fingerprint, found, err := l.Store.FindByDigest(ctx, digest); err != nil {
		return Result{}, err
	} else if found {
		return Result{Digest: digest, Fingerprint: fingerprint, Reused: true}, nil
	}
	if err := a.readConfig(img); err != nil {
		return Result{}, err
	}

	// Leftovers of a load that was cut off (power loss) go first; this load holds the lock.
	if err := l.removeLeftovers(); err != nil {
		return Result{}, err
	}
	if err := l.checkSpace(a.size, 0); err != nil {
		return Result{}, err
	}

	// Pass 1: read and check every layer, list its entries, and merge.
	layers := make([][]layerEntry, len(img.manifest.Layers))
	for i, layer := range img.manifest.Layers {
		var entries []layerEntry
		err := walkLayer(ctx, a, layer, img.config.RootFS.DiffIDs[i], func(_ int, header *tar.Header, _ io.Reader) error {
			entry, ok, err := scanEntry(header)
			if err != nil {
				return err
			}
			if !ok {
				entry = layerEntry{skip: true}
			}
			entries = append(entries, entry)
			return nil
		})
		if err != nil {
			return Result{}, err
		}
		layers[i] = entries
	}
	if _, err := merge(layers); err != nil {
		return Result{}, err
	}
	if err := l.checkSpace(a.size, rootfsSize(layers)); err != nil {
		return Result{}, err
	}

	work, err := os.MkdirTemp(l.WorkRoot, workPrefix)
	if err != nil {
		return Result{}, fmt.Errorf("create a work folder in %s: %w", l.WorkRoot, err)
	}
	defer os.RemoveAll(work)

	// Pass 2: write the merged root filesystem and the metadata, hashing both into the Incus fingerprint.
	created := imageTime(img.config.Created)
	rootfsPath := filepath.Join(work, "rootfs.tar")
	accounts, err := writeRootfs(ctx, a, img, layers, created, rootfsPath)
	if err != nil {
		return Result{}, err
	}
	spec, err := runtimeSpec(img.config, accounts)
	if err != nil {
		return Result{}, err
	}
	metadataPath := filepath.Join(work, "metadata.tar")
	metadataBytes, err := metadataTar(img, digest, spec, created)
	if err != nil {
		return Result{}, err
	}
	if err := os.WriteFile(metadataPath, metadataBytes, 0o600); err != nil {
		return Result{}, fmt.Errorf("write the image metadata: %w", err)
	}
	fingerprintHash := sha256.New()
	fingerprintHash.Write(metadataBytes)
	if err := hashFile(fingerprintHash, rootfsPath); err != nil {
		return Result{}, err
	}
	fingerprint := hex.EncodeToString(fingerprintHash.Sum(nil))

	if info, found, err := l.Store.Image(ctx, fingerprint); err != nil {
		return Result{}, err
	} else if found && info.Properties[DigestProperty] == digest {
		return Result{Digest: digest, Fingerprint: fingerprint, Reused: true}, nil
	}
	imported, err := l.Store.Import(ctx, metadataPath, rootfsPath)
	if err != nil {
		return Result{}, err
	}
	if imported != fingerprint {
		if imported != "" {
			_ = l.Store.Delete(context.WithoutCancel(ctx), imported)
		}
		return Result{}, fmt.Errorf("Incus imported the image as %q, want %s", imported, fingerprint)
	}
	info, found, err := l.Store.Image(ctx, fingerprint)
	if err == nil && (!found || info.Properties["type"] != "oci" || info.Properties[DigestProperty] != digest) {
		err = fmt.Errorf("Incus does not show image %s as the OCI image %s", fingerprint, digest)
	}
	if err != nil {
		_ = l.Store.Delete(context.WithoutCancel(ctx), fingerprint)
		return Result{}, err
	}
	return Result{Digest: digest, Fingerprint: fingerprint}, nil
}

func (l *Loader) lock() (func(), error) {
	if err := os.MkdirAll(filepath.Dir(l.LockPath), 0o755); err != nil {
		return nil, fmt.Errorf("create %s: %w", filepath.Dir(l.LockPath), err)
	}
	file, err := os.OpenFile(l.LockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", l.LockPath, err)
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		file.Close()
		return nil, fmt.Errorf("lock %s: %w", l.LockPath, err)
	}
	return func() {
		_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
		file.Close()
	}, nil
}

func (l *Loader) removeLeftovers() error {
	if err := os.MkdirAll(l.WorkRoot, 0o700); err != nil {
		return fmt.Errorf("create %s: %w", l.WorkRoot, err)
	}
	entries, err := os.ReadDir(l.WorkRoot)
	if err != nil {
		return fmt.Errorf("read %s: %w", l.WorkRoot, err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), workPrefix) {
			if err := os.RemoveAll(filepath.Join(l.WorkRoot, entry.Name())); err != nil {
				return fmt.Errorf("remove an earlier load's files: %w", err)
			}
		}
	}
	return nil
}

// checkSpace refuses a load that would leave less than the reserve free: the work folder holds the merged root
// filesystem (rootfs bytes, archive bytes before it is known), and Incus keeps a copy of it and later unpacks it
// into the storage pool.
func (l *Loader) checkSpace(archiveSize, rootfs int64) error {
	need := uint64(archiveSize)
	if rootfs > 0 {
		need = uint64(rootfs)
	}
	workFree, workFS, err := l.FreeSpace(l.WorkRoot)
	if err != nil {
		return fmt.Errorf("check free space in %s: %w", l.WorkRoot, err)
	}
	imagesFree, imagesFS, err := l.FreeSpace(l.ImagesPath)
	if err != nil {
		return fmt.Errorf("check free space in %s: %w", l.ImagesPath, err)
	}
	workNeed, imagesNeed := need+l.Reserve, 2*need+l.Reserve
	if workFS == imagesFS {
		workNeed, imagesNeed = 3*need+l.Reserve, 3*need+l.Reserve
	}
	if workFree < workNeed || imagesFree < imagesNeed {
		return &Error{Code: CodeNoSpace, Message: fmt.Sprintf("not enough free space to load the image: it needs %s free on the data disk and %s are free", sizeText(max(workNeed, imagesNeed)), sizeText(min(workFree, imagesFree)))}
	}
	return nil
}

func statfsFree(path string) (uint64, string, error) {
	storage.SettleReserve()
	var stat syscall.Statfs_t
	for {
		if err := syscall.Statfs(path, &stat); err == nil {
			break
		} else if !errors.Is(err, syscall.ENOENT) || path == "/" {
			return 0, "", err
		}
		path = filepath.Dir(path)
	}
	// Work files and the loaded image are staging: they may not use the system reserve. Everywhere on the YouEye pool
	// is one space (the work folder on default/data, Incus's images on default/incus-state).
	free, onPool := storage.OutsideReserveOnPool(path, stat.Bavail*uint64(stat.Bsize))
	if onPool {
		return free, "pool:" + storage.PoolName, nil
	}
	return free, fmt.Sprintf("%x:%x", stat.Fsid.X__val[0], stat.Fsid.X__val[1]), nil
}

func sizeText(bytes uint64) string {
	return strconv.FormatFloat(float64(bytes)/(1<<30), 'f', 1, 64) + " GiB"
}

func imageTime(created string) time.Time {
	if parsed, err := time.Parse(time.RFC3339Nano, created); err == nil && parsed.Unix() > 0 {
		return parsed.UTC().Truncate(time.Second)
	}
	return time.Unix(0, 0).UTC()
}

func hashFile(h hash.Hash, name string) error {
	file, err := os.Open(name)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = io.Copy(h, file)
	return err
}

// accountFiles are /etc/passwd and /etc/group of the merged root filesystem, to resolve the image's user.
type accountFiles struct {
	passwd, group []byte
}

const accountFileLimit = 1 << 20

// writeRootfs writes the merged root filesystem tar: each layer's kept entries in layer order, names as Incus
// itself writes them ("./…"), owners and modes as the layers give them, extended attributes kept.
func writeRootfs(ctx context.Context, a *archive, img *image, layers [][]layerEntry, created time.Time, out string) (accountFiles, error) {
	var accounts accountFiles
	file, err := os.OpenFile(out, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return accounts, fmt.Errorf("create the root filesystem: %w", err)
	}
	defer file.Close()
	buffered := bufio.NewWriterSize(file, 1<<20)
	writer := tar.NewWriter(buffered)
	root := &tar.Header{Name: "./", Typeflag: tar.TypeDir, Mode: 0o755, ModTime: created, Format: tar.FormatPAX}
	if err := writer.WriteHeader(root); err != nil {
		return accounts, fmt.Errorf("write the root filesystem: %w", err)
	}
	for l, layer := range img.manifest.Layers {
		entries := layers[l]
		err := walkLayer(ctx, a, layer, img.config.RootFS.DiffIDs[l], func(index int, header *tar.Header, body io.Reader) error {
			if index >= len(entries) {
				return archiveError("layer %s changed while it was read", layer.Digest)
			}
			entry := entries[index]
			if !entry.keep {
				return nil
			}
			name, _ := cleanPath(header.Name)
			if name != entry.name || header.Typeflag != entry.typeflag {
				return archiveError("layer %s changed while it was read", layer.Digest)
			}
			out := &tar.Header{
				Typeflag: header.Typeflag,
				Name:     "./" + name,
				Mode:     header.Mode,
				Uid:      header.Uid,
				Gid:      header.Gid,
				ModTime:  header.ModTime,
				Format:   tar.FormatPAX,
			}
			switch header.Typeflag {
			case tar.TypeDir:
				out.Name += "/"
			case tar.TypeReg:
				out.Size = header.Size
			case tar.TypeSymlink:
				out.Linkname = header.Linkname
			case tar.TypeLink:
				out.Linkname = "./" + entry.linkname
			}
			for key, value := range header.PAXRecords {
				if strings.HasPrefix(key, "SCHILY.xattr.") {
					if out.PAXRecords == nil {
						out.PAXRecords = map[string]string{}
					}
					out.PAXRecords[key] = value
				}
			}
			if err := writer.WriteHeader(out); err != nil {
				return fmt.Errorf("write the root filesystem: %w", err)
			}
			if header.Typeflag != tar.TypeReg {
				return nil
			}
			var capture *bytes.Buffer
			if (name == "etc/passwd" || name == "etc/group") && header.Size <= accountFileLimit {
				capture = &bytes.Buffer{}
			}
			destination := io.Writer(writer)
			if capture != nil {
				destination = io.MultiWriter(writer, capture)
			}
			if _, err := io.CopyN(destination, body, header.Size); err != nil {
				if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
					return archiveError("layer %s is cut short in %s", layer.Digest, name)
				}
				return fmt.Errorf("write the root filesystem: %w", err)
			}
			if capture != nil {
				if name == "etc/passwd" {
					accounts.passwd = capture.Bytes()
				} else {
					accounts.group = capture.Bytes()
				}
			}
			return nil
		})
		if err != nil {
			return accounts, err
		}
	}
	if err := writer.Close(); err != nil {
		return accounts, fmt.Errorf("write the root filesystem: %w", err)
	}
	if err := buffered.Flush(); err != nil {
		return accounts, fmt.Errorf("write the root filesystem: %w", err)
	}
	if err := file.Sync(); err != nil {
		return accounts, fmt.Errorf("write the root filesystem: %w", err)
	}
	return accounts, nil
}

const defaultPath = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

// runtimeSpec is the config.json Incus reads for an application container: the command, its environment, working
// folder and user (as numbers, resolved in the image's own /etc/passwd and /etc/group).
func runtimeSpec(config imageConfig, accounts accountFiles) ([]byte, error) {
	args := append(append([]string{}, config.Config.Entrypoint...), config.Config.Cmd...)
	if len(args) == 0 {
		return nil, archiveError("the image names no command (Entrypoint or Cmd)")
	}
	env := append([]string{}, config.Config.Env...)
	hasPath := false
	for _, entry := range env {
		if strings.HasPrefix(entry, "PATH=") {
			hasPath = true
		}
	}
	if !hasPath {
		env = append(env, defaultPath)
	}
	cwd := config.Config.WorkingDir
	if cwd == "" {
		cwd = "/"
	}
	if !strings.HasPrefix(cwd, "/") {
		return nil, archiveError("the image's working folder %q is not absolute", cwd)
	}
	uid, gid, err := resolveUser(config.Config.User, accounts)
	if err != nil {
		return nil, err
	}
	spec := map[string]any{
		"ociVersion": "1.0.2",
		"process": map[string]any{
			"terminal": false,
			"user":     map[string]any{"uid": uid, "gid": gid},
			"args":     args,
			"env":      env,
			"cwd":      cwd,
		},
		"root": map[string]any{"path": "rootfs"},
	}
	// Each VOLUME is an empty tmpfs, as umoci writes it for an image Incus pulls from a registry: Incus mounts it at
	// start, and the Control Panel reads these mounts to keep a volume from covering a data mount below it.
	volumes := make([]string, 0, len(config.Config.Volumes))
	for volume := range config.Config.Volumes {
		if !strings.HasPrefix(volume, "/") || volume == "/" {
			return nil, archiveError("the image's volume %q is not an absolute folder", volume)
		}
		volumes = append(volumes, volume)
	}
	sort.Strings(volumes)
	mounts := defaultMounts()
	for _, volume := range volumes {
		mounts = append(mounts, map[string]any{
			"destination": volume,
			"type":        "tmpfs",
			"source":      "none",
			"options":     []string{"rw", "nosuid", "nodev", "noexec", "relatime"},
		})
	}
	spec["mounts"] = mounts
	return json.MarshalIndent(spec, "", "  ")
}

// defaultMounts are the mounts umoci writes first into every image's config.json (its runtime defaults), which Incus
// honours: without them a container has no /dev/shm (Pi-hole's DNS server can't start) and no /dev/mqueue.
func defaultMounts() []map[string]any {
	mount := func(destination, kind, source string, options ...string) map[string]any {
		m := map[string]any{"destination": destination, "type": kind, "source": source}
		if len(options) > 0 {
			m["options"] = options
		}
		return m
	}
	return []map[string]any{
		mount("/proc", "proc", "proc"),
		mount("/dev", "tmpfs", "tmpfs", "nosuid", "strictatime", "mode=755", "size=65536k"),
		mount("/dev/pts", "devpts", "devpts", "nosuid", "noexec", "newinstance", "ptmxmode=0666", "mode=0620", "gid=5"),
		mount("/dev/shm", "tmpfs", "shm", "nosuid", "noexec", "nodev", "mode=1777", "size=65536k"),
		mount("/dev/mqueue", "mqueue", "mqueue", "nosuid", "noexec", "nodev"),
		mount("/sys", "sysfs", "sysfs", "nosuid", "noexec", "nodev", "ro"),
		mount("/sys/fs/cgroup", "cgroup", "cgroup", "nosuid", "noexec", "nodev", "relatime", "ro"),
	}
}

// resolveUser turns an image's User ("", name, uid, name:group, uid:gid) into numbers.
func resolveUser(user string, accounts accountFiles) (uint32, uint32, error) {
	if user == "" {
		return 0, 0, nil
	}
	userPart, groupPart, hasGroup := strings.Cut(user, ":")
	passwd := parseAccounts(accounts.passwd)
	var uid, gid uint32
	if number, err := strconv.ParseUint(userPart, 10, 32); err == nil {
		uid = uint32(number)
		for _, fields := range passwd {
			if len(fields) > 3 && fields[2] == userPart {
				if g, err := strconv.ParseUint(fields[3], 10, 32); err == nil {
					gid = uint32(g)
				}
				break
			}
		}
	} else {
		found := false
		for _, fields := range passwd {
			if len(fields) > 3 && fields[0] == userPart {
				u, uerr := strconv.ParseUint(fields[2], 10, 32)
				g, gerr := strconv.ParseUint(fields[3], 10, 32)
				if uerr == nil && gerr == nil {
					uid, gid, found = uint32(u), uint32(g), true
				}
				break
			}
		}
		if !found {
			return 0, 0, archiveError("the image runs as user %q, which its /etc/passwd does not list", userPart)
		}
	}
	if hasGroup {
		if number, err := strconv.ParseUint(groupPart, 10, 32); err == nil {
			gid = uint32(number)
		} else {
			found := false
			for _, fields := range parseAccounts(accounts.group) {
				if len(fields) > 2 && fields[0] == groupPart {
					if g, err := strconv.ParseUint(fields[2], 10, 32); err == nil {
						gid, found = uint32(g), true
					}
					break
				}
			}
			if !found {
				return 0, 0, archiveError("the image runs as group %q, which its /etc/group does not list", groupPart)
			}
		}
	}
	return uid, gid, nil
}

func parseAccounts(data []byte) [][]string {
	var lines [][]string
	for _, line := range strings.Split(string(data), "\n") {
		if line = strings.TrimSpace(line); line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		lines = append(lines, strings.Split(line, ":"))
	}
	return lines
}

// metadataTar is the image's metadata half: config.json and metadata.yaml, as Incus writes them for an image it
// pulls from a registry. Every property is inside metadata.yaml: Incus 7.0.2's daemon crashes when properties come
// on the import command line and metadata.yaml has none.
func metadataTar(img *image, digest string, spec []byte, created time.Time) ([]byte, error) {
	labels := map[string]string{}
	for key, value := range img.manifest.Annotations {
		labels[key] = value
	}
	for key, value := range img.config.Config.Labels {
		labels[key] = value
	}
	name := labels["org.opencontainers.image.title"]
	if name == "" {
		name = "OCI image"
	}
	properties := map[string]string{
		"architecture": "x86_64",
		"type":         "oci",
		"description":  fmt.Sprintf("%s (OCI, %s)", name, digest[:19]),
		DigestProperty: digest,
	}
	for key, value := range labels {
		if short, ok := strings.CutPrefix(key, "org.opencontainers.image."); ok && short != "" {
			properties["oci."+short] = value
		}
	}
	metadata, err := yaml.Marshal(map[string]any{
		"architecture":  "x86_64",
		"creation_date": created.Unix(),
		"properties":    properties,
	})
	if err != nil {
		return nil, err
	}
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	for _, file := range []struct {
		name string
		data []byte
	}{{"config.json", spec}, {"metadata.yaml", metadata}} {
		header := &tar.Header{Name: file.name, Typeflag: tar.TypeReg, Mode: 0o644, Size: int64(len(file.data)), ModTime: created, Format: tar.FormatPAX}
		if err := writer.WriteHeader(header); err != nil {
			return nil, err
		}
		if _, err := writer.Write(file.data); err != nil {
			return nil, err
		}
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}
