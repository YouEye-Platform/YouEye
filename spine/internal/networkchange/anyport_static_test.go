package networkchange

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
)

// A box that may use any wired port, with three of them (eno1 to eno3) and a
// router behind each cable. Its network step is the real one (network.sh).
type portBox struct {
	*fixture
	ports  string
	cables string // the ports with a cable; on Wi-Fi no port can tell
}

const openProfile = `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"dhcp"}}`

func newPortBox(t *testing.T, networkFile string, cables ...string) *portBox {
	t.Helper()
	box := &portBox{fixture: newFixture(t), ports: filepath.Join(t.TempDir(), "net"), cables: strings.Join(cables, " ")}
	for name, mac := range map[string]string{"eno1": "02:00:00:00:00:01", "eno2": "02:00:00:00:00:02", "eno3": "02:00:00:00:00:03", "yeapp1": "02:00:00:00:00:09"} {
		if err := os.MkdirAll(filepath.Join(box.ports, name), 0o755); err != nil {
			t.Fatal(err)
		}
		box.file(filepath.Join(box.ports, name, "address"), mac+"\n", 0o644)
		box.file(filepath.Join(box.ports, name, "carrier"), "0\n", 0o644)
	}
	// An app's own network is no wired port, though it always has a link.
	for _, name := range append([]string{"yeapp1"}, cables...) {
		box.file(filepath.Join(box.ports, name, "carrier"), "1\n", 0o644)
	}
	box.write(anyPortName, "")
	box.write("network-profile.json", openProfile)
	box.write("network-last-good-profile.json", openProfile)
	box.write("network-last-good.network", networkFile)
	box.write("release-policy.json", `{"repository":"https://github.com/YouEye-Platform/YouEye","channel":"stable"}`)
	box.file(box.manager.NetworkFile, networkFile, 0o644)

	bin := t.TempDir()
	for name, body := range map[string]string{
		// A port has an address while its cable is in and the network file is its own.
		"ip": `port=${*##* }
mac=$(cat "$PORTS/$port/address" 2>/dev/null)
if [ -e "$PORTS/wlan0/carrier" ]; then mine() { [ "$port" = wlan0 ]; }; else
mine() { [ "$(cat "$PORTS/$port/carrier")" = 1 ] && grep -Fqx -e "Name=$port" -e "MACAddress=$mac" "$NETWORK"; }; fi
link() { printf '{"ifname":"%s","link_type":"ether","address":"%s"}' "$1" "$(cat "$PORTS/$1/address")"; }
case "$*" in
  "-j link show") echo "[{\"ifname\":\"lo\"},$(link eno1),$(link eno2),$(link eno3),$(link yeapp1)]" ;;
  "-4 -j addr show dev "*) if mine; then echo '[{"addr_info":[{"scope":"global","local":"192.0.2.50"}]}]'; else echo '[]'; fi ;;
  "-4 route show default dev "*) if mine; then echo "default via 192.0.2.1 dev $port"; fi ;;
esac`,
		"curl": `while [ "$#" -gt 0 ]; do if [ "$1" = --output ]; then echo '{"schema":"youeye.channel.v1"}' > "$2"; fi; shift; done; printf 200`,
		// "youeye network connect": on Wi-Fi every wired port is held down and its
		// carrier can't be read; back on Ethernet the ports see their cables again.
		"youeye": `if [ -e "$ROOT/wifi.json" ]; then
  rm -f "$PORTS"/eno?/carrier; mkdir -p "$PORTS/wlan0/wireless"; echo 1 > "$PORTS/wlan0/carrier"; echo wlan0; exit
fi
[ -e "$PORTS/wlan0" ] || exit 0
rm -rf "$PORTS/wlan0"
for port in eno1 eno2 eno3; do echo 0 > "$PORTS/$port/carrier"; done
for port in $CABLES; do case "$port" in
  *+) (sleep 1.5; echo 1 > "$PORTS/${port%+}/carrier") >/dev/null 2>&1 & ;;
  *) echo 1 > "$PORTS/$port/carrier" ;;
esac; done`,
	} {
		box.file(filepath.Join(bin, name), "#!/bin/sh\n"+body+"\n", 0o755)
	}
	box.manager.NetworkStep = func(ctx context.Context) error {
		step := exec.CommandContext(ctx, "sh", "../boot/scripts/network.sh")
		step.Env = append(os.Environ(), "PORTS="+box.ports, "ROOT="+box.root, "CABLES="+box.cables, "NETWORK="+box.manager.NetworkFile,
			"YOUEYE_NETWORK_RUN=change", "YOUEYE_NETWORK_SYSFS="+box.ports, "YOUEYE_NETWORK_FILE="+box.manager.NetworkFile,
			"YOUEYE_NETWORK_PROFILE="+filepath.Join(box.root, "network-profile.json"),
			"YOUEYE_RELEASE_POLICY="+filepath.Join(box.root, "release-policy.json"),
			"YOUEYE_NETWORK_STATUS="+filepath.Join(box.root, "network-status.json"),
			"YOUEYE_NETWORK_LAST_GOOD="+filepath.Join(box.root, "network-last-good.network"),
			"YOUEYE_NETWORK_LAST_GOOD_PROFILE="+filepath.Join(box.root, "network-last-good-profile.json"),
			"YOUEYE_NETWORK_ANY_PORT="+filepath.Join(box.root, anyPortName),
			"YOUEYE_NETWORK_SPARE_FILE="+filepath.Join(bin, "spare.network"),
			"YOUEYE_WIFI_MARKER="+filepath.Join(bin, "youeye"), "YOUEYE_BIN="+filepath.Join(bin, "youeye"), "YOUEYE_OFFLINE_BUNDLES="+filepath.Join(bin, "none"),
			"YOUEYE_NETWORK_MAX_ATTEMPTS=1", "YOUEYE_NETWORK_RETRY_SECONDS=0", "YOUEYE_NETWORK_PORT_SECONDS="+box.portSeconds(),
			"IP_BIN="+filepath.Join(bin, "ip"), "CURL_BIN="+filepath.Join(bin, "curl"),
			"NETWORKCTL_BIN=true", "SYSTEMCTL_BIN=true", "GETENT_BIN=true", "RESOLVECTL_BIN=true")
		out, err := step.CombinedOutput()
		if err != nil {
			t.Logf("network step: %v %s", err, out)
		}
		return err
	}
	box.before = box.files()
	return box
}

