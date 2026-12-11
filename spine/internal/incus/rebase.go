package incus

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/youeye-platform/YouEye/spine/internal/logging"
)

// IncusImagesDir is where Incus keeps the files of its local images: <fingerprint> (the metadata tarball of a split
// image) and <fingerprint>.rootfs (its squashfs).
const IncusImagesDir = "/var/lib/incus/images"

// RebaseWorkRoot is where a rebase mounts the container's root dataset while it works.
const RebaseWorkRoot = "/run/youeye/rebase"

// The names a rebase gives the roots and metadata it works with, next to rootfs in the container's dataset.
const (
	rebaseNewRoot     = "rootfs.youeye-new"
	rebaseOldRoot     = "rootfs.youeye-old"
	rebaseNewMetadata = "metadata.youeye-new"
	rebaseOldSuffix   = ".youeye-old"
	// rebaseMarker records the base a swap moves to, from just before the swap until the old root is gone.
	rebaseMarker = "rebase.youeye.json"
)

// RebaseResult is what RebaseContainer did: "current" (the container already runs on the image; nothing was done) or
// "rebased" (its root is the image's, with YouEye's files carried over).
type RebaseResult struct {
	State   string `json:"state"`
	Name    string `json:"name"`
	From    string `json:"from,omitempty"`
	To      string `json:"to"`
	Release string `json:"release,omitempty"`
}

// RebaseRefusal is why a rebase did not start: nothing in the container was changed.
type RebaseRefusal struct{ Message string }

func (r *RebaseRefusal) Error() string { return r.Message }

// IsRebaseRefusal says whether err is a RebaseRefusal (the container is as it was).
func IsRebaseRefusal(err error) bool {
	var refusal *RebaseRefusal
	return errors.As(err, &refusal)
}

// RebaseHost is what RebaseContainer reads and changes on the host (fakes in tests).
type RebaseHost struct {
	// Query answers an Incus API GET with its metadata (`incus query`).
	Query func(ctx context.Context, path string) ([]byte, error)
	// Run runs a host command (incus, zfs, unsquashfs, tar, cp) and returns its combined output.
	Run func(ctx context.Context, name string, args ...string) ([]byte, error)
	// Mount mounts a ZFS dataset at target; Unmount is a plain unmount, never lazy or forced.
	Mount   func(dataset, target string) error
	Unmount func(target string) error
	// ImagesDir is IncusImagesDir; WorkRoot is RebaseWorkRoot.
	ImagesDir string
	WorkRoot  string
}

// DefaultRebaseHost is the real host.
func DefaultRebaseHost() RebaseHost {
	return RebaseHost{
		Query: func(ctx context.Context, path string) ([]byte, error) {
			out, err := exec.CommandContext(ctx, "incus", "query", path).CombinedOutput()
			if err != nil {
				return nil, fmt.Errorf("incus query %s: %v: %s", path, err, strings.TrimSpace(string(out)))
			}
			return out, nil
		},
		Run: func(ctx context.Context, name string, args ...string) ([]byte, error) {
			out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
			if err != nil {
				return out, fmt.Errorf("%s %s: %v: %s", name, strings.Join(args, " "), err, lastLines(out, 5))
			}
			return out, nil
		},
		Mount:     func(dataset, target string) error { return unix.Mount(dataset, target, "zfs", 0, "") },
		Unmount:   func(target string) error { return unix.Unmount(target, 0) },
		ImagesDir: IncusImagesDir,
		WorkRoot:  RebaseWorkRoot,
	}
}

func lastLines(out []byte, n int) string {
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "; ")
}

// RebaseOntoPinnedBase rebases a stopped container onto the base image the System image pins (youeye-debian),
// importing it first when the store does not have it yet.
func RebaseOntoPinnedBase(ctx context.Context, name string) (RebaseResult, error) {
	if err := EnsureSystemBaseImage(); err != nil {
		return RebaseResult{}, &RebaseRefusal{Message: fmt.Sprintf("the pinned base image is not available: %v", err)}
	}
	fingerprint, err := PinnedBaseFingerprint()
	if err != nil {
		return RebaseResult{}, &RebaseRefusal{Message: fmt.Sprintf("the pinned base image is not known: %v", err)}
	}
	return RebaseContainer(ctx, DefaultRebaseHost(), name, fingerprint)
}

// RebaseContainer moves a stopped Debian system container onto another Debian image of the local store, in place:
// its root dataset gets the image's root with YouEye's own files carried over from the old one (see carryIntoNewRoot),
// the image's metadata and templates, and the image's `volatile.base_image` and `image.*` keys. Its name, UUID,
// devices, profiles, snapshots and volumes stay what they are; a snapshot restore brings back the old root and keys
// together. The new root is complete before the swap, and the keys are the commit: a failure before them puts the old
// root back, and a run cut short is finished or undone by the next one.
//
// Refused before anything is changed (RebaseRefusal): an instance that is not a stopped Debian container, a root that
// is not a ZFS dataset Incus has unmounted, a root that is not unshifted (idmapped mounts), an image whose files are
// not split, too little space, or a regular user the new root would lose. Debian packages of the old release are not
// carried: the new base has its own release's, and what YouEye installs in its containers is carried as files
// (rebaseCarryWhole). NodeSource's nodejs, which native apps ran on before they ran the Node.js of their own package,
// is not carried either: the app update that moves a native app's root switches its unit to that runtime.
func RebaseContainer(ctx context.Context, host RebaseHost, name, fingerprint string) (RebaseResult, error) {
	// One rebase of a container at a time: a second one would settle the first one's swap as a leftover.
	lock, _ := rebaseLocks.LoadOrStore(name, &sync.Mutex{})
	lock.(*sync.Mutex).Lock()
	defer lock.(*sync.Mutex).Unlock()
	result, err := rebaseContainer(ctx, host, name, fingerprint)
	switch {
	case err != nil:
		logging.Linef("incus", "", "Container %s not rebased onto %s: %v", name, shortFingerprint(fingerprint), err)
	case result.State == "rebased":
		logging.Linef("incus", "", "Container %s rebased from %s onto %s (%s)", name, shortFingerprint(result.From),
			shortFingerprint(result.To), result.Release)
	}
	return result, err
}

