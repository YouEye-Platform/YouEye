package wifi

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const network = "/run/systemd/network/05-youeye-wifi.network"
const waiting = Runtime + "/waiting"
const wired = "/run/systemd/network/06-youeye-cable.network"

// The change unit runs with umask 0077. Publish only networkd policies
// outside the private directory, with explicit modes even on a retry.
func writeRuntime(path, body string, mode os.FileMode) error {
	dir := filepath.Dir(path)
	perm := os.FileMode(0700)
	if mode == 0644 {
		perm = 0755
	}
	if err := os.MkdirAll(dir, perm); err != nil {
		return err
	}
	if err := os.Chmod(dir, perm); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".youeye-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.WriteString(body); err == nil {
		err = f.Chmod(mode)
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}

// Hold Ethernet down even if a USB adapter or its firmware arrives late.
func selectWireless() error {
	if err := os.MkdirAll(Runtime, 0700); err != nil {
		return err
	}
	return writeRuntime(wired, "[Match]\nName=en* eth*\n\n[Link]\nActivationPolicy=always-down\nRequiredForOnline=no\n\n[Network]\nDHCP=no\nLinkLocalAddressing=no\nIPv6AcceptRA=no\n", 0644)
}

// PrepareBoot bounds the initial wait. The service retries discovery for
// a late adapter without holding up boot or losing console access.
func PrepareBoot(ctx context.Context, p Profile) error {
	if err := selectWireless(); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	for Radio(p.MAC).State != "ready" {
		select {
		case <-ctx.Done():
			return os.WriteFile(waiting, nil, 0600)
		case <-time.After(time.Second):
		}
	}
	_, err := Prepare(p)
	return err
}

func LateRadio(ctx context.Context, p Profile) error {
	if _, err := Prepare(p); err != nil {
		return err
	}
	if err := run(ctx, "networkctl", "reload"); err != nil {
		return err
	}
	return os.Remove(waiting)
}

// Prepare runs before networkd on a cold boot, and again on a transport change.
// Only nonsecret link policy is readable by systemd-network. The supplicant
// and its control socket live in a private directory on tmpfs.
func Prepare(p Profile) (string, error) {
	r := Radio(p.MAC)
	if r.State != "ready" {
		return "", errors.New(Reason(r.State))
	}
	if err := p.Validate(); err != nil {
		return "", err
	}
	if err := selectWireless(); err != nil {
		return "", err
	}
	for _, f := range []struct {
		name, body string
		mode       os.FileMode
	}{
		{Runtime + "/wpa.conf", p.config(), 0600},
		{Runtime + "/radio", "RADIO=" + r.Adapter + "\n", 0600},
		{network, "[Match]\nName=" + r.Adapter + "\n\n[Network]\nDHCP=ipv4\nIPv6AcceptRA=no\nLinkLocalAddressing=no\n\n[Link]\nRequiredForOnline=routable\n", 0644},
	} {
		if err := writeRuntime(f.name, f.body, f.mode); err != nil {
			return "", err
		}
	}
	return r.Adapter, nil
}

func run(ctx context.Context, args ...string) error { _, err := command(ctx, args...); return err }

