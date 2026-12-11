package systemupdate

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPlatformDatabasePaused(t *testing.T) {
	root := t.TempDir()
	if paused, err := PlatformDatabasePaused(root); paused || err != nil {
		t.Fatalf("no pause file: %v %v", paused, err)
	}
	if err := os.MkdirAll(filepath.Dir(corePostgresPausePath(root)), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(corePostgresPausePath(root), []byte("req-1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if paused, err := PlatformDatabasePaused(root); paused || err != nil {
		t.Fatalf("a pause naming no record: %v %v", paused, err)
	}
	dir := corePostgresMoveDir(root, "req-1")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for state, want := range map[string]bool{"started": true, "moved": false, "rolled-back": false} {
		if err := os.WriteFile(filepath.Join(dir, "move.json"), []byte(`{"schema":"youeye.postgres-move.v1","request_id":"req-1","state":"`+state+`"}`), 0600); err != nil {
			t.Fatal(err)
		}
		if paused, err := PlatformDatabasePaused(root); paused != want || err != nil {
			t.Fatalf("%s: %v %v, want %v", state, paused, err, want)
		}
	}
}