var rebaseLocks sync.Map // container name → *sync.Mutex

type rebaseInstance struct {
	Name            string                       `json:"name"`
	Type            string                       `json:"type"`
	Status          string                       `json:"status"`
	Config          map[string]string            `json:"config"`
	ExpandedDevices map[string]map[string]string `json:"expanded_devices"`
}

func rebaseContainer(ctx context.Context, host RebaseHost, name, fingerprint string) (RebaseResult, error) {
	refuse := func(format string, args ...any) (RebaseResult, error) {
		return RebaseResult{}, &RebaseRefusal{Message: fmt.Sprintf(format, args...)}
	}
	if !leftoverInstanceName.MatchString(name) {
		return refuse("invalid instance name")
	}
	if !sha256Hex.MatchString(fingerprint) {
		return refuse("invalid image fingerprint")
	}
	raw, err := host.Query(ctx, "/1.0/instances/"+name+"?project=default")
	if err != nil {
		return refuse("the container %s could not be read: %v", name, err)
	}
	var instance rebaseInstance
	if err := json.Unmarshal(raw, &instance); err != nil || instance.Name != name {
		return refuse("the container %s could not be read", name)
	}
	result := RebaseResult{Name: name, From: instance.Config["volatile.base_image"], To: fingerprint}
	if result.From == fingerprint {
		result.State = "current"
		if instance.Type == "container" && instance.Status == "Stopped" {
			settleCurrent(ctx, host, instance)
		}
		return result, nil
	}
	if instance.Type != "container" {
		return refuse("%s is not a system container", name)
	}
	if !strings.EqualFold(instance.Config["image.os"], "debian") {
		return refuse("%s is not a Debian container (image.os %q)", name, instance.Config["image.os"])
	}
	if instance.Status != "Stopped" {
		return refuse("%s is %s; it must be stopped", name, strings.ToLower(instance.Status))
	}
	if idmap := instance.Config["volatile.last_state.idmap"]; idmap != "[]" {
		return refuse("the root of %s is not unshifted (volatile.last_state.idmap %q)", name, idmap)
	}

	raw, err = host.Query(ctx, "/1.0/images/"+fingerprint+"?project=default")
	if err != nil {
		return refuse("the image %s is not in the local store: %v", shortFingerprint(fingerprint), err)
	}
	var image imageInfo
	if err := json.Unmarshal(raw, &image); err != nil || image.Fingerprint != fingerprint {
		return refuse("the image %s could not be read", shortFingerprint(fingerprint))
	}
	if image.Type != "container" || !strings.EqualFold(image.Properties["os"], "debian") {
		return refuse("the image %s is not a Debian container image", shortFingerprint(fingerprint))
	}
	result.Release = image.Properties["release"]
	metadataFile := filepath.Join(host.ImagesDir, fingerprint)
	rootfsFile := metadataFile + ".rootfs"
	rootfsInfo, err := os.Stat(rootfsFile)
	if err != nil || !rootfsInfo.Mode().IsRegular() {
		return refuse("the image %s has no split root file system in %s", shortFingerprint(fingerprint), host.ImagesDir)
	}
	if info, err := os.Stat(metadataFile); err != nil || !info.Mode().IsRegular() {
		return refuse("the image %s has no metadata file in %s", shortFingerprint(fingerprint), host.ImagesDir)
	}

	dataset, available, refusal := rootDataset(ctx, host, instance)
	if refusal != nil {
		return RebaseResult{}, refusal
	}
	need := 4*rootfsInfo.Size() + 256<<20
	if available < need {
		return refuse("the dataset %s has %s free; the rebase needs %s", dataset, mebibytes(available), mebibytes(need))
	}

	mountPoint := filepath.Join(host.WorkRoot, name)
	if err := os.MkdirAll(host.WorkRoot, 0700); err != nil {
		return refuse("%s could not be made: %v", host.WorkRoot, err)
	}
	if err := os.Mkdir(mountPoint, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return refuse("%s could not be made: %v", mountPoint, err)
	}
	if err := host.Mount(dataset, mountPoint); err != nil {
		return refuse("the dataset %s could not be mounted: %v", dataset, err)
	}
	mounted := true
	unmount := func() error {
		if !mounted {
			return nil
		}
		if err := host.Unmount(mountPoint); err != nil {
			return fmt.Errorf("unmounting %s: %w", mountPoint, err)
		}
		mounted = false
		return nil
	}
	remount := func() error {
		if err := host.Mount(dataset, mountPoint); err != nil {
			return fmt.Errorf("mounting %s again: %w", dataset, err)
		}
		mounted = true
		return nil
	}
	defer func() {
		_ = unmount()
		_ = os.Remove(mountPoint)
	}()

	work := rebaseWork{host: host, dir: mountPoint, name: name}
	if err := work.settleLeftovers(result.From); err != nil {
		return RebaseResult{}, err
	}
	if info, err := os.Lstat(work.path("rootfs")); err != nil || !info.IsDir() {
		return refuse("%s has no root directory in its dataset", name)
	}
	// The new root holds the image's files and a copy of what is carried, beside the old root until it goes: the pool
	// keeps a reserve besides, for the containers that run meanwhile.
	if carried := carriedSize(work.path("rootfs")); available < need+carried+rebaseReserve {
		return refuse("the dataset %s has %s free; the rebase needs %s", dataset, mebibytes(available),
			mebibytes(need+carried+rebaseReserve))
	}
	// Before the swap the old root is untouched: a failure discards the new one, and running out of space is a
	// refusal (the container keeps its base).
	beforeSwap := func(err error) (RebaseResult, error) {
		work.discardNew()
		if isNoSpace(err) {
			return refuse("the dataset %s ran out of space while the new root was made: %v", dataset, err)
		}
		return RebaseResult{}, err
	}
	if err := work.unpack(ctx, metadataFile, rootfsFile); err != nil {
		return beforeSwap(err)
	}
	if err := checkRebaseLosses(work.path("rootfs"), work.path(rebaseNewRoot)); err != nil {
		return beforeSwap(err)
	}
	if err := carryIntoNewRoot(ctx, host, work.path("rootfs"), work.path(rebaseNewRoot)); err != nil {
		return beforeSwap(fmt.Errorf("carrying YouEye's files into the new root: %w", err))
	}
	if err := work.writeMarker(fingerprint, exists(work.path("templates"))); err != nil {
		return beforeSwap(err)
	}
	if err := work.swap(); err != nil {
		return RebaseResult{}, err
	}
	// Incus mounts the dataset itself to change the keys (it writes backup.yaml there) and takes a mount of ours
	// along: the keys are written with the dataset let go, and it is mounted again for what follows.
	if err := unmount(); err != nil {
		return RebaseResult{}, err
	}
	if err := setRebasedConfig(ctx, host, instance, image); err != nil && !committedAnyway(host, name, fingerprint) {
		if mountErr := remount(); mountErr != nil {
			return RebaseResult{}, fmt.Errorf("%v; the old root is put back by the next call: %v", err, mountErr)
		}
		if undo := work.undoSwap(); undo != nil {
			return RebaseResult{}, fmt.Errorf("%v; putting the old root back failed too: %v", err, undo)
		}
		work.discardNew()
		return RebaseResult{}, err
	}
	// Committed. What is left is the old root; when it cannot be removed now, the next call removes it (on a container
	// that runs on the new base by then: settleCurrent).
	result.State = "rebased"
	if err := remount(); err != nil {
		logging.Linef("incus", "", "Container %s: the old root stays until the next call: %v", name, err)
		return result, nil
	}
	work.removeOld()
	if err := unmount(); err != nil {
		return result, err
	}
	return result, nil
}

