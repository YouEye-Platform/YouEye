package networkstatus

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/youeye-platform/YouEye/spine/internal/dnscheck"
	"github.com/youeye-platform/YouEye/spine/internal/networkchange"
)

const (
	StatusSchema = "youeye.host-network-status.v1"
	DefaultRoot  = "/var/lib/youeye-state/bootstrap"
)

type profile struct {
	Schema     string `json:"schema"`
	ID         string `json:"id"`
	Kind       string `json:"kind"`
	AdapterMAC string `json:"adapter_mac,omitempty"`
	IPv4       struct {
		Mode    string   `json:"mode"`
		Address string   `json:"address,omitempty"`
		Gateway string   `json:"gateway,omitempty"`
		DNS     []string `json:"dns,omitempty"`
	} `json:"ipv4"`
}

type appliedStatus struct {
	Schema    string `json:"schema"`
	Phase     string `json:"phase"`
	Interface string `json:"interface"`
	Kind      string `json:"kind"`
	IPv4Mode  string `json:"ipv4_mode"`
	Attempt   int    `json:"attempt"`
	Percent   int    `json:"percent"`
	ErrorCode string `json:"error_code,omitempty"`
	Detail    string `json:"detail,omitempty"`
	UpdatedAt string `json:"updated_at"`
}

type Status struct {
	Schema            string `json:"schema"`
	Phase             string `json:"phase"`
	Adapter           string `json:"adapter,omitempty"`
	Kind              string `json:"kind"`
	IPv4Mode          string `json:"ipv4_mode"`
	IPv4Address       string `json:"ipv4_address,omitempty"`
	ErrorCode         string `json:"error_code,omitempty"`
	Detail            string `json:"detail,omitempty"`
	UpdatedAt         string `json:"updated_at,omitempty"`
	SSID              string `json:"ssid,omitempty"`
	WiFiSupported     bool   `json:"wifi_supported"`
	CanConfigureLocal bool   `json:"can_configure_locally"`
	// The live prefix, default gateway and first DNS server of the box's
	// address, the saved setting, and the last network change (absent when
	// none was made). A Spine that can't change the address leaves them out.
	IPv4Prefix  int                   `json:"ipv4_prefix,omitempty"`
	IPv4Gateway string                `json:"ipv4_gateway,omitempty"`
	IPv4DNS     string                `json:"ipv4_dns,omitempty"`
	SavedIPv4   *networkchange.IPv4   `json:"saved_ipv4,omitempty"`
	Change      *networkchange.Record `json:"change,omitempty"`
}

type Manager struct {
	Radio     func(string) wifi.Result
	Root      string
	Addresses func(string) ([]net.Addr, error)
	// RouteFile is /proc/net/route; ResolvFile is systemd-resolved's uplinks.
	RouteFile  string
	ResolvFile string
}

func NewDefault() *Manager {
	m := &Manager{Root: DefaultRoot, Addresses: interfaceAddresses, RouteFile: "/proc/net/route", ResolvFile: dnscheck.ResolvedUplinks}
	if wifi.Supported() {
		m.Radio = wifi.Radio
	}
	return m
}

func interfaceAddresses(name string) ([]net.Addr, error) {
	device, err := net.InterfaceByName(name)
	if err != nil {
		return nil, err
	}
	return device.Addrs()
}

