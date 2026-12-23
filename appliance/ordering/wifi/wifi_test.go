package wifi

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestRadio(t *testing.T) {
	sys := t.TempDir()
	write := func(name, value string) {
		p := filepath.Join(sys, "class/net", name)
		if os.MkdirAll(filepath.Dir(p), 0755) != nil || os.WriteFile(p, []byte(value), 0600) != nil {
			t.Fatal(name)
		}
	}
	check := func(state, mac string) {
		t.Helper()
		r, _ := discover(sys, mac)
		if r.State != state {
			t.Fatal(r)
		}
	}
	check("no-radio", "")
	write("eth0/address", "02:00:00:00:00:01")
	check("no-radio", "")
	write("wlp0/address", "02:00:00:00:00:02")
	write("wlp0/phy80211/rfkill0/hard", "1")
	check("blocked", "")
	write("wlp0/phy80211/rfkill0/hard", "0")
	check("ready", "02:00:00:00:00:02")
	check("no-radio", "02:00:00:00:00:01")
}
func TestScan(t *testing.T) {
	out := "BSS x\n signal: -61.00 dBm\n SSID: My\\x20home\n RSN:\n   * Authentication suites: PSK SAE\nBSS y\n SSID: open\nBSS z\n SSID: old\n WPA:\n * Authentication suites: PSK\n"
	got := parseScan(out)
	if len(got) != 1 || got[0] != (Network{"My home", "WPA2/WPA3", -61}) {
		t.Fatal(got)
	}
}
func TestLinkLoss(t *testing.T) {
	up := false
	exec := func(_ context.Context, a ...string) (string, error) {
		if a[0] == "wpa_cli" && up {
			return "wpa_state=COMPLETED\n", nil
		}
		if a[0] == "ip" && a[2] == "-o" {
			return "2: wlan0 inet 192.0.2.10/24", nil
		}
		return "default via 192.0.2.1 dev wlan0", nil
	}
	for _, s := range []string{"association", "ready", "association", "ready"} {
		up = s == "ready"
		if linkState(context.Background(), "wlan0", exec) != s {
			t.Fatal(s)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if waitLink(ctx, "wlan0", func(string) {}, exec, time.Second) == nil {
		t.Fatal("late response")
	}
	p := Profile{Credentials: Credentials{"test", "test-secret", "WPA3"}}
	if strings.Contains(p.config(), "WPA-PSK") || !strings.Contains(p.config(), "ieee80211w=2") {
		t.Fatal("security")
	}
	p.Password += "\n"
	if p.Validate() == nil {
		t.Fatal("newline")
	}
}

func TestFirstDeploymentPreservesLateRadioRetry(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "waiting")
	if err := os.WriteFile(marker, nil, 0600); err != nil {
		t.Fatal(err)
	}
	p := Profile{MAC: "02:00:00:00:00:02"}
	for _, state := range []string{"no-radio", "blocked", "ready"} {
		err := checkWaitingRadio(marker, p, func(mac string) Result {
			if mac != p.MAC {
				t.Fatal("wrong radio")
			}
			return Result{State: state}
		})
		if (err == nil) != (state == "ready") {
			t.Fatal(state, err)
		}
	}
}

func TestRuntimeModesWithChangeServiceUmask(t *testing.T) {
	dir := t.TempDir()
	previous := syscall.Umask(0077)
	defer syscall.Umask(previous)
	for _, tc := range []struct {
		name            string
		file, directory os.FileMode
	}{
		{"network/" + filepath.Base(wired), 0644, 0755},
		{"network/" + filepath.Base(network), 0644, 0755},
		{"private/wpa.conf", 0600, 0700},
		{"private/radio", 0600, 0700},
	} {
		path := filepath.Join(dir, tc.name)
		if err := writeRuntime(path, "fixture", tc.file); err != nil {
			t.Fatal(err)
		}
		for name, want := range map[string]os.FileMode{path: tc.file, filepath.Dir(path): tc.directory} {
			if info, err := os.Stat(name); err != nil || info.Mode().Perm() != want {
				t.Fatalf("%s: %v %v", name, info, err)
			}
		}
	}
}