func mebibytes(n int64) string { return fmt.Sprintf("%d MiB", n>>20) }

// rebaseReserve is the free space a rebase leaves in the pool at its fullest, for the containers that run meanwhile.
const rebaseReserve = 1 << 30

// rootDataset is the ZFS dataset of a container's root and the space free in it, or why it cannot be rebased: a root
// that is not in a ZFS pool, or a dataset that is mounted (Incus is using it).
func rootDataset(ctx context.Context, host RebaseHost, instance rebaseInstance) (string, int64, error) {
	refuse := func(format string, args ...any) (string, int64, error) {
		return "", 0, &RebaseRefusal{Message: fmt.Sprintf(format, args...)}
	}
	name := instance.Name
	poolName := instance.ExpandedDevices["root"]["pool"]
	if !leftoverPoolName.MatchString(poolName) {
		return refuse("%s has no root disk in a storage pool", name)
	}
	raw, err := host.Query(ctx, "/1.0/storage-pools/"+poolName)
	if err != nil {
		return refuse("the storage pool %s could not be read: %v", poolName, err)
	}
	var pool struct {
		Driver string            `json:"driver"`
		Config map[string]string `json:"config"`
	}
	if err := json.Unmarshal(raw, &pool); err != nil {
		return refuse("the storage pool %s could not be read", poolName)
	}
	zpool := strings.Trim(pool.Config["zfs.pool_name"], "/")
	if pool.Driver != "zfs" || zpool == "" {
		return refuse("the root of %s is not on ZFS (storage pool %s, driver %s)", name, poolName, pool.Driver)
	}
	dataset := zpool + "/containers/" + name
	out, err := host.Run(ctx, "zfs", "get", "-Hp", "-o", "value", "mounted,available", dataset)
	if err != nil {
		return refuse("the dataset %s could not be read: %v", dataset, err)
	}
	values := strings.Fields(string(out))
	if len(values) != 2 {
		return refuse("the dataset %s could not be read", dataset)
	}
	if values[0] != "no" {
		return refuse("the dataset %s is mounted (Incus is using it)", dataset)
	}
	available, err := strconv.ParseInt(values[1], 10, 64)
	if err != nil {
		return refuse("the dataset %s could not be read", dataset)
	}
	return dataset, available, nil
}

