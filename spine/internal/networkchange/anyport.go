package networkchange

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
)

// anyPortName marks a box that may use whichever wired port has the cable. The
// installer writes it when nobody chose a port. It counts only while the saved
// setting is an automatic address without a port of its own; keeping one that
// names a port, or a fixed address, removes it.
const anyPortName = "wired-any-port"

// SparePortsFile switches the ports that are not in use on, without an
// address, so a cable in one of them is seen. network.sh writes the same file.
const (
	SparePortsFile = "/run/systemd/network/30-youeye-spare.network"
	sparePorts     = `[Match]
Name=en* eth*

[Link]
ActivationPolicy=up
RequiredForOnline=no

[Network]
DHCP=no
LinkLocalAddressing=no
IPv6AcceptRA=no
`
)

// AnyPort says the box at root uses whichever wired port has the cable.
func AnyPort(root string) bool {
	if _, err := os.Lstat(filepath.Join(root, anyPortName)); err != nil {
		return false
	}
	free, err := portFree(root)
	return err == nil && free
}

// PortChosen says the saved setting names one wired port.
func PortChosen(root string) bool {
	profile, err := portSetting(root)
	return err == nil && profile.AdapterMAC != ""
}

// portFree says the saved setting leaves the port open.
func portFree(root string) (bool, error) {
	profile, err := portSetting(root)
	return err == nil && profile.AdapterMAC == "" && profile.IPv4.Mode == "dhcp", err
}

type savedPort struct {
	AdapterMAC string `json:"adapter_mac"`
	IPv4       struct {
		Mode string `json:"mode"`
	} `json:"ipv4"`
}

func portSetting(root string) (profile savedPort, err error) {
	raw, err := os.ReadFile(filepath.Join(root, "network-profile.json"))
	if err == nil {
		err = json.Unmarshal(raw, &profile)
	}
	return profile, err
}

// PrepareSparePorts writes the spare ports' file before the network starts.
func PrepareSparePorts(root, file string) error {
	if !AnyPort(root) {
		return nil
	}
	dir := filepath.Dir(file)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	// systemd-network reads it: readable whatever this process's umask is.
	if err := os.Chmod(dir, 0o755); err != nil {
		return err
	}
	return atomicWrite(file, []byte(sparePorts), 0o644)
}

// forgetAnyPort ends it once a kept setting names a port or an address.
func forgetAnyPort(root string) error {
	free, err := portFree(root)
	if err != nil || free {
		return err
	}
	if err := os.Remove(filepath.Join(root, anyPortName)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// portInUse is the hardware address of the wired port the network file names,
// else of the first wired port with a cable ("" when there is none). ports is
// /sys/class/net.
func portInUse(networkFile, ports string) string {
	raw, _ := os.ReadFile(networkFile)
	for _, line := range strings.Split(string(raw), "\n") {
		if name, ok := strings.CutPrefix(strings.TrimSpace(line), "Name="); ok {
			if mac := portMAC(ports, name); mac != "" {
				return mac
			}
		}
	}
	entries, _ := os.ReadDir(ports)
	for _, entry := range entries {
		carrier, _ := os.ReadFile(filepath.Join(ports, entry.Name(), "carrier"))
		if strings.TrimSpace(string(carrier)) != "1" {
			continue
		}
		if mac := portMAC(ports, entry.Name()); mac != "" {
			return mac
		}
	}
	return ""
}

// portMAC is a wired port's hardware address ("" for anything else).
func portMAC(ports, name string) string {
	if name != filepath.Base(name) || !strings.HasPrefix(name, "en") && !strings.HasPrefix(name, "eth") {
		return ""
	}
	for _, wireless := range []string{"wireless", "phy80211"} {
		if _, err := os.Stat(filepath.Join(ports, name, wireless)); err == nil {
			return ""
		}
	}
	raw, _ := os.ReadFile(filepath.Join(ports, name, "address"))
	mac, err := net.ParseMAC(strings.TrimSpace(string(raw)))
	if err != nil || len(mac) != 6 || mac[0]&1 != 0 {
		return ""
	}
	return mac.String()
}
