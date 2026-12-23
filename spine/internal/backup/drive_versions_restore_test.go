package backup

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/driveversions"
)

// driveVersionsMounted gives the fake box Drive's older versions of volume: two Drive snapshots, mounted under a
// versions root (the fake mountinfo $FAKE_STATE/mounts, which keeps the fake incus from renaming or deleting the
// volume while they are there), and one of another volume that must stay. The restore lets go through the real
// driveversions release; umount takes the line out of the mountinfo.
func driveVersionsMounted(t *testing.T, state, volume string) (root string) {
	t.Helper()
	root = filepath.Join(t.TempDir(), "drive-versions")
	mountsFile := filepath.Join(state, "mounts")
	var lines []string
	for index, rel := range []string{
		"default/" + volume + "/drive-20261221-1000",
		"default/" + volume + "/drive-20261221-1100",
		"default/ye-shared-photos/drive-20261221-1100",
	} {
		if err := os.MkdirAll(filepath.Join(root, rel), 0o755); err != nil {
			t.Fatal(err)
		}
		lines = append(lines, fmt.Sprintf("%d 30 0:%d / %s ro,relatime shared:9 - zfs default/incus/custom/default_x@snapshot-y ro",
			200+index, 60+index, filepath.Join(root, rel)))
	}
	writeTestFile(t, mountsFile, strings.Join(lines, "\n")+"\n")
	writeTestFile(t, filepath.Join(state, "snaps-"+volume), "drive-20261221-1000 drive-20261221-1100\n")
	host := driveversions.Host{
		Root: root, RawRoot: filepath.Join(t.TempDir(), "raw"), StateFile: filepath.Join(t.TempDir(), "state.json"),
		MountInfo: func() ([]byte, error) { return os.ReadFile(mountsFile) },
		Run: func(_ context.Context, name string, args ...string) error {
			if name != "umount" || len(args) != 1 {
				return fmt.Errorf("unexpected %s %v", name, args)
			}
			raw, err := os.ReadFile(mountsFile)
			if err != nil {
				return err
			}
			var kept []string
			for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
				if fields := strings.Fields(line); len(fields) > 4 && fields[4] == args[0] {
					continue
				}
				kept = append(kept, line)
			}
			return os.WriteFile(mountsFile, []byte(strings.Join(kept, "\n")+"\n"), 0o600)
		},
		Now: time.Now,
	}
	releaseDriveVersions = host.ReleaseAndHold
	return root
}

func assertVersionsLetGo(t *testing.T, state, root, volume string) {
	t.Helper()
	mounts := readState(t, state, "mounts")
	if strings.Contains(mounts, "/"+volume+"/") || !strings.Contains(mounts, "/ye-shared-photos/drive-20261221-1100") {
		t.Fatalf("mounts after the restore:\n%s", mounts)
	}
	if _, err := os.Stat(filepath.Join(root, "default", volume)); !os.IsNotExist(err) {
		t.Fatalf("the replaced volume's version folders stay: %v", err)
	}
	found, _ := filepath.Glob(filepath.Join(state, "snaps-*"))
	if len(found) != 0 {
		t.Fatalf("snapshots left: %v (the replaced volume's go with it; the restored copy has none)", found)
	}
}

// A shared folder with Drive's older versions mounted is restored: the mounts are let go first (a mounted snapshot
// keeps ZFS from renaming or deleting the volume), and the replaced folder goes with its snapshots.
func TestRestoreSharedFolderWithDriveVersions(t *testing.T) {
	state, request := sharedRestoreBox(t)
	root := driveVersionsMounted(t, state, "ye-shared-media")
	result, err := RestoreSharedFolder(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Replaced || result.Leftover != "" {
		t.Fatalf("result = %#v", result)
	}
	if volumes := volumesIn(t, state); len(volumes) != 1 || readState(t, state, "vol-ye-shared-media") != "backup" {
		t.Fatalf("volumes %v; want only the restored ye-shared-media", volumes)
	}
	assertVersionsLetGo(t, state, root, "ye-shared-media")
}

// The same for a Home.
func TestRestoreHomeFolderWithDriveVersions(t *testing.T) {
	state, request := homeRestoreBox(t)
	root := driveVersionsMounted(t, state, homeVolume)
	result, err := RestoreHomeFolder(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	if !result.Replaced || result.Leftover != "" {
		t.Fatalf("result = %#v", result)
	}
	if volumes := volumesIn(t, state); len(volumes) != 1 || readState(t, state, "vol-"+homeVolume) != "backup" {
		t.Fatalf("volumes %v; want only the restored Home", volumes)
	}
	assertVersionsLetGo(t, state, root, homeVolume)
}

// Without the release the fake box refuses, as ZFS does: the test's fake is what it claims to be.
func TestRestoreSharedFolderStopsWhileVersionsStayMounted(t *testing.T) {
	state, request := sharedRestoreBox(t)
	driveVersionsMounted(t, state, "ye-shared-media")
	releaseDriveVersions = func(context.Context, string, string) (func(), error) { return func() {}, nil }
	if _, err := RestoreSharedFolder(context.Background(), request); err == nil || !strings.Contains(err.Error(), "busy") {
		t.Fatalf("err = %v, want the busy refusal", err)
	}
	assertLiveFolderBack(t, state)
}

// A release that fails stops the restore before anything changes.
func TestRestoreSharedFolderStopsWhenTheVersionsCannotBeLetGo(t *testing.T) {
	state, request := sharedRestoreBox(t)
	releaseDriveVersions = func(context.Context, string, string) (func(), error) {
		return func() {}, fmt.Errorf("Drive's older versions of ye-shared-media could not all be let go")
	}
	if _, err := RestoreSharedFolder(context.Background(), request); err == nil {
		t.Fatal("the restore went on")
	}
	for _, line := range loggedLines(t, state) {
		if strings.HasPrefix(line, "storage volume import") || strings.HasPrefix(line, "config device remove") {
			t.Fatalf("changed something: %s", line)
		}
	}
}
