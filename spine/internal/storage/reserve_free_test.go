package storage

import (
	"errors"
	"testing"
)

func TestParsePoolRootAvailable(t *testing.T) {
	// As zfs prints it: sorted by name, each dataset once.
	onPool, available, err := parsePoolRootAvailable("default\t4000\ndefault/data\t9000\n")
	if err != nil || !onPool || available != 4000 {
		t.Fatalf("on default/data: %v %d %v", onPool, available, err)
	}
	onPool, available, err = parsePoolRootAvailable("default\t4000\n")
	if err != nil || !onPool || available != 4000 {
		t.Fatalf("on the root: %v %d %v", onPool, available, err)
	}
	// A pool whose name sorts after (zfs would not print it for a path elsewhere, but the name decides).
	if onPool, _, err = parsePoolRootAvailable("default\t4000\ndefaultish/x\t1\n"); err != nil || onPool {
		t.Fatalf("another pool counted as the YouEye pool: %v %v", onPool, err)
	}
	for _, bad := range []string{"", "default/data\t1\n", "default/data\t1\nother\t2\n", "default\tnone\ndefault/data\t1\n",
		"default\t1\ndefault/a\t1\ndefault/b\t1\n", "default 1\n"} {
		if _, _, err := parsePoolRootAvailable(bad); err == nil {
			t.Fatalf("%q read without an error", bad)
		}
	}
}

func TestOutsideReserve(t *testing.T) {
	old := poolRootAvailable
	defer func() { poolRootAvailable = old }()

	// default/data with 6 GiB free by statfs, 2 GiB of it its unused reservation: the root has 4 GiB.
	poolRootAvailable = func(string) (bool, uint64, error) { return true, 4 << 30, nil }
	if got := OutsideReserve("/var/lib/youeye/system-update", 6<<30); got != 4<<30 {
		t.Fatalf("on the pool: %d", got)
	}
	// A quota below the root's available: statfs is the smaller.
	if got, onPool := OutsideReserveOnPool("/var/lib/youeye/x", 1<<30); got != 1<<30 || !onPool {
		t.Fatalf("below the root: %d %v", got, onPool)
	}
	poolRootAvailable = func(string) (bool, uint64, error) { return false, 0, nil }
	if got, onPool := OutsideReserveOnPool("/var/lib/youeye/backups/media/drive", 6<<30); got != 6<<30 || onPool {
		t.Fatalf("off the pool: %d %v", got, onPool)
	}
	poolRootAvailable = func(string) (bool, uint64, error) { return false, 0, errors.New("no zfs") }
	if got := OutsideReserve("/tmp", 6<<30); got != 6<<30 {
		t.Fatalf("without zfs: %d", got)
	}
}
