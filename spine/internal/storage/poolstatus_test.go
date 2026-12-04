package storage

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The recorded outputs come from `zpool status -j --json-int -t default` (OpenZFS 2.3.2) on a test box: a pool
// never scrubbed, a scrub running, paused, cancelled and finished, a TRIM running and complete. The others are those
// with the counters edited: repairs, errors, an unsupported TRIM, a TRIM 3 days old, a degraded pool.
var poolClock = time.Unix(1796259370, 0).UTC()

func readPoolFixture(t *testing.T, name string) PoolStatus {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "zpool-status", name+".json"))
	if err != nil {
		t.Fatal(err)
	}
	status, err := ParsePoolStatus(data, "default")
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return status
}

func TestParsePoolStatusNeverScrubbed(t *testing.T) {
	p := readPoolFixture(t, "never-scrubbed")
	if p.State != "ONLINE" || p.Scan != nil || len(p.Leaves) != 1 {
		t.Fatalf("pool %+v", p)
	}
	leaf := p.Leaves[0]
	if leaf.Path != "/dev/disk/by-partuuid/e39e56ed-491d-4432-a89c-f3add2a2491d" || leaf.TrimState != "UNTRIMMED" || leaf.TrimUnsupported {
		t.Fatalf("leaf %+v", leaf)
	}
	if p.SizeBytes != 41339060224 || p.AllocBytes != 3863113728 {
		t.Fatalf("size %d alloc %d", p.SizeBytes, p.AllocBytes)
	}
	if due := p.ScrubDue(poolClock); !due.Due || due.Reason != "never" {
		t.Fatalf("scrub %+v", due)
	}
	if due := p.TrimDue(poolClock); !due.Due || due.Reason != "never" {
		t.Fatalf("trim %+v", due)
	}
}

func TestPoolStatusScrubStates(t *testing.T) {
	for _, tc := range []struct {
		fixture string
		now     time.Time
		due     bool
		reason  string
	}{
		{"scrub-running", poolClock, false, "running"},
		{"scrub-paused", poolClock, true, "paused"},
		{"scrub-cancelled", poolClock, true, "cancelled"},
		{"scrub-finished", poolClock, false, "recent"},
		{"scrub-finished", poolClock.Add(29 * 24 * time.Hour), false, "recent"},
		{"scrub-finished", poolClock.Add(30 * 24 * time.Hour), true, "overdue"},
		{"degraded-old-scrub", poolClock, true, "overdue"},
	} {
		p := readPoolFixture(t, tc.fixture)
		got := p.ScrubDue(tc.now)
		if got.Due != tc.due || got.Reason != tc.reason {
			t.Errorf("%s at %s: %+v, want due=%v %s", tc.fixture, tc.now, got, tc.due, tc.reason)
		}
	}
	running := readPoolFixture(t, "scrub-running")
	if !running.Scan.Running() || running.Scan.Progress() <= 0 || running.Scan.Progress() >= 1 {
		t.Fatalf("running scan %+v progress %v", running.Scan, running.Scan.Progress())
	}
	paused := readPoolFixture(t, "scrub-paused")
	if paused.Scan.Running() || !paused.Scan.Paused {
		t.Fatalf("paused scan %+v", paused.Scan)
	}
	finished := readPoolFixture(t, "scrub-finished")
	if finished.Scan.EndedAt != time.Unix(1796259364, 0).UTC() || finished.Scan.RepairedBytes != 0 || finished.Scan.Errors != 0 {
		t.Fatalf("finished scan %+v", finished.Scan)
	}
	if next := finished.ScrubDue(poolClock).NextDue; next != finished.Scan.EndedAt.Add(ScrubEvery) {
		t.Fatalf("next scrub %s", next)
	}
}

