package installer

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
)

func fixtureLink(t *testing.T, problem string) *liveLink {
	return &liveLink{scan: func(context.Context) wifi.Result {
		if problem == "blocked" {
			return wifi.Result{State: "blocked"}
		}
		return wifi.Result{State: "ready", Networks: []wifi.Network{{SSID: "Home", Security: "WPA3", Signal: -42}}}
	}, join: func(ctx context.Context, c wifi.Credentials, phase func(string)) (string, error) {
		if err := c.Validate(); err != nil {
			return "", err
		}
		phase("joining")
		if problem == "association" || problem == "blocked" {
			return "", errors.New(wifi.Reason(problem))
		}
		phase("dhcp")
		if problem == "dhcp" {
			return "", errors.New(wifi.Reason(problem))
		}
		return "wlan0", nil
	}, reset: func() error { return nil }}
}

// noCable pulls every cable of the harness's machine.
func noCable(t *testing.T) {
	previous := readAdapterCarrier
	readAdapterCarrier = func(string) bool { return false }
	t.Cleanup(func() { readAdapterCarrier = previous })
}

func TestWiFiGraphical(t *testing.T) {
	for _, problem := range []string{"blocked", "association", "dhcp", ""} {
		t.Run("web-"+problem, func(t *testing.T) {
			h := newServeHarness(t)
			h.server.inventory.link = fixtureLink(t, problem)
			c := applianceChoices{Disk: "/dev/vda", Network: "wifi", WiFiSSID: "Home", Channel: "stable"}
			install := func(confirm bool) int {
				s, _ := h.post("/api/install", serveInstallRequest{Choices: c, EraseConfirmed: confirm})
				return s
			}
			if install(true) != 422 {
				t.Fatal("no selection accepted")
			}
			action := func(a string) int {
				s, data := h.post("/api/wifi", wifiAction{Action: a, Credentials: wifi.Credentials{SSID: "Home", Password: "fixture-only"}})
				raw, _ := json.Marshal(data)
				if strings.Contains(string(raw), "fixture-only") {
					t.Fatal("credential in response")
				}
				return s
			}
			if action("scan") != 200 {
				t.Fatal("scan")
			}
			joined := action("join") == 200
			if joined != (problem == "") || install(false) != 422 || len(h.started) > 0 {
				t.Fatal("bad stage or premature write")
			}
			if !joined {
				if install(true) != 422 {
					t.Fatal("failure bypassed")
				}
				// The failed attempt put the ports back by itself.
				c.Network = "dhcp"
			} else if action("scan") != 200 {
				t.Fatal("looking again while joined")
			}
			if install(true) != 202 {
				t.Fatal("confirmed install refused")
			}
			cfg := <-h.started
			if (cfg.wifiInterface != "") != joined {
				t.Fatal("wrong transport")
			}
			raw, _ := os.ReadFile(h.server.answerPath)
			if strings.Contains(string(raw), "fixture-only") || strings.Contains(string(raw), "Home") {
				t.Fatal("Wi-Fi secret in answer")
			}
			h.engine <- engineMsg{Done: true}
		})
	}
}

// textWiFi drives the text installer; a running radio action finishes at once.
type textWiFi struct {
	t *testing.T
	w applianceWizardModel
}

func newTextWiFi(t *testing.T, problem string) *textWiFi {
	h := newServeHarness(t)
	noCable(t)
	w := h.server.inventory
	w.adapters, _ = discoverApplianceNetworkAdapters()
	w.link = fixtureLink(t, problem)
	w.answerPath = filepath.Join(t.TempDir(), "answer.json")
	w.stage = applianceWizardTarget
	return &textWiFi{t: t, w: w}
}

func (x *textWiFi) send(key tea.KeyMsg) {
	var cmd tea.Cmd
	x.w, cmd = x.w.Update(key)
	x.finish(cmd)
}

