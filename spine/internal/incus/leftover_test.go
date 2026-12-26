package incus

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

type fakeLeftover struct {
	pool       string
	instances  []string
	instance   string   // what Incus answers for app-memos
	mounts     []string // mountinfo lines, in mount order
	exists     bool
	isDir      bool
	entries    int
	unmounts   []string
	removed    []string
	unmountErr error
}

type fakeInfo struct{ dir bool }

func (f fakeInfo) Name() string { return "x" }
func (f fakeInfo) Size() int64  { return 0 }
func (f fakeInfo) Mode() fs.FileMode {
	if f.dir {
		return fs.ModeDir | 0o755
	}
	return 0o644
}
func (f fakeInfo) ModTime() time.Time { return time.Time{} }
func (f fakeInfo) IsDir() bool        { return f.dir }
func (f fakeInfo) Sys() any           { return nil }

type fakeEntry struct{}

func (fakeEntry) Name() string               { return "rootfs" }
func (fakeEntry) IsDir() bool                { return true }
func (fakeEntry) Type() fs.FileMode          { return fs.ModeDir }
func (fakeEntry) Info() (fs.FileInfo, error) { return fakeInfo{dir: true}, nil }

func (f *fakeLeftover) host() LeftoverHost {
	return LeftoverHost{
		PoolsRoot: "/var/lib/incus/storage-pools",
		Query: func(_ context.Context, path string) ([]byte, error) {
			switch path {
			case "/1.0/storage-pools/default":
				return []byte(f.pool), nil
			case "/1.0/instances?project=default":
				return []byte(`["` + strings.Join(f.instances, `","`) + `"]`), nil
			case "/1.0/instances/app-memos?project=default":
				return []byte(f.instance), nil
			}
			return nil, errors.New("not found")
		},
		MountInfo: func() ([]byte, error) { return []byte(strings.Join(f.mounts, "\n") + "\n"), nil },
		Unmount: func(path string) error {
			if f.unmountErr != nil {
				return f.unmountErr
			}
			f.unmounts = append(f.unmounts, path)
			// The top mount at the path goes.
			for i := len(f.mounts) - 1; i >= 0; i-- {
				if strings.Fields(f.mounts[i])[4] == path {
					f.mounts = append(f.mounts[:i], f.mounts[i+1:]...)
					break
				}
			}
			return nil
		},
		Lstat: func(string) (fs.FileInfo, error) {
			if !f.exists {
				return nil, fs.ErrNotExist
			}
			return fakeInfo{dir: f.isDir}, nil
		},
		ReadDir: func(string) ([]fs.DirEntry, error) {
			// A mounted dataset shows its files; once unmounted, the directory holds `entries`.
			for _, line := range f.mounts {
				if strings.Fields(line)[4] == leftoverPath {
					return []fs.DirEntry{fakeEntry{}}, nil
				}
			}
			return make([]fs.DirEntry, f.entries), nil
		},
		Remove: func(path string) error { f.removed = append(f.removed, path); return nil },
	}
}

const leftoverPath = "/var/lib/incus/storage-pools/default/containers/app-memos"
const zfsPool = `{"driver":"zfs","config":{"zfs.pool_name":"default/incus"}}`

func mountLine(id int, point, fstype, source string) string {
	return strings.Join([]string{itoa(id), "1", "0:1", "/", point, "rw,relatime", "shared:1", "-", fstype, source, "rw"}, " ")
}

func itoa(n int) string { return string(rune('0'+n/10)) + string(rune('0'+n%10)) }

func refusalStatus(t *testing.T, err error) int {
	t.Helper()
	var refusal *LeftoverRefusal
	if !errors.As(err, &refusal) {
		t.Fatalf("want a refusal, got %v", err)
	}
	return refusal.Status
}

func TestLeftoverPathAbsent(t *testing.T) {
	f := &fakeLeftover{pool: zfsPool, instances: []string{"/1.0/instances/app-notes"}}
	got, err := ClearLeftoverInstancePath(context.Background(), f.host(), "default", "app-memos")
	if err != nil || got.State != "absent" || got.Path != leftoverPath {
		t.Fatalf("got %+v %v", got, err)
	}
	if len(f.unmounts)+len(f.removed) != 0 {
		t.Fatalf("changed something: %v %v", f.unmounts, f.removed)
	}
}