func TestPoolStatusScrubResults(t *testing.T) {
	repaired := readPoolFixture(t, "scrub-repaired")
	if repaired.Scan.RepairedBytes != 2<<20 || repaired.Scan.Errors != 0 || repaired.DataErrors != 0 {
		t.Fatalf("repaired %+v", repaired.Scan)
	}
	withErrors := readPoolFixture(t, "scrub-errors")
	if withErrors.Scan.Errors != 3 || withErrors.DataErrors != 2 || withErrors.ChecksumErrors != 12 || withErrors.Leaves[0].ChecksumErrors != 12 {
		t.Fatalf("errors %+v scan %+v", withErrors, withErrors.Scan)
	}
	degraded := readPoolFixture(t, "degraded-old-scrub")
	if degraded.State != "DEGRADED" || degraded.Leaves[0].State != "FAULTED" || degraded.ReadErrors != 40 {
		t.Fatalf("degraded %+v", degraded)
	}
}

func TestPoolStatusTrimStates(t *testing.T) {
	for _, tc := range []struct {
		fixture string
		now     time.Time
		due     bool
		reason  string
	}{
		{"trim-running", poolClock, false, "running"},
		{"trim-complete", poolClock, false, "recent"},
		{"trim-3-days", poolClock, false, "recent"},
		{"trim-3-days", poolClock.Add(4 * 24 * time.Hour), true, "overdue"},
		{"trim-unsupported", poolClock, false, "unsupported"},
		{"scrub-finished", poolClock, true, "never"},
	} {
		p := readPoolFixture(t, tc.fixture)
		got := p.TrimDue(tc.now)
		if got.Due != tc.due || got.Reason != tc.reason {
			t.Errorf("%s at %s: %+v, want due=%v %s", tc.fixture, tc.now, got, tc.due, tc.reason)
		}
	}
	done := readPoolFixture(t, "trim-3-days")
	if last := done.LastTrim(); last != poolClock.Add(-3*24*time.Hour) {
		t.Fatalf("last trim %s", last)
	}
	if next := done.TrimDue(poolClock).NextDue; next != poolClock.Add(4*24*time.Hour) {
		t.Fatalf("next trim %s", next)
	}
	if readPoolFixture(t, "trim-unsupported").TrimSupported() {
		t.Fatal("unsupported TRIM reported as supported")
	}
}

func TestParsePoolStatusStringsAndMissingPool(t *testing.T) {
	// Without --json-int the counters are strings.
	data := []byte(`{"pools":{"default":{"name":"default","state":"ONLINE","error_count":"0","vdevs":{"default":{"name":"default","vdev_type":"root","read_errors":"1","write_errors":"0","checksum_errors":"0","vdevs":{"sda":{"name":"sda","vdev_type":"disk","path":"/dev/sda1","state":"ONLINE","read_errors":"0","write_errors":"0","checksum_errors":"0","trim_state":"UNTRIMMED","trim_notsup":"0"}}}}}}}`)
	p, err := ParsePoolStatus(data, "default")
	if err != nil || p.ReadErrors != 1 || len(p.Leaves) != 1 || p.Leaves[0].Path != "/dev/sda1" {
		t.Fatalf("p=%+v err=%v", p, err)
	}
	if _, err := ParsePoolStatus(data, "other"); err == nil {
		t.Fatal("a missing pool parsed")
	}
	if _, err := ParsePoolStatus([]byte("no pools available\n"), "default"); err == nil {
		t.Fatal("text parsed as JSON")
	}
}

func TestPoolStatusMirrorLeaves(t *testing.T) {
	data := []byte(`{"pools":{"default":{"name":"default","state":"ONLINE","error_count":0,"vdevs":{"default":{"name":"default","vdev_type":"root","vdevs":{"mirror-0":{"name":"mirror-0","vdev_type":"mirror","vdevs":{"a":{"name":"a","vdev_type":"disk","path":"/dev/sda1","trim_state":"COMPLETE","trim_time":1796000000,"checksum_errors":1},"b":{"name":"b","vdev_type":"disk","path":"/dev/sdb1","trim_state":"COMPLETE","trim_time":1796100000,"checksum_errors":2}}}}}}}}}`)
	p, err := ParsePoolStatus(data, "default")
	if err != nil || len(p.Leaves) != 2 || p.ChecksumErrors != 3 {
		t.Fatalf("p=%+v err=%v", p, err)
	}
	if last := p.LastTrim(); last != time.Unix(1796000000, 0).UTC() {
		t.Fatalf("last trim is the oldest leaf's: %s", last)
	}
}
