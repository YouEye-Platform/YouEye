package cmd

import (
	"bytes"
	"os"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/consoleaccess"
)

type fakeConsoleScreen struct{ record consoleaccess.Record }

func (f *fakeConsoleScreen) Status() (consoleaccess.Status, error) {
	return consoleaccess.Status{ScreenOffAfterMinutes: f.record.ScreenOffAfter()}, nil
}

func (f *fakeConsoleScreen) Change(change func(*consoleaccess.Record, map[string]bool) error) error {
	next := f.record
	if err := change(&next, nil); err != nil {
		return err
	}
	f.record = next
	return nil
}

func TestConsoleScreenCommand(t *testing.T) {
	fake := &fakeConsoleScreen{}
	previous := consoleScreenManager
	consoleScreenManager = func() consoleScreenService { return fake }
	t.Cleanup(func() { consoleScreenManager = previous })
	run := func(args ...string) (string, error) {
		command := consoleScreenCmd()
		var out bytes.Buffer
		command.SetOut(&out)
		command.SetErr(&out)
		command.SetArgs(args)
		err := command.Execute()
		return out.String(), err
	}
	if out, err := run(); err != nil || !strings.Contains(out, "after 10 minutes") {
		t.Fatalf("show: %q %v", out, err)
	}
	if os.Geteuid() != 0 {
		t.Skip("setting needs root")
	}
	if out, err := run("--off-after", "never"); err != nil || !strings.Contains(out, "stays on") || fake.record.ScreenOffAfter() != 0 {
		t.Fatalf("never: %q %v", out, err)
	}
	if out, err := run("--off-after", "1"); err != nil || !strings.Contains(out, "after 1 minute without") || fake.record.ScreenOffAfter() != 1 {
		t.Fatalf("1: %q %v", out, err)
	}
	for _, bad := range []string{"0", "7", "-1", "ten", ""} {
		if _, err := run("--off-after", bad); err == nil || fake.record.ScreenOffAfter() != 1 {
			t.Fatalf("%q was accepted", bad)
		}
	}
}