// portSeconds is how long the network step waits for a cable: longer where one
// is seen late ("eno1+").
func (box *portBox) portSeconds() string {
	if strings.Contains(box.cables, "+") {
		return "5"
	}
	return "1"
}

func (box *portBox) file(path, body string, mode os.FileMode) {
	box.t.Helper()
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		box.t.Fatal(err)
	}
}

// port is the hardware address the saved setting names.
func (box *portBox) port() string {
	box.t.Helper()
	profile, err := portSetting(box.root)
	if err != nil {
		box.t.Fatal(err)
	}
	return profile.AdapterMAC
}

// used is the port that has an address now, and which the last check saw.
func (box *portBox) used() string {
	box.t.Helper()
	var status struct{ Phase, Interface string }
	raw, err := os.ReadFile(filepath.Join(box.root, "network-status.json"))
	if err == nil {
		err = json.Unmarshal(raw, &status)
	}
	if err != nil {
		box.t.Fatal(err)
	}
	return status.Phase + " " + status.Interface
}

// change makes a change and lets it wait to be kept.
func (box *portBox) change(request Request) (Record, chan error) {
	box.t.Helper()
	record, err := box.manager.Start(request, "settings")
	if err != nil {
		box.t.Fatal(err)
	}
	return record, box.runUntil(record.ID, PhaseWaitingKeep)
}

func (box *portBox) keep(done chan error) {
	box.t.Helper()
	if _, err := box.manager.Keep(); err != nil {
		box.t.Fatal(err)
	}
	wait(box.t, done)
}

const onSecond = "[Match]\nName=eno2\n\n[Network]\nDHCP=ipv4\n"

// (1), (2) A fixed address is set on the port in use, also when it isn't the
// first one; (3) back to an automatic address, the box stays on it.
func TestFixedAddressStaysOnThePortInUse(t *testing.T) {
	for name, cables := range map[string][]string{"one cable": {"eno2"}, "two cables": {"eno1", "eno2"}} {
		t.Run(name, func(t *testing.T) {
			box := newPortBox(t, onSecond, cables...)
			_, done := box.change(Request{IPv4: static})
			if got := box.port(); got != "02:00:00:00:00:02" {
				t.Fatalf("the saved setting names the port %q", got)
			}
			if got := box.used(); got != "ready eno2" {
				t.Fatalf("the check: %s", got)
			}
			box.keep(done)
			if AnyPort(box.root) {
				t.Fatal("a kept fixed address still follows the cable")
			}
			_, done = box.change(Request{IPv4: IPv4{Mode: "dhcp"}})
			box.keep(done)
			if box.port() != "02:00:00:00:00:02" || box.used() != "ready eno2" {
				t.Fatalf("back to automatic: port %q, %s", box.port(), box.used())
			}
		})
	}
}

