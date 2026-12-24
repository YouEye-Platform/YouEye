// Package hostdevices reports what the box can give an app beyond its own network: the USB devices plugged
// into the host, with the stable /dev/serial/by-id names of their serial ports, and the wired LAN interface an app's
// home-network NIC (Incus macvlan `yelan`) is made on. It only reads sysfs, /dev and the routing table; it changes
// nothing. The Control Panel runs in a container and sees none of this itself.
package hostdevices

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/youeye-platform/YouEye/appliance/ordering/wifi"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	USBSchema = "youeye.usb-devices.v1"
	LANSchema = "youeye.lan-parent.v1"
	// At most this many devices and serial ports are listed (a hub full of devices is still a short list).
	maxDevices = 64
	maxPorts   = 16
)

// USBDevice is one USB device (not a hub) plugged into the host.
type USBDevice struct {
	// ID is the device's sysfs name (bus-port path, e.g. "1-1.4"): which socket it is in, stable while it stays there.
	ID           string `json:"id"`
	VendorID     string `json:"vendor_id"`
	ProductID    string `json:"product_id"`
	Manufacturer string `json:"manufacturer,omitempty"`
	Product      string `json:"product,omitempty"`
	Serial       string `json:"serial,omitempty"`
	Bus          int    `json:"bus"`
	Device       int    `json:"device"`
	// SerialPorts are the device's serial ports by their /dev/serial/by-id/ names (the file name only).
	SerialPorts []string `json:"serial_ports"`
}

// USBList is the answer of GET /api/appliance/usb.
type USBList struct {
	Schema  string      `json:"schema"`
	Devices []USBDevice `json:"devices"`
}

// LANParent is the answer of GET /api/appliance/lan.
type LANParent struct {
	Schema string `json:"schema"`
	// Kind: "wired" (an app may join the home network), "wireless" (macvlan does not work on Wi-Fi), "none", or
	// "unknown" (the routes could not be read; try again).
	Kind      string `json:"kind"`
	Interface string `json:"interface,omitempty"`
	Address   string `json:"address,omitempty"`
	Gateway   string `json:"gateway,omitempty"`
	// Prefix is the prefix length of Address on Interface (24 for a 192.168.1.0/24 home network); absent when unknown.
	Prefix int    `json:"prefix,omitempty"`
	Detail string `json:"detail,omitempty"`
	// WithoutLink names the box's wired network cards that have no link now (no cable, or nothing at its other end).
	WithoutLink []string `json:"without_link,omitempty"`
}

// Reader reads the host. Roots are "/" in production and a scratch tree in tests.
type Reader struct {
	SysRoot string
	DevRoot string
	// Route returns `ip -j -4 route get 1.1.1.1` (a kernel lookup, nothing is sent) and Addresses `ip -j -4 address`.
	Route     func(ctx context.Context) ([]byte, error)
	Addresses func(ctx context.Context) ([]byte, error)
}

func NewDefault() *Reader {
	return &Reader{SysRoot: "/sys", DevRoot: "/dev", Route: ipCommand("-j", "-4", "route", "get", "1.1.1.1"),
		Addresses: ipCommand("-j", "-4", "address", "show")}
}

func ipCommand(args ...string) func(ctx context.Context) ([]byte, error) {
	return func(ctx context.Context) ([]byte, error) { return exec.CommandContext(ctx, "ip", args...).Output() }
}

