// Package wifi holds the Linux radio and profile rules shared by the ISO and System.
package wifi

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	ProfileName = "wifi.json"
	Marker      = "/usr/lib/youeye/wifi"
	Runtime     = "/run/youeye-wifi"
	ScanLimit   = 15 * time.Second
	JoinLimit   = 90 * time.Second
)

type Network struct {
	SSID     string `json:"ssid"`
	Security string `json:"security"`
	Signal   int    `json:"signal"`
}
type Result struct {
	State    string    `json:"state"`
	Adapter  string    `json:"adapter,omitempty"`
	Networks []Network `json:"networks,omitempty"`
}
type Credentials struct {
	SSID     string `json:"ssid"`
	Password string `json:"password"`
	Security string `json:"security,omitempty"`
}
type Profile struct {
	Schema string `json:"schema"`
	MAC    string `json:"adapter_mac"`
	Credentials
}

func Supported() bool { _, err := os.Stat(Marker); return err == nil }
func Wireless(dir string) bool {
	for _, marker := range []string{"wireless", "phy80211"} {
		if _, err := os.Stat(filepath.Join(dir, marker)); err == nil {
			return true
		}
	}
	return false
}

func printable(s string) bool {
	return utf8.ValidString(s) && strings.IndexFunc(s, func(r rune) bool { return !unicode.IsPrint(r) }) < 0
}
func (c Credentials) Validate() error {
	if len(c.SSID) < 1 || len(c.SSID) > 32 || !printable(c.SSID) {
		return errors.New("Enter a Wi-Fi name of 1 to 32 bytes.")
	}
	if c.Security != "" && c.Security != "WPA2" && c.Security != "WPA3" && c.Security != "WPA2/WPA3" {
		return errors.New("Choose WPA2 or WPA3 Personal.")
	}
	if len(c.Password) < 8 || len(c.Password) > 63 || !printable(c.Password) {
		return errors.New("Enter a Wi-Fi password of 8 to 63 bytes.")
	}
	return nil
}
func command(ctx context.Context, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, args[0], args[1:]...).Output()
	return string(out), err
}

var iface = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$")

func read(file string) string { b, _ := os.ReadFile(file); return strings.TrimSpace(string(b)) }
func discover(sys, mac string) (Result, string) {
	result := Result{State: "no-radio"}
	entries, _ := os.ReadDir(filepath.Join(sys, "class/net"))
	for _, entry := range entries {
		name := entry.Name()
		dir := filepath.Join(sys, "class/net", name)
		if !iface.MatchString(name) || !Wireless(dir) {
			continue
		}
		id := read(filepath.Join(dir, "address"))
		// Never persist a randomized or assigned address as a hardware identity.
		if assigned := read(filepath.Join(dir, "addr_assign_type")); assigned != "" && assigned != "0" {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			out, _ := command(ctx, "ethtool", "-P", name)
			cancel()
			id = strings.TrimSpace(strings.TrimPrefix(out, "Permanent address:"))
		}
		hw, err := net.ParseMAC(id)
		if err != nil || len(hw) != 6 || hw[0]&1 != 0 || id == "00:00:00:00:00:00" || mac != "" && hw.String() != mac {
			continue
		}
		blocked := false
		paths, _ := filepath.Glob(filepath.Join(dir, "phy80211/rfkill*"))
		for _, p := range paths {
			if read(p+"/hard") == "1" || read(p+"/soft") == "1" {
				blocked = true
			}
		}
		if blocked {
			result = Result{State: "blocked", Adapter: name}
			continue
		}
		return Result{State: "ready", Adapter: name}, hw.String()
	}
	return result, ""
}
func Radio(mac string) Result { r, _ := discover("/sys", mac); return r }
func New(c Credentials) (Profile, error) {
	if err := c.Validate(); err != nil {
		return Profile{}, err
	}
	r, id := discover("/sys", "")
	if r.State != "ready" {
		return Profile{}, errors.New(Reason(r.State))
	}
	return Profile{"youeye.wifi.v1", id, c}, nil
}
func Load(root string) (Profile, error) {
	var p Profile
	raw, err := os.ReadFile(filepath.Join(root, ProfileName))
	if err != nil {
		return p, err
	}
	if json.Unmarshal(raw, &p) != nil || p.Schema != "youeye.wifi.v1" || p.MAC == "" || p.Validate() != nil {
		return Profile{}, errors.New("Invalid Wi-Fi profile.")
	}
	return p, nil
}
func Reason(state string) string {
	switch state {
	case "blocked":
		return "Wi-Fi is blocked. Turn on the wireless switch and retry."
	case "no-radio":
		return "No Wi-Fi adapter was found."
	case "scan-failed":
		return "Wi-Fi scan failed. Try again."
	case "no-networks":
		return "No Personal networks found. Rescan or enter a hidden name."
	case "association":
		return "Could not join Wi-Fi. Check the name, password and signal."
	case "dhcp":
		return "The router did not give Wi-Fi an IPv4 address."
	case "route":
		return "Wi-Fi has no default route."
	}
	return "Wi-Fi is unavailable."
}