// settleCurrent finishes a rebase of a stopped container that committed but was cut short before its old root went
// (the old root and the marker are still in the dataset), or undoes an unfinished one towards another base. Nothing
// here fails the call: the container runs on the base it names either way.
func settleCurrent(ctx context.Context, host RebaseHost, instance rebaseInstance) {
	dataset, _, refusal := rootDataset(ctx, host, instance)
	if refusal != nil {
		return
	}
	mountPoint := filepath.Join(host.WorkRoot, instance.Name)
	if os.MkdirAll(host.WorkRoot, 0700) != nil {
		return
	}
	if err := os.Mkdir(mountPoint, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return
	}
	defer os.Remove(mountPoint)
	if err := host.Mount(dataset, mountPoint); err != nil {
		return
	}
	defer func() {
		if err := host.Unmount(mountPoint); err != nil {
			logging.Linef("incus", "", "Container %s: unmounting %s: %v", instance.Name, mountPoint, err)
		}
	}()
	work := rebaseWork{host: host, dir: mountPoint, name: instance.Name}
	if !exists(work.path(rebaseMarker)) && !exists(work.path(rebaseNewRoot)) && !exists(work.path(rebaseOldRoot)) {
		return
	}
	if err := work.settleLeftovers(instance.Config["volatile.base_image"]); err != nil {
		logging.Linef("incus", "", "Container %s: %v", instance.Name, err)
	}
}

// committedAnyway says whether the container names the new base after all, when writing its keys reported a failure
// (the last write may have gone through with its answer lost).
func committedAnyway(host RebaseHost, name, fingerprint string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	raw, err := host.Query(ctx, "/1.0/instances/"+name+"?project=default")
	if err != nil {
		return false
	}
	var instance rebaseInstance
	return json.Unmarshal(raw, &instance) == nil && instance.Config["volatile.base_image"] == fingerprint
}

// isNoSpace says whether err is the file system running out of space (a copy's or an unpack's output says so).
func isNoSpace(err error) bool {
	return errors.Is(err, syscall.ENOSPC) || strings.Contains(err.Error(), "No space left on device")
}

// carriedSize is about what carryIntoNewRoot copies from the old root: the bytes of the regular files under what it
// carries whole and the folders it carries entries of (an upper bound).
func carriedSize(oldRoot string) int64 {
	var total int64
	for _, rel := range append(append([]string{}, rebaseCarryWhole...), rebaseCarryAdded...) {
		src, err := rootPath(oldRoot, rel)
		if err != nil {
			continue
		}
		_ = filepath.WalkDir(src, func(_ string, entry fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if entry.Type().IsRegular() {
				if info, err := entry.Info(); err == nil {
					total += info.Size()
				}
			}
			return nil
		})
	}
	return total
}

type rebaseWork struct {
	host RebaseHost
	dir  string
	name string
}

func (w rebaseWork) path(name string) string { return filepath.Join(w.dir, name) }

func exists(p string) bool {
	_, err := os.Lstat(p)
	return err == nil
}

// settleLeftovers finishes or undoes a rebase that was cut short. The `volatile.base_image` key is the commit: when it
// names the base the marker says the swap moved to, the swap is done and only its old root is left to remove;
// otherwise the old root and metadata are put back.
func (w rebaseWork) settleLeftovers(base string) error {
	w.discardNew()
	var marker rebaseMarkerFile
	raw, err := os.ReadFile(w.path(rebaseMarker))
	hasMarker := err == nil && json.Unmarshal(raw, &marker) == nil && marker.To != ""
	if hasMarker && marker.To == base {
		w.removeOld()
		logging.Linef("incus", "", "Container %s: the old root of a finished rebase was removed", w.name)
		return nil
	}
	defer os.Remove(w.path(rebaseMarker))
	for _, entry := range []string{"rootfs", "metadata.yaml", "templates"} {
		current, old := w.path(entry), w.path(entry+rebaseOldSuffix)
		if !exists(old) {
			continue
		}
		if exists(current) {
			if err := os.RemoveAll(current); err != nil {
				return fmt.Errorf("an unfinished rebase of %s left %s: %w", w.name, entry, err)
			}
		}
		if err := os.Rename(old, current); err != nil {
			return fmt.Errorf("an unfinished rebase of %s left %s: %w", w.name, entry, err)
		}
		logging.Linef("incus", "", "Container %s: the %s of an unfinished rebase was put back", w.name, entry)
	}
	// Templates the swap moved in for a container that had none go, as undoSwap does.
	if hasMarker && !marker.Templates && exists(w.path("templates")) {
		if err := os.RemoveAll(w.path("templates")); err != nil {
			return fmt.Errorf("an unfinished rebase of %s left templates: %w", w.name, err)
		}
	}
	return nil
}

// rebaseMarkerFile is the marker's content.
type rebaseMarkerFile struct {
	To        string `json:"to"`
	Templates bool   `json:"templates"`
}

