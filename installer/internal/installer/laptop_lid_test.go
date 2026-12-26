package installer

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	tea "github.com/charmbracelet/bubbletea"
)

func putLidFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func fakeLaptopLid(t *testing.T) (*laptopLid, *fakeClock, *uint64, *error) {
	t.Helper()
	root := t.TempDir()
	clock := &fakeClock{now: time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)}
	state, fails := new(uint64), new(error)
	lid := &laptopLid{devices: root + "/dev", classes: root + "/input", connectors: root + "/drm", now: clock.Now,
		switches: func(int) (uint64, error) { return *state, *fails }}
	t.Cleanup(lid.close)
	return lid, clock, state, fails
}

func (lid *laptopLid) put(t *testing.T, event, switches string) {
	t.Helper()
	putLidFile(t, filepath.Join(lid.devices, event), "")
	putLidFile(t, filepath.Join(lid.classes, event, "device/capabilities/sw"), switches+"\n")
}

func TestLaptopLidSwitch(t *testing.T) {
	lid, clock, state, fails := fakeLaptopLid(t)
	*state = 1
	putLidFile(t, filepath.Join(lid.connectors, "card1-eDP-1", "status"), "connected\n")
	// A keyboard, a headphone socket, and a device whose mask has two words.
	lid.put(t, "event0", "0")
	lid.put(t, "event1", "4")
	lid.put(t, "event2", "1 0")
	if lid.dark(false) {
		t.Fatal("a box without a lid is shut")
	}
	// Its driver loads: seen soon, without looking all the time.
	lid.put(t, "event3", "1")
	clock.now = clock.now.Add(time.Second)
	if lid.dark(false) {
		t.Fatal("it looks for a lid all the time")
	}
	clock.now = clock.now.Add(time.Second)
	if !lid.dark(false) || len(lid.open) != 1 {
		t.Fatalf("the shut lid is not seen (%d switches)", len(lid.open))
	}
	*state = 2 // tablet mode, not the lid
	if lid.dark(false) {
		t.Fatal("open, yet shut")
	}
	*state, *fails = 1, errors.New("no such device")
	if lid.dark(false) || len(lid.open) != 0 {
		t.Fatal("a lid that can't be read counts as shut")
	}
	*fails = nil
	clock.now = clock.now.Add(laptopLidSearch)
	if !lid.dark(false) {
		t.Fatal("the lid that came back is not seen")
	}
}

func TestLaptopLidMonitors(t *testing.T) {
	lid, clock, state, _ := fakeLaptopLid(t)
	lid.put(t, "event3", "1")
	*state = 1
	if lid.dark(false) {
		t.Fatal("no driver says what is plugged in: the picture may be on a monitor")
	}
	clock.now = clock.now.Add(time.Hour)
	for _, own := range []string{"card1-eDP-1", "card1-LVDS-1", "card1-DSI-1", "card0-Virtual-1", "card0-Unknown-1", "card1-Writeback-1"} {
		putLidFile(t, filepath.Join(lid.connectors, own, "status"), "connected\n")
	}
	for _, outside := range []string{"card1-HDMI-A-1", "card1-DP-2", "card1-VGA-1", "card0-DVI-I-1", "card2-DVI-D-1", "card1-TV-1"} {
		path := filepath.Join(lid.connectors, outside, "status")
		putLidFile(t, path, "disconnected\n")
		if !lid.dark(false) {
			t.Fatalf("%s: nothing is plugged in there", outside)
		}
		putLidFile(t, path, "connected\n")
		if lid.dark(false) {
			t.Fatalf("%s: the outside monitor does not count", outside)
		}
		putLidFile(t, path, "unknown\n")
	}
	if !lid.dark(false) {
		t.Fatal("no monitor is left")
	}
}