// finish lets a running radio action, and the look that follows it, answer.
func (x *textWiFi) finish(cmd tea.Cmd) {
	for x.w.wireless.busy && cmd != nil {
		x.w, cmd = x.w.Update(cmd().(tea.BatchMsg)[0]())
	}
	if cmd != nil && x.w.stage == applianceWizardWiFi && x.w.endLook != nil && !x.w.wireless.editing && len(x.w.wireless.list) == 0 && x.w.network != "wifi" {
		x.w, _ = x.w.Update(cmd())
	}
}
func (x *textWiFi) key(kinds ...tea.KeyType) {
	for _, kind := range kinds {
		x.send(tea.KeyMsg{Type: kind})
	}
}
func (x *textWiFi) text(v string) { x.send(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(v)}) }
func (x *textWiFi) shows(want ...string) {
	x.t.Helper()
	view := x.w.View()
	for _, text := range want {
		if !strings.Contains(view, text) {
			x.t.Fatalf("missing %q:\n%s", text, view)
		}
	}
}

func TestWiFiText(t *testing.T) {
	for _, problem := range []string{"blocked", "association", "dhcp", ""} {
		t.Run("text-"+problem, func(t *testing.T) {
			x := newTextWiFi(t, problem)
			x.shows("Step 1 of 3")
			x.key(tea.KeyEnter)
			if x.w.stage != applianceWizardWiFi {
				t.Fatalf("no Wi-Fi page without a cable: %v", x.w.stage)
			}
			x.shows("Step 2 of 3", "No network cable is plugged in.", "Continue without Wi-Fi")
			x.key(tea.KeyEnter)
			if problem == "blocked" {
				x.text("Home")
				x.key(tea.KeyEnter)
			}
			x.text("fixture-only")
			if strings.Contains(x.w.View(), "fixture-only") {
				t.Fatal("password visible")
			}
			x.key(tea.KeyEnter)
			if x.w.wireless.password.Value() != "" {
				t.Fatal("password retained")
			}
			if problem == "" {
				if x.w.stage != applianceWizardReview || x.w.network != "wifi" {
					t.Fatal("not joined", x.w.inputErr)
				}
				x.shows("Step 3 of 3")
				// Back: the page knows the joined network, and Continue keeps it.
				x.key(tea.KeyEsc)
				x.shows("Continue with Home", "Choose another network")
				x.key(tea.KeyEnter)
				x.shows("Step 3 of 3", "Wi-Fi (Home)")
				x.key(tea.KeyEnter, tea.KeyDown, tea.KeyEnter)
				if !x.w.done || x.w.config.wifiInterface != "wlan0" {
					t.Fatal("not installed over Wi-Fi", x.w.inputErr)
				}
				return
			}
			if x.w.stage != applianceWizardWiFi || x.w.inputErr == "" {
				t.Fatal("failure bypassed")
			}
			if problem == "blocked" {
				// The hidden name stays, and only its password is asked again.
				if !x.w.wireless.password.Focused() {
					t.Fatal("the password is not asked again")
				}
				x.shows("Network name", "Home")
				x.key(tea.KeyEsc)
			}
			x.key(tea.KeyDown, tea.KeyDown, tea.KeyDown, tea.KeyEnter)
			if x.w.stage != applianceWizardReview || x.w.network != "dhcp" {
				t.Fatalf("Continue without Wi-Fi: stage %v network %s %s", x.w.stage, x.w.network, x.w.inputErr)
			}
			x.shows("Set up later on the box's screen")
			x.key(tea.KeyEnter, tea.KeyDown, tea.KeyEnter)
			if !x.w.done || x.w.config.wifiInterface != "" {
				t.Fatal("not installed", x.w.inputErr)
			}
		})
	}
}

func TestACableMakesWiFiOptional(t *testing.T) {
	x := newTextWiFi(t, "")
	x.key(tea.KeyEnter)
	readAdapterCarrier = func(name string) bool { return name == "enp2s0" }
	adapters, err := discoverApplianceNetworkAdapters()
	x.w, _ = x.w.Update(portsMsg{adapters: adapters, err: err})
	x.shows("A network cable is plugged in, so Wi-Fi is optional.")
	// Back to the drive: with the cable in, the page is no step any more.
	x.key(tea.KeyEsc)
	x.shows("Step 1 of 2")
	x.key(tea.KeyEnter)
	if x.w.stage != applianceWizardReview {
		t.Fatalf("stage = %v", x.w.stage)
	}
	x.shows("Step 2 of 2", "Network cable")
	// Wi-Fi with a cable in, from Advanced options.
	x.text("a")
	x.key(tea.KeyDown, tea.KeyDown, tea.KeyDown, tea.KeyEnter)
	x.key(tea.KeyDown, tea.KeyDown, tea.KeyEnter)
	if x.w.stage != applianceWizardWiFi || strings.Contains(x.w.View(), "Step ") {
		t.Fatalf("advanced Wi-Fi:\n%s", x.w.View())
	}
	// Back is the network page it came from.
	x.key(tea.KeyEsc)
	if x.w.stage != applianceWizardNetwork {
		t.Fatalf("stage = %v", x.w.stage)
	}
	x.key(tea.KeyEnter, tea.KeyEnter)
	x.text("fixture-only")
	x.key(tea.KeyEnter)
	if x.w.stage != applianceWizardOptions {
		t.Fatalf("stage = %v %s", x.w.stage, x.w.inputErr)
	}
	x.shows("Wi-Fi (Home)")
	// And back to the cable: the Wi-Fi is left first.
	x.key(tea.KeyDown, tea.KeyDown, tea.KeyDown, tea.KeyEnter)
	x.key(tea.KeyUp, tea.KeyUp, tea.KeyEnter)
	if x.w.stage != applianceWizardOptions || x.w.network != "dhcp" || x.w.link.needsReset {
		t.Fatalf("stage %v network %s: %s", x.w.stage, x.w.network, x.w.inputErr)
	}
}