func TestLeftoverPathEmptyDirectoryRemoved(t *testing.T) {
	f := &fakeLeftover{pool: zfsPool, exists: true, isDir: true}
	got, err := ClearLeftoverInstancePath(context.Background(), f.host(), "default", "app-memos")
	if err != nil || got.State != "removed" || got.Unmounted != 0 || len(f.removed) != 1 || f.removed[0] != leftoverPath {
		t.Fatalf("got %+v %v removed=%v", got, err, f.removed)
	}
}

func TestLeftoverPathPoolDatasetUnmountedThenRemoved(t *testing.T) {
	f := &fakeLeftover{pool: zfsPool, exists: true, isDir: true, mounts: []string{
		mountLine(20, "/", "ext4", "/dev/sda2"),
		mountLine(30, "/var/lib/incus/storage-pools/default", "zfs", "default/incus"),
		// The failed rebuild renamed the old root to deleted/ and left it mounted, twice over.
		mountLine(31, leftoverPath, "zfs", "default/incus/deleted/containers/4c1b6f0e"),
		mountLine(32, leftoverPath, "zfs", "default/incus/containers/app-memos"),
	}}
	got, err := ClearLeftoverInstancePath(context.Background(), f.host(), "default", "app-memos")
	if err != nil || got.State != "removed" || got.Unmounted != 2 || len(f.unmounts) != 2 || len(f.removed) != 1 {
		t.Fatalf("got %+v %v unmounts=%v removed=%v", got, err, f.unmounts, f.removed)
	}
	for _, path := range f.unmounts {
		if path != leftoverPath {
			t.Fatalf("unmounted %s", path)
		}
	}
}

func TestLeftoverPathForeignSourceRefusedUntouched(t *testing.T) {
	for _, mounts := range [][]string{
		{mountLine(31, leftoverPath, "ext4", "/dev/sdb1")},
		{mountLine(31, leftoverPath, "zfs", "tank/other")},
		// The pool's name is a prefix, not a parent.
		{mountLine(31, leftoverPath, "zfs", "default/incusx/containers/app-memos")},
		// A foreign mount below a pool dataset: nothing at all is unmounted.
		{mountLine(31, leftoverPath, "ext4", "/dev/sdb1"), mountLine(32, leftoverPath, "zfs", "default/incus/containers/app-memos")},
		{mountLine(31, leftoverPath, "zfs", "default/incus/containers/app-memos"), mountLine(32, leftoverPath+"/rootfs/media", "ext4", "/dev/sdc1")},
	} {
		f := &fakeLeftover{pool: zfsPool, exists: true, isDir: true, mounts: mounts}
		_, err := ClearLeftoverInstancePath(context.Background(), f.host(), "default", "app-memos")
		if refusalStatus(t, err) != http.StatusConflict || len(f.unmounts)+len(f.removed) != 0 {
			t.Fatalf("mounts %v: err=%v unmounts=%v removed=%v", mounts, err, f.unmounts, f.removed)
		}
	}
	// A pool that is not ZFS has no datasets: any mount there is refused.
	f := &fakeLeftover{pool: `{"driver":"dir","config":{"source":"/var/lib/incus/storage-pools/default"}}`, exists: true, isDir: true,
		mounts: []string{mountLine(31, leftoverPath, "zfs", "default/incus/containers/app-memos")}}
	if _, err := ClearLeftoverInstancePath(context.Background(), f.host(), "default", "app-memos"); refusalStatus(t, err) != http.StatusConflict || len(f.unmounts) != 0 {
		t.Fatalf("dir pool: %v %v", err, f.unmounts)
	}
}

func TestLeftoverPathNotEmptyAfterUnmountLeft(t *testing.T) {
	f := &fakeLeftover{pool: zfsPool, exists: true, isDir: true, entries: 1,
		mounts: []string{mountLine(31, leftoverPath, "zfs", "default/incus/containers/app-memos")}}
	_, err := ClearLeftoverInstancePath(context.Background(), f.host(), "default", "app-memos")
	if refusalStatus(t, err) != http.StatusConflict || len(f.unmounts) != 1 || len(f.removed) != 0 {
		t.Fatalf("err=%v unmounts=%v removed=%v", err, f.unmounts, f.removed)
	}
}