func (manager *Manager) Status() (Status, error) {
	root := manager.Root
	if root == "" {
		root = DefaultRoot
	}
	profileRaw, err := os.ReadFile(filepath.Join(root, "network-profile.json"))
	if err != nil {
		return Status{}, fmt.Errorf("read saved host network profile: %w", err)
	}
	var desired profile
	if err := readJSON(profileRaw, &desired); err != nil || desired.Schema != "youeye.network-profile.v1" || desired.ID != "primary" || desired.Kind != "ethernet" || (desired.IPv4.Mode != "dhcp" && desired.IPv4.Mode != "static") {
		return Status{}, errors.New("saved host network profile is invalid")
	}
	result := Status{
		Schema: StatusSchema, Phase: "starting", Kind: "ethernet", IPv4Mode: desired.IPv4.Mode,
		WiFiSupported: false, CanConfigureLocal: true,
	}
	saved := networkchange.IPv4{Mode: desired.IPv4.Mode}
	if saved.Mode == "static" {
		saved.Address, saved.Gateway = desired.IPv4.Address, desired.IPv4.Gateway
		if len(desired.IPv4.DNS) > 0 {
			saved.DNS = desired.IPv4.DNS[0]
		}
	}
	result.SavedIPv4 = &saved
	wireless := false
	var radio wifi.Result
	if manager.Radio != nil {
		radio = manager.Radio("")
		result.WiFiSupported = radio.State != "no-radio"
		if p, err := wifi.Load(root); err == nil {
			wireless = true
			radio = manager.Radio(p.MAC)
			result.Kind, result.SSID, result.IPv4Mode, result.Adapter = "wifi", p.SSID, "dhcp", radio.Adapter
		}
	}
	if change, changeErr := networkchange.ReadRecord(root); changeErr == nil {
		view := change.View()
		result.Change = &view
	}
	statusName := "network-status.json"
	if wireless {
		statusName = "wifi-status.json"
	}
	statusRaw, err := os.ReadFile(filepath.Join(root, statusName))
	if errors.Is(err, os.ErrNotExist) && !wireless {
		return result, nil
	}
	if err != nil && !os.IsNotExist(err) {
		return Status{}, fmt.Errorf("read applied host network status: %w", err)
	}
	var applied appliedStatus
	if len(statusRaw) > 0 && (readJSON(statusRaw, &applied) != nil || applied.Schema != "youeye.bootstrap-network.v1" || !validAppliedStatus(applied)) {
		return Status{}, errors.New("applied host network status is invalid")
	}
	if wireless {
		applied.Interface, applied.IPv4Mode = radio.Adapter, "dhcp"
		if applied.Kind != "wifi" {
			applied.Phase, applied.Detail, applied.ErrorCode = "starting", "", ""
		}
	} else if applied.Kind == "wifi" {
		applied = appliedStatus{Phase: "starting", IPv4Mode: desired.IPv4.Mode}
	}
	result.Phase = applied.Phase
	result.Adapter = applied.Interface
	result.IPv4Mode = applied.IPv4Mode
	result.ErrorCode = applied.ErrorCode
	result.Detail = boundedDetail(applied.Detail)
	result.UpdatedAt = applied.UpdatedAt
	addresses := manager.Addresses
	if addresses == nil {
		addresses = interfaceAddresses
	}
	if applied.Interface != "" {
		if values, addressErr := addresses(applied.Interface); addressErr == nil {
			for _, value := range values {
				ip, _, parseErr := net.ParseCIDR(value.String())
				if parseErr == nil && ip.To4() != nil && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() {
					result.IPv4Address = ip.String()
					if _, subnet, err := net.ParseCIDR(value.String()); err == nil {
						result.IPv4Prefix, _ = subnet.Mask.Size()
					}
					break
				}
			}
		}
		result.IPv4Gateway = defaultGateway(manager.RouteFile, applied.Interface)
	}
	if wireless {
		if result.IPv4Address != "" && result.IPv4Gateway != "" && radio.State == "ready" {
			if result.Phase == "starting" || result.ErrorCode == "wifi_failed" || result.ErrorCode == "link_down" {
				result.Phase, result.ErrorCode, result.Detail = "ready", "", ""
			}
		} else if result.Phase != "checking" {
			result.Phase, result.ErrorCode, result.Detail = "needs_attention", "wifi_failed", networkchange.Reason("wifi_failed")
		}
	}
	if manager.ResolvFile != "" {
		if servers, err := dnscheck.ReadResolvers(manager.ResolvFile); err == nil {
			for _, server := range servers {
				if ip := net.ParseIP(server).To4(); ip != nil {
					result.IPv4DNS = ip.String()
					break
				}
			}
		}
	}
	return result, nil
}

// defaultGateway reads the IPv4 default route's gateway of the adapter from
// /proc/net/route ("" when there is none).
func defaultGateway(routeFile, adapter string) string {
	if routeFile == "" {
		return ""
	}
	raw, err := os.ReadFile(routeFile)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(raw), "\n")[1:] {
		fields := strings.Fields(line)
		if len(fields) < 3 || fields[0] != adapter || fields[1] != "00000000" {
			continue
		}
		value, err := strconv.ParseUint(fields[2], 16, 32)
		if err != nil || value == 0 {
			continue
		}
		// The kernel prints the address in host (little-endian) order.
		return net.IPv4(byte(value), byte(value>>8), byte(value>>16), byte(value>>24)).String()
	}
	return ""
}

func validAppliedStatus(status appliedStatus) bool {
	if status.Interface != "" && !regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,32}$`).MatchString(status.Interface) || (status.Kind != "ethernet" && status.Kind != "wifi") || (status.IPv4Mode != "dhcp" && status.IPv4Mode != "static") || status.Attempt < 1 || status.Attempt > 20 || status.Percent < 0 || status.Percent > 100 {
		return false
	}
	switch status.Phase {
	case "checking", "ready", "needs_attention":
		return true
	default:
		return false
	}
}

func boundedDetail(value string) string {
	value = strings.Map(func(char rune) rune {
		if char < 0x20 || char == 0x7f {
			return -1
		}
		return char
	}, strings.TrimSpace(value))
	if len(value) > 256 {
		return value[:256]
	}
	return value
}

// readJSON reads one record written by the installer or the boot network
// step; keys a newer one adds are ignored.
func readJSON(raw []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		return errors.New("trailing JSON")
	}
	return nil
}