// boxStates are what the box's screen can show while its lid is shut.
func lidStates() map[string]applianceConsoleSnapshot {
	never, attention, reset, unclaimed := boxReady(), boxReady(), boxReady(), boxReady()
	never.ScreenOffAfter = 0
	attention.Stage = "needs_attention"
	reset.OwnerResetCode = "ABCDE-FGHJK"
	unclaimed.ConsoleUnclaimed = true
	return map[string]applianceConsoleSnapshot{"ready": boxReady(), "never": never, "attention": attention, "reset code": reset,
		"setup": unclaimed, "installing": {Stage: "ui", IPv4Address: "192.168.1.24"}, "stopped": {Stage: "needs_attention"}}
}

func startLidTest(t *testing.T) (*boxScreenTest, *bool) {
	t.Helper()
	test, shut := startBoxScreen(t), new(bool)
	test.screen.console.lid = func(bool) bool { return *shut }
	return test, shut
}

func TestBoxScreenLidShut(t *testing.T) {
	for name, snapshot := range lidStates() {
		test, shut := startLidTest(t)
		if name != "installing" {
			test.screen.answer(true)
		}
		test.state(snapshot)
		*shut = true
		test.pass(boxScreenCheck)
		if !test.console.blanked {
			t.Fatalf("%s: the screen is on", name)
		}
		// Neither a key, nor news, nor another console, nor a program that turns it on.
		test.screen.key("x")
		news := snapshot
		news.OwnerResetCode, news.NetworkPhase = "FGHJK-ABCDE", "needs_attention"
		test.state(news)
		test.console.vt = 2
		test.pass(time.Second)
		test.console.vt = 1
		if test.console.blanked != true || test.console.blanks != 1 {
			t.Fatalf("%s: the screen came on (turned off %d times)", name, test.console.blanks)
		}
		test.console.blanked = false
		test.pass(time.Second)
		if !test.console.blanked {
			t.Fatalf("%s: something else turned it on for good", name)
		}
		test.state(snapshot)
		*shut = false
		test.pass(boxScreenCheck)
		if test.console.blanked || test.screen.console.blanked {
			t.Fatalf("%s: the lid is open and the screen is off", name)
		}
		test.display.intact(t)
	}

	// The minutes start when the lid is opened; it wakes a screen that was off before too.
	test, shut := startLidTest(t)
	test.screen.answer(true)
	test.state(boxReady())
	test.pass(11 * time.Minute)
	if !test.console.blanked {
		t.Fatal("not off after its minutes")
	}
	*shut = true
	test.pass(time.Hour)
	*shut = false
	test.pass(9 * time.Minute)
	if test.console.blanked {
		t.Fatal("opening the lid did not turn it on for its minutes")
	}
	test.pass(2 * time.Minute)
	if !test.console.blanked {
		t.Fatal("still on")
	}
}

// From the first moment of a start: the eye never shows, and the box goes on.
func TestBoxScreenLidThroughARestart(t *testing.T) {
	test, shut := startLidTest(t)
	*shut = true
	test.pass(3 * time.Second)
	if !test.console.blanked || test.display.shows != 0 {
		t.Fatalf("the eye was painted %d times", test.display.shows)
	}
	test.screen.answer(true)
	test.state(boxReady())
	test.screen.leave()
	if !test.console.blanked || test.display.shows != 0 {
		t.Fatal("stopping lit the screen")
	}
	*shut = false
	test.pass(boxScreenCheck)
	if test.console.blanked || !test.showsMain() {
		t.Fatal("opened: the main page isn't there")
	}
}

func TestBoxScreenLidKeys(t *testing.T) {
	test, shut := startLidTest(t)
	test.spine()
	unclaimed := boxReady()
	unclaimed.ConsoleUnclaimed = true
	test.screen.answer(true)
	test.state(unclaimed)
	*shut = true
	test.tick()
	if action := test.screen.key("n"); action != consoleNothing || test.screen.network != nil {
		t.Fatal("a key opened the network page of a shut laptop")
	}
	*shut = false
	test.tick()
	if test.screen.key("n"); test.screen.network == nil {
		t.Fatal("N does nothing once it is open")
	}
	// The page stays, dark, and hears no key.
	*shut = true
	test.tick()
	if test.screen.key("\x1b"); !test.console.blanked || test.screen.network == nil {
		t.Fatal("a key reached the page, or it is lit")
	}
}

