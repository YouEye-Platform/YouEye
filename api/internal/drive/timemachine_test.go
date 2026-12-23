package drive

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTimeMachineByLogin(t *testing.T) {
	paths := SambaPaths{Run: t.TempDir()}
	p := Person{ID: "one", UID: 20000, TimeMachineLimit: 500000000000}
	c := &Config{People: []Person{p, {ID: "two", UID: 20001}}}
	devices := []Device{{Login: "one~1", PersonID: "one"}, {Login: "two~2", PersonID: "two"}}
	if !strings.Contains(RenderSmbConf(c, devices, paths), "timemachine/%U.conf") {
		t.Fatal("missing per-login include")
	}
	if changed, err := writeBackupShares(paths, c, devices); err != nil || !changed {
		t.Fatal(changed, err)
	}
	dir := filepath.Join(paths.Run, "timemachine")
	data, err := os.ReadFile(filepath.Join(dir, "one_1.conf"))
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range []string{"[Time Machine]", "timemachine/one", `valid users = "one~1"`, "fruit:time machine = yes", "fruit:time machine max size = 500000000000", "durable handles = yes", "kernel oplocks = no", "kernel share modes = no", "posix locking = no"} {
		if !strings.Contains(string(data), line) {
			t.Fatal(line)
		}
	}
	if _, err = os.Stat(filepath.Join(dir, "two_2.conf")); !os.IsNotExist(err) {
		t.Fatal("unmounted share")
	}
	// A disk that ends at its limit by itself shows the Mac what is really free.
	if limited := RenderTimeMachine(p, "one~1", true); strings.Contains(limited, "max size") || !strings.Contains(limited, "fruit:time machine = yes\n   durable") {
		t.Fatal(limited)
	}
	off := &Config{People: []Person{{ID: p.ID, UID: p.UID}}}
	if !lostAccess(c, off).People[p.UID] || strings.Contains(RenderSmbConf(off, devices, paths), "timemachine/") {
		t.Fatal("share left on")
	}
	if changed, err := writeBackupShares(paths, off, devices); err != nil || !changed {
		t.Fatal(changed, err)
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 0 {
		t.Fatal(files, err)
	}
}

func TestSizeWithinLimit(t *testing.T) {
	const limit = 10_000_000_000
	for size, want := range map[int64]bool{limit: true, limit + 7168: true, limit / 2: true, 2 * limit: false} {
		if sizeWithinLimit(size, limit) != want {
			t.Fatal(size)
		}
	}
}

func TestStatusNamesPeopleWithBackupDisks(t *testing.T) {
	d := &Drive{store: &Store{}}
	d.config = &Config{People: []Person{{ID: "one", TimeMachineLimit: 5}, {ID: "two"}}}
	w := httptest.NewRecorder()
	d.handleStatus(w, nil)
	var got Status
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || !got.TimeMachine || len(got.BackupPeople) != 1 || got.BackupPeople[0] != "one" {
		t.Fatal(got, err)
	}
}
