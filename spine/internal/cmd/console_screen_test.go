package cmd

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/youeye-platform/YouEye/spine/internal/consoleaccess"
)

type fakeConsoleScreen struct{ record consoleaccess.Record }

func (f *fakeConsoleScreen) Status() (consoleaccess.Status, error) {
	return consoleaccess.Status{ScreenOffAfterMinutes: f.record.ScreenOffAfter(), TextScreen: f.record.TextScreen}, nil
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
	var units []string
	var unitError error
	systemctl := consoleScreenSystemctl
	consoleScreenSystemctl = func(args ...string) error {
		units = append(units, strings.Join(args, " "))
		return unitError
	}
	t.Cleanup(func() { consoleScreenManager, consoleScreenSystemctl = previous, systemctl })
	run := func(args ...string) (string, error) {
		command := consoleScreenCmd()
		var out bytes.Buffer
		command.SetOut(&out)
		command.SetErr(&out)
		command.SetArgs(args)
		err := command.Execute()
		return out.String(), err
	}
	if out, err := run(); err != nil || !strings.Contains(out, "after 10 minutes") || !strings.Contains(out, "logo and address") {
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
	if len(units) != 0 {
		t.Fatalf("the off-after setting touched a unit: %q", units)
	}

	if out, err := run("--text", "on"); err != nil || !fake.record.TextScreen || !strings.Contains(out, "plain text") || fake.record.ScreenOffAfter() != 1 {
		t.Fatalf("text on: %q %v", out, err)
	}
	if want := "start youeye-console-status.service"; strings.Join(units, "|") != want {
		t.Fatalf("text on ran %q", units)
	}
	units = nil
	if _, err := run("--off-after", "5"); err != nil || !fake.record.TextScreen || len(units) != 0 {
		t.Fatalf("off-after changed the text screen: %v %q", err, units)
	}
	if out, err := run("--text", "off"); err != nil || fake.record.TextScreen || !strings.Contains(out, "logo and address") || fake.record.ScreenOffAfter() != 5 {
		t.Fatalf("text off: %q %v", out, err)
	}
	if want := "reset-failed youeye-screen.service|start youeye-screen.service"; strings.Join(units, "|") != want {
		t.Fatalf("text off ran %q", units)
	}
	units = nil
	for _, bad := range []string{"", "yes", "ON"} {
		if _, err := run("--off-after", "30", "--text", bad); err == nil || fake.record.ScreenOffAfter() != 5 || len(units) != 0 {
			t.Fatalf("--text %q was accepted", bad)
		}
	}
	unitError = errors.New("no such unit")
	if _, err := run("--text", "on"); err == nil || !strings.Contains(err.Error(), "next start") || !fake.record.TextScreen {
		t.Fatalf("a unit that does not start: %v", err)
	}
}
