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

func TestContainerJournalLimitsAreWrittenOnlyIntoRunningContainers(t *testing.T) {
	var calls []string
	var input string
	run := func(in string, args ...string) ([]byte, error) {
		calls = append(calls, strings.Join(args, " "))
		if args[0] == "list" {
			if args[1] == "youeye-ui" {
				return []byte("STOPPED\n"), nil
			}
			return []byte("RUNNING\n"), nil
		}
		input = in
		return []byte("applied\n"), nil
	}
	ensureContainerJournalLimits(run)
	if len(calls) != 3 || !strings.HasPrefix(calls[1], "exec youeye-control -- sh -c ") || !strings.HasSuffix(calls[1], " sh "+containerJournalDropIn) {
		t.Fatalf("calls %q", calls)
	}
	if input != "[Journal]\nSystemMaxUse=128M\nMaxRetentionSec=14day\n" {
		t.Fatalf("drop-in %q", input)
	}
}