func Scan(ctx context.Context) Result {
	ctx, cancel := context.WithTimeout(ctx, ScanLimit)
	defer cancel()
	r := Radio("")
	if r.State != "ready" {
		return r
	}
	if _, err := command(ctx, "ip", "link", "set", "dev", r.Adapter, "up"); err != nil {
		r.State = "scan-failed"
		return r
	}
	out, err := scanWhenFree(ctx, r.Adapter, command, 500*time.Millisecond)
	if err != nil {
		r.State = "scan-failed"
		return r
	}
	r.Networks = parseScan(out)
	if len(r.Networks) == 0 {
		r.State = "no-networks"
	}
	return r
}

// radioBusy is iw's exit status for EBUSY: another scan has the radio.
const radioBusy = 256 - int(syscall.EBUSY)

// scanWhenFree scans, waiting while the radio is busy. The kernel goes on with
// a scan whose iw was ended, and every other scan and a join would wait for it:
// it is told to stop too. A radio with a connection goes back to its own channel
// after each other one, so a look at every channel can outlast the limit: what
// was found until then counts.
func scanWhenFree(ctx context.Context, adapter string, command func(context.Context, ...string) (string, error), pause time.Duration) (string, error) {
	for {
		out, err := command(ctx, "iw", "dev", adapter, "scan")
		if err != nil && ctx.Err() != nil {
			stop, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			command(stop, "iw", "dev", adapter, "scan", "abort")
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				if found, err := command(stop, "iw", "dev", adapter, "scan", "dump"); err == nil && found != "" {
					return found, nil
				}
			}
			return "", ctx.Err()
		}
		var status interface{ ExitCode() int }
		if err == nil || !errors.As(err, &status) || status.ExitCode() != radioBusy {
			return out, err
		}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(pause):
		}
	}
}

var escaped = regexp.MustCompile(`\\x[0-9A-Fa-f]{2}`)

func parseScan(out string) []Network {
	seen := map[string]Network{}
	for _, block := range strings.Split("\n"+out, "\nBSS ")[1:] {
		var n Network
		var rsn, psk, sae bool
		for _, raw := range strings.Split(block, "\n") {
			line := strings.TrimLeft(raw, "\t ")
			switch {
			case strings.HasPrefix(line, "SSID: "):
				n.SSID = escaped.ReplaceAllStringFunc(line[6:], func(s string) string { b, _ := hex.DecodeString(s[2:]); return string(b) })
			case strings.HasPrefix(line, "signal: "):
				fmt.Sscanf(line, "signal: %d", &n.Signal)
			case strings.HasPrefix(line, "RSN:"):
				rsn = true
			case strings.HasPrefix(line, "WPA:"):
				rsn = false
			case rsn && strings.HasPrefix(line, "* Authentication suites:"):
				for _, auth := range strings.Fields(line) {
					psk = psk || auth == "PSK"
					sae = sae || auth == "SAE"
				}
			}
		}
		if n.SSID == "" || len(n.SSID) > 32 || !printable(n.SSID) || (!psk && !sae) {
			continue
		}
		switch {
		case psk && sae:
			n.Security = "WPA2/WPA3"
		case sae:
			n.Security = "WPA3"
		default:
			n.Security = "WPA2"
		}
		key := n.SSID + "\x00" + n.Security
		if old, ok := seen[key]; !ok || old.Signal < n.Signal {
			seen[key] = n
		}
	}
	var result []Network
	for _, n := range seen {
		result = append(result, n)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Signal == result[j].Signal {
			return result[i].SSID < result[j].SSID
		}
		return result[i].Signal > result[j].Signal
	})
	if len(result) > 64 {
		return result[:64]
	}
	return result
}

func (p Profile) config() string {
	auth, pmf := "SAE WPA-PSK", 1
	if p.Security == "WPA3" {
		auth, pmf = "SAE", 2
	}
	if p.Security == "WPA2" {
		auth = "WPA-PSK"
	}
	// wpa_supplicant's quoted PSK uses literal bytes between the first and
	// last quotes. Control characters are rejected before rendering.
	return "ctrl_interface=" + Runtime + "/ctrl\nsae_pwe=2\nnetwork={\n    ssid=" + hex.EncodeToString([]byte(p.SSID)) + "\n    scan_ssid=1\n    proto=RSN\n    key_mgmt=" + auth + "\n    ieee80211w=" + strconv.Itoa(pmf) + "\n    psk=\"" + p.Password + "\"\n}\n"
}
