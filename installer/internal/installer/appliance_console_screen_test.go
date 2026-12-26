package installer

import (
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	tea "github.com/charmbracelet/bubbletea"
)

var consoleANSI = regexp.MustCompile(`\x1b\[[0-9;]*m`)

func plainConsole(view string) []string {
	lines := strings.Split(consoleANSI.ReplaceAllString(view, ""), "\n")
	for index := range lines {
		lines[index] = strings.TrimRight(lines[index], " ")
	}
	return lines
}

// The logo is the logo kit's terminal wordmark, byte for byte.
func TestApplianceConsoleLogoIsTheKitWordmark(t *testing.T) {
	raw, err := os.ReadFile("youeye-wordmark.txt")
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	if len(want) != 7 || !strings.Contains(string(raw), "▀") {
		t.Fatalf("unexpected wordmark file: %q", raw)
	}
	model := applianceConsoleModel{snapshot: applianceConsoleSnapshot{Complete: true, IPv4Address: "192.168.1.24"}}
	lines := plainConsole(model.View())
	for index, line := range want {
		if lines[index] != strings.TrimRight(line, " ") {
			t.Fatalf("logo row %d = %q, want %q", index, lines[index], line)
		}
	}
	if strings.Contains(model.View(), "|___/") {
		t.Fatal("the hand-drawn logo is still drawn")
	}
}

// Every state fits an 80×24 console; where the logo would not fit, the
// one-line "YouEye" takes its place.
func TestApplianceConsoleFitsEightyByTwentyFour(t *testing.T) {
	keepBy := time.Now().Add(4 * time.Minute)
	full := applianceConsoleSnapshot{
		Release: "0.9.0", Slot: "A", Complete: true, IPv4Address: "192.168.1.24", Domain: "box.example.test",
		NetworkPhase: "ready", NetworkDetail: "Address 192.168.1.24 from DHCP", ConsolePasswordSSH: true, ConsoleRootPassword: true,
		OverlayArtifact: "devart-b-1787209999-001", OverlayCommit: "0123456789abcdef0123456789abcdef01234567",
		OwnerResetCode: "ABCDE-FGHJK", NetworkChangeKeepBy: keepBy, ScreenOffAfter: 10,
	}
	states := map[string]applianceConsoleModel{
		"ready":      {kind: "physical", screen: &fakeScreen{vt: 1}, snapshot: applianceConsoleSnapshot{Complete: true, IPv4Address: "192.168.1.24", NetworkPhase: "ready"}},
		"everything": {kind: "physical", screen: &fakeScreen{vt: 1}, snapshot: full, err: strings.Repeat("The network check failed for a reason that takes a few lines. ", 3)},
		"attention": {kind: "physical", screen: &fakeScreen{vt: 1}, snapshot: applianceConsoleSnapshot{Stage: "needs_attention", Detail: "Disk", NetworkPhase: "needs_attention",
			NetworkDetail: "The box could not reach its gateway", OverlayArtifact: "devart", ConsolePasswordSSH: true}},
		"installing": {kind: "physical", screen: &fakeScreen{vt: 1}, snapshot: applianceConsoleSnapshot{Stage: "ui", Detail: "Installing the YouEye UI", IPv4Address: "192.168.1.24",
			CAFingerprint: strings.TrimSuffix(strings.Repeat("AB:", 32), ":"), Domain: "box.example.test", OverlayArtifact: "devart", ConsolePasswordSSH: true}},
		"unclaimed": {kind: "physical", screen: &fakeScreen{vt: 1}, snapshot: applianceConsoleSnapshot{Complete: true, ConsoleUnclaimed: true, IPv4Address: "192.168.1.24",
			CAFingerprint: strings.TrimSuffix(strings.Repeat("AB:", 32), ":"), OverlayArtifact: "devart-b-1787209999-001", OverlayCommit: "0123456789abcdef",
			NetworkPhase: "ready", NetworkDetail: "Address 192.168.1.24 from DHCP", ConsolePasswordSSH: true}, err: "network setup failed"},
		"unfinished": {kind: "physical", screen: &fakeScreen{vt: 1}, snapshot: applianceConsoleSnapshot{Complete: true, SetupUnfinished: true, IPv4Address: "192.168.100.240", LocalName: "youeye-2.local",
			CAFingerprint: strings.TrimSuffix(strings.Repeat("AB:", 32), ":"), OverlayArtifact: "devart-b-1787209999-001", OverlayCommit: "0123456789abcdef", Domain: "box.example.test",
			NetworkPhase: "ready", NetworkDetail: "Address 192.168.1.24 from DHCP", ConsolePasswordSSH: true}, err: "network setup failed"},
		"serial": {kind: "serial", snapshot: full},
	}
	for name, model := range states {
		model.width, model.height = 80, 24
		view := model.View()
		lines := plainConsole(view)
		if len(lines) > 24 {
			t.Errorf("%s: %d lines at 80×24:\n%s", name, len(lines), strings.Join(lines, "\n"))
		}
		for _, line := range lines {
			if len([]rune(line)) > 80 {
				t.Errorf("%s: line wider than 80: %q", name, line)
			}
		}
		text := strings.Join(lines, "\n")
		if name == "everything" {
			for _, want := range []string{"Owner password reset code: ABCDE-FGHJK", "Server      https://box.example.test/", "Password SSH on",
				"Development unsigned Installer", "Network change: keep it in Settings or with youeye network keep within", "S  Screen off"} {
				if !strings.Contains(text, want) {
					t.Errorf("everything: %q missing:\n%s", want, text)
				}
			}
		}
		if name == "ready" && !strings.Contains(text, strings.TrimRight(consoleWordmarkLines()[2], " ")) {
			t.Errorf("ready: the logo should fit:\n%s", text)
		}
	}
}