func (w rebaseWork) discardNew() {
	_ = os.RemoveAll(w.path(rebaseNewRoot))
	_ = os.RemoveAll(w.path(rebaseNewMetadata))
}

func (w rebaseWork) removeOld() {
	for _, entry := range []string{"rootfs", "metadata.yaml", "templates"} {
		_ = os.RemoveAll(w.path(entry + rebaseOldSuffix))
	}
	_ = os.RemoveAll(w.path(rebaseNewMetadata))
	_ = os.Remove(w.path(rebaseMarker))
}

// writeMarker records the base the swap moves to, and whether the container had templates of its own (a swap that is
// undone keeps the image's templates only when it had).
func (w rebaseWork) writeMarker(to string, templates bool) error {
	raw, _ := json.Marshal(rebaseMarkerFile{To: to, Templates: templates})
	if err := os.WriteFile(w.path(rebaseMarker), raw, 0600); err != nil {
		return fmt.Errorf("recording the rebase of %s: %w", w.name, err)
	}
	return nil
}

// unpack writes the image's root to rootfs.youeye-new and its metadata to metadata.youeye-new.
func (w rebaseWork) unpack(ctx context.Context, metadataFile, rootfsFile string) error {
	if _, err := w.host.Run(ctx, "unsquashfs", "-no-progress", "-quiet", "-d", w.path(rebaseNewRoot), rootfsFile); err != nil {
		return fmt.Errorf("unpacking the image's root: %w", err)
	}
	if err := os.Mkdir(w.path(rebaseNewMetadata), 0700); err != nil {
		return err
	}
	if _, err := w.host.Run(ctx, "tar", "-xJf", metadataFile, "-C", w.path(rebaseNewMetadata)); err != nil {
		return fmt.Errorf("unpacking the image's metadata: %w", err)
	}
	if info, err := os.Lstat(filepath.Join(w.path(rebaseNewMetadata), "metadata.yaml")); err != nil || !info.Mode().IsRegular() {
		return fmt.Errorf("the image's metadata has no metadata.yaml")
	}
	if info, err := os.Lstat(filepath.Join(w.path(rebaseNewRoot), "etc", "os-release")); err != nil || info.Mode()&fs.ModeType == fs.ModeDir {
		return fmt.Errorf("the image's root has no /etc/os-release")
	}
	return nil
}

// swap puts the new root and metadata in place, keeping the old ones as *.youeye-old; a failure puts back what moved.
func (w rebaseWork) swap() error {
	moves := [][2]string{{w.path("rootfs"), w.path("rootfs" + rebaseOldSuffix)}, {w.path(rebaseNewRoot), w.path("rootfs")}}
	for _, entry := range []string{"metadata.yaml", "templates"} {
		if exists(w.path(entry)) {
			moves = append(moves, [2]string{w.path(entry), w.path(entry + rebaseOldSuffix)})
		}
		if exists(filepath.Join(w.path(rebaseNewMetadata), entry)) {
			moves = append(moves, [2]string{filepath.Join(w.path(rebaseNewMetadata), entry), w.path(entry)})
		}
	}
	for i, move := range moves {
		if err := os.Rename(move[0], move[1]); err != nil {
			for j := i - 1; j >= 0; j-- {
				_ = os.Rename(moves[j][1], moves[j][0])
			}
			w.discardNew()
			_ = os.Remove(w.path(rebaseMarker))
			return fmt.Errorf("swapping the roots of %s: %w", w.name, err)
		}
	}
	return nil
}

// undoSwap puts the old root and metadata back after a swap whose commit failed.
func (w rebaseWork) undoSwap() error {
	for _, entry := range []string{"rootfs", "metadata.yaml", "templates"} {
		old := w.path(entry + rebaseOldSuffix)
		current := w.path(entry)
		if entry == "rootfs" {
			if err := os.Rename(current, w.path(rebaseNewRoot)); err != nil {
				return err
			}
		} else if exists(current) {
			if err := os.RemoveAll(current); err != nil {
				return err
			}
		}
		if exists(old) {
			if err := os.Rename(old, current); err != nil {
				return err
			}
		}
	}
	return os.Remove(w.path(rebaseMarker))
}