func TestBoxScreenLidWithAMonitor(t *testing.T) {
	test := startBoxScreen(t)
	lid, _, state, _ := fakeLaptopLid(t)
	lid.put(t, "event3", "1")
	monitor := filepath.Join(lid.connectors, "card1-HDMI-A-1", "status")
	putLidFile(t, monitor, "connected\n")
	*state = 1
	lid.now, test.screen.console.lid = test.clock.Now, lid.dark
	test.screen.answer(true)
	test.state(boxReady())
	test.pass(9 * time.Minute)
	if test.console.blanked {
		t.Fatal("the lid counts although a monitor is there")
	}
	test.pass(2 * time.Minute)
	if !test.console.blanked {
		t.Fatal("the minutes do not count with a monitor")
	}
	if test.screen.key("x"); test.console.blanked {
		t.Fatal("a key does not wake the monitor")
	}
	test.pass(time.Minute)
	putLidFile(t, monitor, "disconnected\n")
	test.pass(boxScreenCheck)
	if !test.console.blanked {
		t.Fatal("pulled: the shut laptop's own screen is on")
	}
	putLidFile(t, monitor, "connected\n")
	test.pass(boxScreenCheck)
	if test.console.blanked {
		t.Fatal("plugged in: the monitor is dark")
	}

	// Asleep, it reads as unplugged, again and again: it stays asleep, and a key wakes it.
	test.pass(11 * time.Minute)
	for _, status := range []string{"disconnected\n", "connected\n", "disconnected\n"} {
		putLidFile(t, monitor, status)
		if test.pass(time.Minute); !test.console.blanked {
			t.Fatal("the sleeping monitor came on by itself")
		}
	}
	test.screen.key("x")
	test.pass(3 * time.Second)
	if test.console.blanked {
		t.Fatal("a key does not wake the sleeping monitor")
	}
	putLidFile(t, monitor, "connected\n")
	if test.pass(time.Minute); test.console.blanked {
		t.Fatal("the monitor that woke went dark")
	}
	// Pulled while it slept: a key lights the laptop's own screen only for a moment.
	test.pass(10 * time.Minute)
	putLidFile(t, monitor, "disconnected\n")
	test.pass(time.Minute)
	test.screen.key("x")
	if test.pass(laptopLidWake + time.Second); !test.console.blanked {
		t.Fatal("the shut laptop stays lit")
	}
}

// The text console follows the same rules.
func TestConsoleScreenLidShut(t *testing.T) {
	for name, snapshot := range lidStates() {
		model, screen, clock := screenModel(t, snapshot)
		shut := true
		model.lid = func(bool) bool { return shut }
		if model = tickWith(model, snapshot); !screen.blanked {
			t.Fatalf("%s: the screen is on", name)
		}
		updated, command := model.Update(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune{'n'}})
		if model = updated.(applianceConsoleModel); !screen.blanked || command != nil || model.running {
			t.Fatalf("%s: a key did something", name)
		}
		clock.now = clock.now.Add(time.Hour)
		screen.vt = 2
		if model = tickWith(model, snapshot); !screen.blanked {
			t.Fatalf("%s: another console turned it on", name)
		}
		screen.vt = 1
		shut = false
		if model = tickWith(model, snapshot); screen.blanked {
			t.Fatalf("%s: the lid is open and the screen is off", name)
		}
		if model = tickWith(model, snapshot); screen.blanked {
			t.Fatalf("%s: the minutes did not start anew", name)
		}
	}
}