type fakeScreen struct {
	blanked bool
	vt      int
	blanks  int
	unblank int
}

func (s *fakeScreen) Blank() error           { s.blanked = true; s.blanks++; return nil }
func (s *fakeScreen) Unblank() error         { s.blanked = false; s.unblank++; return nil }
func (s *fakeScreen) Blanked() (bool, error) { return s.blanked, nil }
func (s *fakeScreen) ActiveVT() (int, error) { return s.vt, nil }

type fakeClock struct{ now time.Time }

func (c *fakeClock) Now() time.Time { return c.now }

func screenModel(t *testing.T, snapshot applianceConsoleSnapshot) (applianceConsoleModel, *fakeScreen, *fakeClock) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("YOUEYE_CONSOLE_STATE_ROOT", root)
	t.Setenv("YOUEYE_CONSOLE_RUN_DIR", root+"/run")
	t.Setenv("YOUEYE_CONSOLE_DEVELOPMENT_OVERLAY", root+"/none.json")
	screen := &fakeScreen{vt: 1, blanked: true}
	clock := &fakeClock{now: time.Date(2026, 12, 13, 10, 0, 0, 0, time.UTC)}
	model := newApplianceConsoleModel("physical", screen, 1)
	if screen.blanked || screen.unblank != 1 {
		t.Fatal("the console must turn the screen on at start")
	}
	model.now, model.lid = clock.Now, nil
	model.idleSince = clock.now
	model.snapshot = snapshot
	return model, screen, clock
}

// tickWith runs one snapshot tick with the given snapshot (the real tick reads
// the State files; the test sets them directly).
func tickWith(model applianceConsoleModel, snapshot applianceConsoleSnapshot) applianceConsoleModel {
	previous := model.snapshot
	model.snapshot = snapshot
	model, _ = model.screenCheck(previous)
	return model
}

func readySnapshot(minutes int) applianceConsoleSnapshot {
	return applianceConsoleSnapshot{Complete: true, IPv4Address: "192.168.1.24", NetworkPhase: "ready", ScreenOffAfter: minutes}
}

