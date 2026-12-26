package incus

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/youeye-platform/YouEye/spine/internal/logging"
)

// StoragePoolsRoot is where Incus mounts each storage pool's volumes on the host.
const StoragePoolsRoot = "/var/lib/incus/storage-pools"

// LeftoverResult is what ClearLeftoverInstancePath did: "absent" (nothing was at the path) or "removed" (after
// Unmounted unmounts, the empty directory is gone); ReleaseStoppedInstanceRoot answers "clean" or "released".
type LeftoverResult struct {
	State     string `json:"state"`
	Path      string `json:"path"`
	Unmounted int    `json:"unmounted"`
}

// LeftoverRefusal is why nothing (more) was done: Status is 400 for a bad pool or instance name, 409 otherwise.
type LeftoverRefusal struct {
	Status  int
	Path    string
	Message string
}

func (r *LeftoverRefusal) Error() string { return r.Message }

// LeftoverHost is what ClearLeftoverInstancePath reads and changes on the host (fakes in tests).
type LeftoverHost struct {
	PoolsRoot string
	// Query answers an Incus API GET with its metadata (`incus query`).
	Query     func(ctx context.Context, path string) ([]byte, error)
	MountInfo func() ([]byte, error)
	// Unmount is a plain unmount: never lazy, never forced.
	Unmount func(path string) error
	Lstat   func(path string) (fs.FileInfo, error)
	ReadDir func(path string) ([]fs.DirEntry, error)
	// Remove removes an empty directory.
	Remove func(path string) error
}

// DefaultLeftoverHost is the real host.
func DefaultLeftoverHost() LeftoverHost {
	return LeftoverHost{
		PoolsRoot: StoragePoolsRoot,
		Query: func(ctx context.Context, path string) ([]byte, error) {
			out, err := exec.CommandContext(ctx, "incus", "query", path).CombinedOutput()
			if err != nil {
				return nil, fmt.Errorf("incus query %s: %v: %s", path, err, strings.TrimSpace(string(out)))
			}
			return out, nil
		},
		MountInfo: func() ([]byte, error) { return os.ReadFile("/proc/self/mountinfo") },
		Unmount:   func(path string) error { return unix.Unmount(path, 0) },
		Lstat:     os.Lstat,
		ReadDir:   os.ReadDir,
		Remove:    func(path string) error { return unix.Rmdir(path) },
	}
}

// An Incus instance name: a host name label (letters, digits and hyphens, starting with a letter).
var leftoverInstanceName = regexp.MustCompile(`^[A-Za-z]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)

// A storage pool name, kept to what makes a single path element.
var leftoverPoolName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$`)

// ClearLeftoverInstancePath clears what a deleted container left at its path in an Incus storage pool
// (<PoolsRoot>/<pool>/containers/<name>): a rebuild that failed can leave the old root dataset mounted there (Incus
// counted the mount as in use and kept it), and then nothing can be renamed onto that path. Once Incus has no
// instance of that name, every mount at the path whose source is a dataset of that pool's own ZFS pool is unmounted
// (plain unmounts, top first), and the then empty directory removed. Anything else is refused before anything is
// done: a mount of another source, a mount inside the path, a path that is not a directory; a directory that is not
// empty after the unmounts is left as it is. The path is always worked out here, never taken from the caller.
func ClearLeftoverInstancePath(ctx context.Context, host LeftoverHost, pool, name string) (LeftoverResult, error) {
	result, err := clearLeftoverInstancePath(ctx, host, pool, name)
	if err != nil {
		logging.Linef("incus", "", "Leftover of instance %q in pool %q not cleared: %v", name, pool, err)
	} else {
		logging.Linef("incus", "", "Leftover of instance %q in pool %q: %s (%d unmounted)", name, pool, result.State, result.Unmounted)
	}
	return result, err
}