// setRebasedConfig writes the commit: the image's `image.*` keys (those the new image lacks go) and
// `volatile.base_image` last.
func setRebasedConfig(ctx context.Context, host RebaseHost, instance rebaseInstance, image imageInfo) error {
	var unset []string
	for key := range instance.Config {
		if strings.HasPrefix(key, "image.") {
			if _, ok := image.Properties[strings.TrimPrefix(key, "image.")]; !ok {
				unset = append(unset, key)
			}
		}
	}
	sort.Strings(unset)
	for _, key := range unset {
		if _, err := host.Run(ctx, "incus", "config", "unset", instance.Name, key); err != nil {
			return fmt.Errorf("updating the image keys of %s: %w", instance.Name, err)
		}
	}
	keys := make([]string, 0, len(image.Properties))
	for key := range image.Properties {
		if !strings.ContainsAny(key, "= \n") {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	args := []string{"config", "set", instance.Name}
	for _, key := range keys {
		args = append(args, "image."+key+"="+image.Properties[key])
	}
	if len(keys) > 0 {
		if _, err := host.Run(ctx, "incus", args...); err != nil {
			return fmt.Errorf("updating the image keys of %s: %w", instance.Name, err)
		}
	}
	if _, err := host.Run(ctx, "incus", "config", "set", instance.Name, "volatile.base_image="+image.Fingerprint); err != nil {
		return fmt.Errorf("recording the new base image of %s: %w", instance.Name, err)
	}
	return nil
}

// ─── What the new root keeps of the old one ──────────────────────────────────

// rebaseCarryWhole are taken from the old root as they are, in place of the new root's: the app and its data,
// YouEye's own state (the Control Panel's selected release and release cache in /var/lib/youeye-state, which Spine
// writes there and a System update reads back), the container's identity, and its journal (what `youeye logs` and the
// support report show from before the update; it lives under the carried machine-id, so journald keeps using it).
var rebaseCarryWhole = []string{
	"opt", "srv", "home", "root", "usr/local", "usr/bin/node",
	"var/lib/youeye-state", "var/lib/youeye", "var/lib/pointer", "var/log/journal",
	"etc/youeye", "etc/hostname", "etc/hosts", "etc/machine-id", "etc/timezone", "etc/localtime",
}

// rebaseCarryAdded are folders whose entries the old root has and the new base lacks (what YouEye or a runtime
// added: a tmpfiles or sysctl file, a network file, a systemd drop-in such as Spine's journal limits, an apt source and
// its key, a service's state or log folder, a crontab) are carried; the new base's own stay.
var rebaseCarryAdded = []string{
	"etc/tmpfiles.d", "etc/sysctl.d", "etc/systemd/network", "etc/profile.d",
	"etc/systemd", "etc/systemd/journald.conf.d", "etc/systemd/system.conf.d", "etc/systemd/logind.conf.d",
	"etc/systemd/resolved.conf.d", "etc/systemd/networkd.conf.d", "etc/systemd/timesyncd.conf.d",
	"etc/apt/sources.list.d", "etc/apt/keyrings", "etc/apt/preferences.d", "usr/share/keyrings",
	"var/lib", "var/spool/cron", "var/log",
}

// carryIntoNewRoot copies YouEye's files from the old root into the new one. Paths are always resolved inside the
// root they belong to (a link is read as if the root were /), and links are copied as links, never followed: the old
// root is the container's own and is not trusted.
func carryIntoNewRoot(ctx context.Context, host RebaseHost, oldRoot, newRoot string) error {
	carry := func(rel string) error { return carryPath(ctx, host, oldRoot, newRoot, rel) }
	for _, rel := range rebaseCarryWhole {
		if err := carry(rel); err != nil {
			return err
		}
	}
	for _, dir := range rebaseCarryAdded {
		if err := carryAddedEntries(oldRoot, newRoot, dir, carry); err != nil {
			return err
		}
	}
	// /etc: environment files of YouEye's units and apps (*.env, .youeye-*).
	if err := forEachEntry(oldRoot, "etc", func(entry fs.DirEntry) error {
		n := entry.Name()
		if entry.Type().IsRegular() && (strings.HasSuffix(n, ".env") || strings.HasPrefix(n, ".youeye-")) {
			return carry(path.Join("etc", n))
		}
		return nil
	}); err != nil {
		return err
	}
	if err := carrySystemdUnits(oldRoot, newRoot, carry); err != nil {
		return err
	}
	if err := carryLocalCertificates(oldRoot, newRoot); err != nil {
		return err
	}
	return dropJournalAgeLimits(newRoot)
}

// dropJournalAgeLimits takes MaxRetentionSec out of the journald drop-ins the new root carried. The carried journal
// holds a file that may have run for weeks (an older Spine's drop-in kept one file until it filled), and journald
// deletes an archived file whole once its first entry is past MaxRetentionSec: the new base's first rotation would
// take everything from before the rebase with it. The size limits stay; Spine's own drop-in, written again at its
// next run, has no age limit (an archived file goes once its newest entry is old: spine/internal/cmd/log_retention.go).
func dropJournalAgeLimits(newRoot string) error {
	return forEachEntry(newRoot, "etc/systemd/journald.conf.d", func(entry fs.DirEntry) error {
		if !entry.Type().IsRegular() || !strings.HasSuffix(entry.Name(), ".conf") {
			return nil
		}
		rel := path.Join("etc/systemd/journald.conf.d", entry.Name())
		content, err := readRootFile(newRoot, rel, 64<<10)
		if err != nil {
			return err
		}
		var kept []string
		dropped := false
		for _, line := range strings.SplitAfter(string(content), "\n") {
			if strings.HasPrefix(strings.TrimSpace(line), "MaxRetentionSec=") {
				dropped = true
				continue
			}
			kept = append(kept, line)
		}
		if !dropped {
			return nil
		}
		target, err := rootPath(newRoot, rel)
		if err != nil {
			return err
		}
		return writeFileLike(target, []byte(strings.Join(kept, "")))
	})
}

// carryPath replaces rel in the new root with the old root's (nothing when the old root has none).
func carryPath(ctx context.Context, host RebaseHost, oldRoot, newRoot, rel string) error {
	src, err := rootPath(oldRoot, rel)
	if err != nil {
		return err
	}
	if !exists(src) {
		return nil
	}
	dst, err := rootPath(newRoot, rel)
	if err != nil {
		return err
	}
	if err := os.RemoveAll(dst); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
		return err
	}
	if _, err := host.Run(ctx, "cp", "-a", "--no-dereference", "--no-target-directory", "--", src, dst); err != nil {
		return fmt.Errorf("copying /%s: %w", rel, err)
	}
	return nil
}

// forEachEntry calls fn for each entry of dir in root (none when the old root has no such directory).
func forEachEntry(root, dir string, fn func(fs.DirEntry) error) error {
	resolved, err := rootPath(root, dir)
	if err != nil {
		return err
	}
	if info, err := os.Lstat(resolved); err != nil || !info.IsDir() {
		return nil
	}
	entries, err := os.ReadDir(resolved)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if err := fn(entry); err != nil {
			return err
		}
	}
	return nil
}