func TestConsoleScreenTurnsOffOnlyWhenReadyAfterTheSetMinutes(t *testing.T) {
	model, screen, clock := screenModel(t, readySnapshot(10))
	clock.now = clock.now.Add(9*time.Minute + 59*time.Second)
	if model = tickWith(model, readySnapshot(10)); screen.blanked {
		t.Fatal("blanked before 10 minutes")
	}
	clock.now = clock.now.Add(time.Second)
	if model = tickWith(model, readySnapshot(10)); !screen.blanked || !model.blanked {
		t.Fatal("not blanked after 10 minutes in Ready")
	}

	// A key restarts the timer.
	model, screen, clock = screenModel(t, readySnapshot(5))
	clock.now = clock.now.Add(4 * time.Minute)
	updated, _ := model.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'x'}})
	model = updated.(applianceConsoleModel)
	clock.now = clock.now.Add(4 * time.Minute)
	if model = tickWith(model, readySnapshot(5)); screen.blanked {
		t.Fatal("a key did not restart the timer")
	}
	clock.now = clock.now.Add(time.Minute)
	if model = tickWith(model, readySnapshot(5)); !screen.blanked {
		t.Fatal("not blanked 5 minutes after the last key")
	}

	never := map[string]applianceConsoleSnapshot{
		"never":      readySnapshot(0),
		"reset code": func() applianceConsoleSnapshot { s := readySnapshot(1); s.OwnerResetCode = "ABCDE-FGHJK"; return s }(),
		"attention":  func() applianceConsoleSnapshot { s := readySnapshot(1); s.NetworkPhase = "needs_attention"; return s }(),
		"stage":      func() applianceConsoleSnapshot { s := readySnapshot(1); s.Stage = "needs_attention"; return s }(),
		"unclaimed":  func() applianceConsoleSnapshot { s := readySnapshot(1); s.ConsoleUnclaimed = true; return s }(),
		"unfinished": func() applianceConsoleSnapshot { s := readySnapshot(1); s.SetupUnfinished = true; return s }(),
		"installing": {IPv4Address: "192.168.1.24", Stage: "ui", ScreenOffAfter: 1},
		"change": func() applianceConsoleSnapshot {
			s := readySnapshot(1)
			s.NetworkChangeKeepBy = clock.now.Add(time.Hour)
			return s
		}(),
	}
	for name, snapshot := range never {
		model, screen, clock := screenModel(t, snapshot)
		for minute := 0; minute < 90; minute++ {
			clock.now = clock.now.Add(time.Minute)
			model = tickWith(model, snapshot)
		}
		if screen.blanked {
			t.Errorf("%s: the screen turned off", name)
		}
	}

	// S turns it off before setup is finished too, and it stays off. The timer
	// starts when setup is finished.
	unfinished := readySnapshot(10)
	unfinished.SetupUnfinished = true
	model, screen, clock = screenModel(t, unfinished)
	updated, _ = model.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'s'}})
	if model = tickWith(updated.(applianceConsoleModel), unfinished); !screen.blanked {
		t.Fatal("S must turn the screen off before setup is finished")
	}
	updated, _ = model.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'x'}})
	clock.now = clock.now.Add(time.Hour)
	model = tickWith(updated.(applianceConsoleModel), unfinished)
	clock.now = clock.now.Add(9 * time.Minute)
	if model = tickWith(model, readySnapshot(10)); screen.blanked {
		t.Fatal("the timer must start when setup is finished")
	}
	clock.now = clock.now.Add(time.Minute)
	if tickWith(model, readySnapshot(10)); !screen.blanked {
		t.Fatal("not blanked 10 minutes after setup was finished")
	}

	// Ready again after attention: the timer starts from then, not from the start.
	model, screen, clock = screenModel(t, readySnapshot(1))
	attention := readySnapshot(1)
	attention.Stage = "needs_attention"
	clock.now = clock.now.Add(30 * time.Minute)
	model = tickWith(model, attention)
	clock.now = clock.now.Add(30 * time.Second)
	if model = tickWith(model, readySnapshot(1)); screen.blanked {
		t.Fatal("blanked at once when Ready came back")
	}
	// Running network setup keeps the screen on.
	model.running = true
	clock.now = clock.now.Add(10 * time.Minute)
	if model = tickWith(model, readySnapshot(1)); screen.blanked {
		t.Fatal("blanked while network setup ran")
	}
	// Another VT shown: no blank.
	model.running = false
	screen.vt = 2
	clock.now = clock.now.Add(10 * time.Minute)
	if model = tickWith(model, readySnapshot(1)); screen.blanked {
		t.Fatal("blanked while tty2 was shown")
	}
}

