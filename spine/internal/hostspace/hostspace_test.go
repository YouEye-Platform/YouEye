package hostspace

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

var clock = time.Date(2026, 12, 12, 10, 30, 0, 0, time.UTC)

// fakeBox: State 4 GiB ext4 with 5% for root, the System image 6 GiB, a 30 GiB pool; devices tell State's mount
// from its parent.
func fakeBox(t *testing.T) (Host, map[string]syscall.Statfs_t, map[string]uint64) {
	t.Helper()
	fs := map[string]syscall.Statfs_t{
		// 4 GiB in 4 KiB blocks: 1048576 blocks; 600 MiB free of which 205 MiB are root's.
		"/var/lib/youeye-state": {Bsize: 4096, Frsize: 4096, Blocks: 1048576, Bfree: 153600, Bavail: 101120},
		// 6 GiB, 4.2 GiB used, read-only: nothing available for writes on top of the reserve.
		"/": {Bsize: 4096, Frsize: 4096, Blocks: 1572864, Bfree: 471859, Bavail: 393216},
	}
	devices := map[string]uint64{"/var/lib/youeye-state": 2049, "/var/lib": 2050, "/": 2050}
	host := Host{
		StatePath: "/var/lib/youeye-state", SystemPath: "/", Pool: "default",
		Statfs: func(path string, buf *syscall.Statfs_t) error {
			v, ok := fs[path]
			if !ok {
				return syscall.ENOENT
			}
			*buf = v
			return nil
		},
		Device: func(path string) (uint64, error) {
			d, ok := devices[path]
			if !ok {
				return 0, syscall.ENOENT
			}
			return d, nil
		},
		ZFS: func(_ context.Context, pool string) (string, error) {
			if pool != "default" {
				t.Fatalf("pool %q", pool)
			}
			return "8589934592\t23622320128\n", nil
		},
	}
	return host, fs, devices
}

func TestReadThreeAreas(t *testing.T) {
	host, _, _ := fakeBox(t)
	report := host.Read(context.Background(), clock)
	if report.Schema != Schema || report.ReadAt != "2026-12-12T10:30:00Z" || len(report.Areas) != 3 {
		t.Fatalf("report: %+v", report)
	}
	state, ok := report.Find(AreaState)
	if !ok || state.Path != "/var/lib/youeye-state" || state.TotalBytes != 4<<30 || state.FreeBytes != 153600*4096 ||
		state.AvailableBytes != 101120*4096 || state.UsedBytes != (1048576-153600)*4096 {
		t.Fatalf("state: %+v", state)
	}
	system, ok := report.Find(AreaSystem)
	if !ok || system.Path != "/" || system.TotalBytes != 6<<30 || system.UsedBytes != (1572864-471859)*4096 {
		t.Fatalf("system: %+v", system)
	}
	data, ok := report.Find(AreaData)
	if !ok || data.Path != "default" || data.UsedBytes != 8<<30 || data.AvailableBytes != 22<<30 ||
		data.FreeBytes != 22<<30 || data.TotalBytes != 30<<30 {
		t.Fatalf("data: %+v", data)
	}
	if report.Areas[0].Name != AreaState || report.Areas[1].Name != AreaSystem || report.Areas[2].Name != AreaData {
		t.Fatalf("order: %+v", report.Areas)
	}
}

// Frsize is the unit of the block counts when it is set (it differs from Bsize on some file systems).
func TestFragmentSizeCountsBlocks(t *testing.T) {
	host, fs, _ := fakeBox(t)
	fs["/"] = syscall.Statfs_t{Bsize: 131072, Frsize: 512, Blocks: 2000, Bfree: 1000, Bavail: 500}
	system, ok := host.Read(context.Background(), clock).Find(AreaSystem)
	if !ok || system.TotalBytes != 2000*512 || system.FreeBytes != 1000*512 || system.AvailableBytes != 500*512 {
		t.Fatalf("system: %+v", system)
	}
}

// A State folder on the root's file system (a mutable host) is no State: its numbers would be the root's.
func TestStateMustBeMounted(t *testing.T) {
	host, _, devices := fakeBox(t)
	devices["/var/lib/youeye-state"] = devices["/var/lib"]
	report := host.Read(context.Background(), clock)
	if _, ok := report.Find(AreaState); ok {
		t.Fatalf("a plain folder read as State: %+v", report.Areas[0])
	}
	if report.Areas[0].Error != "not a mounted file system" || report.Areas[0].TotalBytes != 0 {
		t.Fatalf("state: %+v", report.Areas[0])
	}
	if _, ok := report.Find(AreaSystem); !ok {
		t.Fatal("the System image was not read")
	}
}

// An area that can't be read says why and leaves the others.
func TestUnreadableAreas(t *testing.T) {
	host, fs, _ := fakeBox(t)
	delete(fs, "/var/lib/youeye-state")
	host.ZFS = func(context.Context, string) (string, error) { return "", errors.New("zfs list default: exit status 1") }
	report := host.Read(context.Background(), clock)
	if report.Areas[0].Error == "" || report.Areas[2].Error != "zfs list default: exit status 1" {
		t.Fatalf("areas: %+v", report.Areas)
	}
	if _, ok := report.Find(AreaSystem); !ok {
		t.Fatal("the System image was not read")
	}

	fs["/"] = syscall.Statfs_t{Bsize: 4096, Blocks: 10, Bfree: 20}
	if system := host.Read(context.Background(), clock).Areas[1]; system.Error == "" {
		t.Fatalf("more free than total read: %+v", system)
	}
}

func TestParseZFSList(t *testing.T) {
	for _, bad := range []string{"", "1\n2\n", "12", "x 1", "1 y", "0\t0", "1 2 3", "1\t2\n3\t4"} {
		if _, _, err := parseZFSList(bad); err == nil {
			t.Errorf("%q parsed", bad)
		}
	}
	used, available, err := parseZFSList("  100\t200\n")
	if err != nil || used != 100 || available != 200 {
		t.Fatalf("%d %d %v", used, available, err)
	}
}

// The Control Panel reads this shape (contracts/spine-cp/host-space.json); regenerate with YOUEYE_UPDATE_CONTRACTS=1
// and run the CP's space spec.
func TestHostSpaceContract(t *testing.T) {
	host, _, _ := fakeBox(t)
	got, err := json.MarshalIndent(host.Read(context.Background(), clock), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := filepath.Join("..", "..", "..", "contracts", "spine-cp", "host-space.json")
	if os.Getenv("YOUEYE_UPDATE_CONTRACTS") == "1" {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != string(got) {
		t.Fatalf("host-space.json changed; regenerate with YOUEYE_UPDATE_CONTRACTS=1 and run the CP space spec\nwant:\n%s\ngot:\n%s", want, got)
	}
	if strings.Contains(string(got), `"error"`) {
		t.Fatal("the contract shows an unreadable area")
	}
}

// The live reader on this machine: / is always readable.
func TestLiveReadsRoot(t *testing.T) {
	host := Live()
	host.ZFS = func(context.Context, string) (string, error) { return "", errors.New("not here") }
	if _, ok := host.Read(context.Background(), clock).Find(AreaSystem); !ok {
		t.Fatal("/ was not read")
	}
}