func carryAddedEntries(oldRoot, newRoot, dir string, carry func(string) error) error {
	return forEachEntry(oldRoot, dir, func(entry fs.DirEntry) error {
		rel := path.Join(dir, entry.Name())
		dst, err := rootPath(newRoot, rel)
		if err != nil || exists(dst) {
			return err
		}
		return carry(rel)
	})
}

// carrySystemdUnits carries /etc/systemd/system: unit files (YouEye's units; an image ships none), drop-in folders,
// masks the new base lacks, and the links in *.wants and *.requires that enable a unit of that folder.
func carrySystemdUnits(oldRoot, newRoot string, carry func(string) error) error {
	const dir = "etc/systemd/system"
	return forEachEntry(oldRoot, dir, func(entry fs.DirEntry) error {
		rel := path.Join(dir, entry.Name())
		switch {
		case entry.Type().IsRegular():
			return carry(rel)
		case entry.IsDir() && strings.HasSuffix(entry.Name(), ".d"):
			// Drop-ins: the folder, or the files of it the new base lacks.
			dst, err := rootPath(newRoot, rel)
			if err != nil {
				return err
			}
			if !exists(dst) {
				return carry(rel)
			}
			return carryAddedEntries(oldRoot, newRoot, rel, carry)
		case entry.IsDir() && (strings.HasSuffix(entry.Name(), ".wants") || strings.HasSuffix(entry.Name(), ".requires")):
			return forEachEntry(oldRoot, rel, func(link fs.DirEntry) error {
				linkRel := path.Join(rel, link.Name())
				if link.Type()&fs.ModeSymlink == 0 {
					return nil
				}
				src, err := rootPath(oldRoot, linkRel)
				if err != nil {
					return err
				}
				target, err := os.Readlink(src)
				if err != nil || !strings.HasPrefix(path.Clean(target), "/"+dir+"/") {
					return nil
				}
				dst, err := rootPath(newRoot, linkRel)
				if err != nil || exists(dst) {
					return err
				}
				return carry(linkRel)
			})
		case entry.Type()&fs.ModeSymlink != 0:
			src, err := rootPath(oldRoot, rel)
			if err != nil {
				return err
			}
			if target, err := os.Readlink(src); err != nil || target != "/dev/null" {
				return nil
			}
			dst, err := rootPath(newRoot, rel)
			if err != nil || exists(dst) {
				return err
			}
			return carry(rel)
		}
		return nil
	})
}

// carryLocalCertificates carries the links in /etc/ssl/certs to certificates the box added in
// /usr/local/share/ca-certificates (carried with /usr/local), and adds those certificates to the new bundle: what
// update-ca-certificates did in the old root, without running anything of the container's.
func carryLocalCertificates(oldRoot, newRoot string) error {
	const certs = "etc/ssl/certs"
	const local = "/usr/local/share/ca-certificates/"
	var pems []string
	seen := map[string]bool{}
	err := forEachEntry(oldRoot, certs, func(entry fs.DirEntry) error {
		if entry.Type()&fs.ModeSymlink == 0 {
			return nil
		}
		rel := path.Join(certs, entry.Name())
		target, ok := linkChainTarget(oldRoot, rel)
		if !ok || !strings.HasPrefix(target, local) {
			return nil
		}
		dst, err := rootPath(newRoot, rel)
		if err != nil {
			return err
		}
		if !exists(dst) {
			src, err := rootPath(oldRoot, rel)
			if err != nil {
				return err
			}
			link, err := os.Readlink(src)
			if err != nil {
				return err
			}
			if err := os.Symlink(link, dst); err != nil {
				return err
			}
		}
		if !seen[target] {
			seen[target] = true
			pems = append(pems, target)
		}
		return nil
	})
	if err != nil || len(pems) == 0 {
		return err
	}
	sort.Strings(pems)
	bundlePath, err := rootPath(newRoot, path.Join(certs, "ca-certificates.crt"))
	if err != nil {
		return err
	}
	bundle, err := os.ReadFile(bundlePath)
	if err != nil {
		return fmt.Errorf("the new root has no certificate bundle: %w", err)
	}
	for _, pem := range pems {
		content, err := readRootFile(newRoot, strings.TrimPrefix(pem, "/"), 1<<20)
		if err != nil || !bytes.Contains(content, []byte("-----BEGIN CERTIFICATE-----")) || bytes.Contains(bundle, bytes.TrimSpace(content)) {
			continue
		}
		bundle = append(bytes.TrimRight(bundle, "\n"), '\n')
		bundle = append(bundle, bytes.TrimRight(content, "\n")...)
		bundle = append(bundle, '\n')
	}
	return writeFileLike(bundlePath, bundle)
}