func TestConsoleScreenSKeyAndWaking(t *testing.T) {
	states := []applianceConsoleSnapshot{
		readySnapshot(10), readySnapshot(0), {Stage: "ui", IPv4Address: "192.168.1.24"}, {Stage: "needs_attention"},
		{Complete: true, ConsoleUnclaimed: true, IPv4Address: "192.168.1.24"},
		func() applianceConsoleSnapshot { s := readySnapshot(10); s.OwnerResetCode = "ABCDE-FGHJK"; return s }(),
	}
	press := func(model applianceConsoleModel, key rune) (applianceConsoleModel, tea.Cmd) {
		updated, command := model.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{key}})
		return updated.(applianceConsoleModel), command
	}
	for index, snapshot := range states {
		model, screen, _ := screenModel(t, snapshot)
		if !strings.Contains(model.View(), "S  Screen off (any key turns it back on)") {
			t.Errorf("state %d: no S line", index)
		}
		model, command := press(model, 's')
		if !screen.blanked || command == nil {
			t.Fatalf("state %d: S did not turn the screen off at once", index)
		}
		// The waking key does nothing else: N does not open network setup.
		model.snapshot.ConsoleUnclaimed, model.snapshot.ConsoleRootPassword = true, false
		model, command = press(model, 'n')
		if screen.blanked || model.blanked || command != nil || model.running {
			t.Fatalf("state %d: N while off must only turn the screen on", index)
		}
	}

	// A switch to another VT turns it back on.
	model, screen, _ := screenModel(t, readySnapshot(10))
	model, _ = press(model, 'S')
	screen.vt = 2
	updated, command := model.Update(screenTick{blank: model.blanks})
	model = updated.(applianceConsoleModel)
	if screen.blanked || model.blanked || command != nil {
		t.Fatal("a VT switch did not turn the screen on")
	}
	// A stale poll from an earlier blank does nothing.
	screen.vt = 1
	model, _ = press(model, 's')
	updated, command = model.Update(screenTick{blank: model.blanks - 1})
	if command != nil || !updated.(applianceConsoleModel).blanked {
		t.Fatal("a stale screen poll acted")
	}
	// Something to see turns it back on: an owner reset code, attention.
	model = updated.(applianceConsoleModel)
	withCode := readySnapshot(10)
	withCode.OwnerResetCode = "ABCDE-FGHJK"
	if model = tickWith(model, withCode); screen.blanked {
		t.Fatal("an owner reset code did not turn the screen on")
	}
	model, _ = press(model, 's')
	attention := withCode
	attention.NetworkPhase = "needs_attention"
	if model = tickWith(model, attention); screen.blanked {
		t.Fatal("needs attention did not turn the screen on")
	}
	// A finished box that is set up again: its page and QR code are to be seen.
	model = tickWith(model, readySnapshot(10))
	model, _ = press(model, 's')
	again := readySnapshot(10)
	again.SetupUnfinished = true
	if model = tickWith(model, again); screen.blanked {
		t.Fatal("setup beginning again did not turn the screen on")
	}
	// S during setup keeps it off.
	model, _ = press(model, 's')
	if tickWith(model, again); !screen.blanked {
		t.Fatal("S during setup did not keep the screen off")
	}
}