func TestWiFiEscEndsTheJoinThenLeaves(t *testing.T) {
	x := newTextWiFi(t, "")
	x.key(tea.KeyEnter, tea.KeyEnter)
	x.text("fixture-only")
	x.w, _ = x.w.Update(tea.KeyMsg{Type: tea.KeyEnter}) // the join keeps running
	if !x.w.wireless.busy {
		t.Fatal("no join")
	}
	x.key(tea.KeyEsc)
	if x.w.stage != applianceWizardWiFi || x.w.wireless.busy || x.w.network != "dhcp" {
		t.Fatalf("stage %v busy %v", x.w.stage, x.w.wireless.busy)
	}
	x.key(tea.KeyEsc)
	if x.w.stage != applianceWizardTarget {
		t.Fatalf("stage %v", x.w.stage)
	}
}

// slowScan is a link whose scan runs until it is ended.
func slowScan(t *testing.T) (link *liveLink, started chan struct{}, scans *atomic.Int32) {
	link, started, scans = fixtureLink(t, ""), make(chan struct{}, 8), new(atomic.Int32)
	link.scan = func(ctx context.Context) wifi.Result {
		scans.Add(1)
		started <- struct{}{}
		<-ctx.Done()
		return wifi.Result{State: "scan-failed"}
	}
	return link, started, scans
}

var homeCredentials = wifi.Credentials{SSID: "Home", Security: "WPA3", Password: "fixture-only"}

func TestAJoinAndAnInstallationEndTheLook(t *testing.T) {
	link, started, _ := slowScan(t)
	looked := make(chan wifi.Result, 2)
	look := func() {
		run := link.look(context.Background(), wifi.Network{})
		go func() { looked <- run() }()
	}
	look()
	<-started
	if second := link.look(context.Background(), wifi.Network{})(); second.State != "busy" {
		t.Fatalf("two scans at once: %+v", second)
	}
	_, join := link.begin(context.Background(), wifiAction{Action: "join", Credentials: homeCredentials})
	if reply := join(); reply.Error != "" {
		t.Fatal("join during a look: ", reply.Error)
	}
	if found := <-looked; found.State != "busy" {
		t.Fatalf("an ended look said %+v", found)
	}
	choices := applianceChoices{Network: "wifi", WiFiSSID: "Home", WiFiSecurity: "WPA3"}
	look()
	<-started
	var cfg installConfig
	if err := link.bind(choices, &cfg); err != nil || cfg.wifiInterface != "wlan0" {
		t.Fatalf("install during a look: %v", err)
	}
	<-looked
	if !link.radio.TryLock() {
		t.Fatal("the radio is still in use")
	}
}

func TestNoLookDuringAnAction(t *testing.T) {
	for _, action := range []string{"join", "ethernet"} {
		link, _, scans := slowScan(t)
		look := func() {
			if found := link.look(context.Background(), wifi.Network{})(); found.State != "busy" || scans.Load() != 0 {
				t.Errorf("a scan during %s: %+v", action, found)
			}
		}
		joinFixture := link.join
		link.join = func(ctx context.Context, c wifi.Credentials, phase func(string)) (string, error) {
			look()
			return joinFixture(ctx, c, phase)
		}
		link.reset = func() error { look(); return nil }
		g, run := link.begin(context.Background(), wifiAction{Action: action, Credentials: homeCredentials})
		look()
		if reply := run(); reply.Error != "" || g != link.generation {
			t.Fatalf("%s: %q, generation %d", action, reply.Error, link.generation)
		}
	}
}