var (
	usbDeviceName = regexp.MustCompile(`^[0-9]+-[0-9]+(\.[0-9]+)*$`)
	hexID         = regexp.MustCompile(`^[0-9a-f]{4}$`)
	byIDName      = regexp.MustCompile(`^[A-Za-z0-9._:+@-]{1,200}$`)
	interfaceName = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,15}$`)
	ttyName       = regexp.MustCompile(`^tty[A-Za-z0-9]{1,16}$`)
)

// text reads one sysfs attribute: printable, trimmed, at most 128 bytes.
func text(path string) string {
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	value := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, strings.TrimSpace(string(raw)))
	if len(value) > 128 {
		value = value[:128]
	}
	return value
}

// USB lists the USB devices of the host, hubs left out, each with its serial ports' by-id names.
func (reader *Reader) USB() (USBList, error) {
	root := filepath.Join(reader.SysRoot, "bus", "usb", "devices")
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return USBList{Schema: USBSchema, Devices: []USBDevice{}}, nil
	}
	if err != nil {
		return USBList{}, err
	}
	ports := reader.serialPorts()
	devices := []USBDevice{}
	for _, entry := range entries {
		name := entry.Name()
		if !usbDeviceName.MatchString(name) {
			continue // root hubs (usbN) and interfaces (N-M:C.I)
		}
		dir := filepath.Join(root, name)
		vendor, product := strings.ToLower(text(filepath.Join(dir, "idVendor"))), strings.ToLower(text(filepath.Join(dir, "idProduct")))
		if !hexID.MatchString(vendor) || !hexID.MatchString(product) || text(filepath.Join(dir, "bDeviceClass")) == "09" {
			continue // not a device, or a hub
		}
		bus, _ := strconv.Atoi(text(filepath.Join(dir, "busnum")))
		number, _ := strconv.Atoi(text(filepath.Join(dir, "devnum")))
		device := USBDevice{ID: name, VendorID: vendor, ProductID: product, Manufacturer: text(filepath.Join(dir, "manufacturer")),
			Product: text(filepath.Join(dir, "product")), Serial: text(filepath.Join(dir, "serial")), Bus: bus, Device: number,
			SerialPorts: []string{}}
		if real, err := filepath.EvalSymlinks(dir); err == nil {
			device.SerialPorts = append(device.SerialPorts, ports[real]...)
			sort.Strings(device.SerialPorts)
		}
		devices = append(devices, device)
		if len(devices) == maxDevices {
			break
		}
	}
	sort.Slice(devices, func(i, j int) bool { return devices[i].ID < devices[j].ID })
	return USBList{Schema: USBSchema, Devices: devices}, nil
}

// serialPorts maps a USB device's real sysfs directory to its ports' /dev/serial/by-id/ names: by-id link -> /dev/ttyX
// -> /sys/class/tty/ttyX/device (the USB interface) -> its parent, the device.
func (reader *Reader) serialPorts() map[string][]string {
	result := map[string][]string{}
	dir := filepath.Join(reader.DevRoot, "serial", "by-id")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return result
	}
	for _, entry := range entries {
		name := entry.Name()
		if !byIDName.MatchString(name) || entry.Type()&os.ModeSymlink == 0 {
			continue
		}
		target, err := os.Readlink(filepath.Join(dir, name))
		if err != nil {
			continue
		}
		tty := filepath.Base(target)
		if !ttyName.MatchString(tty) {
			continue
		}
		iface, err := filepath.EvalSymlinks(filepath.Join(reader.SysRoot, "class", "tty", tty, "device"))
		if err != nil {
			continue
		}
		// usb-serial drivers (ttyUSB) sit one level below the interface (…/1-1:1.0/ttyUSB0); cdc_acm's device is the
		// interface itself. Walk up to the first directory that is a USB device (it has idVendor).
		for current, steps := iface, 0; steps < 4 && current != "/" && current != "."; current, steps = filepath.Dir(current), steps+1 {
			if usbDeviceName.MatchString(filepath.Base(current)) {
				if _, err := os.Stat(filepath.Join(current, "idVendor")); err == nil {
					if len(result[current]) < maxPorts {
						result[current] = append(result[current], name)
					}
					break
				}
			}
		}
	}
	return result
}

type route struct {
	Device  string `json:"dev"`
	Gateway string `json:"gateway"`
	Source  string `json:"prefsrc"`
}

type address struct {
	Name     string `json:"ifname"`
	AddrInfo []struct {
		Family    string `json:"family"`
		Local     string `json:"local"`
		PrefixLen int    `json:"prefixlen"`
		Scope     string `json:"scope"`
	} `json:"addr_info"`
}

// LAN names the wired interface that carries the box's default route, the parent of `yelan`. "none" when there is no
// default route or it goes through a bridge, tunnel or VPN interface of the box itself; "wireless" for Wi-Fi;
// "unknown" when the routes could not be read.
func (reader *Reader) LAN() LANParent {
	result := LANParent{Schema: LANSchema, Kind: "none"}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	raw, err := reader.Route(ctx)
	var routes []route
	if err != nil || json.Unmarshal(raw, &routes) != nil {
		// The routes could not be read (a timeout, a failing `ip`): the box may well be wired. Never "no cable".
		result.Kind = "unknown"
		result.Detail = "The box could not tell which network it is on; try again in a moment."
		return result
	}
	if len(routes) != 1 || !interfaceName.MatchString(routes[0].Device) {
		result.Detail = "The box has no default route."
		return result
	}
	r := routes[0]
	for _, prefix := range []string{"incusbr", "lxdbr", "yeapp", "yelan", "docker", "virbr", "veth", "tap", "tun", "wg", "tailscale", "lo"} {
		if strings.HasPrefix(r.Device, prefix) {
			result.Detail = "The box's default route does not go through a network card."
			return result
		}
	}
	netDir := filepath.Join(reader.SysRoot, "class", "net", r.Device)
	if _, err := os.Stat(netDir); err != nil {
		result.Detail = "The network card of the default route is not visible."
		return result
	}
	result.Interface = r.Device
	if ip := net.ParseIP(r.Gateway); ip != nil && ip.To4() != nil {
		result.Gateway = ip.String()
	}
	if ip := net.ParseIP(r.Source); ip != nil && ip.To4() != nil {
		result.Address = ip.String()
	}
	// The address list gives the prefix (the home network), and the address when the route names none.
	if raw, err := reader.Addresses(ctx); err == nil {
		var addresses []address
		if json.Unmarshal(raw, &addresses) == nil {
			for _, a := range addresses {
				if a.Name != r.Device {
					continue
				}
				for _, info := range a.AddrInfo {
					ip := net.ParseIP(info.Local)
					if info.Family != "inet" || info.Scope != "global" || ip == nil || ip.To4() == nil {
						continue
					}
					if result.Address == "" {
						result.Address = ip.String()
					}
					if ip.String() == result.Address && result.Prefix == 0 && info.PrefixLen >= 1 && info.PrefixLen <= 32 {
						result.Prefix = info.PrefixLen
					}
				}
			}
		}
	}
	if wifi.Wireless(netDir) {
		result.Kind = "wireless"
		result.Detail = "The box is on Wi-Fi: apps can join the home network only over a network cable."
		return result
	}
	result.Kind = "wired"
	result.WithoutLink = reader.wiredWithoutLink()
	return result
}

// wiredWithoutLink lists the wired network cards whose driver says there is no link. A card that is off says nothing
// about its cable, so it is not listed.
func (reader *Reader) wiredWithoutLink() []string {
	var names []string
	netDir := filepath.Join(reader.SysRoot, "class", "net")
	entries, _ := os.ReadDir(netDir)
	for _, entry := range entries {
		dir := filepath.Join(netDir, entry.Name())
		if _, err := os.Stat(filepath.Join(dir, "device")); err != nil || wifi.Wireless(dir) || !interfaceName.MatchString(entry.Name()) {
			continue
		}
		if carrier, err := os.ReadFile(filepath.Join(dir, "carrier")); err == nil && strings.TrimSpace(string(carrier)) == "0" {
			names = append(names, entry.Name())
		}
	}
	return names
}