func clearLeftoverInstancePath(ctx context.Context, host LeftoverHost, pool, name string) (LeftoverResult, error) {
	if !leftoverInstanceName.MatchString(name) {
		return LeftoverResult{}, &LeftoverRefusal{Status: http.StatusBadRequest, Message: "invalid instance name"}
	}
	if !leftoverPoolName.MatchString(pool) || strings.Contains(pool, "..") {
		return LeftoverResult{}, &LeftoverRefusal{Status: http.StatusBadRequest, Message: "invalid storage pool name"}
	}
	path := filepath.Join(host.PoolsRoot, pool, "containers", name)
	refuse := func(format string, args ...any) (LeftoverResult, error) {
		return LeftoverResult{}, &LeftoverRefusal{Status: http.StatusConflict, Path: path, Message: fmt.Sprintf(format, args...)}
	}

	zpool, err := storagePoolDataset(ctx, host, pool)
	if err != nil {
		return refuse("the storage pool %s could not be read: %v", pool, err)
	}

	raw, err := host.Query(ctx, "/1.0/instances?project=default")
	if err != nil {
		return refuse("the instances could not be read: %v", err)
	}
	var instances []string
	if err := json.Unmarshal(raw, &instances); err != nil {
		return refuse("the instances could not be read: %v", err)
	}
	for _, url := range instances {
		if strings.TrimPrefix(strings.SplitN(url, "?", 2)[0], "/1.0/instances/") == name {
			return refuse("Incus has an instance named %s", name)
		}
	}

	info, err := host.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return LeftoverResult{State: "absent", Path: path}, nil
	}
	if err != nil {
		return refuse("%s could not be read: %v", path, err)
	}
	if !info.IsDir() || info.Mode()&fs.ModeSymlink != 0 {
		return refuse("%s is not a directory", path)
	}

	mounts, err := mountsAt(host, path)
	if err != nil {
		return refuse("the host's mounts could not be read: %v", err)
	}
	unmounted, err := unmountPoolDatasets(host, mounts, zpool, pool, path)
	if err != nil {
		return refuse("%v", err)
	}

	entries, err := host.ReadDir(path)
	if err != nil {
		return refuse("%s could not be read after %d unmount(s): %v", path, unmounted, err)
	}
	if len(entries) > 0 {
		return refuse("%s is not empty (after %d unmount(s)); it was left as it is", path, unmounted)
	}
	if err := host.Remove(path); err != nil {
		return refuse("%s could not be removed (after %d unmount(s)): %v", path, unmounted, err)
	}
	return LeftoverResult{State: "removed", Path: path, Unmounted: unmounted}, nil
}

// storagePoolDataset is the ZFS dataset an Incus storage pool lives in, or "" when the pool is not on ZFS.
func storagePoolDataset(ctx context.Context, host LeftoverHost, pool string) (string, error) {
	raw, err := host.Query(ctx, "/1.0/storage-pools/"+pool)
	if err != nil {
		return "", err
	}
	var info struct {
		Driver string            `json:"driver"`
		Config map[string]string `json:"config"`
	}
	if err := json.Unmarshal(raw, &info); err != nil {
		return "", err
	}
	if info.Driver != "zfs" {
		return "", nil
	}
	return strings.Trim(info.Config["zfs.pool_name"], "/"), nil
}

// unmountPoolDatasets unmounts what is mounted at path (plain unmounts, top first) and says how many it was. Refused
// before anything is done: a mount inside the path, and one that is not a dataset of the pool.
func unmountPoolDatasets(host LeftoverHost, mounts pathMounts, zpool, pool, path string) (int, error) {
	for _, mount := range mounts.inside {
		return 0, fmt.Errorf("%s has a mount inside it (%s); nothing was done", path, mount.point)
	}
	for _, mount := range mounts.at {
		if zpool == "" || mount.fstype != "zfs" || !strings.HasPrefix(mount.source, zpool+"/") {
			return 0, fmt.Errorf("%s (%s) is mounted at %s and is not a dataset of the storage pool %s; nothing was done",
				mount.source, mount.fstype, path, pool)
		}
	}
	unmounted := 0
	for range mounts.at {
		if err := host.Unmount(path); err != nil {
			return unmounted, fmt.Errorf("unmounting %s failed after %d unmount(s): %v", path, unmounted, err)
		}
		unmounted++
	}
	if unmounted > 0 {
		after, err := mountsAt(host, path)
		if err != nil {
			return unmounted, fmt.Errorf("the host's mounts could not be read after %d unmount(s): %v", unmounted, err)
		}
		if len(after.at)+len(after.inside) > 0 {
			return unmounted, fmt.Errorf("%s is still mounted after %d unmount(s)", path, unmounted)
		}
	}
	return unmounted, nil
}

// ReleaseStoppedInstanceRoot unmounts the root of a stopped container that Incus left mounted at its path in a storage
// pool. Incus counts who uses that mount, and lowers the count in a hook that the container's own monitor process
// runs: when that process dies, the count stays too high until Incus restarts, the root stays mounted while the
// container is stopped, and every rebuild fails ("Failed to remove ...: device or resource busy"). Only while Incus
// says the instance is stopped, only datasets of that pool, only plain unmounts (a root something still reads stays
// as it is). The directory stays: it is the instance's. State "clean": nothing was mounted; "released": it was.
func ReleaseStoppedInstanceRoot(ctx context.Context, host LeftoverHost, pool, name string) (LeftoverResult, error) {
	result, err := releaseStoppedInstanceRoot(ctx, host, pool, name)
	if err != nil {
		logging.Linef("incus", "", "Root of stopped instance %q in pool %q not released: %v", name, pool, err)
	} else if result.Unmounted > 0 {
		logging.Linef("incus", "", "Root of stopped instance %q in pool %q was still mounted: %d unmounted", name, pool, result.Unmounted)
	}
	return result, err
}

