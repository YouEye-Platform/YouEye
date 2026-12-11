package cmd

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCapIncusLogsKeepsTheTailAndDropsRotatedFilesFirst(t *testing.T) {
	root := t.TempDir()
	app := filepath.Join(root, "app-nextcloud")
	if err := os.MkdirAll(app, 0o755); err != nil {
		t.Fatal(err)
	}
	line := func(i int) string { return strings.Repeat("x", 90) + " line " + string(rune('a'+i%26)) + "\n" }
	var big bytes.Buffer
	for i := 0; big.Len() < 5000; i++ {
		big.WriteString(line(i))
	}
	big.WriteString("the newest line\n")
	write := func(path string, data []byte, age time.Duration) {
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
		at := time.Now().Add(-age)
		os.Chtimes(path, at, at)
	}
	write(filepath.Join(app, "console.log"), big.Bytes(), 0)
	write(filepath.Join(app, "lxc.log.old"), bytes.Repeat([]byte("o"), 1500), time.Hour)
	write(filepath.Join(app, "lxc.log"), []byte("small\n"), 0)
	write(filepath.Join(root, "incus.log"), big.Bytes(), 0)

	freed, err := capIncusLogs(root, 4000, 1000, 2000)
	if err != nil {
		t.Fatal(err)
	}
	console, _ := os.ReadFile(filepath.Join(app, "console.log"))
	if len(console) > 1200 || !strings.HasSuffix(string(console), "the newest line\n") || !strings.HasPrefix(string(console), "[… ") {
		t.Fatalf("console.log after the cap (%d bytes):\n%s", len(console), console)
	}
	if strings.Contains(strings.SplitN(string(console), "\n", 2)[1], "[…") {
		t.Fatal("the mark is not on its own line")
	}
	if _, err := os.Stat(filepath.Join(app, "lxc.log.old")); !os.IsNotExist(err) {
		t.Fatal("the rotated file should go when the directory is over its cap")
	}
	if b, _ := os.ReadFile(filepath.Join(app, "lxc.log")); string(b) != "small\n" {
		t.Fatal("a small current log is left alone")
	}
	if b, _ := os.ReadFile(filepath.Join(root, "incus.log")); len(b) > 1200 {
		t.Fatalf("incus.log not capped: %d", len(b))
	}
	if freed < int64(2*big.Len()-2600) {
		t.Fatalf("freed %d", freed)
	}
	if again, _ := capIncusLogs(root, 4000, 1000, 2000); again != 0 {
		t.Fatalf("a second run freed %d", again)
	}
}

func TestPruneJournalArchivesGoesByTheNewestEntry(t *testing.T) {
	root := t.TempDir()
	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	files := map[string]time.Duration{
		// The file an older release wrote for weeks, archived at the update 10 days ago: its first entry is
		// 40 days old, its newest 10. It stays.
		"m1/system@0001-0002-0003.journal":    10 * 24 * time.Hour,
		"m1/system@0004-0005-0006.journal":    15 * 24 * time.Hour, // newest entry 15 days old: goes
		"m1/user-1000@0007-0008-0009.journal": 20 * 24 * time.Hour,
		"m1/system@0a0b-0c0d.journal~":        30 * 24 * time.Hour, // set aside by journald: goes
		"m1/system.journal":                   40 * 24 * time.Hour, // the active file stays
		"m1/notes.txt":                        40 * 24 * time.Hour,
		"m2/system@1111-2222-3333.journal":    13 * 24 * time.Hour,
	}
	for rel, age := range files {
		p := filepath.Join(root, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o640); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, now.Add(-age), now.Add(-age)); err != nil {
			t.Fatal(err)
		}
	}
	removed, err := pruneJournalArchives(root, 14*24*time.Hour, now)
	if err != nil || removed != 3 {
		t.Fatalf("removed %d, %v", removed, err)
	}
	for rel := range files {
		_, err := os.Stat(filepath.Join(root, rel))
		gone := rel == "m1/system@0004-0005-0006.journal" || rel == "m1/user-1000@0007-0008-0009.journal" || rel == "m1/system@0a0b-0c0d.journal~"
		if gone != os.IsNotExist(err) {
			t.Errorf("%s: gone=%v, stat %v", rel, gone, err)
		}
	}
	if n, err := pruneJournalArchives(filepath.Join(root, "missing"), time.Hour, now); n != 0 || err != nil {
		t.Fatalf("missing root: %d, %v", n, err)
	}
}
