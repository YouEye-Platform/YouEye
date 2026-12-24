package installer

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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
	for range 3 {
		if cmd == nil || !x.w.wireless.busy {
			return
		}
		x.w, cmd = x.w.Update(cmd().(tea.BatchMsg)[0]())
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
			x.shows("Step 1 of 6")
			x.key(tea.KeyEnter)
			if x.w.stage != applianceWizardWiFi {
				t.Fatalf("no Wi-Fi page without a cable: %v", x.w.stage)
			}
			x.shows("Step 2 of 6", "No network cable is plugged in.", "Continue without Wi-Fi")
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
				if x.w.stage != applianceWizardRelease || x.w.network != "wifi" {
					t.Fatal("not joined", x.w.inputErr)
				}
				x.shows("Step 3 of 6")
				// Back: the page knows the joined network, and Continue keeps it.
				x.key(tea.KeyEsc)
				x.shows("Continue with Home", "Choose another network")
				x.key(tea.KeyEnter, tea.KeyEnter, tea.KeyEnter, tea.KeyEnter)
				x.shows("Step 6 of 6", "Wi-Fi (Home)")
				x.key(tea.KeyEnter, tea.KeyDown, tea.KeyEnter)
				if !x.w.done || x.w.config.wifiInterface != "wlan0" {
					t.Fatal("not installed over Wi-Fi", x.w.inputErr)
				}
				return
			}
			if x.w.stage != applianceWizardWiFi || x.w.inputErr == "" {
				t.Fatal("failure bypassed")
			}
			x.key(tea.KeyDown, tea.KeyDown, tea.KeyDown, tea.KeyEnter)
			if x.w.stage != applianceWizardRelease || x.w.network != "dhcp" {
				t.Fatalf("Continue without Wi-Fi: stage %v network %s %s", x.w.stage, x.w.network, x.w.inputErr)
			}
			x.key(tea.KeyEnter, tea.KeyEnter, tea.KeyEnter)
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
	x.shows("Step 1 of 5")
	x.key(tea.KeyEnter)
	if x.w.stage != applianceWizardRelease {
		t.Fatalf("stage = %v", x.w.stage)
	}
	x.shows("Step 2 of 5")
	// Wi-Fi with a cable in, from the advanced settings.
	x.key(tea.KeyEnter, tea.KeyEnter, tea.KeyEnter)
	x.shows("Network cable")
	x.text("a")
	x.key(tea.KeyDown, tea.KeyDown, tea.KeyEnter)
	if x.w.stage != applianceWizardWiFi || strings.Contains(x.w.View(), "Step ") {
		t.Fatalf("advanced Wi-Fi:\n%s", x.w.View())
	}
	x.key(tea.KeyEnter)
	x.text("fixture-only")
	x.key(tea.KeyEnter)
	if x.w.stage != applianceWizardReview {
		t.Fatalf("stage = %v %s", x.w.stage, x.w.inputErr)
	}
	x.shows("Wi-Fi (Home)", "Step 5 of 5")
	// And back to the cable: the Wi-Fi is left first.
	x.text("a")
	x.key(tea.KeyUp, tea.KeyUp, tea.KeyEnter)
	if x.w.stage != applianceWizardReview || x.w.network != "dhcp" || x.w.link.needsReset {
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
