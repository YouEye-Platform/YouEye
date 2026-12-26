package installer

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
)

// screenBox is a box whose saved files, address and Wi-Fi a test sets.
type screenBox struct {
	t       *testing.T
	root    string
	address string
}

func newScreenBox(t *testing.T) *screenBox {
	t.Helper()
	box := &screenBox{t: t, root: t.TempDir()}
	t.Setenv("YOUEYE_CONSOLE_STATE_ROOT", box.root)
	t.Setenv("YOUEYE_CONSOLE_RUN_DIR", box.root+"/run")
	t.Setenv("YOUEYE_CONSOLE_DEVELOPMENT_OVERLAY", box.root+"/none.json")
	t.Setenv("YOUEYE_CONSOLE_BACKUP_LOCK", box.root+"/none.flock")
	t.Setenv("YOUEYE_CONSOLE_SETTINGS", box.root+"/youeye.yaml")
	t.Setenv("YOUEYE_CONSOLE_LOCAL_NAME", "")
	address, has, radio := consoleAddress, consoleHasWiFi, consoleRadio
	t.Cleanup(func() { consoleAddress, consoleHasWiFi, consoleRadio = address, has, radio })
	consoleAddress = func(string) (string, error) {
		if box.address == "" {
			return "", errors.New("no usable IPv4 address")
		}
		return box.address, nil
	}
	consoleHasWiFi = func() bool { return false }
	box.write("youeye.yaml", "domain: box.example.test\nsite_name: The Millers\n")
	box.write("bootstrap/console-access.json", `{"schema":"youeye.console-access.v1","claimed":true}`)
	return box
}

func (box *screenBox) write(name, text string) {
	box.t.Helper()
	file := filepath.Join(box.root, name)
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		box.t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
		box.t.Fatal(err)
	}
}

func (box *screenBox) page() (applianceConsoleSnapshot, string, string) {
	snapshot := readApplianceConsoleSnapshot()
	page := boxPage(snapshot, nil, true, "", time.Now())
	return snapshot, page.Heading, page.Address + "\n" + pageText(page)
}

const networkFailed = `{"schema":"youeye.bootstrap-network.v1","phase":"needs_attention","error_code":"source_unavailable","detail":"The selected HTTPS release source is unavailable; the previous network configuration was restored where available"}`

func (box *screenBox) everyday(name string) {
	box.t.Helper()
	snapshot, heading, text := box.page()
	if !consoleReady(snapshot) || heading != "" || !strings.Contains(text, "https://box.example.test") || strings.Contains(text, "Needs attention") {
		box.t.Errorf("%s: ready %v, heading %q in\n%s", name, consoleReady(snapshot), heading, text)
	}
}

// (1), (3) A box that is set up and has an address shows its everyday page,
// whatever the last network check said; without an address it says so.
func TestBoxScreenAfterAFailedNetworkCheck(t *testing.T) {
	box := newScreenBox(t)
	box.write("first-deploy/complete", "")
	box.write("bootstrap/network-status.json", networkFailed)
	box.address = "192.168.1.24"
	box.everyday("with an address")

	box.address = ""
	snapshot, heading, text := box.page()
	if consoleReady(snapshot) || heading != "The network needs attention" || !strings.Contains(text, "Press N") {
		t.Errorf("without an address: %q in\n%s", heading, text)
	}
	if !strings.Contains(text, "restored where available") {
		t.Errorf("what the check found is cut off:\n%s", text)
	}
	box.address = "192.168.1.30"
	box.everyday("the address is back")
}

// (2) The same on Wi-Fi, whose name stays in the text console.
func TestBoxScreenAfterAFailedWiFiCheck(t *testing.T) {
	box := newScreenBox(t)
	box.write("first-deploy/complete", "")
	box.write("bootstrap/"+wifi.ProfileName, `{"schema":"youeye.wifi.v1","adapter_mac":"02:00:00:00:00:09","ssid":"Mill","password":"correct horse"}`)
	if _, err := wifi.Load(filepath.Join(box.root, "bootstrap")); err != nil {
		t.Fatal(err)
	}
	box.write("bootstrap/wifi-status.json", networkFailed)
	state := "ready"
	consoleHasWiFi = func() bool { return true }
	consoleRadio = func(string) wifi.Result { return wifi.Result{State: state, Adapter: "wlan0"} }
	box.address = "192.168.1.24"
	box.everyday("with an address")
	if snapshot, _, _ := box.page(); snapshot.NetworkDetail != "Wi-Fi (Mill)" {
		t.Errorf("the network's line: %q", snapshot.NetworkDetail)
	}
	state = "association"
	if _, heading, text := box.page(); heading != "The network needs attention" || !strings.Contains(text, "Wi-Fi (Mill) The selected") {
		t.Errorf("without its Wi-Fi: %q in\n%s", heading, text)
	}
}

// (4) A first start that is not done keeps its own words.
func TestBoxScreenFirstStartKeepsItsWords(t *testing.T) {
	box := newScreenBox(t)
	box.write("bootstrap/network-status.json", networkFailed)
	box.write("first-deploy/progress.json", `{"state":"waiting","stage":"network","title":"No internet","detail":"The box can't reach the internet."}`)
	box.address = "192.168.1.24"
	if snapshot, heading, _ := box.page(); snapshot.NetworkPhase != "waiting" || heading != "No internet" {
		t.Errorf("waiting: %q, %q", snapshot.NetworkPhase, heading)
	}
	box.write("first-deploy/progress.json", `{"state":"running","stage":"ui","detail":"Installing"}`)
	if snapshot, heading, _ := box.page(); snapshot.NetworkPhase != "needs_attention" || heading != "The network needs attention" {
		t.Errorf("installing: %q, %q", snapshot.NetworkPhase, heading)
	}
}