func TestLeftoverPathUnmountFailureStops(t *testing.T) {
	f := &fakeLeftover{pool: zfsPool, exists: true, isDir: true, unmountErr: errors.New("device or resource busy"),
		mounts: []string{mountLine(31, leftoverPath, "zfs", "default/incus/containers/app-memos")}}
	_, err := ClearLeftoverInstancePath(context.Background(), f.host(), "default", "app-memos")
	if refusalStatus(t, err) != http.StatusConflict || !strings.Contains(err.Error(), "busy") || len(f.removed) != 0 {
		t.Fatalf("err=%v removed=%v", err, f.removed)
	}
}

func TestLeftoverPathInstanceExistsRefused(t *testing.T) {
	f := &fakeLeftover{pool: zfsPool, exists: true, isDir: true, instances: []string{"/1.0/instances/app-memos"},
		mounts: []string{mountLine(31, leftoverPath, "zfs", "default/incus/containers/app-memos")}}
	_, err := ClearLeftoverInstancePath(context.Background(), f.host(), "default", "app-memos")
	if refusalStatus(t, err) != http.StatusConflict || len(f.unmounts)+len(f.removed) != 0 {
		t.Fatalf("err=%v", err)
	}
}

func TestLeftoverPathNotADirectoryRefused(t *testing.T) {
	f := &fakeLeftover{pool: zfsPool, exists: true, isDir: false}
	if _, err := ClearLeftoverInstancePath(context.Background(), f.host(), "default", "app-memos"); refusalStatus(t, err) != http.StatusConflict || len(f.removed) != 0 {
		t.Fatalf("err=%v", err)
	}
}

func TestLeftoverPathBadNames(t *testing.T) {
	f := &fakeLeftover{pool: zfsPool, exists: true, isDir: true}
	for _, c := range []struct{ pool, name string }{
		{"default", "../app-memos"}, {"default", "app/memos"}, {"default", ""}, {"default", "-app"}, {"default", "1app"},
		{"default", strings.Repeat("a", 64)}, {"../etc", "app-memos"}, {"de/fault", "app-memos"}, {"", "app-memos"}, {"..", "app-memos"},
	} {
		if _, err := ClearLeftoverInstancePath(context.Background(), f.host(), c.pool, c.name); refusalStatus(t, err) != http.StatusBadRequest {
			t.Fatalf("%q/%q: %v", c.pool, c.name, err)
		}
	}
	if len(f.removed) != 0 {
		t.Fatalf("removed %v", f.removed)
	}
}

func TestMountInfoEscapes(t *testing.T) {
	entry, ok := parseMountInfoLine(`36 35 98:0 / /mnt/with\040space rw,noatime master:1 - zfs tank/a\134b rw`)
	if !ok || entry.point != "/mnt/with space" || entry.fstype != "zfs" || entry.source != `tank/a\b` {
		t.Fatalf("got %+v %v", entry, ok)
	}
	if _, ok := parseMountInfoLine("garbage"); ok {
		t.Fatal("garbage parsed")
	}
}

func TestDefaultLeftoverHostIsPlain(t *testing.T) {
	host := DefaultLeftoverHost()
	if host.PoolsRoot != StoragePoolsRoot || host.Unmount == nil || host.Remove == nil {
		t.Fatal("default host incomplete")
	}
	// Remove is rmdir: it never removes a file.
	file, err := os.CreateTemp(t.TempDir(), "x")
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
	if host.Remove(file.Name()) == nil {
		t.Fatal("removed a file")
	}
}

func stoppedRoot(status string, mounts ...string) *fakeLeftover {
	return &fakeLeftover{pool: zfsPool, exists: true, isDir: true, mounts: mounts,
		instance: `{"name":"app-memos","type":"container","status":"` + status + `"}`}
}

