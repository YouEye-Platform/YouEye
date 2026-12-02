package logging

import (
	"bytes"
	"fmt"
	"io"
	"log/slog"
	"os"
	"regexp"
	"strings"
	"syscall"
	"testing"
)

func underJournal(t *testing.T, on bool) *bytes.Buffer {
	t.Helper()
	oldJ, oldOut, oldC := streamIsJournal, out, captured
	t.Cleanup(func() { streamIsJournal, out, captured = oldJ, oldOut, oldC })
	streamIsJournal = func(*os.File) bool { return on }
	captured = on
	var buf bytes.Buffer
	out = func() io.Writer { return &buf }
	return &buf
}

func TestLevelOfReadsTheLinesWords(t *testing.T) {
	cases := map[string]slog.Level{
		"ERROR: pihole did not come up":                         slog.LevelError,
		"✗ Control Panel deployment failed":                     slog.LevelError,
		"WARNING: UI→CP ACL repair failed: exit 1":              slog.LevelWarn,
		"Warning: could not set socket permissions":             slog.LevelWarn,
		"steady-state: reconcile failed: boom":                  slog.LevelWarn,
		"activate of request r1 was refused: held":              slog.LevelWarn,
		"✓ youeye-pihole running":                               slog.LevelInfo,
		"waiting: System update owns the platform lifecycle":    slog.LevelInfo,
		"handing request r1 over to Spine 0.6.21 (sha256 abcd)": slog.LevelInfo,
	}
	for line, want := range cases {
		if got := LevelOf(line); got != want {
			t.Errorf("LevelOf(%q) = %v, want %v", line, got, want)
		}
	}
}

func TestLinefUnderTheJournalCarriesPriorityAndOp(t *testing.T) {
	buf := underJournal(t, true)
	Linef("host-ip-check", "boot-1a2b3c4d", "ERROR: %v — retrying in %s", "incus is down", "5s")
	Linef("host-ip-check", "boot-1a2b3c4d", "✓ youeye-control running")
	LineAt(slog.LevelWarn, "core-update", "req-7", "two\nlines")
	want := "<3>[host-ip-check] ERROR: incus is down — retrying in 5s op=boot-1a2b3c4d\n" +
		"<6>[host-ip-check] ✓ youeye-control running op=boot-1a2b3c4d\n" +
		"<4>[core-update] two op=req-7\n<4>[core-update] lines\n"
	if buf.String() != want {
		t.Fatalf("got\n%s\nwant\n%s", buf, want)
	}
}

func TestLinefOnATerminalPrintsAsBefore(t *testing.T) {
	buf := underJournal(t, false)
	Linef("control-restart", "", "WARNING: restart failed")
	if buf.String() != "[control-restart] WARNING: restart failed\n" {
		t.Fatalf("got %q", buf)
	}
}

func TestOpIDsAreDistinct(t *testing.T) {
	re := regexp.MustCompile(`^deploy-[0-9a-f]{8}$`)
	a, b := NewOpID("deploy"), NewOpID("deploy")
	if !re.MatchString(a) || a == b {
		t.Fatalf("op ids %q %q", a, b)
	}
}

func TestJournalHandlerWritesPriorityAndAttributes(t *testing.T) {
	underJournal(t, true)
	var buf bytes.Buffer
	l := slog.New(&journalHandler{w: &buf, level: slog.LevelInfo}).With("op", "core-1")
	l.Warn("stage failed", "step", "copy files", "code", 3)
	l.Debug("hidden")
	if got := buf.String(); got != "<4>stage failed op=core-1 step=\"copy files\" code=3\n" {
		t.Fatalf("got %q", got)
	}
	if strings.Contains(buf.String(), "hidden") {
		t.Fatal("debug passed an info handler")
	}
}

func TestAJournalStreamIsTheUnitsOwnNotAnInheritedVariable(t *testing.T) {
	f, err := os.CreateTemp(t.TempDir(), "stream")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var st syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &st); err != nil {
		t.Fatal(err)
	}
	t.Setenv("JOURNAL_STREAM", fmt.Sprintf("%d:%d", st.Dev, st.Ino))
	if !streamIsJournal(f) || PrefixFor(f, slog.LevelWarn) != "<4>" {
		t.Fatal("the stream named by JOURNAL_STREAM is the journal")
	}
	other, _ := os.CreateTemp(t.TempDir(), "pipe")
	defer other.Close()
	if streamIsJournal(other) || PrefixFor(other, slog.LevelError) != "" {
		t.Fatal("a child's piped output is not the journal, even with JOURNAL_STREAM inherited")
	}
}