// (5) Until setup is finished the page helps to go on with it; only a plain
// false in the settings says so.
func TestBoxScreenUntilSetupIsFinished(t *testing.T) {
	box := newScreenBox(t)
	box.write("first-deploy/complete", "")
	box.write("bootstrap/network-status.json", `{"schema":"youeye.bootstrap-network.v1","phase":"ready"}`)
	box.address = "192.168.1.24"
	const named = "domain: box.example.test\nsite_name: The Millers\n"
	for _, value := range []string{"false", "False", "false # until the last step"} {
		box.write("youeye.yaml", named+"setup_completed: "+value+"\n")
		snapshot, heading, text := box.page()
		if consoleReady(snapshot) || heading != "http://youeye.local" || !strings.Contains(text, "Setup is not finished") || strings.Contains(text, "https://box.example.test") {
			t.Errorf("setup_completed: %s: %q in\n%s", value, heading, text)
		}
	}
	for _, value := range []string{"true", `"false"`, "0", "no", "", "[false]", "{a: false}"} {
		box.write("youeye.yaml", named+"setup_completed: "+value+"\n")
		box.everyday("setup_completed: " + value)
	}
	box.write("youeye.yaml", named)
	box.everyday("no setup_completed")
	for name, change := range map[string]func(){
		"a damaged file": func() { box.write("youeye.yaml", "setup_completed: false\nsubdomains: [1") },
		"a missing file": func() {
			if err := os.Remove(filepath.Join(box.root, "youeye.yaml")); err != nil {
				t.Fatal(err)
			}
		},
	} {
		change()
		if snapshot, heading, text := box.page(); !consoleReady(snapshot) || heading != "" || !strings.Contains(text, "YouEye") {
			t.Errorf("%s: %q in\n%s", name, heading, text)
		}
	}
}

// (6) What the last network check found doesn't end the eye while the box may
// still be getting its address.
func TestBoxScreenKeepsTheEyeAfterAnOldFailedNetworkCheck(t *testing.T) {
	box := newScreenBox(t)
	box.write("first-deploy/complete", "")
	box.write("bootstrap/network-status.json", networkFailed)
	screen := startBoxScreen(t)
	// read takes readings, two seconds apart, and never allows the page.
	read := func(duration time.Duration) {
		t.Helper()
		for end := screen.clock.now.Add(duration); screen.clock.now.Before(end); {
			screen.state(readApplianceConsoleSnapshot())
			if heading := screen.screen.compose(screen.clock.now).Heading; heading != "" {
				t.Fatalf("after %v: %q", screen.clock.now.Sub(screen.screen.started), heading)
			}
			screen.pass(2 * time.Second)
		}
	}
	read(4 * time.Second)
	if screen.showsMain() {
		t.Fatal("an old failed check ended the eye")
	}
	box.address = "192.168.1.24"
	read(20 * time.Second)
	if screen.showsMain() {
		t.Fatal("the eye runs until the dashboard answers")
	}
	screen.screen.answer(true)
	screen.tick()
	if page := screen.screen.compose(screen.clock.now); !screen.showsMain() || page.Heading != "" || page.Address != "https://box.example.test" {
		t.Fatalf("the main page: %+v", page)
	}
	// Once it had an address, losing it counts at once.
	box.address = ""
	screen.state(readApplianceConsoleSnapshot())
	if heading := screen.screen.compose(screen.clock.now).Heading; heading != "The network needs attention" {
		t.Fatalf("the cable was pulled: %q", heading)
	}

	// No address for a minute: the page comes, and nothing else before it.
	screen = startBoxScreen(t)
	read(58 * time.Second)
	if screen.showsMain() {
		t.Fatal("under a minute without an address")
	}
	screen.clock.now = screen.screen.started.Add(boxScreenNoAddress)
	screen.tick()
	if heading := screen.screen.page.Heading; !screen.showsMain() || heading != "The network needs attention" {
		t.Fatalf("a minute without an address: %q", heading)
	}
	screen.state(readApplianceConsoleSnapshot())
	if heading := screen.screen.compose(screen.clock.now).Heading; heading != "The network needs attention" {
		t.Fatalf("the next reading: %q", heading)
	}

	// A box in setup, and a change that waits for Keep, say it at once.
	for name, change := range map[string]func(*applianceConsoleSnapshot){
		"installing":     func(s *applianceConsoleSnapshot) { s.Complete = false },
		"in setup":       func(s *applianceConsoleSnapshot) { s.SetupUnfinished = true },
		"not claimed":    func(s *applianceConsoleSnapshot) { s.ConsoleUnclaimed = true },
		"change waiting": func(s *applianceConsoleSnapshot) { s.NetworkChangeKeepBy = screen.clock.now.Add(time.Minute) },
	} {
		snapshot := readApplianceConsoleSnapshot()
		change(&snapshot)
		screen := startBoxScreen(t)
		screen.state(snapshot)
		if heading := screen.screen.compose(screen.clock.now).Heading; !screen.showsMain() || heading != "The network needs attention" {
			t.Errorf("%s: %q", name, heading)
		}
	}
}
