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
	raw, digest := fixtureCoreRelease(t)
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
	}, reset: func() error { return nil }, check: func(ctx context.Context, name string, policy applianceReleasePolicy) (applianceInstallInput, error) {
		if problem == "release" {
			return applianceInstallInput{}, errors.New(wifi.Reason(problem))
		}
		policy.CoreManifestSHA256 = digest
		return applianceInstallInput{ReleasePolicy: policy, CoreRelease: coreAnswerFromRelease(applianceRelease{coreRaw: raw, coreSHA256: digest})}, nil
	}}
}
func TestWiFiGraphicalAndText(t *testing.T) {
	for _, problem := range []string{"blocked", "association", "dhcp", "release", ""} {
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
				s, data := h.post("/api/wifi", wifiAction{Action: a, Credentials: wifi.Credentials{SSID: "Home", Password: "fixture-only"}, Choices: c})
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
			checked := joined && action("check") == 200
			if checked != (problem == "") || install(false) != 422 || len(h.started) > 0 {
				t.Fatal("bad stage or premature write")
			}
			if problem != "" {
				if install(true) != 422 || action("ethernet") != 200 {
					t.Fatal("failure bypassed or fallback refused")
				}
				c.Network = "dhcp"
			} else {
				c.Channel = "beta"
				if install(true) != 422 {
					t.Fatal("accepted a stale channel")
				}
				c.Channel = "stable"
			}
			if install(true) != 202 {
				t.Fatal("confirmed install refused")
			}
			cfg := <-h.started
			if (cfg.wifiInterface != "") != checked {
				t.Fatal("wrong transport")
			}
			raw, _ := os.ReadFile(h.server.answerPath)
			if strings.Contains(string(raw), "fixture-only") || strings.Contains(string(raw), "Home") {
				t.Fatal("Wi-Fi secret in answer")
			}
			h.engine <- engineMsg{Done: true}
		})
		t.Run("text-"+problem, func(t *testing.T) {
			h := newServeHarness(t)
			w := h.server.inventory
			w.link = fixtureLink(t, problem)
			w.stage = applianceWizardNetwork
			press := func(key tea.KeyMsg) {
				var cmd tea.Cmd
				w, cmd = w.Update(key)
				if cmd != nil && w.wireless.busy {
					batch := cmd().(tea.BatchMsg)
					w, _ = w.Update(batch[0]())
				}
			}
			enter := tea.KeyMsg{Type: tea.KeyEnter}
			typeText := func(v string) { press(tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(v)}) }
			typeText("w")
			press(enter)
			if problem == "blocked" {
				typeText("Home")
				press(enter)
			}
			typeText("fixture-only")
			if strings.Contains(w.wireless.view(), "fixture-only") {
				t.Fatal("password visible")
			}
			press(enter)
			if w.wireless.password.Value() != "" {
				t.Fatal("password retained")
			}
			if w.stage == applianceWizardRelease {
				press(enter)
			}
			if problem == "" {
				if w.stage != applianceWizardSSH {
					t.Fatal("not checked", w.inputErr)
				}
			} else {
				if w.stage != applianceWizardNetwork || w.done || w.inputErr == "" {
					t.Fatal("failure bypassed")
				}
				press(tea.KeyMsg{Type: tea.KeyEsc})
				if w.networkCur != 0 {
					t.Fatal("no Ethernet fallback")
				}
			}
		})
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
		if err := l.bind(wired, &installConfig{}, &applianceAnswer{}); (err != nil) != failure {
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

func TestInstallerBindsReleaseAndEraseToJoinedNetwork(t *testing.T) {
	for _, change := range []string{"visible", "hidden", "security", "missing"} {
		t.Run(change, func(t *testing.T) {
			h := newServeHarness(t)
			h.server.inventory.link = fixtureLink(t, "")
			first := applianceChoices{Disk: "/dev/vda", Network: "wifi", WiFiSSID: "First", WiFiSecurity: "WPA2", Channel: "stable"}
			if change == "hidden" {
				first.WiFiSecurity = ""
			}
			other := first
			switch change {
			case "security":
				other.WiFiSecurity = "WPA3"
			case "missing":
				other.WiFiSSID = ""
			default:
				other.WiFiSSID = "Second"
			}
			join := func() {
				t.Helper()
				if status, _ := h.post("/api/wifi", wifiAction{Action: "join", Credentials: wifi.Credentials{SSID: first.WiFiSSID, Security: first.WiFiSecurity, Password: "fixture-only"}}); status != 200 {
					t.Fatal("join", status)
				}
			}
			check := func(c applianceChoices) int {
				status, _ := h.post("/api/wifi", wifiAction{Action: "check", Choices: c})
				return status
			}
			join()
			if check(other) != 422 {
				t.Fatal("release check used the previous join")
			}
			join()
			if check(first) != 200 {
				t.Fatal("matching release refused")
			}
			if status, _ := h.post("/api/install", serveInstallRequest{Choices: other, EraseConfirmed: true}); status != 422 || len(h.started) > 0 {
				t.Fatal("erase accepted a different Wi-Fi selection", status)
			}
		})
	}
}