// Ethernet drops the wireless lease even if the cable is still unplugged.
func Ethernet(ctx context.Context) error {
	if err := stopRadio(ctx); err != nil {
		return err
	}
	if _, err := os.Stat(Runtime); os.IsNotExist(err) {
		return nil
	}
	for _, file := range []string{network, wired} {
		if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if err := run(ctx, "networkctl", "reload"); err != nil {
		// Keep the runtime marker so the next explicit reset retries the reload.
		return err
	}
	return os.RemoveAll(Runtime)
}

func stopRadio(ctx context.Context) error {
	if _, err := os.Stat(Runtime); os.IsNotExist(err) {
		return nil
	}
	radio := strings.TrimPrefix(read(Runtime+"/radio"), "RADIO=")
	if err := run(ctx, "systemctl", "stop", "youeye-wifi.service"); err != nil {
		return err
	}
	if iface.MatchString(radio) {
		_ = run(ctx, "networkctl", "down", radio)
		_ = run(ctx, "ip", "-4", "addr", "flush", "dev", radio)
	}
	return nil
}

// Keep the late-radio service running when first deployment retries before
// the adapter has appeared. Only the installed System creates this marker.
func checkWaitingRadio(marker string, p Profile, radio func(string) Result) error {
	if _, err := os.Stat(marker); err == nil {
		if r := radio(p.MAC); r.State != "ready" {
			return errors.New(Reason(r.State))
		}
	}
	return nil
}

func Join(ctx context.Context, p Profile, phase func(string)) (string, error) {
	if err := checkWaitingRadio(waiting, p, Radio); err != nil {
		return "", err
	}
	phase("joining")
	// Force a new association and lease even on a change between two APs
	// with the same SSID or a retry with a different password.
	if err := stopRadio(ctx); err != nil {
		return "", errors.New("Could not reset the Wi-Fi connection.")
	}
	if err := os.Remove(waiting); err != nil && !os.IsNotExist(err) {
		return "", err
	}
	name, err := Prepare(p)
	if err != nil {
		return "", err
	}
	if run(ctx, "systemctl", "start", "systemd-networkd.service", "systemd-resolved.service") != nil ||
		run(ctx, "networkctl", "reload") != nil || run(ctx, "networkctl", "reconfigure", name) != nil ||
		run(ctx, "systemctl", "restart", "youeye-wifi.service") != nil {
		return "", errors.New("Could not start Wi-Fi.")
	}
	return name, waitLink(ctx, name, phase, command, time.Second)
}

// lookLimit is how long one look at the saved Wi-Fi waits for it. The
// supplicant and systemd-networkd keep trying between looks.
const lookLimit = 15 * time.Second

// Look says whether the saved Wi-Fi is connected, without starting it over: a
// box that waits for its network looks every few seconds, and a fresh join
// each time would never let a slow router answer. Only a radio nobody has
// started yet is joined.
func Look(ctx context.Context, p Profile) (string, error) {
	if err := checkWaitingRadio(waiting, p, Radio); err != nil {
		return "", err
	}
	name := strings.TrimPrefix(read(Runtime+"/radio"), "RADIO=")
	if r := Radio(p.MAC); !iface.MatchString(name) || r.State != "ready" || r.Adapter != name || run(ctx, "systemctl", "is-active", "--quiet", "youeye-wifi.service") != nil {
		return Join(ctx, p, func(string) {})
	}
	ctx, cancel := context.WithTimeout(ctx, lookLimit)
	defer cancel()
	return name, waitLink(ctx, name, func(string) {}, command, time.Second)
}

type runner func(context.Context, ...string) (string, error)

func linkState(ctx context.Context, name string, exec runner) string {
	status, _ := exec(ctx, "wpa_cli", "-p", Runtime+"/ctrl", "-i", name, "status")
	if !strings.Contains("\n"+status+"\n", "\nwpa_state=COMPLETED\n") {
		return "association"
	}
	address, _ := exec(ctx, "ip", "-4", "-o", "addr", "show", "dev", name, "scope", "global", "dynamic")
	if !strings.Contains(address, " inet ") {
		return "dhcp"
	}
	routes, _ := exec(ctx, "ip", "-4", "route", "show", "default")
	if strings.TrimSpace(routes) == "" {
		return "route"
	}
	for _, line := range strings.Split(strings.TrimSpace(routes), "\n") {
		if !strings.Contains(line+" ", " dev "+name+" ") {
			return "route"
		}
	}
	return "ready"
}
func waitLink(ctx context.Context, name string, phase func(string), exec runner, poll time.Duration) error {
	state := "association"
	for {
		next := linkState(ctx, name, exec)
		if ctx.Err() == nil {
			if next == "ready" {
				return nil
			}
			if next != state {
				phase(next)
			}
			state = next
		}
		select {
		case <-ctx.Done():
			return errors.New(Reason(state))
		case <-time.After(poll):
		}
	}
}

// Ready says whether the joined Wi-Fi still has an address and a route, without
// reaching any host (an offline installation needs no internet).
func Ready(ctx context.Context, name string) error {
	if !iface.MatchString(name) || linkState(ctx, name, command) != "ready" {
		return errors.New("Wi-Fi lost its connection. Try again, or use a network cable.")
	}
	return nil
}

// BothSlots requires positive evidence from each System image. A missing,
// unreadable or older slot always leaves the Ethernet warning in place.
func BothSlots(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	for _, slot := range []string{"A", "B"} {
		out, err := command(ctx, "debugfs", "-R", "stat "+Marker, "/dev/disk/by-partlabel/YE-SYSTEM-"+slot)
		if err != nil || !strings.Contains(out, "Inode:") {
			return false
		}
	}
	return true
}
