package output

import (
	"io"
	"os"
	"strings"
	"testing"
)

func captured(t *testing.T, run func()) string {
	t.Helper()
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout := os.Stdout
	os.Stdout = write
	run()
	os.Stdout = stdout
	write.Close()
	out, _ := io.ReadAll(read)
	return string(out)
}

// An install's warning (public access left off, an app kept for users only) is marked like Warn, never as an
// hourglass, so it does not read as a step still running.
func TestSSEProgressMarksWarnings(t *testing.T) {
	line := captured(t, func() { SSEProgress(8, 8, "warning", "Public access is off") })
	if !strings.Contains(line, Yellow+"!"+Reset) || strings.Contains(line, "⏳") {
		t.Fatalf("warning line = %q", line)
	}
	running := captured(t, func() { SSEProgress(2, 8, "running", "Pulling") })
	if !strings.Contains(running, "⏳") {
		t.Fatalf("running line = %q", running)
	}
}