func TestStoppedInstanceRootReleased(t *testing.T) {
	// What a box shows once the container's monitor process died: stopped, and its own dataset still mounted.
	f := stoppedRoot("Stopped", mountLine(20, "/", "ext4", "/dev/sda2"),
		mountLine(31, leftoverPath, "zfs", "default/incus/containers/app-memos"),
		mountLine(32, leftoverPath+"-copy", "zfs", "default/incus/containers/app-memos-copy"))
	got, err := ReleaseStoppedInstanceRoot(context.Background(), f.host(), "default", "app-memos")
	if err != nil || got.State != "released" || got.Unmounted != 1 || len(f.unmounts) != 1 || f.unmounts[0] != leftoverPath {
		t.Fatalf("got %+v %v unmounts=%v", got, err, f.unmounts)
	}
	// The directory is the instance's: it stays. Asked again, there is nothing to do.
	if len(f.removed) != 0 || len(f.mounts) != 2 {
		t.Fatalf("removed=%v mounts=%v", f.removed, f.mounts)
	}
	if got, err = ReleaseStoppedInstanceRoot(context.Background(), f.host(), "default", "app-memos"); err != nil || got.State != "clean" || len(f.unmounts) != 1 {
		t.Fatalf("again: %+v %v", got, err)
	}
}

func TestStoppedInstanceRootOnlyWhenIncusSaysStopped(t *testing.T) {
	own := mountLine(31, leftoverPath, "zfs", "default/incus/containers/app-memos")
	for _, instance := range []string{
		`{"name":"app-memos","type":"container","status":"Running"}`,
		`{"name":"app-memos","type":"container","status":"Frozen"}`,
		`{"name":"app-memos","type":"container","status":"Error"}`,
		`{"name":"app-memos","type":"container"}`,
		`{"name":"app-other","type":"container","status":"Stopped"}`,
		`{"name":"app-memos","type":"virtual-machine","status":"Stopped"}`,
		`not json`, "",
	} {
		f := stoppedRoot("Stopped", own)
		f.instance = instance
		_, err := ReleaseStoppedInstanceRoot(context.Background(), f.host(), "default", "app-memos")
		if refusalStatus(t, err) != http.StatusConflict || len(f.unmounts)+len(f.removed) != 0 {
			t.Fatalf("%s: err=%v unmounts=%v", instance, err, f.unmounts)
		}
	}
}

func TestStoppedInstanceRootForeignMountUntouched(t *testing.T) {
	own := mountLine(32, leftoverPath, "zfs", "default/incus/containers/app-memos")
	for _, mounts := range [][]string{
		{mountLine(31, leftoverPath, "ext4", "/dev/sdb1")},
		{mountLine(31, leftoverPath, "zfs", "tank/other")},
		{mountLine(31, leftoverPath, "ext4", "/dev/sdb1"), own},
		{own, mountLine(33, leftoverPath+"/rootfs/media", "ext4", "/dev/sdc1")},
	} {
		f := stoppedRoot("Stopped", mounts...)
		_, err := ReleaseStoppedInstanceRoot(context.Background(), f.host(), "default", "app-memos")
		if refusalStatus(t, err) != http.StatusConflict || len(f.unmounts) != 0 {
			t.Fatalf("mounts %v: err=%v unmounts=%v", mounts, err, f.unmounts)
		}
	}
}

func TestStoppedInstanceRootStillReadStays(t *testing.T) {
	f := stoppedRoot("Stopped", mountLine(31, leftoverPath, "zfs", "default/incus/containers/app-memos"))
	f.unmountErr = errors.New("device or resource busy")
	_, err := ReleaseStoppedInstanceRoot(context.Background(), f.host(), "default", "app-memos")
	if refusalStatus(t, err) != http.StatusConflict || !strings.Contains(err.Error(), "busy") || len(f.mounts) != 1 {
		t.Fatalf("err=%v mounts=%v", err, f.mounts)
	}
}

func TestStoppedInstanceRootBadNames(t *testing.T) {
	f := stoppedRoot("Stopped")
	for _, c := range []struct{ pool, name string }{{"default", "../app-memos"}, {"default", "a?project=x"}, {"../etc", "app-memos"}, {"", "app-memos"}} {
		if _, err := ReleaseStoppedInstanceRoot(context.Background(), f.host(), c.pool, c.name); refusalStatus(t, err) != http.StatusBadRequest {
			t.Fatalf("%q/%q: %v", c.pool, c.name, err)
		}
	}
}