func releaseStoppedInstanceRoot(ctx context.Context, host LeftoverHost, pool, name string) (LeftoverResult, error) {
	if !leftoverInstanceName.MatchString(name) {
		return LeftoverResult{}, &LeftoverRefusal{Status: http.StatusBadRequest, Message: "invalid instance name"}
	}
	if !leftoverPoolName.MatchString(pool) || strings.Contains(pool, "..") {
		return LeftoverResult{}, &LeftoverRefusal{Status: http.StatusBadRequest, Message: "invalid storage pool name"}
	}
	path := filepath.Join(host.PoolsRoot, pool, "containers", name)
	refuse := func(format string, args ...any) (LeftoverResult, error) {
		return LeftoverResult{}, &LeftoverRefusal{Status: http.StatusConflict, Path: path, Message: fmt.Sprintf(format, args...)}
	}

	zpool, err := storagePoolDataset(ctx, host, pool)
	if err != nil {
		return refuse("the storage pool %s could not be read: %v", pool, err)
	}
	mounts, err := mountsAt(host, path)
	if err != nil {
		return refuse("the host's mounts could not be read: %v", err)
	}
	if len(mounts.at)+len(mounts.inside) == 0 {
		return LeftoverResult{State: "clean", Path: path}, nil
	}
	// Asked last, right before the unmount.
	raw, err := host.Query(ctx, "/1.0/instances/"+name+"?project=default")
	if err != nil {
		return refuse("the instance %s could not be read: %v", name, err)
	}
	var instance struct {
		Name   string `json:"name"`
		Status string `json:"status"`
		Type   string `json:"type"`
	}
	if err := json.Unmarshal(raw, &instance); err != nil {
		return refuse("the instance %s could not be read: %v", name, err)
	}
	if instance.Name != name || instance.Type != "container" || instance.Status != "Stopped" {
		return refuse("Incus does not say that the container %s is stopped (%s)", name, instance.Status)
	}
	unmounted, err := unmountPoolDatasets(host, mounts, zpool, pool, path)
	if err != nil {
		return refuse("%v", err)
	}
	return LeftoverResult{State: "released", Path: path, Unmounted: unmounted}, nil
}

type mountEntry struct{ point, fstype, source string }

type pathMounts struct{ at, inside []mountEntry }

// mountsAt reads the mounts at path (stacked ones too, in mount order) and below it from the host's mountinfo.
func mountsAt(host LeftoverHost, path string) (pathMounts, error) {
	raw, err := host.MountInfo()
	if err != nil {
		return pathMounts{}, err
	}
	var found pathMounts
	for _, line := range strings.Split(string(raw), "\n") {
		entry, ok := parseMountInfoLine(line)
		if !ok {
			continue
		}
		switch {
		case entry.point == path:
			found.at = append(found.at, entry)
		case strings.HasPrefix(entry.point, path+"/"):
			found.inside = append(found.inside, entry)
		}
	}
	return found, nil
}

// parseMountInfoLine reads one /proc/self/mountinfo line: "id parent major:minor root point options [optional...] -
// fstype source superoptions".
func parseMountInfoLine(line string) (mountEntry, bool) {
	fields := strings.Fields(line)
	if len(fields) < 10 {
		return mountEntry{}, false
	}
	separator := -1
	for i := 6; i < len(fields); i++ {
		if fields[i] == "-" {
			separator = i
			break
		}
	}
	if separator < 0 || separator+2 >= len(fields) {
		return mountEntry{}, false
	}
	return mountEntry{
		point:  unescapeMountField(fields[4]),
		fstype: fields[separator+1],
		source: unescapeMountField(fields[separator+2]),
	}, true
}

// unescapeMountField undoes mountinfo's octal escapes (\040 for a space, \011, \012, \134).
func unescapeMountField(field string) string {
	if !strings.Contains(field, `\`) {
		return field
	}
	var out strings.Builder
	for i := 0; i < len(field); i++ {
		if field[i] == '\\' && i+3 < len(field) {
			if value, err := strconv.ParseUint(field[i+1:i+4], 8, 8); err == nil {
				out.WriteByte(byte(value))
				i += 3
				continue
			}
		}
		out.WriteByte(field[i])
	}
	return out.String()
}