// The cable moved since the network file was written, a moment ago: the fixed address goes to the port that has it now, and
// the change can be kept. The named port keeps it while it has a cable too.
func TestFixedAddressGoesToThePortWithTheCable(t *testing.T) {
	const onFirst = "[Match]\nName=eno1\n\n[Network]\nDHCP=ipv4\n"
	for name, test := range map[string]struct {
		cables    []string
		mac, used string
	}{
		"only the other port": {[]string{"eno2"}, "02:00:00:00:00:02", "ready eno2"},
		"both ports":          {[]string{"eno1", "eno2"}, "02:00:00:00:00:01", "ready eno1"},
	} {
		t.Run(name, func(t *testing.T) {
			box := newPortBox(t, onFirst, test.cables...)
			_, done := box.change(Request{IPv4: static})
			if box.port() != test.mac || box.used() != test.used {
				t.Fatalf("port %q, %s", box.port(), box.used())
			}
			box.keep(done)
			if phase := box.record().Phase; phase != PhaseKept {
				t.Fatalf("kept: %s", phase)
			}
		})
	}
	t.Run("no cable", func(t *testing.T) {
		// The port the box had is tried; without a cable the change is undone.
		box := newPortBox(t, onFirst)
		box.fail(Request{IPv4: static}, "link_down")
		if box.port() != "" || !AnyPort(box.root) || box.used() != "needs_attention eno1" {
			t.Fatalf("undone: port %q, any port %t, %s", box.port(), AnyPort(box.root), box.used())
		}
	})
}

// onWiFi puts the box on Wi-Fi: its wired ports are off and can't tell which of
// them has a cable.
func (box *portBox) onWiFi() {
	box.t.Helper()
	box.manager.NewWiFi = wifi.New
	box.write(wifi.ProfileName, `{"schema":"youeye.wifi.v1"}`)
	if err := box.manager.NetworkStep(context.Background()); err != nil {
		box.t.Fatal(err)
	}
	if _, err := os.ReadFile(filepath.Join(box.ports, "eno2", "carrier")); err == nil {
		box.t.Fatal("a wired port can be read on Wi-Fi")
	}
	box.before = box.files()
}

// fail makes a change whose check fails with code.
func (box *portBox) fail(request Request, code string) {
	box.t.Helper()
	record, err := box.manager.Start(request, "settings")
	if err != nil {
		box.t.Fatal(err)
	}
	// A check that passes by mistake would wait to be kept.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := box.manager.Run(ctx, record.ID); err != nil {
		box.t.Fatalf("%v: %+v", err, box.record())
	}
	if record = box.record(); record.Phase != PhaseFailed || record.ErrorCode != code {
		box.t.Fatalf("change %s (%s)", record.Phase, record.ErrorCode)
	}
}