// The page the look belongs to is gone: so is the scan.
func TestAnAbandonedLookEnds(t *testing.T) {
	link, started, _ := slowScan(t)
	ctx, leave := context.WithCancel(context.Background())
	run := link.look(ctx, wifi.Network{})
	go func() { <-started; leave() }()
	if found := run(); found.State != "busy" || link.looking != nil {
		t.Fatalf("%+v", found)
	}
}

func TestTheListIsRefreshedUnderTheCursor(t *testing.T) {
	x := newTextWiFi(t, "")
	home, cafe := wifi.Network{SSID: "Home", Security: "WPA3", Signal: -42}, wifi.Network{SSID: "Cafe", Security: "WPA2", Signal: -70}
	scans, air := 0, []wifi.Network{}
	x.w.link.scan = func(context.Context) wifi.Result {
		scans++
		if len(air) == 0 {
			return wifi.Result{State: "no-networks"}
		}
		return wifi.Result{State: "ready", Networks: air}
	}
	var cmd tea.Cmd
	x.w, cmd = x.w.Update(tea.KeyMsg{Type: tea.KeyEnter})
	x.shows("Looking for networks…", "Another network (hidden name)", "Continue without Wi-Fi")
	look := func() {
		t.Helper()
		x.w, _ = x.w.Update(cmd())
		x.w, cmd = x.w.Update(lookDue(x.w.lookSerial))
	}
	look()
	x.shows("No Wi-Fi networks found yet. Still looking…")
	air = []wifi.Network{home, cafe}
	look()
	if row := x.w.rowAtCursor(); !row.network.Same(home) {
		t.Fatalf("the first networks: cursor on %+v", row)
	}
	x.w, _ = x.w.Update(tea.KeyMsg{Type: tea.KeyDown})
	air = []wifi.Network{{SSID: "New", Security: "WPA2", Signal: -20}, cafe}
	for range 4 {
		look()
	}
	if row := x.w.rowAtCursor(); !row.network.Same(cafe) || strings.Contains(x.w.View(), "Home") {
		t.Fatalf("after Home left: cursor on %+v\n%s", row, x.w.View())
	}
	// Ten rounds while the password is typed: no scan, nothing lost.
	x.w, _ = x.w.Update(cmd())
	x.w, _ = x.w.Update(tea.KeyMsg{Type: tea.KeyEnter})
	before := scans
	for _, character := range "fixture-12" {
		x.text(string(character))
		x.w, cmd = x.w.Update(lookDue(x.w.lookSerial))
		if cmd == nil {
			t.Fatal("the list is not refreshed any more")
		}
	}
	if scans != before || x.w.wireless.password.Value() != "fixture-12" || !x.w.wireless.password.Focused() || x.w.wireless.ssid.Value() != "Cafe" {
		t.Fatalf("%d scans while typing, password %d characters", scans-before, len(x.w.wireless.password.Value()))
	}
	// Leaving the page ends it: a late tick starts nothing.
	due := lookDue(x.w.lookSerial)
	x.key(tea.KeyEsc, tea.KeyEsc)
	if x.w, cmd = x.w.Update(due); cmd != nil || x.w.stage != applianceWizardTarget || scans != before {
		t.Fatal("looking goes on after the page")
	}
}

// A look that began before the network was chosen drops it, and it failed: the
// network stays, what happened is said, and the next look is not hurried.
func TestAFailedLookKeepsTheChosenNetwork(t *testing.T) {
	x := newTextWiFi(t, "")
	x.key(tea.KeyEnter)
	home := x.w.rowAtCursor().network
	x.w, _ = x.w.Update(lookResult{serial: x.w.lookSerial, found: wifi.Result{State: "blocked", Networks: []wifi.Network{{SSID: "Cafe", Security: "WPA2", Signal: -70}}}})
	x.shows("Cafe", "Home", "Wi-Fi is switched off on this machine.")
	if row := x.w.rowAtCursor(); row.network != home {
		t.Fatalf("cursor on %+v, not %+v", row.network, home)
	}
	// Back on the page, the networks found before are there at once.
	x.key(tea.KeyEsc)
	x.w, _ = x.w.Update(tea.KeyMsg{Type: tea.KeyEnter})
	x.shows("Home")
	if strings.Contains(x.w.View(), "Looking for networks") {
		t.Fatal("the known networks are not enough")
	}
}