// linkChainTarget follows the link at rel inside root to the path it ends at (as seen inside root), at most 8 links.
func linkChainTarget(root, rel string) (string, bool) {
	current := "/" + rel
	for i := 0; i < 8; i++ {
		resolved, err := rootPath(root, strings.TrimPrefix(current, "/"))
		if err != nil {
			return "", false
		}
		info, err := os.Lstat(resolved)
		if err != nil {
			return "", false
		}
		if info.Mode()&fs.ModeSymlink == 0 {
			// The path as seen inside the root: the resolved host path minus the root.
			inside, err := filepath.Rel(root, resolved)
			if err != nil {
				return "", false
			}
			return "/" + filepath.ToSlash(inside), true
		}
		target, err := os.Readlink(resolved)
		if err != nil {
			return "", false
		}
		if path.IsAbs(target) {
			current = path.Clean(target)
		} else {
			inside, _ := filepath.Rel(root, filepath.Dir(resolved))
			current = path.Join("/", filepath.ToSlash(inside), target)
		}
	}
	return "", false
}

// readRootFile reads rel inside root, following links inside it, refusing anything larger than limit.
func readRootFile(root, rel string, limit int64) ([]byte, error) {
	target, ok := linkChainTarget(root, rel)
	if !ok {
		return nil, fmt.Errorf("/%s: not found", rel)
	}
	resolved, err := rootPath(root, strings.TrimPrefix(target, "/"))
	if err != nil {
		return nil, err
	}
	file, err := os.OpenFile(resolved, os.O_RDONLY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, fmt.Errorf("/%s is not a regular file", rel)
	}
	if info.Size() > limit {
		return nil, fmt.Errorf("/%s is larger than %d bytes", rel, limit)
	}
	return io.ReadAll(io.LimitReader(file, limit))
}

// writeFileLike replaces a file of the new root, keeping its mode.
func writeFileLike(target string, content []byte) error {
	info, err := os.Lstat(target)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("%s is not a regular file", target)
	}
	temp := target + ".youeye-new"
	if err := os.WriteFile(temp, content, info.Mode().Perm()); err != nil {
		return err
	}
	if err := os.Chmod(temp, info.Mode().Perm()); err != nil {
		_ = os.Remove(temp)
		return err
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		if err := os.Lchown(temp, int(st.Uid), int(st.Gid)); err != nil {
			_ = os.Remove(temp)
			return err
		}
	}
	return os.Rename(temp, target)
}

// rootPath is rel inside root with every component but the last resolved inside root: a link there is read as if
// root were / and can never lead out of it. The last component is returned as it is (Lstat it; copy a link as a
// link).
func rootPath(root, rel string) (string, error) {
	parts := splitPath(rel)
	var resolved []string
	links := 0
	for len(parts) > 0 {
		part := parts[0]
		parts = parts[1:]
		if part == ".." {
			if len(resolved) > 0 {
				resolved = resolved[:len(resolved)-1]
			}
			continue
		}
		if len(parts) == 0 {
			resolved = append(resolved, part)
			break
		}
		current := filepath.Join(append([]string{root}, append(resolved, part)...)...)
		info, err := os.Lstat(current)
		if err == nil && info.Mode()&fs.ModeSymlink != 0 {
			if links++; links > 40 {
				return "", fmt.Errorf("/%s: too many links", rel)
			}
			target, err := os.Readlink(current)
			if err != nil {
				return "", err
			}
			if path.IsAbs(target) {
				resolved = nil
			}
			parts = append(splitPath(target), parts...)
			continue
		}
		resolved = append(resolved, part)
	}
	return filepath.Join(append([]string{root}, resolved...)...), nil
}

func splitPath(p string) []string {
	var parts []string
	for _, part := range strings.Split(p, "/") {
		if part != "" && part != "." {
			parts = append(parts, part)
		}
	}
	return parts
}

// ─── What a rebase must not lose ─────────────────────────────────────────────

// checkRebaseLosses refuses a rebase that would lose a regular user (uid 1000–59999): YouEye's containers have none,
// and the rebase does not know how to move them.
func checkRebaseLosses(oldRoot, newRoot string) error {
	oldUsers, err := readRootFile(oldRoot, "etc/passwd", 4<<20)
	if err == nil {
		newUsers, _ := readRootFile(newRoot, "etc/passwd", 4<<20)
		have := map[string]bool{}
		for _, user := range passwdUsers(newUsers) {
			have[user] = true
		}
		for _, line := range strings.Split(string(oldUsers), "\n") {
			fields := strings.Split(line, ":")
			if len(fields) < 3 {
				continue
			}
			uid, err := strconv.Atoi(fields[2])
			if err == nil && uid >= 1000 && uid < 60000 && !have[fields[0]] {
				return &RebaseRefusal{Message: fmt.Sprintf("the user %s (uid %d) would be lost", fields[0], uid)}
			}
		}
	}
	return nil
}

func passwdUsers(content []byte) []string {
	var users []string
	for _, line := range strings.Split(string(content), "\n") {
		if name, _, ok := strings.Cut(line, ":"); ok && name != "" {
			users = append(users, name)
		}
	}
	return users
}