// A fixed address set while the box is on Wi-Fi: the port is chosen once the
// wired ports are on again, and saved before the change can be kept.
func TestFixedAddressFromWiFiGoesToThePortWithTheCable(t *testing.T) {
	const onFirst = "[Match]\nName=eno1\n\n[Network]\nDHCP=ipv4\n"
	for name, test := range map[string]struct {
		file      string
		cables    []string
		mac, used string
	}{
		"only the other port":             {onFirst, []string{"eno2"}, "02:00:00:00:00:02", "ready eno2"},
		"both ports":                      {onFirst, []string{"eno1", "eno2"}, "02:00:00:00:00:01", "ready eno1"},
		"both, the named one seen later":  {onFirst, []string{"eno1+", "eno2"}, "02:00:00:00:00:01", "ready eno1"},
		"no network file yet":             {"", []string{"eno2"}, "02:00:00:00:00:02", "ready eno2"},
		"no network file, two cables":     {"", []string{"eno3", "eno2"}, "02:00:00:00:00:02", "ready eno2"},
		"the network file's port is gone": {"[Match]\nName=gone0\n", []string{"eno3"}, "02:00:00:00:00:03", "ready eno3"},
	} {
		t.Run(name, func(t *testing.T) {
			box := newPortBox(t, test.file)
			box.cables = strings.Join(test.cables, " ")
			if test.file == "" {
				if err := os.Remove(box.manager.NetworkFile); err != nil {
					t.Fatal(err)
				}
			}
			box.onWiFi()
			_, done := box.change(Request{IPv4: static})
			if box.port() != test.mac || box.used() != test.used {
				t.Fatalf("port %q, %s", box.port(), box.used())
			}
			box.keep(done)
			if box.record().Phase != PhaseKept || box.port() != test.mac || AnyPort(box.root) {
				t.Fatalf("%s: port %q, any port %t", box.record().Phase, box.port(), AnyPort(box.root))
			}
		})
	}
	onWiFiAgain := func(t *testing.T, box *portBox) {
		t.Helper()
		box.previousBack()
		if _, err := os.Stat(filepath.Join(box.root, wifi.ProfileName)); err != nil || !AnyPort(box.root) {
			t.Fatalf("Wi-Fi %v, any port %t", err, AnyPort(box.root))
		}
		if raw, err := os.ReadFile(filepath.Join(box.ports, "wlan0", "carrier")); err != nil {
			t.Fatalf("the box is not on Wi-Fi: %q %v", raw, err)
		}
	}
	t.Run("no cable", func(t *testing.T) {
		box := newPortBox(t, onFirst)
		box.onWiFi()
		box.fail(Request{IPv4: static}, "link_down")
		onWiFiAgain(t, box)
	})
	t.Run("automatic address without a cable", func(t *testing.T) {
		// An app's own network always has a link and is never taken for a port.
		box := newPortBox(t, onFirst)
		box.onWiFi()
		box.fail(Request{IPv4: IPv4{Mode: "dhcp"}}, "link_down")
		if got := box.used(); got != "needs_attention eno1" {
			t.Fatalf("the check: %s", got)
		}
		onWiFiAgain(t, box)
	})
	t.Run("not kept", func(t *testing.T) {
		box := newPortBox(t, onFirst)
		box.cables = "eno2"
		box.onWiFi()
		_, done := box.change(Request{IPv4: static})
		box.advance(KeepWindow)
		wait(t, done)
		if phase := box.record().Phase; phase != PhaseUndone {
			t.Fatalf("not kept: %s", phase)
		}
		onWiFiAgain(t, box)
	})
}

// (4) Not kept, everything is as before: the box may use any port again.
func TestUndoneFixedAddressLeavesThePortOpen(t *testing.T) {
	box := newPortBox(t, onSecond, "eno2")
	_, done := box.change(Request{IPv4: static})
	box.advance(KeepWindow)
	wait(t, done)
	if phase := box.record().Phase; phase != PhaseUndone {
		t.Fatalf("not kept: %s", phase)
	}
	// The network step writes its own file again, for the same port.
	box.before["network.network"] = box.files()["network.network"]
	box.before["last-good.network"] = box.files()["last-good.network"]
	box.previousBack()
	if !AnyPort(box.root) || box.used() != "ready eno2" {
		t.Fatalf("undone: any port %t, %s", AnyPort(box.root), box.used())
	}
}

// (5) A request that names a port gets that port.
func TestFixedAddressOnANamedPort(t *testing.T) {
	box := newPortBox(t, onSecond, "eno2", "eno3")
	_, done := box.change(Request{IPv4: static, AdapterMAC: "02:00:00:00:00:03"})
	if box.port() != "02:00:00:00:00:03" || box.used() != "ready eno3" {
		t.Fatalf("port %q, %s", box.port(), box.used())
	}
	box.keep(done)
}

// A network file that names no single port: the first wired port with a cable.
// A box whose port was never open keeps its setting without one.
func TestFixedAddressWithoutANamedPort(t *testing.T) {
	for _, file := range []string{"[Match]\nName=en* eth*\n", "[Match]\nName=gone0\n", ""} {
		box := newPortBox(t, file, "eno3")
		// A port without a hardware address of its own can't be saved.
		box.file(filepath.Join(box.ports, "eno1", "address"), "00:00:00:00:00:00\n", 0o644)
		box.file(filepath.Join(box.ports, "eno1", "carrier"), "1\n", 0o644)
		_, done := box.change(Request{IPv4: static})
		if box.port() != "02:00:00:00:00:03" || box.used() != "ready eno3" {
			t.Errorf("%q: port %q, %s", file, box.port(), box.used())
		}
		box.keep(done)
	}
	box := newPortBox(t, onSecond, "eno2")
	if err := os.Remove(filepath.Join(box.root, anyPortName)); err != nil {
		t.Fatal(err)
	}
	box.fail(Request{IPv4: static}, "link_down")
	if got := box.used(); box.port() != "" || got != "needs_attention eno1" {
		t.Errorf("a box without the marker: port %q, %s", box.port(), got)
	}
}