func TestConsoleScreenSerialNeverBlanks(t *testing.T) {
	screen := &fakeScreen{vt: 1}
	t.Setenv("YOUEYE_CONSOLE_STATE_ROOT", t.TempDir())
	model := newApplianceConsoleModel("serial", screen, 1)
	model.snapshot = readySnapshot(1)
	if strings.Contains(model.View(), "Screen off") {
		t.Fatal("the serial console shows the S line")
	}
	updated, _ := model.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'s'}})
	model = updated.(applianceConsoleModel)
	model.now = func() time.Time { return time.Now().Add(time.Hour) }
	model = tickWith(model, readySnapshot(1))
	if screen.blanked || screen.blanks != 0 || screen.unblank != 0 {
		t.Fatal("the serial console touched the screen")
	}
}

func TestConsoleScreenSettingFromTheRecord(t *testing.T) {
	root := t.TempDir()
	t.Setenv("YOUEYE_CONSOLE_STATE_ROOT", root)
	t.Setenv("YOUEYE_CONSOLE_RUN_DIR", root+"/run")
	if err := os.MkdirAll(root+"/bootstrap", 0o700); err != nil {
		t.Fatal(err)
	}
	for raw, want := range map[string]int{
		`{"schema":"youeye.console-access.v1"}`:                                10,
		`{"schema":"youeye.console-access.v1","screen_off_after_minutes":0}`:   0,
		`{"schema":"youeye.console-access.v1","screen_off_after_minutes":30}`:  30,
		`{"schema":"youeye.console-access.v1","screen_off_after_minutes":7}`:   10,
		`{"schema":"youeye.console-access.v1","screen_off_after_minutes":-1}`:  10,
		`{"schema":"youeye.console-access.v1","screen_off_after_minutes":"5"}`: 10,
	} {
		if err := os.WriteFile(root+"/bootstrap/console-access.json", []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := readApplianceConsoleSnapshot().ScreenOffAfter; got != want {
			t.Errorf("%s: %d, want %d", raw, got, want)
		}
	}
	if got := readApplianceConsoleSnapshot(); got.NetworkChangeWaiting() {
		t.Fatal("no change record, yet waiting")
	}
	keepBy := time.Now().Add(3 * time.Minute).UTC().Format(time.RFC3339)
	for raw, waiting := range map[string]bool{
		`{"schema":"youeye.network-change.v1","phase":"waiting_keep","keep_by":"` + keepBy + `"}`: true,
		`{"schema":"youeye.network-change.v1","phase":"kept","keep_by":"` + keepBy + `"}`:         false,
		`{"schema":"youeye.network-change.v2","phase":"waiting_keep","keep_by":"` + keepBy + `"}`: false,
	} {
		if err := os.WriteFile(root+"/bootstrap/network-change.json", []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := readApplianceConsoleSnapshot().NetworkChangeWaiting(); got != waiting {
			t.Errorf("%s: waiting %v", raw, got)
		}
	}
}

// A screen something else turned back on (the kernel, another program) is on
// for the model too: the next key is an ordinary key, never swallowed.
func TestConsoleScreenFollowsTheKernelBackOn(t *testing.T) {
	model, screen, _ := screenModel(t, readySnapshot(10))
	updated, _ := model.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'s'}})
	model = updated.(applianceConsoleModel)
	if !model.blanked || !screen.blanked {
		t.Fatal("S did not turn the screen off")
	}
	screen.blanked = false
	if model = tickWith(model, readySnapshot(10)); model.blanked {
		t.Fatal("the model still thinks the screen is off")
	}
}

// Without a VT to blank (stdin is not one) the console offers no S.
func TestConsoleOffersNoScreenOffWithoutAScreen(t *testing.T) {
	model := applianceConsoleModel{kind: "physical", width: 80, height: 24, snapshot: readySnapshot(10)}
	if strings.Contains(model.View(), "Screen off") {
		t.Fatal("S offered without a screen")
	}
}