func TestABlockedAdapterIsLookedAtAgain(t *testing.T) {
	x := newTextWiFi(t, "blocked")
	x.key(tea.KeyEnter)
	x.shows("Wi-Fi is switched off on this machine.")
	x.w.link = fixtureLink(t, "")
	var cmd tea.Cmd
	x.w, cmd = x.w.Update(lookDue(x.w.lookSerial))
	x.w, _ = x.w.Update(cmd())
	x.shows("Home")
	if strings.Contains(x.w.View(), "switched off") {
		t.Fatal("still said to be switched off")
	}
}

func TestWiFiLateResult(t *testing.T) {
	link := fixtureLink(t, "")
	_, late := link.begin(context.Background(), wifiAction{Action: "join"})
	_, cancel := link.begin(context.Background(), wifiAction{Action: "ethernet"})
	if r := cancel(); r.Error != "" {
		t.Fatal(r.Error)
	}
	if r := late(); r.Error == "" || link.selected.name != "" {
		t.Fatal("late result accepted")
	}
}
func TestWiFiStateHandoff(t *testing.T) {
	root := t.TempDir()
	src, state := root+"/source", root+"/state"
	for _, dir := range []string{"usr/lib/youeye", "etc/ssh", "var/lib/systemd", "var/log"} {
		if err := os.MkdirAll(src+"/"+dir, 0755); err != nil {
			t.Fatal(err)
		}
	}
	assets := validCommandAssets()
	assets.WiFiPath = root + "/live"
	assets.ManifestPath = root + "/manifest"
	assets.AnswerPath = root + "/answer"
	for file, data := range map[string]string{src + wifi.Marker: "", assets.ManifestPath: "{}", assets.AnswerPath: `{"schema":"youeye.appliance.answer.v1","release_policy":{},"console_access":{}}`, assets.WiFiPath: `{"password":"fixture-only"}`} {
		if err := os.WriteFile(file, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	args := applianceStateInitArgs(assets)
	args[3], args[4] = src, state
	if strings.Contains(strings.Join(args, " "), "fixture-only") {
		t.Fatal("secret in argv")
	}
	if out, err := exec.Command("sh", args...).CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	dir := filepath.Join(state, "bootstrap")
	for file, mode := range map[string]os.FileMode{dir: 0700, dir + "/wifi.json": 0600, dir + "/network-profile.json": 0600} {
		info, err := os.Stat(file)
		if err != nil || info.Mode().Perm() != mode {
			t.Fatal("permissions", file, err)
		}
	}
	raw, _ := os.ReadFile(dir + "/wifi.json")
	if string(raw) != `{"password":"fixture-only"}` {
		t.Fatal("handoff")
	}
	raw, _ = os.ReadFile(dir + "/network-profile.json")
	var old localNetworkProfile
	if json.Unmarshal(raw, &old) != nil || validateLocalNetworkProfile(old) != nil || strings.Contains(string(raw), "fixture-only") {
		t.Fatal("legacy profile")
	}
}

func TestWiFiRequiresSuccessfulEthernetReset(t *testing.T) {
	l := fixtureLink(t, "")
	_, join := l.begin(context.Background(), wifiAction{Action: "join", Credentials: wifi.Credentials{SSID: "Home", Password: "fixture-only"}})
	if reply := join(); reply.Error != "" {
		t.Fatal(reply.Error)
	}
	wired := applianceChoices{Network: "dhcp"}
	for _, failure := range []bool{true, false} {
		l.reset = func() error {
			if failure {
				return errors.New("reset failed")
			}
			return nil
		}
		_, reset := l.begin(context.Background(), wifiAction{Action: "ethernet"})
		reset()
		if err := l.bind(wired, &installConfig{}); (err != nil) != failure {
			t.Fatal("wrong reset gate")
		}
	}
}

func TestConsoleWiFiLossAndReturn(t *testing.T) {
	s := applianceConsoleSnapshot{Complete: true, NetworkPhase: "ready"}
	r := wifi.Result{State: "ready", Adapter: "wlp1"}
	address := func(adapter string) (string, error) {
		if adapter != "wlp1" {
			t.Fatal("wrong transport")
		}
		return "192.0.2.9", nil
	}
	s.liveWiFi(r, address)
	if s.NetworkPhase != "ready" || s.IPv4Address == "" {
		t.Fatal(s)
	}
	s.liveWiFi(r, func(string) (string, error) { return "", errors.New("no route") })
	if s.NetworkPhase == "ready" || s.IPv4Address != "" {
		t.Fatal(s)
	}
	s.liveWiFi(r, address)
	if s.NetworkPhase != "ready" || s.IPv4Address == "" {
		t.Fatal(s)
	}
	s.liveWiFi(wifi.Result{State: "no-radio"}, address)
	if s.NetworkPhase == "ready" || s.IPv4Address != "" {
		t.Fatal(s)
	}
}

func TestInstallerBindsEraseToJoinedNetwork(t *testing.T) {
	for _, change := range []string{"visible", "security", "missing"} {
		t.Run(change, func(t *testing.T) {
			h := newServeHarness(t)
			h.server.inventory.link = fixtureLink(t, "")
			first := applianceChoices{Disk: "/dev/vda", Network: "wifi", WiFiSSID: "First", WiFiSecurity: "WPA2", Channel: "stable"}
			other := first
			switch change {
			case "security":
				other.WiFiSecurity = "WPA3"
			case "missing":
				other.WiFiSSID = ""
			default:
				other.WiFiSSID = "Second"
			}
			if status, _ := h.post("/api/wifi", wifiAction{Action: "join", Credentials: wifi.Credentials{SSID: first.WiFiSSID, Security: first.WiFiSecurity, Password: "fixture-only"}}); status != 200 {
				t.Fatal("join", status)
			}
			if status, _ := h.post("/api/install", serveInstallRequest{Choices: other, EraseConfirmed: true}); status != 422 || len(h.started) > 0 {
				t.Fatal("erase accepted a different Wi-Fi selection", status)
			}
			if status, _ := h.post("/api/install", serveInstallRequest{Choices: first, EraseConfirmed: true}); status != 202 {
				t.Fatal("the joined Wi-Fi was refused", status)
			}
		})
	}
}

// Nobody chose a port: the state names the one with the cable and says that
// any port will do. A chosen port, or an answer file, gets neither.
func TestStateNamesTheWiredPort(t *testing.T) {
	for name, tc := range map[string]struct {
		any       bool
		port, mac string
		match     string
		marker    bool
	}{
		"linked":     {any: true, port: "enp2s0", match: "Name=enp2s0", marker: true},
		"no cable":   {any: true, match: "Name=en* eth*", marker: true},
		"chosen":     {mac: "02:00:00:00:00:02", match: "MACAddress=02:00:00:00:00:02"},
		"answerfile": {match: "Name=en* eth*"},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			src, state := root+"/source", root+"/state"
			for _, dir := range []string{"usr/lib/youeye", "etc/ssh", "var/lib/systemd", "var/log"} {
				if err := os.MkdirAll(src+"/"+dir, 0755); err != nil {
					t.Fatal(err)
				}
			}
			assets := validCommandAssets()
			assets.ManifestPath, assets.AnswerPath = root+"/manifest", root+"/answer"
			assets.AnyWiredPort, assets.WiredPort, assets.Network.AdapterMAC = tc.any, tc.port, tc.mac
			for file, data := range map[string]string{assets.ManifestPath: "{}", assets.AnswerPath: `{"schema":"youeye.appliance.answer.v1","release_policy":{},"console_access":{}}`} {
				if err := os.WriteFile(file, []byte(data), 0600); err != nil {
					t.Fatal(err)
				}
			}
			args := applianceStateInitArgs(assets)
			args[3], args[4] = src, state
			if out, err := exec.Command("sh", args...).CombinedOutput(); err != nil {
				t.Fatal(err, string(out))
			}
			raw, err := os.ReadFile(state + "/etc/systemd/network/20-youeye.network")
			if err != nil || !strings.Contains(string(raw), tc.match+"\n") {
				t.Fatalf("network file: %v\n%s", err, raw)
			}
			info, err := os.Stat(state + "/bootstrap/wired-any-port")
			if (err == nil) != tc.marker || err == nil && info.Mode().Perm() != 0600 {
				t.Fatalf("marker: %v", err)
			}
		})
	}
}
