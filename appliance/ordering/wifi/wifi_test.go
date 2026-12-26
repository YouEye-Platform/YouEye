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

type exitStatus int

func (status exitStatus) Error() string { return "exit status" }
func (status exitStatus) ExitCode() int { return int(status) }

func TestAScanWaitsForABusyRadio(t *testing.T) {
	calls := 0
	out, err := scanWhenFree(context.Background(), "wlan0", func(context.Context, ...string) (string, error) {
		if calls++; calls < 3 {
			return "", exitStatus(240)
		}
		return "BSS", nil
	}, time.Millisecond)
	if out != "BSS" || err != nil || calls != 3 {
		t.Fatalf("%q %v after %d scans", out, err, calls)
	}
	calls = 0
	if _, err = scanWhenFree(context.Background(), "wlan0", func(context.Context, ...string) (string, error) {
		calls++
		return "", exitStatus(1)
	}, time.Millisecond); err == nil || calls != 1 {
		t.Fatalf("another failure: %v after %d scans", err, calls)
	}
}

func TestAnEndedScanIsStoppedInTheKernel(t *testing.T) {
	ctx, end := context.WithCancel(context.Background())
	var commands []string
	_, err := scanWhenFree(ctx, "wlan0", func(ctx context.Context, args ...string) (string, error) {
		commands = append(commands, strings.Join(args, " "))
		if len(commands) == 1 {
			end()
			return "", exitStatus(-1)
		}
		return "", ctx.Err()
	}, time.Millisecond)
	if err != context.Canceled || strings.Join(commands, ", ") != "iw dev wlan0 scan, iw dev wlan0 scan abort" {
		t.Fatalf("%v: %v", commands, err)
	}
}

func TestAScanCutOffByTheLimitKeepsWhatItFound(t *testing.T) {
	for _, c := range []struct {
		dump string
		err  error
	}{{"BSS 02:00:00:00:00:01(on wlan0)", nil}, {"", context.DeadlineExceeded}} {
		ctx, end := context.WithTimeout(context.Background(), 5*time.Millisecond)
		var commands []string
		out, err := scanWhenFree(ctx, "wlan0", func(ctx context.Context, args ...string) (string, error) {
			commands = append(commands, strings.Join(args[3:], " "))
			switch len(commands) {
			case 1:
				<-ctx.Done()
				return "", exitStatus(-1)
			case 3:
				return c.dump, ctx.Err()
			}
			return "", ctx.Err()
		}, time.Millisecond)
		end()
		if out != c.dump || err != c.err || strings.Join(commands, ", ") != "scan, scan abort, scan dump" {
			t.Fatalf("%v: %q %v", commands, out, err)
		}
	}
}
