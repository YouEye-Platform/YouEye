package networkchange

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// A box that may use any wired port, with three of them (eno1 to eno3) and a
// router behind each cable. Its network step is the real one (network.sh).
type portBox struct {
	*fixture
	ports string
}

const openProfile = `{"schema":"youeye.network-profile.v1","id":"primary","kind":"ethernet","ipv4":{"mode":"dhcp"}}`

func newPortBox(t *testing.T, networkFile string, cables ...string) *portBox {
	t.Helper()
	box := &portBox{fixture: newFixture(t), ports: filepath.Join(t.TempDir(), "net")}
	box.manager.Ports = box.ports
	for name, mac := range map[string]string{"eno1": "02:00:00:00:00:01", "eno2": "02:00:00:00:00:02", "eno3": "02:00:00:00:00:03"} {
		if err := os.MkdirAll(filepath.Join(box.ports, name), 0o755); err != nil {
			t.Fatal(err)
		}
		box.file(filepath.Join(box.ports, name, "address"), mac+"\n", 0o644)
		box.file(filepath.Join(box.ports, name, "carrier"), "0\n", 0o644)
	}
	for _, name := range cables {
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
mine() { [ "$(cat "$PORTS/$port/carrier")" = 1 ] && grep -Fqx -e "Name=$port" -e "MACAddress=$mac" "$NETWORK"; }
case "$*" in
  "-j link show") printf '[{"ifname":"lo"},{"ifname":"eno1","address":"02:00:00:00:00:01"},{"ifname":"eno2","address":"02:00:00:00:00:02"},{"ifname":"eno3","address":"02:00:00:00:00:03"}]' ;;
  "-4 -j addr show dev "*) if mine; then echo '[{"addr_info":[{"scope":"global","local":"192.0.2.50"}]}]'; else echo '[]'; fi ;;
  "-4 route show default dev "*) if mine; then echo "default via 192.0.2.1 dev $port"; fi ;;
esac`,
		"curl": `while [ "$#" -gt 0 ]; do if [ "$1" = --output ]; then echo '{"schema":"youeye.channel.v1"}' > "$2"; fi; shift; done; printf 200`,
	} {
		box.file(filepath.Join(bin, name), "#!/bin/sh\n"+body+"\n", 0o755)
	}
	box.manager.NetworkStep = func(ctx context.Context) error {
		step := exec.CommandContext(ctx, "sh", "../boot/scripts/network.sh")
		step.Env = append(os.Environ(), "PORTS="+box.ports, "NETWORK="+box.manager.NetworkFile,
			"YOUEYE_NETWORK_RUN=change", "YOUEYE_NETWORK_SYSFS="+box.ports, "YOUEYE_NETWORK_FILE="+box.manager.NetworkFile,
			"YOUEYE_NETWORK_PROFILE="+filepath.Join(box.root, "network-profile.json"),
			"YOUEYE_RELEASE_POLICY="+filepath.Join(box.root, "release-policy.json"),
			"YOUEYE_NETWORK_STATUS="+filepath.Join(box.root, "network-status.json"),
			"YOUEYE_NETWORK_LAST_GOOD="+filepath.Join(box.root, "network-last-good.network"),
			"YOUEYE_NETWORK_LAST_GOOD_PROFILE="+filepath.Join(box.root, "network-last-good-profile.json"),
			"YOUEYE_NETWORK_ANY_PORT="+filepath.Join(box.root, anyPortName),
			"YOUEYE_NETWORK_SPARE_FILE="+filepath.Join(bin, "spare.network"),
			"YOUEYE_WIFI_MARKER="+filepath.Join(bin, "none"), "YOUEYE_OFFLINE_BUNDLES="+filepath.Join(bin, "none"),
			"YOUEYE_NETWORK_MAX_ATTEMPTS=1", "YOUEYE_NETWORK_RETRY_SECONDS=0", "YOUEYE_NETWORK_PORT_SECONDS=1",
			"IP_BIN="+filepath.Join(bin, "ip"), "CURL_BIN="+filepath.Join(bin, "curl"),
			"NETWORKCTL_BIN=true", "SYSTEMCTL_BIN=true", "GETENT_BIN=true")
		out, err := step.CombinedOutput()
		if err != nil {
			t.Logf("network step: %v %s", err, out)
		}
		return err
	}
	box.before = box.files()
	return box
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
		box.file(filepath.Join(box.ports, "eno1", "address"), "00:00:00:00:00\n", 0o644)
		if _, err := box.manager.Start(Request{IPv4: static}, "settings"); err != nil {
			t.Fatal(err)
		}
		if got := box.port(); got != "02:00:00:00:00:03" {
			t.Errorf("%q: port %q", file, got)
		}
	}
	box := newPortBox(t, onSecond, "eno2")
	if err := os.Remove(filepath.Join(box.root, anyPortName)); err != nil {
		t.Fatal(err)
	}
	if _, err := box.manager.Start(Request{IPv4: static}, "settings"); err != nil {
		t.Fatal(err)
	}
	if got := box.port(); got != "" {
		t.Errorf("a box without the marker: port %q", got)
	}
}
